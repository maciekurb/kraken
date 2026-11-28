import { describe, expect, it } from 'vitest';
import { generateActionId, generatePlayerId, generateRoomCode, normalizeRoomCode } from './protocol';

describe('Nostr Protocol Helpers', () => {
  it('generates unambiguous 4-character room codes', () => {
    for (let i = 0; i < 30; i++) {
      const code = generateRoomCode(4);
      expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}$/);
    }
  });

  it('normalizes room codes by trimming, uppercasing, and stripping non-alphanumerics', () => {
    expect(normalizeRoomCode(' ab-4k ')).toBe('AB4K');
    expect(normalizeRoomCode('mp89')).toBe('MP89');
  });

  it('generates unique player and action IDs', () => {
    const p1 = generatePlayerId();
    const p2 = generatePlayerId();
    const a1 = generateActionId();
    const a2 = generateActionId();
    expect(p1).not.toBe(p2);
    expect(a1).not.toBe(a2);
  });
});
