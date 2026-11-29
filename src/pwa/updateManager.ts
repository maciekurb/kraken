import { logger } from '../debug/logger';
import {
  CURRENT_VERSION_MANIFEST,
  isNewerVersion,
  parseVersionManifest,
  type VersionManifest,
} from '../version';

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'offline'
  | 'error'
  | 'updating';

export type UpdateCheckReason =
  | 'startup'
  | 'visibility'
  | 'pageshow'
  | 'focus'
  | 'online'
  | 'manual';

export interface UpdateSnapshot {
  status: UpdateStatus;
  updateAvailable: boolean;
  latestManifest: VersionManifest | null;
  swNeedRefresh: boolean;
  dismissed: boolean;
  lastCheckedAt: number | null;
  lastCheckReason: UpdateCheckReason | null;
}

export interface ServiceWorkerLike {
  state: string;
  postMessage: (message: unknown) => void;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface ServiceWorkerRegistrationLike {
  scope?: string;
  active?: { state: string } | null;
  waiting?: ServiceWorkerLike | null;
  installing?: ServiceWorkerLike | null;
  update: () => Promise<unknown>;
}

export interface AppUpdateManagerDeps {
  currentManifest?: VersionManifest;
  fetchManifest?: () => Promise<VersionManifest | null>;
  isOnline?: () => boolean;
  now?: () => number;
  reloadPage?: () => void;
  addControllerChangeListener?: (listener: () => void) => () => void;
  autoCheckCooldownMs?: number;
  swInstallWaitMs?: number;
  swActivateFallbackMs?: number;
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface AppUpdateManager {
  getSnapshot: () => UpdateSnapshot;
  subscribe: (listener: () => void) => () => void;
  checkForUpdate: (reason?: UpdateCheckReason, options?: { bypassCooldown?: boolean }) => Promise<boolean>;
  applyUpdate: () => Promise<void>;
  dismissUpdate: () => void;
  setServiceWorkerRegistration: (
    registration: ServiceWorkerRegistrationLike | null | undefined,
    updateServiceWorker?: (reloadPage?: boolean) => Promise<void>
  ) => void;
  notifyServiceWorkerNeedRefresh: () => void;
}

const DEFAULT_AUTO_CHECK_COOLDOWN_MS = 3_000;
const DEFAULT_MANIFEST_TIMEOUT_MS = 8_000;
const DEFAULT_SW_INSTALL_WAIT_MS = 4_000;
const DEFAULT_SW_ACTIVATE_FALLBACK_MS = 2_500;

function computeUpdateKey(manifest: VersionManifest | null, swNeedRefresh: boolean): string | null {
  if (manifest) {
    return `${manifest.version}|${manifest.commit ?? ''}|${manifest.buildTime ?? ''}`;
  }
  return swNeedRefresh ? 'sw-waiting' : null;
}

async function defaultFetchManifest(now: () => number): Promise<VersionManifest | null> {
  if (typeof fetch !== 'function' || typeof window === 'undefined') {
    return null;
  }

  const baseHref = typeof document !== 'undefined' && document.baseURI ? document.baseURI : window.location.href;
  const url = new URL('version.json', baseHref);
  url.searchParams.set('_t', String(now()));

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller
    ? setTimeout(() => {
        controller.abort();
      }, DEFAULT_MANIFEST_TIMEOUT_MS)
    : null;

  try {
    const response = await fetch(url.toString(), {
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
      },
      signal: controller?.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data: unknown = await response.json();
    const manifest = parseVersionManifest(data);
    if (!manifest) {
      throw new Error('Invalid version manifest format');
    }
    return manifest;
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}

function defaultAddControllerChangeListener(listener: () => void): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return () => {};
  }
  const sw = navigator.serviceWorker;
  sw.addEventListener('controllerchange', listener);
  return () => {
    sw.removeEventListener('controllerchange', listener);
  };
}

function waitForWorkerInstalled(
  worker: ServiceWorkerLike,
  timeoutMs: number,
  setTimeoutFn: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>,
  clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void
): Promise<boolean> {
  if (worker.state === 'installed' || worker.state === 'activated') {
    return Promise.resolve(true);
  }
  if (worker.state === 'redundant') {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeoutFn(timer);
      worker.removeEventListener('statechange', onStateChange);
      resolve(ready);
    };

    const onStateChange = () => {
      if (worker.state === 'installed' || worker.state === 'activated') {
        finish(true);
      } else if (worker.state === 'redundant') {
        finish(false);
      }
    };

    const timer = setTimeoutFn(() => finish(false), timeoutMs);
    worker.addEventListener('statechange', onStateChange);
  });
}

