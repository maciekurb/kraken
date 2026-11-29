import { verifyEvent, type VerifiedEvent } from 'nostr-tools/pure';
import { logger } from '../debug/logger';

/**
 * Custom NIP-01 ephemeral event kind (range 20000-29999).
 * Relays fan out ephemeral events to active subscribers without persisting them to disk.
 * Avoids standard reserved kinds (22242 NIP-42 AUTH, 24133 NIP-46 Nostr Connect).
 */
export const NOSTR_EPHEMERAL_KIND = 29777;

/**
 * Curated pool of independent, open-write public Nostr relays operating on standard WSS :443.
 * Pool maintains up to TARGET_ACTIVE_RELAYS concurrent healthy connections and automatically
 * promotes backup relays if any relay blocks our kind or goes offline.
 */
export const DEFAULT_NOSTR_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://relay.nostr.bg',
  'wss://relay.snort.social',
  'wss://nostr.mom',
  'wss://relay.nostr.net',
] as const;

export const WS_OPEN = 1;
const MAX_SEEN_EVENT_IDS = 512;
const EVENT_TIME_SKEW_TOLERANCE_SEC = 180;
const BLOCKED_COOLDOWN_MS = 5 * 60 * 1000;
const RATE_LIMIT_BACKOFF_MS = 3000;
const DEFAULT_TTL_MS = 20_000;
const MAX_PUBLISH_RETRIES = 3;

export interface NostrFilter {
  kinds?: number[];
  '#t'?: string[];
  '#p'?: string[];
  '#d'?: string[];
  since?: number;
  limit?: number;
}

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface PublishOptions {
  coalesceKey?: string;
  ttlMs?: number;
}

export interface NostrRelayPoolOptions {
  relayUrls?: readonly string[];
  targetActiveCount?: number;
  connectTimeoutMs?: number;
  probeTimeoutMs?: number;
  keepAliveIntervalMs?: number;
  staggerMs?: number;
  ackTimeoutMs?: number;
  webSocketFactory?: WebSocketFactory;
  onReady?: () => void;
  onResumeReady?: () => void;
  onEvent: (event: VerifiedEvent, relayUrl: string) => void;
  onStatusChange?: (status: RelayPoolStatus) => void;
  onAllFailed?: (reason: string) => void;
}

export interface RelayPoolStatus {
  readyCount: number;
  activeCount: number;
  totalCandidates: number;
  verifying: boolean;
  summary: string;
}

type SlotState = 'idle' | 'connecting' | 'ready' | 'verifying' | 'cooldown' | 'blocked';

interface RelaySlot {
  url: string;
  state: SlotState;
  ws: WebSocketLike | null;
  subId: string;
  probeSubId: string | null;
  connectTimer: ReturnType<typeof setTimeout> | null;
  eoseFallbackTimer: ReturnType<typeof setTimeout> | null;
  probeTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  consecutiveFailures: number;
  cooldownUntil: number;
  rateLimitedUntil: number;
  connectStartedAt: number;
  probeStartedAt: number;
}

interface QueuedEvent {
  event: VerifiedEvent;
  coalesceKey?: string;
  enqueuedAt: number;
  expiresAt: number;
  attempts: number;
}

interface InFlightEvent {
  item: QueuedEvent;
  sentAt: number;
  ackTimer: ReturnType<typeof setTimeout>;
}

function defaultWebSocketFactory(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike;
}

/**
 * Resolves relay URLs from optional `?relays=wss://a,wss://b` emergency override
 * or falls back to DEFAULT_NOSTR_RELAYS.
 */
export function resolveRelayUrls(): string[] {
  if (typeof window !== 'undefined') {
    try {
      const params = new URLSearchParams(window.location.search);
      const custom = params.get('relays');
      if (custom) {
        const parsed = custom
          .split(',')
          .map((u) => u.trim())
          .filter((u) => u.startsWith('wss://'));
        if (parsed.length > 0) {
          return [...new Set(parsed)];
        }
      }
    } catch {
      // ignore invalid search params
    }
  }
  return [...DEFAULT_NOSTR_RELAYS];
}

