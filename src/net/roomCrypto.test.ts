import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { describe, expect, it } from 'vitest';
import { createRoomCipher } from './roomCrypto';

describe('Room & Pairwise E2EE Crypto (PBKDF2 + secp256k1 ECDH + AES-256-GCM)', () => {
  it('derives opaque PBKDF2 roomTag without exposing roomCode and encrypts/decrypts room handshake payloads', async () => {
    const hostCipher = await createRoomCipher('mp89', 5000);
    const clientCipher = await createRoomCipher(' MP-89 ', 5000);
    const wrongCipher = await createRoomCipher('ABCD', 5000);

    expect(hostCipher.roomTag).toBe(clientCipher.roomTag);
    expect(hostCipher.roomTag).toMatch(/^[0-9a-f]{32}$/);
    expect(hostCipher.roomTag).not.toBe(wrongCipher.roomTag);
    expect(hostCipher.roomTag.toUpperCase()).not.toContain('MP89');

    const payload = { v: 2, dir: 'c2h', msg: { type: 'JOIN', playerId: 'p1', name: 'Maciek' } };
    const aad = `${hostCipher.roomTag}:sender1:room`;
    const encrypted = await clientCipher.encryptRoomJson(payload, aad);
    expect(encrypted.startsWith('r2:')).toBe(true);
    expect(encrypted).not.toContain('Maciek');
    expect(encrypted).not.toContain('JOIN');

    expect(await hostCipher.decryptRoomJson(encrypted, aad)).toEqual(payload);
    expect(await wrongCipher.decryptRoomJson(encrypted, aad)).toBeNull();
    // Tampered AAD must fail authentication
    expect(await hostCipher.decryptRoomJson(encrypted, `${hostCipher.roomTag}:other:room`)).toBeNull();
  });

  it('enforces pairwise E2EE confidentiality so Player B in the same room cannot decrypt Player A secret roles', async () => {
    const roomCipher = await createRoomCipher('KR4N', 5000);

    const hostSk = generateSecretKey();
    const hostPk = getPublicKey(hostSk);
    const aliceSk = generateSecretKey();
    const alicePk = getPublicKey(aliceSk);
    const bobSk = generateSecretKey();
    const bobPk = getPublicKey(bobSk);

    const hostToAlice = await roomCipher.derivePeerCipher(hostSk, alicePk);
    const aliceFromHost = await roomCipher.derivePeerCipher(aliceSk, hostPk);
    const bobFromHost = await roomCipher.derivePeerCipher(bobSk, hostPk);

    const secretSync = {
      v: 2,
      dir: 'h2c',
      msg: { type: 'STATE_SYNC', stateVersion: 3, secretRole: 'cult_leader' },
    };
    const aad = `${roomCipher.roomTag}:${hostPk}:${alicePk}`;

    const ciphertext = await hostToAlice.encryptJson(secretSync, aad);
    expect(ciphertext.startsWith('e2:')).toBe(true);
    expect(ciphertext).not.toContain('cult_leader');

    // Alice decrypts successfully
    expect(await aliceFromHost.decryptJson(ciphertext, aad)).toEqual(secretSync);

    // Bob (even knowing roomCode, hostPk, and exact AAD!) CANNOT decrypt Alice's message
    expect(await bobFromHost.decryptJson(ciphertext, aad)).toBeNull();
    expect(
      await bobFromHost.decryptJson(ciphertext, `${roomCipher.roomTag}:${hostPk}:${bobPk}`)
    ).toBeNull();

    // Alice with wrong AAD also fails
    expect(
      await aliceFromHost.decryptJson(ciphertext, `${roomCipher.roomTag}:${bobPk}:${alicePk}`)
    ).toBeNull();
  });
});