export function createAppUpdateManager(deps: AppUpdateManagerDeps = {}): AppUpdateManager {
  const currentManifest = deps.currentManifest ?? CURRENT_VERSION_MANIFEST;
  const now = deps.now ?? (() => Date.now());
  const fetchManifest = deps.fetchManifest ?? (() => defaultFetchManifest(now));
  const isOnline =
    deps.isOnline ?? (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
  const reloadPage =
    deps.reloadPage ??
    (() => {
      if (typeof window !== 'undefined') {
        window.location.reload();
      }
    });
  const addControllerChangeListener =
    deps.addControllerChangeListener ?? defaultAddControllerChangeListener;
  const autoCheckCooldownMs = deps.autoCheckCooldownMs ?? DEFAULT_AUTO_CHECK_COOLDOWN_MS;
  const swInstallWaitMs = deps.swInstallWaitMs ?? DEFAULT_SW_INSTALL_WAIT_MS;
  const swActivateFallbackMs = deps.swActivateFallbackMs ?? DEFAULT_SW_ACTIVATE_FALLBACK_MS;
  const setTimeoutFn = deps.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimeoutFn = deps.clearTimeoutFn ?? ((id) => clearTimeout(id));

  let status: UpdateStatus = 'idle';
  let updateAvailable = false;
  let latestManifest: VersionManifest | null = null;
  let swNeedRefresh = false;
  let dismissedKey: string | null = null;
  let lastCheckedAt: number | null = null;
  let lastCheckReason: UpdateCheckReason | null = null;
  let lastAutoCheckStartedAt = -Infinity;
  let lastLoggedAvailableKey: string | null = null;

  let swRegistration: ServiceWorkerRegistrationLike | null = null;
  let updateServiceWorkerFn: ((reloadPage?: boolean) => Promise<void>) | null = null;
  let inFlightCheck: Promise<boolean> | null = null;

  const listeners = new Set<() => void>();

  const buildSnapshot = (): UpdateSnapshot => {
    const key = computeUpdateKey(latestManifest, swNeedRefresh);
    return {
      status,
      updateAvailable,
      latestManifest,
      swNeedRefresh,
      dismissed: Boolean(key && dismissedKey === key),
      lastCheckedAt,
      lastCheckReason,
    };
  };

  let cachedSnapshot: UpdateSnapshot = buildSnapshot();

  const emit = () => {
    cachedSnapshot = buildSnapshot();
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const logAvailableOnce = (reason: string) => {
    const key = computeUpdateKey(latestManifest, swNeedRefresh);
    if (key && key !== lastLoggedAvailableKey) {
      lastLoggedAvailableKey = key;
      logger.info('UPDATE', 'New app version available', {
        reason,
        currentVersion: currentManifest.version,
        currentCommit: currentManifest.commit ?? null,
        latestVersion: latestManifest?.version ?? null,
        latestCommit: latestManifest?.commit ?? null,
        swNeedRefresh,
      });
    }
  };

  const markServiceWorkerNeedRefresh = (source: string) => {
    swNeedRefresh = true;
    updateAvailable = true;
    if (status !== 'updating') {
      status = 'available';
    }
    logAvailableOnce(source);
    emit();
  };

  const checkForUpdate = async (
    reason: UpdateCheckReason = 'manual',
    options: { bypassCooldown?: boolean } = {}
  ): Promise<boolean> => {
    if (status === 'updating') {
      return true;
    }
    if (inFlightCheck) {
      return inFlightCheck;
    }

    const isManual = reason === 'manual';
    const currentTs = now();

    if (
      !isManual &&
      !options.bypassCooldown &&
      currentTs - lastAutoCheckStartedAt < autoCheckCooldownMs
    ) {
      return updateAvailable;
    }

    if (!isManual) {
      lastAutoCheckStartedAt = currentTs;
    }

    if (!isOnline()) {
      logger.debug('UPDATE', 'Skipped version check while offline', { reason });
      if (isManual && !updateAvailable) {
        status = 'offline';
        lastCheckReason = reason;
        emit();
      }
      return updateAvailable;
    }

    const prevStatus = status;
    status = 'checking';
    lastCheckReason = reason;
    emit();

    const run = async (): Promise<boolean> => {
      let manifestResult: VersionManifest | null = null;
      let manifestOk = false;

      const swTask = (async () => {
        if (!swRegistration) return;
        try {
          await swRegistration.update();
          if (swRegistration.waiting) {
            swNeedRefresh = true;
          }
        } catch (err) {
          logger.debug('UPDATE', 'Service worker registration.update() failed', {
            reason,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();

      const manifestTask = (async () => {
        try {
          manifestResult = await fetchManifest();
          manifestOk = manifestResult !== null;
        } catch (err) {
          logger.debug('UPDATE', 'Remote version.json check failed', {
            reason,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      })();

      await Promise.all([swTask, manifestTask]);

      if (status === 'updating') {
        return true;
      }

      lastCheckedAt = now();

      const remoteIsNewer =
        manifestResult !== null && isNewerVersion(currentManifest, manifestResult);

      if (remoteIsNewer && manifestResult) {
        latestManifest = manifestResult;
        updateAvailable = true;
      }

      if (swNeedRefresh) {
        updateAvailable = true;
      }

      if (updateAvailable) {
        if (isManual) {
          dismissedKey = null;
        }
        status = 'available';
        logAvailableOnce(reason);
      } else if (manifestOk) {
        status = 'up-to-date';
        logger.debug('UPDATE', 'App is up to date', {
          reason,
          version: currentManifest.version,
          commit: currentManifest.commit ?? null,
        });
      } else {
        status = isManual ? 'error' : prevStatus === 'up-to-date' ? 'up-to-date' : 'idle';
      }

      emit();
      return updateAvailable;
    };

    const promise = run().finally(() => {
      if (inFlightCheck === promise) {
        inFlightCheck = null;
      }
    });
    inFlightCheck = promise;
    return promise;
  };

  const applyUpdate = async (): Promise<void> => {
    if (status === 'updating') return;
    status = 'updating';
    emit();

    logger.info('UPDATE', 'Applying app update', {
      currentVersion: currentManifest.version,
      latestVersion: latestManifest?.version ?? null,
      swNeedRefresh,
      hasRegistration: Boolean(swRegistration),
    });

    const reg = swRegistration;
    if (reg) {
      try {
        if (!reg.waiting) {
          await reg.update();
        }
        if (!reg.waiting && reg.installing) {
          await waitForWorkerInstalled(reg.installing, swInstallWaitMs, setTimeoutFn, clearTimeoutFn);
        }
      } catch (err) {
        logger.warn('UPDATE', 'Service worker update check prior to reload failed', err);
      }

      if (reg.waiting || swNeedRefresh) {
        let reloaded = false;
        let removeListener = () => {};

        const triggerReload = (source: string) => {
          if (reloaded) return;
          reloaded = true;
          clearTimeoutFn(fallbackTimer);
          removeListener();
          logger.info('UPDATE', `Reloading app to activate new version (${source})`);
          reloadPage();
        };

        const fallbackTimer = setTimeoutFn(() => {
          triggerReload('fallback-timeout');
        }, swActivateFallbackMs);

        removeListener = addControllerChangeListener(() => {
          triggerReload('sw-controllerchange');
        });

        try {
          if (updateServiceWorkerFn) {
            await updateServiceWorkerFn(true);
          } else if (reg.waiting) {
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          } else {
            triggerReload('no-waiting-worker');
          }
        } catch (err) {
          logger.warn('UPDATE', 'Activating waiting service worker failed; reloading directly', err);
          triggerReload('sw-activate-error');
        }
        return;
      }
    }

    reloadPage();
  };

  const dismissUpdate = () => {
    const key = computeUpdateKey(latestManifest, swNeedRefresh);
    if (!key) return;
    dismissedKey = key;
    logger.debug('UPDATE', 'User dismissed update banner', { key });
    emit();
  };

  const setServiceWorkerRegistration = (
    registration: ServiceWorkerRegistrationLike | null | undefined,
    updateServiceWorker?: (reloadPage?: boolean) => Promise<void>
  ) => {
    if (registration !== undefined) {
      swRegistration = registration;
    }
    if (updateServiceWorker) {
      updateServiceWorkerFn = updateServiceWorker;
    }
    if (swRegistration?.waiting) {
      markServiceWorkerNeedRefresh('sw-registration-waiting');
    }
  };

  const notifyServiceWorkerNeedRefresh = () => {
    markServiceWorkerNeedRefresh('sw-onNeedRefresh');
  };

  return {
    getSnapshot: () => cachedSnapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    checkForUpdate,
    applyUpdate,
    dismissUpdate,
    setServiceWorkerRegistration,
    notifyServiceWorkerNeedRefresh,
  };
}

export const appUpdateManager = createAppUpdateManager();
