import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type VerifiedEvent,
} from 'nostr-tools/pure';
import { logger, updateDiagnosticContext } from '../debug/logger';
import {
  NOSTR_EPHEMERAL_KIND,
  NostrRelayPool,
  type NostrFilter,
  type WebSocketFactory,
} from './nostrRelayPool';
import {
  normalizeRoomCode,
  type ClientToHostMessage,
  type HostToClientMessage,
} from './protocol';
import {
  createRoomCipher,
  hexToBytes,
  isValidHexPubkey,
  isValidHexSecretKey,
  type PeerCipher,
  type RoomCipher,
} from './roomCrypto';
import type {
  ClientConnectOptions,
  ClientTransport,
  ClientTransportCallbacks,
  HostStartOptions,
  HostTransport,
  HostTransportCallbacks,
} from './transport';

interface C2HWireEnvelope {
  v: 2;
  dir: 'c2h';
  msg: ClientToHostMessage;
}

interface H2CWireEnvelope {
  v: 2;
  dir: 'h2c';
  msg: HostToClientMessage;
}

export interface NostrTransportTestConfig {
  relayUrls?: readonly string[];
  webSocketFactory?: WebSocketFactory;
  pbkdf2Iterations?: number;
  joinRetryDelaysMs?: [number, number];
  joinTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  peerTimeoutMs?: number;
  staggerMs?: number;
  probeTimeoutMs?: number;
}

const DEFAULT_PEER_TIMEOUT_MS = 95_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 45_000;
const DEFAULT_JOIN_RETRY_DELAYS_MS: [number, number] = [2200, 5000];
const DEFAULT_JOIN_TIMEOUT_MS = 9500;

function roomAad(roomTag: string, senderPubkey: string): string {
  return `${roomTag}:${senderPubkey}:room`;
}

function peerAad(roomTag: string, senderPubkey: string, recipientPubkey: string): string {
  return `${roomTag}:${senderPubkey}:${recipientPubkey}`;
}

function resolveSecretKey(secretKeyHex?: string): Uint8Array {
  if (isValidHexSecretKey(secretKeyHex)) {
    return hexToBytes(secretKeyHex);
  }
  return generateSecretKey();
}

/**
 * Multi-Relay Nostr Host Transport.
 * - Subscribes to obfuscated roomTag (#t) across 4-5 public WSS :443 relays.
 * - Accepts manual-code JOIN (r2 room key) or QR-authenticated JOIN (e2 pairwise ECDH).
 * - Encrypts all sensitive replies (JOIN_ACCEPTED, STATE_SYNC, KICKED) with pairwise E2EE (e2)
 *   so other players in the same room cannot decrypt each other's secret roles.
 */
export class NostrHostTransport implements HostTransport {
  readonly mode = 'nostr' as const;
  private pool: NostrRelayPool | null = null;
  private cipher: RoomCipher | null = null;
  private secretKey: Uint8Array | null = null;
  private hostPubkey: string | null = null;
  private peerCiphers = new Map<string, Promise<PeerCipher>>();
  private peerLastSeen = new Map<string, number>();
  private lastSentSyncDigest = new Map<string, string>();
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private callbacks: HostTransportCallbacks | null = null;
  private roomCode = '';
  private latestStateVersion = 0;
  private destroyed = false;
  private testConfig: NostrTransportTestConfig;

  constructor(testConfig: NostrTransportTestConfig = {}) {
    this.testConfig = testConfig;
  }

  getHostPubkey(): string | null {
    return this.hostPubkey;
  }