function isPermanentRejection(reason: string): boolean {
  const lower = reason.toLowerCase();
  return (
    lower.includes('blocked') ||
    lower.includes('restricted') ||
    lower.includes('auth-required') ||
    lower.includes('pow') ||
    lower.includes('not allowed') ||
    lower.includes('unsupported') ||
    lower.includes('invalid: kind') ||
    lower.includes('paid') ||
    lower.includes('whitelist') ||
    lower.includes('web of trust') ||
    lower.includes('policy violated') ||
    lower.includes('permission denied') ||
    lower.includes('unauthorized')
  );
}

function isRateLimitRejection(reason: string): boolean {
  const lower = reason.toLowerCase();
  return (
    lower.includes('rate-limit') ||
    lower.includes('rate limit') ||
    lower.includes('too fast') ||
    lower.includes('slow down') ||
    lower.includes('throttl')
  );
}

/**
 * Multi-Relay Nostr WebSocket Pool designed for unreliable mobile networks & iOS Safari:
 * - Parallel fan-out across 4-5 public WSS :443 relays with automatic backup rotation.
 * - O(1) event.id deduplication & Schnorr BIP-340 signature verification.
 * - Outbound queue with coalescing, rate-limit staggering, and OK-ACK retry tracking.
 * - iOS Safari visibility resume verification via zero-cost REQ(limit:0) -> EOSE probes.
 */
export class NostrRelayPool {
  private slots: RelaySlot[];
  private filters: NostrFilter[] = [];
  private options: NostrRelayPoolOptions;
  private targetActiveCount: number;
  private connectTimeoutMs: number;
  private probeTimeoutMs: number;
  private keepAliveIntervalMs: number;
  private staggerMs: number;
  private ackTimeoutMs: number;
  private wsFactory: WebSocketFactory;

  private seenIds = new Set<string>();
  private seenOrder: string[] = [];
  private outboundQueue: QueuedEvent[] = [];
  private inFlight = new Map<string, InFlightEvent>();
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private lastDrainSentAt = 0;

  private readyNotified = false;
  private verifying = false;
  private resumePendingCallback = false;
  private destroyed = false;
  private subCounter = 1;
  private allFailedReported = false;

  constructor(options: NostrRelayPoolOptions) {
    this.options = options;
    const urls =
      options.relayUrls && options.relayUrls.length > 0
        ? [...options.relayUrls]
        : resolveRelayUrls();
    this.targetActiveCount = Math.min(options.targetActiveCount ?? 5, urls.length);
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5500;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 1500;
    this.keepAliveIntervalMs = options.keepAliveIntervalMs ?? 25_000;
    this.staggerMs = options.staggerMs ?? 40;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 2800;
    this.wsFactory = options.webSocketFactory ?? defaultWebSocketFactory;

    this.slots = urls.map((url) => ({
      url,
      state: 'idle',
      ws: null,
      subId: '',
      probeSubId: null,
      connectTimer: null,
      eoseFallbackTimer: null,
      probeTimer: null,
      reconnectTimer: null,
      consecutiveFailures: 0,
      cooldownUntil: 0,
      rateLimitedUntil: 0,
      connectStartedAt: 0,
      probeStartedAt: 0,
    }));
  }

  get readyCount(): number {
    return this.slots.filter((s) => s.state === 'ready' && s.ws?.readyState === WS_OPEN).length;
  }

  get isVerifying(): boolean {
    return this.verifying;
  }

  getStatus(): RelayPoolStatus {
    const readyCount = this.readyCount;
    const activeCount = this.slots.filter(
      (s) => s.state === 'ready' || s.state === 'connecting' || s.state === 'verifying'
    ).length;
    const summary = this.verifying
      ? `${readyCount}/${this.targetActiveCount} verifying`
      : `${readyCount}/${this.targetActiveCount} ready`;
    return {
      readyCount,
      activeCount,
      totalCandidates: this.slots.length,
      verifying: this.verifying,
      summary,
    };
  }

