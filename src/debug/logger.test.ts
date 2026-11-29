import { describe, expect, it } from 'vitest';
import { APP_VERSION_LABEL } from '../version';
import {
  clearLogs,
  formatLogLine,
  formatLogsForExport,
  getLogEntries,
  logger,
  updateDiagnosticContext,
} from './logger';

describe('Diagnostic Logger', () => {
  it('records structured logs and formats export text with diagnostic header', () => {
    clearLogs();
    updateDiagnosticContext({
      role: 'client',
      roomCode: 'AB12',
      transportMode: 'nostr',
      relaysSummary: '4/5 ready',
      connectionState: 'connecting',
    });

    const entry = logger.info('NOSTR_CLIENT', 'Testing join attempt', {
      roomCode: 'AB12',
      attempt: 1,
    });

    const all = getLogEntries();
    expect(all.some((e) => e.id === entry.id)).toBe(true);
    expect(formatLogLine(entry)).toContain('[INFO ] [NOSTR_CLIENT] Testing join attempt');

    const dump = formatLogsForExport();
    expect(dump).toContain('FEED THE KRAKEN COMPANION — DIAGNOSTIC LOG');
    expect(dump).toContain(`Version:    ${APP_VERSION_LABEL}`);
    expect(dump).toContain(`"appVersion":"${APP_VERSION_LABEL}"`);
    expect(dump).toContain('"roomCode":"AB12"');
    expect(dump).toContain('"relaysSummary":"4/5 ready"');
    expect(dump).toContain('Testing join attempt');
  });

  it('redacts hidden faction fields and cryptographic secret keys from logged payloads', () => {
    clearLogs();
    const entry = logger.debug('ENGINE', 'State snapshot', {
      playerName: 'Alice',
      currentFaction: 'cult_leader',
      originalFaction: 'pirate',
      convertedTargetId: 'p4',
      gunAllocations: { p1: 3 },
      secretKeyHex: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      nested: {
        seenCurrentFaction: 'sailor',
        secretKey: 'super-secret',
        safeField: 42,
      },
    });

    const formatted = formatLogLine(entry);
    expect(formatted).toContain('"playerName":"Alice"');
    expect(formatted).toContain('"safeField":42');
    expect(formatted).not.toContain('cult_leader');
    expect(formatted).not.toContain('pirate');
    expect(formatted).not.toContain('sailor');
    expect(formatted).not.toContain('"p4"');
    expect(formatted).not.toContain('"p1":3');
    expect(formatted).not.toContain('deadbeef');
    expect(formatted).not.toContain('super-secret');
    expect(formatted).toContain('[REDACTED]');
  });

  it('safely serializes Error instances and circular objects', () => {
    clearLogs();
    const circular: Record<string, unknown> = { name: 'loop' };
    circular.self = circular;
    const err = new Error('Relay unavailable');
    const entry = logger.error('NOSTR_POOL', 'Connection failed', { err, circular });

    const formatted = formatLogLine(entry);
    expect(formatted).toContain('Relay unavailable');
    expect(formatted).toContain('[Circular]');
  });
});