  start(
    roomCode: string,
    callbacks: HostTransportCallbacks,
    options: HostStartOptions = {}
  ): void {
    this.destroyed = false;
    this.callbacks = callbacks;
    this.roomCode = normalizeRoomCode(roomCode);
    this.secretKey = resolveSecretKey(options.secretKeyHex);
    this.hostPubkey = getPublicKey(this.secretKey);
    this.peerCiphers.clear();
    this.peerLastSeen.clear();
    this.lastSentSyncDigest.clear();

    logger.info('NOSTR_HOST', 'Starting NostrHostTransport', {
      roomCode: this.roomCode,
      hostPubkeyPrefix: this.hostPubkey.slice(0, 12),
    });

    const cipherStartAt = Date.now();
    void createRoomCipher(this.roomCode, this.testConfig.pbkdf2Iterations)
      .then((cipher) => {
        if (this.destroyed || !this.hostPubkey) return;
        this.cipher = cipher;
        logger.debug('NOSTR_HOST', `Host room cipher derived (${Date.now() - cipherStartAt}ms)`, {
          responseTimeMs: Date.now() - cipherStartAt,
        });

        const nowSec = Math.floor(Date.now() / 1000);
        const filters: NostrFilter[] = [
          {
            kinds: [NOSTR_EPHEMERAL_KIND],
            '#t': [cipher.roomTag],
            since: nowSec - 60,
          },
        ];

        const pool = new NostrRelayPool({
          relayUrls: this.testConfig.relayUrls,
          webSocketFactory: this.testConfig.webSocketFactory,
          staggerMs: this.testConfig.staggerMs ?? 40,
          probeTimeoutMs: this.testConfig.probeTimeoutMs ?? 1500,
          onReady: () => {
            if (this.destroyed || !this.hostPubkey) return;
            logger.info('NOSTR_HOST', 'Host Nostr relay pool READY', {
              roomCode: this.roomCode,
              readyRelays: pool.readyCount,
            });
            this.callbacks?.onReady(this.roomCode, this.hostPubkey);
          },
          onResumeReady: () => {
            if (this.destroyed) return;
            logger.info('NOSTR_HOST', 'Host relays verified after resume — broadcasting HOST_AWAKE', {
              stateVersion: this.latestStateVersion,
            });
            this.broadcastAwake(this.latestStateVersion);
          },
          onEvent: (event) => {
            void this.handleIncomingEvent(event);
          },
          onStatusChange: (status) => {
            updateDiagnosticContext({ relaysSummary: status.summary });
            options.onRelayStatusChange?.(status.summary);
          },
          onAllFailed: (reason) => {
            if (!this.destroyed) {
              this.callbacks?.onError(reason);
            }
          },
        });

        this.pool = pool;
        pool.connect(filters);

        const peerTimeoutMs = this.testConfig.peerTimeoutMs ?? DEFAULT_PEER_TIMEOUT_MS;
        this.livenessTimer = setInterval(() => {
          if (this.destroyed) return;
          const now = Date.now();
          for (const [peerPubkey, lastSeen] of this.peerLastSeen.entries()) {
            if (now - lastSeen > peerTimeoutMs) {
              logger.warn('NOSTR_HOST', 'Peer timed out (no activity)', {
                peerPubkeyPrefix: peerPubkey.slice(0, 12),
                silentMs: now - lastSeen,
              });
              this.peerLastSeen.delete(peerPubkey);
              this.lastSentSyncDigest.delete(peerPubkey);
              this.callbacks?.onPeerDisconnect(peerPubkey);
            }
          }
        }, 20_000);
      })
      .catch((err) => {
        logger.error('NOSTR_HOST', 'Failed initializing room cipher', err);
        if (!this.destroyed) {
          this.callbacks?.onError(err instanceof Error ? err.message : 'crypto_init_failed');
        }
      });
  }

  private getOrCreatePeerCipher(peerPubkey: string): Promise<PeerCipher> {
    let cached = this.peerCiphers.get(peerPubkey);
    if (!cached) {
      if (!this.cipher || !this.secretKey) {
        return Promise.reject(new Error('host_cipher_not_ready'));
      }
      cached = this.cipher.derivePeerCipher(this.secretKey, peerPubkey);
      this.peerCiphers.set(peerPubkey, cached);
    }
    return cached;
  }