  connect(filters: NostrFilter[]): void {
    this.destroyed = false;
    this.filters = filters;
    this.readyNotified = false;
    this.allFailedReported = false;
    this.verifying = false;

    logger.info('NOSTR_POOL', 'Connecting Multi-Relay Nostr pool', {
      targetActive: this.targetActiveCount,
      candidates: this.slots.map((s) => s.url),
    });

    this.ensureTargetRelays();
    this.startKeepAlive();
    this.emitStatus();
  }

  updateFilters(filters: NostrFilter[]): void {
    this.filters = filters;
    if (this.destroyed) return;
    for (const slot of this.slots) {
      if ((slot.state === 'ready' || slot.state === 'connecting') && slot.ws?.readyState === WS_OPEN) {
        if (slot.subId) {
          this.safeSend(slot.ws, ['CLOSE', slot.subId]);
        }
        slot.subId = `ftk_${this.subCounter++}`;
        this.safeSend(slot.ws, ['REQ', slot.subId, ...this.filters]);
      }
    }
  }

  /**
   * Queues an event for fan-out publication across all ready relays.
   * Buffers safely while sockets are connecting or being verified after iOS Safari wake-up.
   */
  publish(event: VerifiedEvent, options: PublishOptions = {}): void {
    if (this.destroyed) return;
    const now = Date.now();
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    const item: QueuedEvent = {
      event,
      coalesceKey: options.coalesceKey,
      enqueuedAt: now,
      expiresAt: now + ttlMs,
      attempts: 0,
    };

    if (options.coalesceKey) {
      const existingIdx = this.outboundQueue.findIndex(
        (q) => q.coalesceKey === options.coalesceKey
      );
      if (existingIdx >= 0) {
        this.outboundQueue[existingIdx] = item;
      } else {
        this.outboundQueue.push(item);
      }
    } else {
      this.outboundQueue.push(item);
    }

    this.scheduleDrain();
  }

  cancelCoalesced(coalesceKey: string): void {
    this.outboundQueue = this.outboundQueue.filter((q) => q.coalesceKey !== coalesceKey);
  }

  /**
   * Called on visibilitychange (hidden -> visible), pageshow (persisted), or online events.
   * Pauses direct writes (buffers into OutboundQueue) and runs a fast 1.5s EOSE probe
   * against every open socket so half-open iOS Safari sockets (code 1006) are replaced immediately.
   */
  onAppResume(): void {
    if (this.destroyed) return;
    logger.info('NOSTR_POOL', 'App resumed — entering VERIFYING mode & probing relays', {
      readyBefore: this.readyCount,
      queuedBefore: this.outboundQueue.length,
    });

    this.verifying = true;
    this.resumePendingCallback = true;

    let probedAny = false;
    for (const slot of this.slots) {
      if (slot.ws && slot.ws.readyState === WS_OPEN && (slot.state === 'ready' || slot.state === 'verifying')) {
        probedAny = true;
        slot.state = 'verifying';
        this.startProbe(slot);
      } else if (slot.state === 'cooldown' || slot.state === 'connecting') {
        // Accelerate reconnect immediately upon app wake
        if (slot.reconnectTimer) {
          clearTimeout(slot.reconnectTimer);
          slot.reconnectTimer = null;
        }
        if (slot.state === 'cooldown') {
          slot.cooldownUntil = 0;
          slot.state = 'idle';
        }
      }
    }

    if (!probedAny) {
      this.ensureTargetRelays();
    }
    this.emitStatus();
  }

  reconnectAll(): void {
    if (this.destroyed) return;
    logger.info('NOSTR_POOL', 'Force reconnecting all Nostr relays');
    this.verifying = true;
    this.resumePendingCallback = true;
    for (const slot of this.slots) {
      this.closeSlotSocket(slot, 'manual_reconnect');
      if (slot.state !== 'blocked') {
        slot.state = 'idle';
        slot.cooldownUntil = 0;
        slot.consecutiveFailures = 0;
      }
    }
    this.ensureTargetRelays();
    this.emitStatus();
  }

