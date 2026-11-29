export const APP_VERSION: string =
  typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';

export const APP_COMMIT: string =
  typeof __APP_COMMIT__ !== 'undefined' ? __APP_COMMIT__ : 'dev';

export const APP_BUILD_TIME: string =
  typeof __APP_BUILD_TIME__ !== 'undefined' ? __APP_BUILD_TIME__ : '';

export interface VersionManifest {
  version: string;
  commit?: string;
  buildTime?: string;
}

export function formatAppVersion(version: string, commit?: string): string {
  const cleanVersion = version.trim().replace(/^v/i, '');
  const cleanCommit = commit?.trim();
  return cleanCommit ? `v${cleanVersion} (${cleanCommit})` : `v${cleanVersion}`;
}

export const APP_VERSION_LABEL = formatAppVersion(APP_VERSION, APP_COMMIT);

export const CURRENT_VERSION_MANIFEST: VersionManifest = {
  version: APP_VERSION,
  commit: APP_COMMIT,
  buildTime: APP_BUILD_TIME || undefined,
};

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '');
  const match = cleaned.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ?? '',
  };
}

/**
 * Compares two SemVer strings.
 * Returns > 0 if `a > b`, < 0 if `a < b`, or 0 if equal (or unparseable and identical).
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const ca = a.trim().replace(/^v/i, '');
    const cb = b.trim().replace(/^v/i, '');
    if (ca === cb) return 0;
    return ca > cb ? 1 : -1;
  }

  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  // Stable release > prerelease of the same X.Y.Z
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

function normalizeCommit(commit?: string): string {
  const clean = commit?.trim().toLowerCase() ?? '';
  if (!clean || clean === 'dev' || clean === 'unknown') return '';
  return clean;
}

function parseTimestampMs(raw?: string): number | null {
  if (!raw?.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Determines whether a fetched remote manifest represents a newer build than `current`.
 * Never flags older SemVer or older timestamps as an update (avoids stale CDN false positives).
 */
export function isNewerVersion(current: VersionManifest, remote: VersionManifest): boolean {
  const remoteVersion = remote.version?.trim();
  const currentVersion = current.version?.trim();
  if (!remoteVersion || !currentVersion) return false;

  const cmp = compareSemver(remoteVersion, currentVersion);
  if (cmp > 0) return true;
  if (cmp < 0) return false;

  const remoteCommit = normalizeCommit(remote.commit);
  const currentCommit = normalizeCommit(current.commit);
  if (!remoteCommit || !currentCommit || remoteCommit === currentCommit) {
    return false;
  }

  const remoteMs = parseTimestampMs(remote.buildTime);
  const currentMs = parseTimestampMs(current.buildTime);
  if (remoteMs !== null && currentMs !== null) {
    return remoteMs > currentMs;
  }

  return true;
}

export function parseVersionManifest(raw: unknown): VersionManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.version !== 'string' || !record.version.trim()) {
    return null;
  }
  return {
    version: record.version.trim(),
    commit: typeof record.commit === 'string' && record.commit.trim() ? record.commit.trim() : undefined,
    buildTime:
      typeof record.buildTime === 'string' && record.buildTime.trim()
        ? record.buildTime.trim()
        : undefined,
  };
}