  private async handleIncomingEvent(event: VerifiedEvent): Promise<void> {
    if (this.destroyed || !this.cipher || !this.hostPubkey) return;
    if (event.pubkey === this.hostPubkey) return;

    const peerPubkey = event.pubkey;
    let envelope: C2HWireEnvelope | null = null;
    let usedRoomKey = false;

    if (event.content.startsWith('e2:')) {
      try {
        const peerCipher = await this.getOrCreatePeerCipher(peerPubkey);
        envelope = await peerCipher.decryptJson<C2HWireEnvelope>(
          event.content,
          peerAad(this.cipher.roomTag, peerPubkey, this.hostPubkey)
        );
      } catch {
        return;
      }
    } else if (event.content.startsWith('r2:')) {
      usedRoomKey = true;
      envelope = await this.cipher.decryptRoomJson<C2HWireEnvelope>(
        event.content,
        roomAad(this.cipher.roomTag, peerPubkey)
      );
    } else {
      return;
    }

    if (this.destroyed || !envelope || envelope.v !== 2 || envelope.dir !== 'c2h' || !envelope.msg) {
      return;
    }

    // Security invariant: room-wide key (r2) is ONLY permitted for initial manual-code JOIN.
    // All subsequent gameplay actions, resyncs, and heartbeats MUST use pairwise E2EE (e2).
    if (usedRoomKey && envelope.msg.type !== 'JOIN') {
      logger.warn('NOSTR_HOST', 'Rejected non-JOIN message encrypted with room key instead of pairwise E2EE', {
        type: envelope.msg.type,
        peerPubkeyPrefix: peerPubkey.slice(0, 12),
      });
      return;
    }

    this.peerLastSeen.set(peerPubkey, Date.now());

    // Pre-warm pairwise ECDH cipher on initial JOIN
    if (usedRoomKey) {
      void this.getOrCreatePeerCipher(peerPubkey).catch(() => {});
    }

    logger.debug('NOSTR_HOST', `Host received ${envelope.msg.type}`, {
      peerPubkeyPrefix: peerPubkey.slice(0, 12),
      encryptedLayer: usedRoomKey ? 'room' : 'e2ee',
    });

    this.callbacks?.onMessage(peerPubkey, envelope.msg);
  }

  sendToPeer(peerPubkey: string, msg: HostToClientMessage): void {
    if (this.destroyed || !this.cipher || !this.secretKey || !this.hostPubkey || !this.pool) {
      return;
    }
    if (!isValidHexPubkey(peerPubkey)) {
      logger.warn('NOSTR_HOST', 'Ignored sendToPeer: invalid peer pubkey', { peerPubkey });
      return;
    }

    if (msg.type === 'STATE_SYNC' || msg.type === 'JOIN_ACCEPTED') {
      this.latestStateVersion = Math.max(this.latestStateVersion, msg.stateVersion);
    }

    // Skip redundant STATE_SYNC if neither the projected PlayerView nor ackActionId changed
    if (msg.type === 'STATE_SYNC') {
      const digest = JSON.stringify([msg.view, msg.ackActionId ?? null]);
      if (this.lastSentSyncDigest.get(peerPubkey) === digest) {
        return;
      }
      this.lastSentSyncDigest.set(peerPubkey, digest);
    } else if (msg.type === 'JOIN_ACCEPTED') {
      this.lastSentSyncDigest.set(peerPubkey, JSON.stringify([msg.view, null]));
    }

    const cipher = this.cipher;
    const secretKey = this.secretKey;
    const hostPubkey = this.hostPubkey;
    const pool = this.pool;
    const encryptStartAt = Date.now();

    void this.getOrCreatePeerCipher(peerPubkey)
      .then((peerCipher) =>
        peerCipher.encryptJson(
          { v: 2, dir: 'h2c', msg } satisfies H2CWireEnvelope,
          peerAad(cipher.roomTag, hostPubkey, peerPubkey)
        )
      )
      .then((encryptedContent) => {
        if (this.destroyed || this.pool !== pool) return;
        const signed = finalizeEvent(
          {
            kind: NOSTR_EPHEMERAL_KIND,
            created_at: Math.floor(Date.now() / 1000),
            tags: [
              ['t', cipher.roomTag],
              ['p', peerPubkey],
            ],
            content: encryptedContent,
          },
          secretKey
        );
        const encryptMs = Math.max(0, Date.now() - encryptStartAt);
        if (encryptMs >= 300) {
          logger.warn('NOSTR_HOST', `Slow host encrypt/sign (${encryptMs}ms)`, {
            type: msg.type,
            encryptMs,
          });
        }
        pool.publish(signed, {
          coalesceKey: msg.type === 'STATE_SYNC' ? `sync:${peerPubkey}` : undefined,
        });
      })
      .catch((err) => {
        logger.error('NOSTR_HOST', 'Failed encrypting/publishing host message', {
          type: msg.type,
          peerPubkeyPrefix: peerPubkey.slice(0, 12),
          error: err,
        });
      });
  }