  destroy(): void {
    if (this.destroyed) return;
    logger.info('NOSTR_POOL', 'Destroying NostrRelayPool', {
      readyCount: this.readyCount,
      queuedDropped: this.outboundQueue.length,
    });
    this.destroyed = true;
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    for (const entry of this.inFlight.values()) {
      clearTimeout(entry.ackTimer);
    }
    this.inFlight.clear();
    this.outboundQueue = [];

    for (const slot of this.slots) {
      if (slot.reconnectTimer) {
        clearTimeout(slot.reconnectTimer);
        slot.reconnectTimer = null;
      }
      this.closeSlotSocket(slot, 'pool_destroy');
      slot.state = 'idle';
    }
  }

  private ensureTargetRelays(): void {
    if (this.destroyed) return;
    const now = Date.now();

    // Release expired cooldowns/blocks
    for (const slot of this.slots) {
      if ((slot.state === 'cooldown' || slot.state === 'blocked') && now >= slot.cooldownUntil) {
        slot.state = 'idle';
      }
    }

    const activeCount = this.slots.filter(
      (s) => s.state === 'ready' || s.state === 'connecting' || s.state === 'verifying'
    ).length;
    const needed = Math.max(0, this.targetActiveCount - activeCount);
    if (needed === 0) return;

    const candidates = this.slots
      .filter((s) => s.state === 'idle')
      .sort((a, b) => a.consecutiveFailures - b.consecutiveFailures);

    for (let i = 0; i < Math.min(needed, candidates.length); i++) {
      this.openSlot(candidates[i]);
    }

    // If zero relays are active and zero idle candidates remain, check if all failed before initial ready
    const activeNow = this.slots.filter(
      (s) => s.state === 'ready' || s.state === 'connecting' || s.state === 'verifying'
    ).length;
    if (activeNow === 0 && !this.readyNotified && !this.allFailedReported) {
      this.allFailedReported = true;
      logger.error('NOSTR_POOL', 'All Nostr relay candidates unavailable');
      this.options.onAllFailed?.('nostr_all_relays_failed');
    }
  }

  private openSlot(slot: RelaySlot): void {
    if (this.destroyed) return;
    this.closeSlotSocket(slot, 'reopen');
    slot.state = 'connecting';
    slot.subId = `ftk_${this.subCounter++}`;
    slot.connectStartedAt = Date.now();

    logger.debug('NOSTR_POOL', 'Opening Nostr relay WebSocket', { url: slot.url });

    let ws: WebSocketLike;
    try {
      ws = this.wsFactory(slot.url);
    } catch (err) {
      logger.warn('NOSTR_POOL', 'Failed constructing WebSocket', { url: slot.url, error: err });
      this.handleSlotFailure(slot, 'ws_construct_failed');
      return;
    }

    slot.ws = ws;
    slot.connectTimer = setTimeout(() => {
      slot.connectTimer = null;
      if (!this.destroyed && slot.ws === ws && slot.state === 'connecting') {
        logger.warn('NOSTR_POOL', 'Relay connect/EOSE timed out', { url: slot.url });
        this.closeSlotSocket(slot, 'connect_timeout');
        this.handleSlotFailure(slot, 'connect_timeout');
      }
    }, this.connectTimeoutMs);

    ws.onopen = () => {
      if (this.destroyed || slot.ws !== ws) return;
      logger.debug('NOSTR_POOL', 'Relay WebSocket open — sending REQ', {
        url: slot.url,
        subId: slot.subId,
      });
      this.safeSend(ws, ['REQ', slot.subId, ...this.filters]);

      // Fallback in case a relay accepts ephemeral REQ without emitting an EOSE frame
      slot.eoseFallbackTimer = setTimeout(() => {
        slot.eoseFallbackTimer = null;
        if (!this.destroyed && slot.ws === ws && slot.state === 'connecting' && ws.readyState === WS_OPEN) {
          this.markSlotReady(slot, 'eose_fallback');
        }
      }, 1400);
    };

    ws.onmessage = (ev) => {
      if (this.destroyed || slot.ws !== ws) return;
      if (typeof ev.data !== 'string') return;
      this.handleRawMessage(slot, ev.data);
    };

    ws.onerror = () => {
      if (this.destroyed || slot.ws !== ws) return;
      logger.warn('NOSTR_POOL', 'Relay WebSocket error', { url: slot.url, state: slot.state });
      if (slot.state === 'connecting') {
        this.closeSlotSocket(slot, 'ws_error');
        this.handleSlotFailure(slot, 'ws_error');
      }
    };

    ws.onclose = (ev) => {
      if (slot.ws !== ws) return;
      const prevState = slot.state;
      this.clearSlotTimers(slot);
      slot.ws = null;
      slot.probeSubId = null;

      if (this.destroyed) return;
      logger.warn('NOSTR_POOL', 'Relay WebSocket closed', {
        url: slot.url,
        code: ev.code,
        reason: ev.reason,
        prevState,
      });

      if (prevState === 'blocked') {
        this.ensureTargetRelays();
        this.emitStatus();
        return;
      }

      if (this.verifying || prevState === 'verifying') {
        // Immediate replacement after iOS wake-up code 1006 (no 4s wait!)
        slot.state = 'idle';
        this.scheduleSlotReconnect(slot, Math.floor(Math.random() * 120));
      } else {
        this.handleSlotFailure(slot, `ws_close_${ev.code ?? 'unknown'}`);
      }
      this.emitStatus();
    };
  }

