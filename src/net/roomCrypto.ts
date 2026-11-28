import { getConversationKey } from 'nostr-tools/nip44';
import { normalizeRoomCode } from './protocol';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const ROOM_PBKDF2_ITERATIONS = 50_000;
const TAG_SALT = textEncoder.encode('ftk-companion-v2-tag-salt');
const KEY_SALT = textEncoder.encode('ftk-companion-v2-key-salt');
const E2EE_INFO = textEncoder.encode('ftk-v2-e2ee');

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function isValidHexPubkey(pubkey: string | null | undefined): pubkey is string {
  return typeof pubkey === 'string' && /^[0-9a-f]{64}$/.test(pubkey);
}

export function isValidHexSecretKey(secretKey: string | null | undefined): secretKey is string {
  return typeof secretKey === 'string' && /^[0-9a-f]{64}$/.test(secretKey);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function encryptAesGcm(
  aesKey: CryptoKey,
  prefix: 'r2:' | 'e2:',
  payload: unknown,
  aad?: string
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plainBytes = textEncoder.encode(JSON.stringify(payload));
  const params: AesGcmParams = aad
    ? { name: 'AES-GCM', iv, additionalData: textEncoder.encode(aad) }
    : { name: 'AES-GCM', iv };
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(params, aesKey, plainBytes));
  const combined = new Uint8Array(iv.length + encrypted.length);
  combined.set(iv, 0);
  combined.set(encrypted, iv.length);
  return `${prefix}${bytesToBase64(combined)}`;
}

async function decryptAesGcm<T>(
  aesKey: CryptoKey,
  prefix: 'r2:' | 'e2:',
  raw: string,
  aad?: string
): Promise<T | null> {
  if (!raw.startsWith(prefix)) return null;
  try {
    const combined = base64ToBytes(raw.slice(prefix.length));
    if (combined.length <= 12) return null;
    const iv = combined.slice(0, 12);
    const cipherBytes = combined.slice(12);
    const params: AesGcmParams = aad
      ? { name: 'AES-GCM', iv, additionalData: textEncoder.encode(aad) }
      : { name: 'AES-GCM', iv };
    const decrypted = await crypto.subtle.decrypt(params, aesKey, cipherBytes);
    return JSON.parse(textDecoder.decode(decrypted)) as T;
  } catch {
    return null;
  }
}

export interface PeerCipher {
  encryptJson(payload: unknown, aad: string): Promise<string>;
  decryptJson<T>(ciphertext: string, aad: string): Promise<T | null>;
}

export interface RoomCipher {
  /** Opaque 32-char hex tag used for Nostr #t subscription & routing (never exposes raw roomCode). */
  readonly roomTag: string;
  /** Room-wide AES-256-GCM cipher used only for initial manual JOIN handshake and non-secret broadcasts. */
  encryptRoomJson(payload: unknown, aad?: string): Promise<string>;
  decryptRoomJson<T>(ciphertext: string, aad?: string): Promise<T | null>;
  /** Derives a pairwise E2EE AES-256-GCM cipher using secp256k1 ECDH + HKDF-SHA256 bound to roomTag. */
  derivePeerCipher(mySecretKey: Uint8Array, peerPubkeyHex: string): Promise<PeerCipher>;
}

/**
 * Derives an opaque Nostr routing tag and AES-256-GCM room cipher using PBKDF2-SHA256
 * (50,000 iterations), plus pairwise secp256k1 ECDH + HKDF-SHA256 E2EE ciphers for
 * confidential Host <-> Player messages (secret roles, actions, cabin searches).
 */
export async function createRoomCipher(
  roomCode: string,
  iterations: number = ROOM_PBKDF2_ITERATIONS
): Promise<RoomCipher> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('secure_context_required');
  }

  const normalized = normalizeRoomCode(roomCode);
  if (!normalized) {
    throw new Error('invalid_room_code');
  }

  const baseKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(normalized),
    'PBKDF2',
    false,
    ['deriveBits', 'deriveKey']
  );

  const [tagBits, roomAesKey] = await Promise.all([
    crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: TAG_SALT,
        iterations,
        hash: 'SHA-256',
      },
      baseKey,
      128
    ),
    crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: KEY_SALT,
        iterations,
        hash: 'SHA-256',
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    ),
  ]);

  const roomTag = bytesToHex(new Uint8Array(tagBits));
  const roomTagSalt = textEncoder.encode(roomTag);

  return {
    roomTag,
    encryptRoomJson(payload: unknown, aad?: string): Promise<string> {
      return encryptAesGcm(roomAesKey, 'r2:', payload, aad);
    },
    decryptRoomJson<T>(raw: string, aad?: string): Promise<T | null> {
      return decryptAesGcm<T>(roomAesKey, 'r2:', raw, aad);
    },
    async derivePeerCipher(mySecretKey: Uint8Array, peerPubkeyHex: string): Promise<PeerCipher> {
      if (!isValidHexPubkey(peerPubkeyHex)) {
        throw new Error('invalid_peer_pubkey');
      }
      // Standard NIP-44 secp256k1 ECDH + HKDF-extract shared conversation key (32 bytes)
      const sharedSecret = getConversationKey(mySecretKey, peerPubkeyHex);
      const hkdfKey = await crypto.subtle.importKey(
        'raw',
        toArrayBuffer(sharedSecret),
        'HKDF',
        false,
        ['deriveKey']
      );
      const peerAesKey = await crypto.subtle.deriveKey(
        {
          name: 'HKDF',
          hash: 'SHA-256',
          salt: roomTagSalt,
          info: E2EE_INFO,
        },
        hkdfKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );

      return {
        encryptJson(payload: unknown, aad: string): Promise<string> {
          return encryptAesGcm(peerAesKey, 'e2:', payload, aad);
        },
        decryptJson<T>(raw: string, aad: string): Promise<T | null> {
          return decryptAesGcm<T>(peerAesKey, 'e2:', raw, aad);
        },
      };
    },
  };
}
