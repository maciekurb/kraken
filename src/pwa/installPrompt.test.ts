import { describe, expect, it } from 'vitest';
import {
  clearInstallTipDismissed,
  detectInstallEnvironment,
  detectIsStandalone,
  INSTALL_TIP_DISMISSED_KEY,
  isInstallTipDismissed,
  markInstallTipDismissed,
  type StorageLike,
} from './installPrompt';

function createMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

describe('PWA install environment detection', () => {
  it('detects iPhone Safari with bottom-center arrow and ios default guide tab', () => {
    const info = detectInstallEnvironment({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      maxTouchPoints: 5,
      matchMedia: () => ({ matches: false }),
    });

    expect(info).toEqual({
      platform: 'ios-safari',
      isStandalone: false,
      arrowDirection: 'down-center',
      isIPad: false,
      defaultGuideTab: 'ios',
    });
  });

  it('detects iPadOS Safari (MacIntel + touch) with top-right arrow', () => {
    const info = detectInstallEnvironment({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      maxTouchPoints: 5,
      matchMedia: () => ({ matches: false }),
    });

    expect(info.platform).toBe('ios-safari');
    expect(info.isIPad).toBe(true);
    expect(info.arrowDirection).toBe('up-right');
    expect(info.defaultGuideTab).toBe('ios');
  });

  it('detects Chrome on iOS as ios-other with top-right arrow', () => {
    const info = detectInstallEnvironment({
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1',
      maxTouchPoints: 5,
      matchMedia: () => ({ matches: false }),
    });

    expect(info.platform).toBe('ios-other');
    expect(info.arrowDirection).toBe('up-right');
    expect(info.defaultGuideTab).toBe('ios');
  });

  it('detects Android Chrome with top-right arrow and android default guide tab', () => {
    const info = detectInstallEnvironment({
      userAgent:
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.58 Mobile Safari/537.36',
      maxTouchPoints: 5,
      matchMedia: () => ({ matches: false }),
    });

    expect(info.platform).toBe('android');
    expect(info.arrowDirection).toBe('up-right');
    expect(info.defaultGuideTab).toBe('android');
  });

  it('detects macOS desktop Safari distinctly from desktop Chrome', () => {
    const safari = detectInstallEnvironment({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
      maxTouchPoints: 0,
      matchMedia: () => ({ matches: false }),
    });
    expect(safari.platform).toBe('desktop-safari');
    expect(safari.defaultGuideTab).toBe('desktop');

    const chrome = detectInstallEnvironment({
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      maxTouchPoints: 0,
      matchMedia: () => ({ matches: false }),
    });
    expect(chrome.platform).toBe('desktop');
    expect(chrome.arrowDirection).toBe('up-right');
    expect(chrome.defaultGuideTab).toBe('desktop');
  });

  it('detects standalone mode via matchMedia, navigator.standalone, or android-app referrer', () => {
    expect(
      detectIsStandalone({
        matchMedia: (q) => ({ matches: q === '(display-mode: standalone)' }),
      })
    ).toBe(true);

    expect(
      detectIsStandalone({
        standalone: true,
        matchMedia: () => ({ matches: false }),
      })
    ).toBe(true);

    expect(
      detectIsStandalone({
        referrer: 'android-app://com.google.android.apps.chrome',
        matchMedia: () => ({ matches: false }),
      })
    ).toBe(true);

    expect(
      detectIsStandalone({
        standalone: false,
        referrer: 'https://maciekurb.github.io/kraken/',
        matchMedia: () => ({ matches: false }),
      })
    ).toBe(false);
  });
});

describe('PWA install tip dismissal persistence', () => {
  it('persists and clears dismissal state in storage', () => {
    const storage = createMemoryStorage();
    expect(isInstallTipDismissed(storage)).toBe(false);

    markInstallTipDismissed(storage);
    expect(storage.data.get(INSTALL_TIP_DISMISSED_KEY)).toBe('1');
    expect(isInstallTipDismissed(storage)).toBe(true);

    clearInstallTipDismissed(storage);
    expect(isInstallTipDismissed(storage)).toBe(false);
  });

  it('handles failing storage gracefully', () => {
    const brokenStorage: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(isInstallTipDismissed(brokenStorage)).toBe(false);
    expect(() => markInstallTipDismissed(brokenStorage)).not.toThrow();
    expect(() => clearInstallTipDismissed(brokenStorage)).not.toThrow();
  });
});