  broadcastAwake(stateVersion: number): void {
    this.latestStateVersion = Math.max(this.latestStateVersion, stateVersion);
    this.publishRoomBroadcast({ type: 'HOST_AWAKE', stateVersion }, 'host_awake');
  }

  broadcastClose(): void {
    logger.info('NOSTR_HOST', 'Host broadcasting ROOM_CLOSED over Nostr pool');
    this.publishRoomBroadcast({ type: 'ROOM_CLOSED' });
  }

  private publishRoomBroadcast(msg: HostToClientMessage, coalesceKey?: string): void {
    if (this.destroyed || !this.cipher || !this.secretKey || !this.hostPubkey || !this.pool) {
      return;
    }
    const cipher = this.cipher;
    const secretKey = this.secretKey;
    const hostPubkey = this.hostPubkey;
    const pool = this.pool;

    void cipher
      .encryptRoomJson(
        { v: 2, dir: 'h2c', msg } satisfies H2CWireEnvelope,
        roomAad(cipher.roomTag, hostPubkey)
      )
      .then((encryptedContent) => {
        if (this.destroyed || this.pool !== pool) return;
        const signed = finalizeEvent(
          {
            kind: NOSTR_EPHEMERAL_KIND,
            created_at: Math.floor(Date.now() / 1000),
            tags: [
              ['t', cipher.roomTag],
              ['d', 'broadcast'],
            ],
            content: encryptedContent,
          },
          secretKey
        );
        pool.publish(signed, { coalesceKey });
      })
      .catch((err) => {
        logger.error('NOSTR_HOST', 'Failed publishing room broadcast', { type: msg.type, error: err });
      });
  }

  forgetPeer(peerPubkey: string): void {
    this.peerCiphers.delete(peerPubkey);
    this.peerLastSeen.delete(peerPubkey);
    this.lastSentSyncDigest.delete(peerPubkey);
    this.pool?.cancelCoalesced(`sync:${peerPubkey}`);
    logger.debug('NOSTR_HOST', 'Forgot removed peer state', {
      peerPubkeyPrefix: peerPubkey.slice(0, 12),
    });
  }

  onAppResume(): void {
    if (this.destroyed) return;
    // Clear cached view digests so any re-sync after wake is never suppressed
    this.lastSentSyncDigest.clear();
    this.pool?.onAppResume();
  }

  destroy(): void {
    logger.info('NOSTR_HOST', 'Destroying NostrHostTransport');
    this.destroyed = true;
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    this.pool?.destroy();
    this.pool = null;
    this.peerCiphers.clear();
    this.peerLastSeen.clear();
    this.lastSentSyncDigest.clear();
  }
}

/**
 * Multi-Relay Nostr Client Transport.
 * - Subscribes exclusively to events addressed to its own pubkey (#p) + room broadcasts (#d=broadcast).
 * - Supports both QR-authenticated joins (pinned expectedHostPubkey from #h= hash) and
 *   4-character manual room codes (TOFU host pubkey pinning on first JOIN_ACCEPTED).
 * - Automatically detects half-open iOS Safari sockets on resume and triggers resync.
 */
export class NostrClientTransport implements ClientTransport {
  readonly mode = 'nostr' as const;
  private pool: NostrRelayPool | null = null;
  private cipher: RoomCipher | null = null;
  private secretKey: Uint8Array | null = null;
  private clientPubkey: string | null = null;
  private hostPubkey: string | null = null;
  private hostPeerCipher: Promise<PeerCipher> | null = null;
  private callbacks: ClientTransportCallbacks | null = null;
  private connectOptions: ClientConnectOptions = {};
  private roomCode = '';
  private destroyed = false;
  private receivedHostReply = false;
  private lastJoinMsg: Extract<ClientToHostMessage, { type: 'JOIN' }> | null = null;
  private lastSentAt = 0;
  private joinRetryTimers: Array<ReturnType<typeof setTimeout>> = [];
  private joinTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private testConfig: NostrTransportTestConfig;

  constructor(testConfig: NostrTransportTestConfig = {}) {
    this.testConfig = testConfig;
  }

