import { finalizeEvent, generateSecretKey, type VerifiedEvent } from 'nostr-tools/pure';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLogs, getLogEntries } from '../debug/logger';
import {
  NOSTR_EPHEMERAL_KIND,
  NostrRelayPool,
  WS_OPEN,
  type WebSocketLike,
} from './nostrRelayPool';

class FakeWebSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  sent: unknown[][] = [];
  closed = false;

  constructor(public readonly url: string) {}

  open(): void {
    this.readyState = WS_OPEN;
    this.onopen?.({});
  }

  receive(frame: unknown[]): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as unknown[]);
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    this.onclose?.({ code, reason });
  }

  simulateAbruptDrop1006(): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: '' });
  }
}

function makeSignedEvent(content: string, roomTag = 'roomtag123'): VerifiedEvent {
  const sk = generateSecretKey();
  return finalizeEvent(
    {
      kind: NOSTR_EPHEMERAL_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['t', roomTag]],
      content,
    },
    sk
  );
}

describe('NostrRelayPool', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fans out events, deduplicates identical event.id across relays, and rejects invalid signatures', () => {
    const sockets: FakeWebSocket[] = [];
    const received: VerifiedEvent[] = [];

    const pool = new NostrRelayPool({
      relayUrls: ['wss://r1.test', 'wss://r2.test', 'wss://r3.test'],
      targetActiveCount: 3,
      staggerMs: 0,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onEvent: (ev) => received.push(ev),
    });

    pool.connect([{ kinds: [NOSTR_EPHEMERAL_KIND], '#t': ['roomtag123'] }]);
    expect(sockets).toHaveLength(3);

    // Open all 3 relays and confirm EOSE
    for (const ws of sockets) {
      ws.open();
      const reqSubId = ws.sent[0][1] as string;
      ws.receive(['EOSE', reqSubId]);
    }
    expect(pool.readyCount).toBe(3);

    // Same valid event arrives from all 3 relays -> delivered ONCE
    const validEv = makeSignedEvent('r2:payload');
    sockets[0].receive(['EVENT', sockets[0].sent[0][1], validEv]);
    sockets[1].receive(['EVENT', sockets[1].sent[0][1], validEv]);
    sockets[2].receive(['EVENT', sockets[2].sent[0][1], validEv]);
    expect(received).toHaveLength(1);
    expect(received[0].id).toBe(validEv.id);

    // Tampered event signature -> rejected
    const forgedEv: VerifiedEvent = { ...makeSignedEvent('r2:forged'), content: 'r2:tampered' };
    sockets[0].receive(['EVENT', sockets[0].sent[0][1], forgedEv]);
    expect(received).toHaveLength(1);

    pool.destroy();
  });

  it('blocks a relay rejecting our kind via OK false and promotes a standby backup relay', () => {
    const socketsByUrl = new Map<string, FakeWebSocket[]>();
    const pool = new NostrRelayPool({
      relayUrls: ['wss://r1.test', 'wss://r2.test', 'wss://backup.test'],
      targetActiveCount: 2,
      staggerMs: 0,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        const list = socketsByUrl.get(url) ?? [];
        list.push(ws);
        socketsByUrl.set(url, list);
        return ws;
      },
      onEvent: () => {},
    });

    pool.connect([{ kinds: [NOSTR_EPHEMERAL_KIND], '#t': ['roomtag123'] }]);
    expect(socketsByUrl.has('wss://r1.test')).toBe(true);
    expect(socketsByUrl.has('wss://r2.test')).toBe(true);
    expect(socketsByUrl.has('wss://backup.test')).toBe(false);

    const r1 = socketsByUrl.get('wss://r1.test')![0];
    const r2 = socketsByUrl.get('wss://r2.test')![0];
    r1.open();
    r1.receive(['EOSE', r1.sent[0][1]]);
    r2.open();
    r2.receive(['EOSE', r2.sent[0][1]]);

    const ev = makeSignedEvent('r2:hello');
    pool.publish(ev);
    vi.advanceTimersByTime(10);

    // r1 rejects ephemeral kind; r2 accepts
    r1.receive(['OK', ev.id, false, 'blocked: ephemeral kind not allowed']);
    r2.receive(['OK', ev.id, true, '']);

    // r1 should be closed and backup.test promoted immediately!
    expect(r1.closed).toBe(true);
    expect(socketsByUrl.has('wss://backup.test')).toBe(true);

    // r2 rejecting with Web of Trust policy violation must also be blocked & closed immediately
    const ev2 = makeSignedEvent('r2:second');
    pool.publish(ev2);
    vi.advanceTimersByTime(10);
    r2.receive(['OK', ev2.id, false, 'Policy violated and pubkey is not in our web of trust.']);
    expect(r2.closed).toBe(true);

    pool.destroy();
  });

  it('buffers replies in OutboundQueue during iOS Safari wake-up verification instead of writing to dying 1006 sockets', () => {
    const sockets: FakeWebSocket[] = [];
    const received: VerifiedEvent[] = [];

    const pool = new NostrRelayPool({
      relayUrls: ['wss://r1.test'],
      targetActiveCount: 1,
      staggerMs: 0,
      probeTimeoutMs: 1500,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onEvent: (ev) => {
        received.push(ev);
        // Simulate Host immediately sending JOIN_ACCEPTED in response to buffered JOIN!
        pool.publish(makeSignedEvent('e2:join_accepted'), { coalesceKey: 'reply' });
      },
    });

    pool.connect([{ kinds: [NOSTR_EPHEMERAL_KIND], '#t': ['roomtag123'] }]);
    const oldWs = sockets[0];
    oldWs.open();
    oldWs.receive(['EOSE', oldWs.sent[0][1]]);
    expect(pool.readyCount).toBe(1);

    // 1. Safari wakes up -> pool enters VERIFYING and sends REQ(limit:0) probe
    pool.onAppResume();
    expect(pool.isVerifying).toBe(true);
    const sentBeforeBufferedJoin = oldWs.sent.length;

    // 2. Dying socket delivers a buffered JOIN right before closing with code 1006
    oldWs.receive(['EVENT', oldWs.sent[0][1], makeSignedEvent('r2:join')]);
    vi.advanceTimersByTime(10);

    // Reply MUST NOT be written into the dying socket while verifying!
    expect(received).toHaveLength(1);
    const eventsWrittenToOldSocket = oldWs.sent
      .slice(sentBeforeBufferedJoin)
      .filter((f) => f[0] === 'EVENT');
    expect(eventsWrittenToOldSocket).toHaveLength(0);

    // 3. Old socket drops with 1006 -> fresh socket opens quickly (<150ms)
    oldWs.simulateAbruptDrop1006();
    vi.advanceTimersByTime(200);
    expect(sockets).toHaveLength(2);

    const freshWs = sockets[1];
    freshWs.open();
    freshWs.receive(['EOSE', freshWs.sent[0][1]]);
    vi.advanceTimersByTime(20);

    // 4. Queued reply flushes reliably onto the fresh healthy socket!
    const eventsWrittenToFreshSocket = freshWs.sent.filter((f) => f[0] === 'EVENT');
    expect(eventsWrittenToFreshSocket).toHaveLength(1);
    expect((eventsWrittenToFreshSocket[0][1] as VerifiedEvent).content).toBe('e2:join_accepted');

    pool.destroy();
  });

  it('coalesces rapid queued STATE_SYNC events by coalesceKey so only the latest state is sent', () => {
    const sockets: FakeWebSocket[] = [];
    const pool = new NostrRelayPool({
      relayUrls: ['wss://r1.test'],
      targetActiveCount: 1,
      staggerMs: 0,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onEvent: () => {},
    });

    pool.connect([{ kinds: [NOSTR_EPHEMERAL_KIND], '#t': ['roomtag123'] }]);
    // Queue 3 rapid updates before socket is ready
    pool.publish(makeSignedEvent('e2:v1'), { coalesceKey: 'sync:alice' });
    pool.publish(makeSignedEvent('e2:v2'), { coalesceKey: 'sync:alice' });
    pool.publish(makeSignedEvent('e2:v3'), { coalesceKey: 'sync:alice' });

    const ws = sockets[0];
    ws.open();
    ws.receive(['EOSE', ws.sent[0][1]]);
    vi.advanceTimersByTime(20);

    const published = ws.sent.filter((f) => f[0] === 'EVENT');
    expect(published).toHaveLength(1);
    expect((published[0][1] as VerifiedEvent).content).toBe('e2:v3');

    pool.destroy();
  });

  it('logs relay connect and OK-ACK response times accurately', () => {
    clearLogs();
    const sockets: FakeWebSocket[] = [];
    const pool = new NostrRelayPool({
      relayUrls: ['wss://r1.test'],
      targetActiveCount: 1,
      staggerMs: 0,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      onEvent: () => {},
    });

    pool.connect([{ kinds: [NOSTR_EPHEMERAL_KIND], '#t': ['roomtag123'] }]);
    vi.advanceTimersByTime(180);
    const ws = sockets[0];
    ws.open();
    vi.advanceTimersByTime(70);
    ws.receive(['EOSE', ws.sent[0][1]]);

    const ev = makeSignedEvent('e2:action');
    pool.publish(ev);
    vi.advanceTimersByTime(0);
    vi.advanceTimersByTime(240);
    ws.receive(['OK', ev.id, true, '']);

    const entries = getLogEntries();
    const readyLog = entries.find((e) => e.scope === 'NOSTR_POOL' && e.message.includes('Relay READY'));
    expect(readyLog?.message).toContain('250ms');
    expect((readyLog?.data as { responseTimeMs?: number })?.responseTimeMs).toBe(250);

    const okLog = entries.find((e) => e.scope === 'NOSTR_POOL' && e.message.includes('Relay OK-ACK received'));
    expect(okLog?.message).toContain('240ms');
    expect((okLog?.data as { ackMs?: number })?.ackMs).toBe(240);

    pool.destroy();
  });
});
