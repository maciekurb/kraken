import { describe, expect, it } from 'vitest';
import { APP_COMMIT, APP_VERSION, APP_VERSION_LABEL, formatAppVersion } from './version';

describe('App Version', () => {
  it('formats SemVer and short git hash consistently', () => {
    expect(formatAppVersion('1.0.0', 'dc03616')).toBe('v1.0.0 (dc03616)');
    expect(formatAppVersion('v2.3.4', 'abc1234')).toBe('v2.3.4 (abc1234)');
    expect(formatAppVersion('1.2.0', '')).toBe('v1.2.0');
    expect(formatAppVersion('1.2.0')).toBe('v1.2.0');
  });

  it('injects build-time package version and commit hash', () => {
    expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(APP_COMMIT.length).toBeGreaterThan(0);
    expect(APP_VERSION_LABEL).toBe(`v${APP_VERSION} (${APP_COMMIT})`);
  });
});