  private handleRawMessage(slot: RelaySlot, raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed) || parsed.length < 2 || typeof parsed[0] !== 'string') {
      return;
    }

    const msgType = parsed[0];

    if (msgType === 'EOSE') {
      const subId = parsed[1];
      if (typeof subId !== 'string') return;
      if (subId === slot.probeSubId) {
        this.handleProbeSuccess(slot, subId);
      } else if (subId === slot.subId && slot.state === 'connecting') {
        this.markSlotReady(slot, 'eose');
      }
      return;
    }

    if (msgType === 'EVENT' && parsed.length >= 3) {
      const event = parsed[2] as VerifiedEvent;
      this.handleIncomingEvent(slot, event);
      return;
    }

    if (msgType === 'OK' && parsed.length >= 3) {
      const eventId = parsed[1];
      const accepted = Boolean(parsed[2]);
      const reason = typeof parsed[3] === 'string' ? parsed[3] : '';
      if (typeof eventId === 'string') {
        this.handleOkMessage(slot, eventId, accepted, reason);
      }
      return;
    }

    if (msgType === 'CLOSED' && parsed.length >= 3) {
      const subId = parsed[1];
      const reason = typeof parsed[2] === 'string' ? parsed[2] : '';
      logger.warn('NOSTR_POOL', 'Relay CLOSED subscription', {
        url: slot.url,
        subId,
        reason,
      });
      if (subId === slot.subId && isPermanentRejection(reason)) {
        this.blockSlotAndRotate(slot, `closed:${reason}`);
      }
      return;
    }

    if (msgType === 'NOTICE') {
      logger.warn('NOSTR_POOL', 'Relay NOTICE', {
        url: slot.url,
        notice: typeof parsed[1] === 'string' ? parsed[1] : String(parsed[1]),
      });
    }
  }

  private handleIncomingEvent(slot: RelaySlot, event: VerifiedEvent): void {
    if (
      !event ||
      typeof event !== 'object' ||
      typeof event.id !== 'string' ||
      typeof event.pubkey !== 'string' ||
      typeof event.sig !== 'string' ||
      typeof event.content !== 'string' ||
      event.kind !== NOSTR_EPHEMERAL_KIND
    ) {
      return;
    }

    // Fast O(1) deduplication across all relays before signature verification
    if (this.seenIds.has(event.id)) {
      return;
    }

    // Reject stale / far-future events (with generous clock skew tolerance for phones)
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      typeof event.created_at !== 'number' ||
      Math.abs(nowSec - event.created_at) > EVENT_TIME_SKEW_TOLERANCE_SEC
    ) {
      logger.debug('NOSTR_POOL', 'Dropped event outside timestamp skew window', {
        url: slot.url,
        id: event.id.slice(0, 12),
        skewSec: typeof event.created_at === 'number' ? nowSec - event.created_at : 'nan',
      });
      return;
    }

    // Cryptographically verify NIP-01 ID + BIP-340 Schnorr signature
    let valid = false;
    try {
      valid = verifyEvent(event);
    } catch {
      valid = false;
    }
    if (!valid) {
      logger.warn('NOSTR_POOL', 'Rejected event with invalid Schnorr signature', {
        url: slot.url,
        id: event.id.slice(0, 12),
      });
      return;
    }

    this.rememberSeenId(event.id);
    this.options.onEvent(event, slot.url);
  }

  private handleOkMessage(
    slot: RelaySlot,
    eventId: string,
    accepted: boolean,
    reason: string
  ): void {
    if (accepted) {
      const tracked = this.inFlight.get(eventId);
      if (tracked) {
        clearTimeout(tracked.ackTimer);
        this.inFlight.delete(eventId);
        const now = Date.now();
        const ackMs = Math.max(0, now - tracked.sentAt);
        const queueWaitMs = Math.max(0, tracked.sentAt - tracked.item.enqueuedAt);
        const totalMs = Math.max(0, now - tracked.item.enqueuedAt);
        const logFn = ackMs >= 1500 || totalMs >= 2000 ? logger.warn : logger.debug;
        logFn('NOSTR_POOL', `Relay OK-ACK received (${ackMs}ms)`, {
          url: slot.url,
          eventId: eventId.slice(0, 12),
          ackMs,
          queueWaitMs,
          totalMs,
          attempt: tracked.item.attempts,
        });
      }
      return;
    }

    logger.warn('NOSTR_POOL', 'Relay rejected EVENT via OK false', {
      url: slot.url,
      eventId: eventId.slice(0, 12),
      reason,
    });

    if (isPermanentRejection(reason)) {
      this.blockSlotAndRotate(slot, `ok_rejected:${reason}`);
    } else if (isRateLimitRejection(reason)) {
      slot.rateLimitedUntil = Date.now() + RATE_LIMIT_BACKOFF_MS;
    }
  }

  private blockSlotAndRotate(slot: RelaySlot, reason: string): void {
    logger.warn('NOSTR_POOL', 'Degrading relay & rotating backup candidate', {
      url: slot.url,
      reason,
    });
    slot.state = 'blocked';
    slot.cooldownUntil = Date.now() + BLOCKED_COOLDOWN_MS;
    this.closeSlotSocket(slot, 'relay_blocked');
    this.ensureTargetRelays();
    this.emitStatus();
  }

  private markSlotReady(slot: RelaySlot, trigger: 'eose' | 'eose_fallback'): void {
    this.clearSlotTimers(slot);
    slot.state = 'ready';
    slot.consecutiveFailures = 0;
    slot.cooldownUntil = 0;

    const responseTimeMs = slot.connectStartedAt ? Math.max(0, Date.now() - slot.connectStartedAt) : 0;
    logger.info('NOSTR_POOL', `Relay READY (${trigger}, ${responseTimeMs}ms)`, {
      url: slot.url,
      readyCount: this.readyCount,
      responseTimeMs,
    });

    if (this.verifying) {
      this.verifying = false;
    }

    if (!this.readyNotified) {
      this.readyNotified = true;
      this.allFailedReported = false;
      this.options.onReady?.();
    }

    if (this.resumePendingCallback) {
      this.resumePendingCallback = false;
      this.options.onResumeReady?.();
    }

    this.emitStatus();
    this.scheduleDrain();
  }

  private startProbe(slot: RelaySlot): void {
    if (!slot.ws || slot.ws.readyState !== WS_OPEN) return;
    if (slot.probeTimer) {
      clearTimeout(slot.probeTimer);
      slot.probeTimer = null;
    }
    const probeId = `probe_${this.subCounter++}`;
    slot.probeSubId = probeId;
    slot.probeStartedAt = Date.now();
    const ok = this.safeSend(slot.ws, [
      'REQ',
      probeId,
      { kinds: [NOSTR_EPHEMERAL_KIND], limit: 0 },
    ]);
    if (!ok) {
      this.closeSlotSocket(slot, 'probe_send_failed');
      slot.state = 'idle';
      this.scheduleSlotReconnect(slot, 50);
      return;
    }

    slot.probeTimer = setTimeout(() => {
      slot.probeTimer = null;
      if (!this.destroyed && slot.probeSubId === probeId) {
        logger.warn('NOSTR_POOL', 'Relay failed EOSE liveness probe (zombie socket) — replacing immediately', {
          url: slot.url,
        });
        slot.probeSubId = null;
        this.closeSlotSocket(slot, 'probe_timeout');
        slot.state = 'idle';
        this.scheduleSlotReconnect(slot, 50);
        this.ensureTargetRelays();
        this.emitStatus();
      }
    }, this.probeTimeoutMs);
  }

  private handleProbeSuccess(slot: RelaySlot, probeId: string): void {
    if (slot.probeTimer) {
      clearTimeout(slot.probeTimer);
      slot.probeTimer = null;
    }
    slot.probeSubId = null;
    if (slot.ws && slot.ws.readyState === WS_OPEN) {
      this.safeSend(slot.ws, ['CLOSE', probeId]);
    }

    const probeMs = slot.probeStartedAt ? Math.max(0, Date.now() - slot.probeStartedAt) : 0;
    const wasVerifyingSlot = slot.state === 'verifying';
    if (wasVerifyingSlot) {
      slot.state = 'ready';
      logger.info('NOSTR_POOL', `Relay passed wake-up EOSE probe (${probeMs}ms)`, {
        url: slot.url,
        responseTimeMs: probeMs,
      });
    } else {
      logger.debug('NOSTR_POOL', `Relay passed keep-alive EOSE probe (${probeMs}ms)`, {
        url: slot.url,
        responseTimeMs: probeMs,
      });
    }

    if (this.verifying) {
      this.verifying = false;
      logger.info('NOSTR_POOL', 'Pool verified healthy after resume — flushing queue', {
        readyCount: this.readyCount,
        queuedCount: this.outboundQueue.length,
      });
      if (this.resumePendingCallback) {
        this.resumePendingCallback = false;
        this.options.onResumeReady?.();
      }
      this.emitStatus();
      this.scheduleDrain();
    }
  }

  private startKeepAlive(): void {
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = setInterval(() => {
      if (this.destroyed || this.verifying) return;
      for (const slot of this.slots) {
        if (slot.state === 'ready' && slot.ws?.readyState === WS_OPEN && !slot.probeSubId) {
          this.startProbe(slot);
        }
      }
      this.ensureTargetRelays();
    }, this.keepAliveIntervalMs);
  }

  private handleSlotFailure(slot: RelaySlot, reason: string): void {
    if (this.destroyed) return;
    slot.consecutiveFailures += 1;
    const delay = Math.min(1200 * Math.pow(1.6, Math.min(slot.consecutiveFailures - 1, 5)), 15_000);
    slot.state = 'cooldown';
    slot.cooldownUntil = Date.now() + delay;

    logger.debug('NOSTR_POOL', 'Relay entered cooldown', {
      url: slot.url,
      reason,
      failures: slot.consecutiveFailures,
      retryInMs: Math.round(delay),
    });

    // Immediately try to promote a standby relay from the candidate pool
    this.ensureTargetRelays();
    this.scheduleSlotReconnect(slot, delay);
    this.emitStatus();
  }

  private scheduleSlotReconnect(slot: RelaySlot, delayMs: number): void {
    if (this.destroyed || slot.reconnectTimer) return;
    slot.reconnectTimer = setTimeout(() => {
      slot.reconnectTimer = null;
      if (this.destroyed) return;
      if (slot.state === 'cooldown' || slot.state === 'idle') {
        slot.state = 'idle';
        this.ensureTargetRelays();
      }
    }, delayMs);
  }

  private scheduleDrain(): void {
    if (this.destroyed || this.drainTimer) return;
    if (this.verifying || this.outboundQueue.length === 0) return;
    if (this.readyCount === 0) return;

    const elapsed = Date.now() - this.lastDrainSentAt;
    const delay = Math.max(0, this.staggerMs - elapsed);
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null;
      this.drainOne();
    }, delay);
  }

  private drainOne(): void {
    if (this.destroyed || this.verifying) return;
    const now = Date.now();

    // Prune expired events
    while (this.outboundQueue.length > 0 && this.outboundQueue[0].expiresAt <= now) {
      const expired = this.outboundQueue.shift()!;
      logger.warn('NOSTR_POOL', 'Dropped expired outbound event', {
        id: expired.event.id.slice(0, 12),
        coalesceKey: expired.coalesceKey,
      });
    }

    if (this.outboundQueue.length === 0) return;

    const readySlots = this.slots.filter(
      (s) => s.state === 'ready' && s.ws?.readyState === WS_OPEN && now >= s.rateLimitedUntil
    );
    if (readySlots.length === 0) {
      // If relays are momentarily rate-limited, retry shortly
      if (this.readyCount > 0) {
        this.drainTimer = setTimeout(() => {
          this.drainTimer = null;
          this.drainOne();
        }, 300);
      }
      return;
    }

    const item = this.outboundQueue.shift()!;
    item.attempts += 1;
    const frame = JSON.stringify(['EVENT', item.event]);

    let sentTo = 0;
    for (const slot of readySlots) {
      if (this.safeSendRaw(slot.ws, frame)) {
        sentTo += 1;
      }
    }

    if (sentTo === 0) {
      // Put back at front and wait for reconnect
      this.outboundQueue.unshift(item);
      return;
    }

    this.lastDrainSentAt = now;
    this.trackInFlight(item, now);

    if (this.outboundQueue.length > 0) {
      this.scheduleDrain();
    }
  }

  private trackInFlight(item: QueuedEvent, sentAt: number): void {
    const id = item.event.id;
    const prev = this.inFlight.get(id);
    if (prev) clearTimeout(prev.ackTimer);

    const ackTimer = setTimeout(() => {
      this.inFlight.delete(id);
      if (this.destroyed) return;
      if (Date.now() < item.expiresAt && item.attempts < MAX_PUBLISH_RETRIES) {
        // Don't re-queue if a newer coalesced event has already superseded this one
        if (
          item.coalesceKey &&
          this.outboundQueue.some((q) => q.coalesceKey === item.coalesceKey)
        ) {
          return;
        }
        logger.warn('NOSTR_POOL', `No OK-ACK received after ${Date.now() - sentAt}ms — re-queuing event`, {
          id: id.slice(0, 12),
          attempt: item.attempts,
          waitMs: Date.now() - sentAt,
        });
        this.outboundQueue.push(item);
        this.scheduleDrain();
      }
    }, this.ackTimeoutMs);

    this.inFlight.set(id, { item, sentAt, ackTimer });
  }

  private rememberSeenId(id: string): void {
    this.seenIds.add(id);
    this.seenOrder.push(id);
    while (this.seenOrder.length > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenOrder.shift();
      if (oldest) this.seenIds.delete(oldest);
    }
  }

  private clearSlotTimers(slot: RelaySlot): void {
    if (slot.connectTimer) {
      clearTimeout(slot.connectTimer);
      slot.connectTimer = null;
    }
    if (slot.eoseFallbackTimer) {
      clearTimeout(slot.eoseFallbackTimer);
      slot.eoseFallbackTimer = null;
    }
    if (slot.probeTimer) {
      clearTimeout(slot.probeTimer);
      slot.probeTimer = null;
    }
  }

  private closeSlotSocket(slot: RelaySlot, reason: string): void {
    this.clearSlotTimers(slot);
    const ws = slot.ws;
    slot.ws = null;
    slot.probeSubId = null;
    if (!ws) return;
    try {
      if (ws.readyState === WS_OPEN && slot.subId) {
        this.safeSend(ws, ['CLOSE', slot.subId]);
      }
      ws.close(1000, reason);
    } catch {
      // ignore close errors
    }
  }

  private safeSend(ws: WebSocketLike | null, payload: unknown[]): boolean {
    return this.safeSendRaw(ws, JSON.stringify(payload));
  }

  private safeSendRaw(ws: WebSocketLike | null, serialized: string): boolean {
    if (!ws || ws.readyState !== WS_OPEN) return false;
    try {
      ws.send(serialized);
      return true;
    } catch {
      return false;
    }
  }

  private emitStatus(): void {
    this.options.onStatusChange?.(this.getStatus());
  }
}
