import { finalizeEvent, generateSecretKey, getPublicKey, type VerifiedEvent } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createLobbyState, projectPlayerView } from '../engine/gameEngine';
import {
  NOSTR_EPHEMERAL_KIND,
  WS_OPEN,
  type NostrFilter,
  type WebSocketLike,
} from './nostrRelayPool';
import { NostrClientTransport, NostrHostTransport } from './nostrTransport';
import type { ClientToHostMessage, HostToClientMessage } from './protocol';
import { createRoomCipher } from './roomCrypto';
import { clearRoomIdentity, getOrCreateRoomIdentity } from './sessionStore';

function matchesFilter(ev: VerifiedEvent, f: NostrFilter): boolean {
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f['#t']) {
    const tValues = ev.tags.filter((t) => t[0] === 't').map((t) => t[1]);
    if (!f['#t'].some((v) => tValues.includes(v))) return false;
  }
  if (f['#p']) {
    const pValues = ev.tags.filter((t) => t[0] === 'p').map((t) => t[1]);
    if (!f['#p'].some((v) => pValues.includes(v))) return false;
  }
  if (f['#d']) {
    const dValues = ev.tags.filter((t) => t[0] === 'd').map((t) => t[1]);
    if (!f['#d'].some((v) => dValues.includes(v))) return false;
  }
  return true;
}

class InMemoryRelayHub {
  private clients = new Set<HubSocket>();
  public seenEvents: VerifiedEvent[] = [];

  createFactory() {
    return (url: string): WebSocketLike => {
      const sock = new HubSocket(url, this);
      this.clients.add(sock);
      setTimeout(() => sock.open(), 2);
      return sock;
    };
  }

  remove(sock: HubSocket): void {
    this.clients.delete(sock);
  }

  broadcastEvent(ev: VerifiedEvent): void {
    this.seenEvents.push(ev);
    for (const sock of this.clients) {
      if (sock.readyState !== WS_OPEN) continue;
      for (const [subId, filters] of sock.subs.entries()) {
        if (filters.some((f) => matchesFilter(ev, f))) {
          sock.receive(['EVENT', subId, ev]);
        }
      }
    }
  }
}

class HubSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  subs = new Map<string, NostrFilter[]>();

  constructor(
    public readonly url: string,
    private hub: InMemoryRelayHub
  ) {}

  open(): void {
    if (this.readyState !== 0) return;
    this.readyState = WS_OPEN;
    this.onopen?.({});
  }

  receive(frame: unknown[]): void {
    if (this.readyState !== WS_OPEN) return;
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  send(data: string): void {
    const frame = JSON.parse(data) as unknown[];
    const type = frame[0];
    if (type === 'REQ') {
      const subId = frame[1] as string;
      const filters = frame.slice(2) as NostrFilter[];
      this.subs.set(subId, filters);
      setTimeout(() => this.receive(['EOSE', subId]), 2);
    } else if (type === 'CLOSE') {
      this.subs.delete(frame[1] as string);
    } else if (type === 'EVENT') {
      const ev = frame[1] as VerifiedEvent;
      setTimeout(() => {
        this.receive(['OK', ev.id, true, '']);
        this.hub.broadcastEvent(ev);
      }, 2);
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.hub.remove(this);
    this.onclose?.({ code, reason });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('NostrHostTransport & NostrClientTransport E2EE Flow', () => {
  it('completes manual 4-char code JOIN -> E2EE JOIN_ACCEPTED -> E2EE ACTION -> KICKED and isolates Player B', async () => {
    const hub = new InMemoryRelayHub();
    const relayUrls = ['wss://relay-a.test', 'wss://relay-b.test'];
    const testCfg = {
      relayUrls,
      webSocketFactory: hub.createFactory(),
      pbkdf2Iterations: 2000,
      staggerMs: 5,
    };

    const host = new NostrHostTransport(testCfg);
    const alice = new NostrClientTransport(testCfg);
    const bob = new NostrClientTransport(testCfg);

    const hostReceived: Array<{ peerKey: string; msg: ClientToHostMessage }> = [];
    const aliceReceived: HostToClientMessage[] = [];
    const bobReceived: HostToClientMessage[] = [];
    let hostReadyPubkey = '';
    let aliceConnected = false;
    let bobConnected = false;
    let aliceLearnedHost = '';

    const lobbyState = createLobbyState('MP89', 'host-1', 'Kapitan');
    const aliceView = projectPlayerView(lobbyState, 'host-1');

    host.start('MP89', {
      onReady: (_code, pk) => {
        hostReadyPubkey = pk ?? '';
      },
      onMessage: (peerKey, msg) => {
        hostReceived.push({ peerKey, msg });
        if (msg.type === 'JOIN') {
          host.sendToPeer(peerKey, {
            type: 'JOIN_ACCEPTED',
            playerId: msg.playerId,
            stateVersion: 2,
            view: aliceView,
          });
        }
      },
      onPeerDisconnect: () => {},
      onError: () => {},
    });

    await waitFor(() => hostReadyPubkey.length === 64);

    // Alice joins using ONLY the 4-char code (manual TOFU)
    alice.connect(
      'MP89',
      {
        onStateChange: (s) => {
          if (s === 'connected') aliceConnected = true;
        },
        onMessage: (msg) => aliceReceived.push(msg),
        onError: () => {},
      },
      {
        onHostPubkeyLearned: (pk) => {
          aliceLearnedHost = pk;
        },
      }
    );

    // Bob joins using QR-pinned expectedHostPubkey
    bob.connect(
      'MP89',
      {
        onStateChange: (s) => {
          if (s === 'connected') bobConnected = true;
        },
        onMessage: (msg) => bobReceived.push(msg),
        onError: () => {},
      },
      { expectedHostPubkey: hostReadyPubkey }
    );

    await waitFor(() => aliceConnected && bobConnected);

    alice.send({ type: 'JOIN', playerId: 'alice-1', name: 'Alicja' });
    await waitFor(() => aliceReceived.some((m) => m.type === 'JOIN_ACCEPTED'));

    // Alice learned Host pubkey via TOFU; Bob did NOT receive Alice's JOIN_ACCEPTED
    expect(aliceLearnedHost).toBe(hostReadyPubkey);
    expect(bobReceived).toHaveLength(0);

    // Verify wire content never leaks plaintext names or room code
    for (const ev of hub.seenEvents) {
      expect(ev.content).not.toContain('Alicja');
      expect(ev.content).not.toContain('MP89');
      expect(ev.content).not.toContain('JOIN_ACCEPTED');
      expect(JSON.stringify(ev.tags)).not.toContain('MP89');
    }

    // Alice sends E2EE ACTION -> Host receives it
    alice.send({
      type: 'ACTION',
      playerId: 'alice-1',
      actionId: 'act-1',
      action: { type: 'ritual_acknowledge' },
    });
    await waitFor(() => hostReceived.some((r) => r.msg.type === 'ACTION'));
    const alicePeerKey = hostReceived.find((r) => r.msg.type === 'JOIN')!.peerKey;

    // Host sends STATE_SYNC with ackActionId even when view is identical to JOIN_ACCEPTED -> NOT suppressed
    host.sendToPeer(alicePeerKey, {
      type: 'STATE_SYNC',
      stateVersion: 2,
      view: aliceView,
      ackActionId: 'act-1',
    });
    await waitFor(() =>
      aliceReceived.some((m) => m.type === 'STATE_SYNC' && m.ackActionId === 'act-1')
    );

    // Host kicks Alice -> Alice receives KICKED and host forgets Alice
    host.sendToPeer(alicePeerKey, { type: 'KICKED', reason: 'removed_by_host' });
    host.forgetPeer(alicePeerKey);
    await waitFor(() => aliceReceived.some((m) => m.type === 'KICKED'));

    // Rogue client trying to spoof ROOM_CLOSED or HOST_AWAKE to Bob (who pinned hostPubkey) is ignored
    const rogueSk = generateSecretKey();
    const roomCipher = await createRoomCipher('MP89', 2000);
    const rogueContent = await roomCipher.encryptRoomJson(
      { v: 2, dir: 'h2c', msg: { type: 'ROOM_CLOSED' } },
      `${roomCipher.roomTag}:${getPublicKey(rogueSk)}:room`
    );
    const rogueEvent = finalizeEvent(
      {
        kind: NOSTR_EPHEMERAL_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [
          ['t', roomCipher.roomTag],
          ['d', 'broadcast'],
        ],
        content: rogueContent,
      },
      rogueSk
    );
    hub.broadcastEvent(rogueEvent);
    await new Promise((r) => setTimeout(r, 40));
    expect(bobReceived).toHaveLength(0);

    // Real Host broadcasts ROOM_CLOSED -> Bob receives it
    host.broadcastClose();
    await waitFor(() => bobReceived.some((m) => m.type === 'ROOM_CLOSED'));

    host.destroy();
    alice.destroy();
    bob.destroy();
  });

  it('persists stable per-room identity so retries reuse the exact same playerId and secretKeyHex', () => {
    clearRoomIdentity('nostr', 'XY77');
    const first = getOrCreateRoomIdentity('nostr', 'xy-77');
    const second = getOrCreateRoomIdentity('nostr', 'XY77');
    const otherRoom = getOrCreateRoomIdentity('nostr', 'ZZ99');

    expect(second.playerId).toBe(first.playerId);
    expect(second.secretKeyHex).toBe(first.secretKeyHex);
    expect(otherRoom.playerId).not.toBe(first.playerId);
    expect(otherRoom.secretKeyHex).not.toBe(first.secretKeyHex);

    clearRoomIdentity('nostr', 'XY77');
    clearRoomIdentity('nostr', 'ZZ99');
  });
});
