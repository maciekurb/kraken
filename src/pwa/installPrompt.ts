export type InstallPlatform =
  | 'ios-safari'
  | 'ios-other'
  | 'android'
  | 'desktop-safari'
  | 'desktop';

export type ArrowDirection = 'down-center' | 'up-right';

export type InstallGuideTab = 'ios' | 'android' | 'desktop';

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt: () => Promise<void>;
}

export interface InstallEnvironmentInfo {
  platform: InstallPlatform;
  isStandalone: boolean;
  arrowDirection: ArrowDirection;
  isIPad: boolean;
  defaultGuideTab: InstallGuideTab;
}

export interface InstallEnvInput {
  userAgent?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  matchMedia?: (query: string) => { matches: boolean };
  referrer?: string;
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem?: (key: string) => void;
}

export const INSTALL_TIP_DISMISSED_KEY = 'ftk_pwa_install_tip_dismissed_v1';

const STANDALONE_MEDIA_QUERIES = [
  '(display-mode: standalone)',
  '(display-mode: fullscreen)',
  '(display-mode: minimal-ui)',
] as const;

export function detectIsStandalone(env: InstallEnvInput = {}): boolean {
  const standaloneFlag =
    env.standalone ??
    (typeof navigator !== 'undefined'
      ? (navigator as Navigator & { standalone?: boolean }).standalone === true
      : false);
  if (standaloneFlag) return true;

  const referrer = env.referrer ?? (typeof document !== 'undefined' ? document.referrer : '');
  if (referrer.startsWith('android-app://')) return true;

  const matchMediaFn =
    env.matchMedia ??
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? (q: string) => window.matchMedia(q)
      : undefined);

  if (matchMediaFn) {
    for (const query of STANDALONE_MEDIA_QUERIES) {
      try {
        if (matchMediaFn(query).matches) return true;
      } catch {
        // Ignore unsupported media queries
      }
    }
  }

  return false;
}

export function detectInstallEnvironment(env: InstallEnvInput = {}): InstallEnvironmentInfo {
  const ua = env.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const maxTouchPoints =
    env.maxTouchPoints ?? (typeof navigator !== 'undefined' ? navigator.maxTouchPoints ?? 0 : 0);
  const isStandalone = detectIsStandalone(env);

  const isIPhoneOrIPod = /iphone|ipod/i.test(ua);
  const isIPad = /ipad/i.test(ua) || (/macintosh/i.test(ua) && maxTouchPoints > 1);
  const isIOS = isIPhoneOrIPod || isIPad;
  const isAndroid = /android/i.test(ua);

  const isThirdPartyIOSBrowser =
    /crios|fxios|edgios|opios|duckduckgo|fban|fbav|instagram|line\/|micromessenger/i.test(ua);
  const hasSafariToken = /safari/i.test(ua);
  const isChromiumOrFirefox = /chrome|chromium|crios|edg|opr|opera|firefox|fxios|samsungbrowser/i.test(ua);

  let platform: InstallPlatform;
  if (isIOS) {
    platform = hasSafariToken && !isThirdPartyIOSBrowser ? 'ios-safari' : 'ios-other';
  } else if (isAndroid) {
    platform = 'android';
  } else if (hasSafariToken && !isChromiumOrFirefox) {
    platform = 'desktop-safari';
  } else {
    platform = 'desktop';
  }

  // On iPhone/iPod Safari, the Share button sits at the bottom-center toolbar.
  // On iPad Safari, Android Chrome, iOS Chrome, and Desktop browsers, Share/Menu/Install sits at top-right.
  const arrowDirection: ArrowDirection =
    platform === 'ios-safari' && !isIPad ? 'down-center' : 'up-right';

  const defaultGuideTab: InstallGuideTab = isIOS
    ? 'ios'
    : isAndroid
      ? 'android'
      : 'desktop';

  return {
    platform,
    isStandalone,
    arrowDirection,
    isIPad,
    defaultGuideTab,
  };
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isInstallTipDismissed(storage?: StorageLike | null): boolean {
  const store = resolveStorage(storage);
  if (!store) return false;
  try {
    return store.getItem(INSTALL_TIP_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function markInstallTipDismissed(storage?: StorageLike | null): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(INSTALL_TIP_DISMISSED_KEY, '1');
  } catch {
    // Ignore storage quota / private browsing errors
  }
}

export function clearInstallTipDismissed(storage?: StorageLike | null): void {
  const store = resolveStorage(storage);
  if (!store || !store.removeItem) return;
  try {
    store.removeItem(INSTALL_TIP_DISMISSED_KEY);
  } catch {
    // Ignore storage errors
  }
}
