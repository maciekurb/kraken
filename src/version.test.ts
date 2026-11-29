import { describe, expect, it } from 'vitest';
import {
  APP_BUILD_TIME,
  APP_COMMIT,
  APP_VERSION,
  APP_VERSION_LABEL,
  compareSemver,
  formatAppVersion,
  isNewerVersion,
  parseVersionManifest,
} from './version';

describe('App Version', () => {
  it('formats SemVer and short git hash consistently', () => {
    expect(formatAppVersion('1.0.0', 'dc03616')).toBe('v1.0.0 (dc03616)');
    expect(formatAppVersion('v2.3.4', 'abc1234')).toBe('v2.3.4 (abc1234)');
    expect(formatAppVersion('1.2.0', '')).toBe('v1.2.0');
    expect(formatAppVersion('1.2.0')).toBe('v1.2.0');
  });

  it('injects build-time package version, commit hash, and build time', () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(APP_COMMIT.length).toBeGreaterThan(0);
    expect(APP_BUILD_TIME.length).toBeGreaterThan(0);
    expect(APP_VERSION_LABEL).toBe(`v${APP_VERSION} (${APP_COMMIT})`);
  });

  it('compares SemVer strings accurately', () => {
    expect(compareSemver('1.3.0', '1.2.9')).toBeGreaterThan(0);
    expect(compareSemver('2.0.0', '1.9.9')).toBeGreaterThan(0);
    expect(compareSemver('v1.2.0', '1.2.0')).toBe(0);
    expect(compareSemver('1.2.0', '1.2.0-beta.1')).toBeGreaterThan(0);
    expect(compareSemver('1.1.0', '1.2.0')).toBeLessThan(0);
  });

  it('detects newer versions without flagging downgrades or stale builds', () => {
    const current = {
      version: '1.3.0',
      commit: 'aaa1111',
      buildTime: '2026-11-29T12:00:00.000Z',
    };

    expect(isNewerVersion(current, { version: '1.3.1', commit: 'bbb2222' })).toBe(true);
    expect(isNewerVersion(current, { version: '1.4.0' })).toBe(true);
    expect(isNewerVersion(current, { version: '1.2.9', commit: 'ccc3333' })).toBe(false);
    expect(isNewerVersion(current, { version: '1.3.0', commit: 'aaa1111' })).toBe(false);
    // Same SemVer with different commit & newer buildTime -> update available
    expect(
      isNewerVersion(current, {
        version: '1.3.0',
        commit: 'bbb2222',
        buildTime: '2026-11-29T13:00:00.000Z',
      })
    ).toBe(true);
    // Same SemVer with different commit & older buildTime -> stale cache, not newer
    expect(
      isNewerVersion(current, {
        version: '1.3.0',
        commit: '0000000',
        buildTime: '2026-11-29T11:00:00.000Z',
      })
    ).toBe(false);
    // Dev commits are ignored for same-version comparison
    expect(
      isNewerVersion({ version: '1.3.0', commit: 'dev' }, { version: '1.3.0', commit: 'abc1234' })
    ).toBe(false);
  });

  it('parses valid version manifests and rejects malformed payloads', () => {
    expect(
      parseVersionManifest({
        version: ' 1.4.0 ',
        commit: ' abc1234 ',
        buildTime: '2026-11-29T15:00:00.000Z',
      })
    ).toEqual({
      version: '1.4.0',
      commit: 'abc1234',
      buildTime: '2026-11-29T15:00:00.000Z',
    });
    expect(parseVersionManifest(null)).toBeNull();
    expect(parseVersionManifest({})).toBeNull();
    expect(parseVersionManifest({ version: '   ' })).toBeNull();
  });
});
