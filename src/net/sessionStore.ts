import { generateSecretKey } from 'nostr-tools/pure';
import { logger } from '../debug/logger';
import type { HostGameState } from '../engine/types';
import { generatePlayerId, normalizeRoomCode, type TransportMode } from './protocol';
import { bytesToHex, isValidHexSecretKey } from './roomCrypto';

export interface SavedSession {
  role: 'host' | 'client';
  roomCode: string;
  playerId: string;
  playerName: string;
  transportMode: TransportMode;
  secretKeyHex?: string;
  hostPubkey?: string;
}

export interface RoomIdentity {
  roomCode: string;
  playerId: string;
  secretKeyHex: string;
  createdAt: number;
}

const SESSION_KEY = 'ftk_session_v1';
const HOST_STATE_KEY = 'ftk_host_state_v1';
const NAME_KEY = 'ftk_last_name_v1';
const ROOM_IDENTITIES_KEY = 'ftk_room_identities_v2';
const IDENTITY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STORED_IDENTITIES = 10;

// In-memory fallback when browser storage is unavailable (e.g. iOS Safari Private Mode)
const memoryIdentities = new Map<string, RoomIdentity>();

function getStorage(mode: TransportMode): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return mode === 'local' ? window.sessionStorage : window.localStorage;
  } catch {
    return null;
  }
}

export function detectTransportMode(): TransportMode {
  if (typeof window === 'undefined') return 'nostr';
  const params = new URLSearchParams(window.location.search);
  const mode: TransportMode = params.get('transport') === 'local' ? 'local' : 'nostr';
  logger.debug('STORAGE', 'Detected transport mode', {
    mode,
    search: window.location.search,
  });
  return mode;
}

export function saveSession(session: SavedSession): void {
  try {
    getStorage(session.transportMode)?.setItem(SESSION_KEY, JSON.stringify(session));
    if (session.playerName && typeof window !== 'undefined') {
      window.localStorage.setItem(NAME_KEY, session.playerName);
    }
    logger.debug('STORAGE', 'Saved session', {
      role: session.role,
      roomCode: session.roomCode,
      playerId: session.playerId,
      transportMode: session.transportMode,
      hasHostPubkey: Boolean(session.hostPubkey),
    });
  } catch (err) {
    logger.warn('STORAGE', 'Failed to save session', err);
  }
}

export function loadSession(mode: TransportMode): SavedSession | null {
  try {
    const raw = getStorage(mode)?.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedSession> & { transportMode?: string };
    if (parsed && parsed.roomCode && parsed.playerId && (parsed.role === 'host' || parsed.role === 'client')) {
      // Gracefully migrate legacy 'peerjs' saved sessions to 'nostr'
      const normalizedMode: TransportMode =
        parsed.transportMode === 'local' ? 'local' : 'nostr';
      if (normalizedMode !== mode) return null;
      const migrated: SavedSession = {
        role: parsed.role,
        roomCode: normalizeRoomCode(parsed.roomCode),
        playerId: parsed.playerId,
        playerName: parsed.playerName ?? '',
        transportMode: normalizedMode,
        ...(isValidHexSecretKey(parsed.secretKeyHex) ? { secretKeyHex: parsed.secretKeyHex } : {}),
        ...(parsed.hostPubkey ? { hostPubkey: parsed.hostPubkey } : {}),
      };
      logger.debug('STORAGE', 'Loaded saved session', {
        role: migrated.role,
        roomCode: migrated.roomCode,
        playerId: migrated.playerId,
        mode,
      });
      return migrated;
    }
    return null;
  } catch (err) {
    logger.warn('STORAGE', 'Failed to load session', err);
    return null;
  }
}

export function clearSession(mode: TransportMode): void {
  try {
    const storage = getStorage(mode);
    storage?.removeItem(SESSION_KEY);
    storage?.removeItem(HOST_STATE_KEY);
    logger.debug('STORAGE', 'Cleared saved session & host state', { mode });
  } catch (err) {
    logger.warn('STORAGE', 'Failed to clear session', err);
  }
}