  connect(
    roomCode: string,
    callbacks: ClientTransportCallbacks,
    options: ClientConnectOptions = {}
  ): void {
    this.destroyed = false;
    this.callbacks = callbacks;
    this.connectOptions = options;
    this.roomCode = normalizeRoomCode(roomCode);
    this.secretKey = resolveSecretKey(options.secretKeyHex);
    this.clientPubkey = getPublicKey(this.secretKey);
    this.hostPubkey = isValidHexPubkey(options.expectedHostPubkey)
      ? options.expectedHostPubkey
      : null;
    this.hostPeerCipher = null;
    this.receivedHostReply = false;
    this.lastJoinMsg = null;
    this.lastSentAt = 0;

    logger.info('NOSTR_CLIENT', 'Starting NostrClientTransport', {
      roomCode: this.roomCode,
      clientPubkeyPrefix: this.clientPubkey.slice(0, 12),
      pinnedHostFromQr: Boolean(this.hostPubkey),
    });

    callbacks.onStateChange('connecting');

    const cipherStartAt = Date.now();
    void createRoomCipher(this.roomCode, this.testConfig.pbkdf2Iterations)
      .then((cipher) => {
        if (this.destroyed || !this.clientPubkey) return;
        this.cipher = cipher;
        logger.debug('NOSTR_CLIENT', `Client room cipher derived (${Date.now() - cipherStartAt}ms)`, {
          responseTimeMs: Date.now() - cipherStartAt,
        });

        if (this.hostPubkey && this.secretKey) {
          this.hostPeerCipher = cipher.derivePeerCipher(this.secretKey, this.hostPubkey);
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const filters: NostrFilter[] = [
          {
            kinds: [NOSTR_EPHEMERAL_KIND],
            '#t': [cipher.roomTag],
            '#p': [this.clientPubkey],
            since: nowSec - 60,
          },
          {
            kinds: [NOSTR_EPHEMERAL_KIND],
            '#t': [cipher.roomTag],
            '#d': ['broadcast'],
            since: nowSec - 60,
          },
        ];

        const pool = new NostrRelayPool({
          relayUrls: this.testConfig.relayUrls,
          webSocketFactory: this.testConfig.webSocketFactory,
          staggerMs: this.testConfig.staggerMs ?? 30,
          probeTimeoutMs: this.testConfig.probeTimeoutMs ?? 1500,
          onReady: () => {
            if (this.destroyed) return;
            logger.info('NOSTR_CLIENT', 'Client Nostr relay pool READY', {
              roomCode: this.roomCode,
              readyRelays: pool.readyCount,
            });
            this.callbacks?.onStateChange('connected');
            this.startHeartbeat();
          },
          onResumeReady: () => {
            if (this.destroyed) return;
            logger.info('NOSTR_CLIENT', 'Client relays verified after resume', {
              receivedHostReply: this.receivedHostReply,
            });
            this.callbacks?.onStateChange('connected');
            if (!this.receivedHostReply && this.lastJoinMsg) {
              this.send(this.lastJoinMsg);
            }
          },
          onEvent: (event) => {
            void this.handleIncomingEvent(event);
          },
          onStatusChange: (status) => {
            updateDiagnosticContext({ relaysSummary: status.summary });
            options.onRelayStatusChange?.(status.summary);
            if (!this.destroyed && this.receivedHostReply && status.readyCount === 0) {
              this.callbacks?.onStateChange('reconnecting');
            }
          },
          onAllFailed: (reason) => {
            if (!this.destroyed) {
              this.callbacks?.onError(reason);
              this.callbacks?.onStateChange('error');
            }
          },
        });

        this.pool = pool;
        pool.connect(filters);
      })
      .catch((err) => {
        logger.error('NOSTR_CLIENT', 'Failed initializing room cipher', err);
        if (!this.destroyed) {
          this.callbacks?.onError(err instanceof Error ? err.message : 'crypto_init_failed');
          this.callbacks?.onStateChange('error');
        }
      });
  }

  private getOrCreateHostCipher(hostPubkey: string): Promise<PeerCipher> {
    if (this.hostPubkey === hostPubkey && this.hostPeerCipher) {
      return this.hostPeerCipher;
    }
    if (!this.cipher || !this.secretKey) {
      return Promise.reject(new Error('client_cipher_not_ready'));
    }
    const derived = this.cipher.derivePeerCipher(this.secretKey, hostPubkey);
    if (this.hostPubkey === hostPubkey) {
      this.hostPeerCipher = derived;
    }
    return derived;
  }

  private async handleIncomingEvent(event: VerifiedEvent): Promise<void> {
    if (this.destroyed || !this.cipher || !this.clientPubkey) return;
    if (event.pubkey === this.clientPubkey) return;

    const senderPubkey = event.pubkey;

    // Enforce pinned Host pubkey (from QR #h= or TOFU)
    if (this.hostPubkey && senderPubkey !== this.hostPubkey) {
      logger.warn('NOSTR_CLIENT', 'Ignored event from non-Host pubkey', {
        senderPrefix: senderPubkey.slice(0, 12),
        expectedPrefix: this.hostPubkey.slice(0, 12),
      });
      return;
    }

    let envelope: H2CWireEnvelope | null = null;
    let isPairwise = false;

    if (event.content.startsWith('e2:')) {
      isPairwise = true;
      try {
        const peerCipher = await this.getOrCreateHostCipher(senderPubkey);
        envelope = await peerCipher.decryptJson<H2CWireEnvelope>(
          event.content,
          peerAad(this.cipher.roomTag, senderPubkey, this.clientPubkey)
        );
      } catch {
        return;
      }
    } else if (event.content.startsWith('r2:')) {
      envelope = await this.cipher.decryptRoomJson<H2CWireEnvelope>(
        event.content,
        roomAad(this.cipher.roomTag, senderPubkey)
      );
    } else {
      return;
    }

    if (this.destroyed || !envelope || envelope.v !== 2 || envelope.dir !== 'h2c' || !envelope.msg) {
      return;
    }

    // Only HOST_AWAKE and ROOM_CLOSED are allowed over room-key broadcast (r2)
    if (!isPairwise && envelope.msg.type !== 'HOST_AWAKE' && envelope.msg.type !== 'ROOM_CLOSED') {
      logger.warn('NOSTR_CLIENT', 'Rejected sensitive host message not using pairwise E2EE', {
        type: envelope.msg.type,
      });
      return;
    }

    // TOFU pin Host pubkey on first authenticated pairwise host reply
    if (isPairwise && !this.hostPubkey) {
      this.hostPubkey = senderPubkey;
      this.hostPeerCipher = this.cipher.derivePeerCipher(this.secretKey!, senderPubkey);
      this.connectOptions.onHostPubkeyLearned?.(senderPubkey);
      logger.info('NOSTR_CLIENT', 'Pinned Host pubkey via TOFU', {
        hostPubkeyPrefix: senderPubkey.slice(0, 12),
      });
    }

    if (
      envelope.msg.type === 'JOIN_ACCEPTED' ||
      envelope.msg.type === 'JOIN_REJECTED' ||
      envelope.msg.type === 'STATE_SYNC'
    ) {
      this.receivedHostReply = true;
      this.clearJoinWatchdog();
    }

    logger.debug('NOSTR_CLIENT', `Client received ${envelope.msg.type}`);
    this.callbacks?.onMessage(envelope.msg);
  }

  send(msg: ClientToHostMessage): void {
    if (this.destroyed || !this.cipher || !this.secretKey || !this.clientPubkey || !this.pool) {
      logger.warn('NOSTR_CLIENT', 'Dropped Client send(): transport not initialized', {
        type: msg.type,
      });
      return;
    }

    if (msg.type === 'JOIN') {
      this.lastJoinMsg = msg;
      if (!this.receivedHostReply && this.joinTimeoutTimer === null) {
        this.armJoinWatchdog();
      }
    }

    const cipher = this.cipher;
    const secretKey = this.secretKey;
    const clientPubkey = this.clientPubkey;
    const pool = this.pool;
    const pinnedHost = this.hostPubkey;

    if (!pinnedHost && msg.type !== 'JOIN') {
      logger.warn('NOSTR_CLIENT', 'Dropped non-JOIN send(): host pubkey not pinned yet', {
        type: msg.type,
      });
      return;
    }

    this.lastSentAt = Date.now();
    const encryptStartAt = Date.now();

    const encryptPromise = pinnedHost
      ? this.getOrCreateHostCipher(pinnedHost).then((peerCipher) =>
          peerCipher.encryptJson(
            { v: 2, dir: 'c2h', msg } satisfies C2HWireEnvelope,
            peerAad(cipher.roomTag, clientPubkey, pinnedHost)
          )
        )
      : cipher.encryptRoomJson(
          { v: 2, dir: 'c2h', msg } satisfies C2HWireEnvelope,
          roomAad(cipher.roomTag, clientPubkey)
        );

    void encryptPromise
      .then((encryptedContent) => {
        if (this.destroyed || this.pool !== pool) return;
        const tags: string[][] = [['t', cipher.roomTag]];
        if (pinnedHost) {
          tags.push(['p', pinnedHost]);
        }
        const signed = finalizeEvent(
          {
            kind: NOSTR_EPHEMERAL_KIND,
            created_at: Math.floor(Date.now() / 1000),
            tags,
            content: encryptedContent,
          },
          secretKey
        );
        const encryptMs = Math.max(0, Date.now() - encryptStartAt);
        if (encryptMs >= 300) {
          logger.warn('NOSTR_CLIENT', `Slow client encrypt/sign (${encryptMs}ms)`, {
            type: msg.type,
            encryptMs,
          });
        }
        pool.publish(signed, {
          coalesceKey:
            msg.type === 'HEARTBEAT'
              ? 'heartbeat'
              : msg.type === 'RESYNC_REQ'
                ? 'resync'
                : undefined,
        });
      })
      .catch((err) => {
        logger.error('NOSTR_CLIENT', 'Failed encrypting/publishing client message', {
          type: msg.type,
          error: err,
        });
      });
  }

  private armJoinWatchdog(): void {
    this.clearJoinWatchdog();
    const retryDelays = this.testConfig.joinRetryDelaysMs ?? DEFAULT_JOIN_RETRY_DELAYS_MS;
    const timeoutMs = this.testConfig.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;

    for (const delay of retryDelays) {
      const timer = setTimeout(() => {
        if (!this.destroyed && !this.receivedHostReply && this.lastJoinMsg) {
          logger.debug('NOSTR_CLIENT', 'No Host reply yet — resending idempotent JOIN', {
            afterMs: delay,
          });
          this.send(this.lastJoinMsg);
        }
      }, delay);
      this.joinRetryTimers.push(timer);
    }

    this.joinTimeoutTimer = setTimeout(() => {
      this.joinTimeoutTimer = null;
      if (!this.destroyed && !this.receivedHostReply) {
        logger.error('NOSTR_CLIENT', 'No reply from Host before join timeout', {
          roomCode: this.roomCode,
          readyRelays: this.pool?.readyCount ?? 0,
        });
        this.callbacks?.onError('room_not_found');
        this.callbacks?.onStateChange('error');
      }
    }, timeoutMs);
  }

  private clearJoinWatchdog(): void {
    for (const t of this.joinRetryTimers) {
      clearTimeout(t);
    }
    this.joinRetryTimers = [];
    if (this.joinTimeoutTimer) {
      clearTimeout(this.joinTimeoutTimer);
      this.joinTimeoutTimer = null;
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    const intervalMs = this.testConfig.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimer = setInterval(() => {
      if (this.destroyed || !this.receivedHostReply || !this.hostPubkey || !this.lastJoinMsg) {
        return;
      }
      // Only send presence heartbeat if idle (avoids unnecessary Nostr event traffic)
      if (Date.now() - this.lastSentAt >= intervalMs - 5000) {
        this.send({
          type: 'HEARTBEAT',
          playerId: this.lastJoinMsg.playerId,
          ts: Date.now(),
        });
      }
    }, intervalMs);
  }

  reconnect(): void {
    if (this.destroyed) return;
    this.callbacks?.onStateChange('reconnecting');
    this.pool?.reconnectAll();
  }

  onAppResume(): void {
    if (this.destroyed) return;
    this.pool?.onAppResume();
  }

  destroy(): void {
    logger.info('NOSTR_CLIENT', 'Destroying NostrClientTransport');
    this.destroyed = true;
    this.clearJoinWatchdog();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.pool?.destroy();
    this.pool = null;
    this.hostPeerCipher = null;
  }
}