export function saveHostState(mode: TransportMode, state: HostGameState): void {
  try {
    getStorage(mode)?.setItem(HOST_STATE_KEY, JSON.stringify(state));
  } catch (err) {
    logger.warn('STORAGE', 'Failed to save host state', err);
  }
}

export function loadHostState(mode: TransportMode): HostGameState | null {
  try {
    const raw = getStorage(mode)?.getItem(HOST_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as HostGameState;
    logger.debug('STORAGE', 'Loaded saved host state', {
      roomCode: parsed?.roomCode,
      phase: parsed?.phase,
      playerCount: parsed?.players?.length,
    });
    return parsed;
  } catch (err) {
    logger.warn('STORAGE', 'Failed to load host state', err);
    return null;
  }
}

export function loadLastPlayerName(): string {
  try {
    if (typeof window === 'undefined') return '';
    return window.localStorage.getItem(NAME_KEY) ?? '';
  } catch (err) {
    logger.warn('STORAGE', 'Failed to load last player name', err);
    return '';
  }
}

function readIdentityMap(mode: TransportMode): Record<string, RoomIdentity> {
  const now = Date.now();
  const out: Record<string, RoomIdentity> = {};
  try {
    const raw = getStorage(mode)?.getItem(ROOM_IDENTITIES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, RoomIdentity>;
      for (const [code, entry] of Object.entries(parsed)) {
        if (
          entry &&
          typeof entry.playerId === 'string' &&
          isValidHexSecretKey(entry.secretKeyHex) &&
          typeof entry.createdAt === 'number' &&
          now - entry.createdAt < IDENTITY_TTL_MS
        ) {
          out[code] = entry;
        }
      }
    }
  } catch {
    // fallback to memory map
  }
  for (const [key, entry] of memoryIdentities.entries()) {
    if (key.startsWith(`${mode}:`) && now - entry.createdAt < IDENTITY_TTL_MS) {
      out[entry.roomCode] = entry;
    }
  }
  return out;
}

function writeIdentityMap(mode: TransportMode, map: Record<string, RoomIdentity>): void {
  const entries = Object.values(map)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_STORED_IDENTITIES);
  const trimmed: Record<string, RoomIdentity> = {};
  for (const entry of entries) {
    trimmed[entry.roomCode] = entry;
    memoryIdentities.set(`${mode}:${entry.roomCode}`, entry);
  }
  try {
    getStorage(mode)?.setItem(ROOM_IDENTITIES_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore storage quota errors; memoryIdentities retains the active entry
  }
}

/**
 * Returns a stable per-room identity (playerId + secp256k1 secret key) so retries,
 * reloads, or re-joining the same room code never spawn duplicate "ghost" players.
 */
export function getOrCreateRoomIdentity(
  mode: TransportMode,
  roomCode: string,
  preferredPlayerId?: string,
  preferredSecretKeyHex?: string
): RoomIdentity {
  const cleanCode = normalizeRoomCode(roomCode);
  const map = readIdentityMap(mode);
  const existing = map[cleanCode];

  if (existing && (!preferredPlayerId || existing.playerId === preferredPlayerId)) {
    const refreshed: RoomIdentity = {
      ...existing,
      secretKeyHex: isValidHexSecretKey(preferredSecretKeyHex)
        ? preferredSecretKeyHex
        : existing.secretKeyHex,
      createdAt: Date.now(),
    };
    map[cleanCode] = refreshed;
    writeIdentityMap(mode, map);
    return refreshed;
  }

  const created: RoomIdentity = {
    roomCode: cleanCode,
    playerId: preferredPlayerId || generatePlayerId(),
    secretKeyHex: isValidHexSecretKey(preferredSecretKeyHex)
      ? preferredSecretKeyHex
      : bytesToHex(generateSecretKey()),
    createdAt: Date.now(),
  };
  map[cleanCode] = created;
  writeIdentityMap(mode, map);
  return created;
}

export function clearRoomIdentity(mode: TransportMode, roomCode: string): void {
  const cleanCode = normalizeRoomCode(roomCode);
  if (!cleanCode) return;
  memoryIdentities.delete(`${mode}:${cleanCode}`);
  const map = readIdentityMap(mode);
  if (cleanCode in map) {
    delete map[cleanCode];
    writeIdentityMap(mode, map);
  }
}
