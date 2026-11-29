import { describe, expect, it, vi } from 'vitest';
import {
  createAppUpdateManager,
  type ServiceWorkerLike,
  type ServiceWorkerRegistrationLike,
} from './updateManager';
import type { VersionManifest } from '../version';

function makeMockWorker(initialState: string): ServiceWorkerLike & {
  setState: (next: string) => void;
  postedMessages: unknown[];
} {
  let state = initialState;
  const listeners = new Set<() => void>();
  const postedMessages: unknown[] = [];
  return {
    get state() {
      return state;
    },
    postedMessages,
    postMessage(msg: unknown) {
      postedMessages.push(msg);
    },
    addEventListener(type: string, listener: () => void) {
      if (type === 'statechange') listeners.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      if (type === 'statechange') listeners.delete(listener);
    },
    setState(next: string) {
      state = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

describe('AppUpdateManager', () => {
  const currentManifest: VersionManifest = {
    version: '1.3.0',
    commit: '111aaaa',
    buildTime: '2026-11-29T12:00:00.000Z',
  };

  it('reports up-to-date when remote manifest matches current version', async () => {
    let clock = 10_000;
    const fetchManifest = vi.fn(async () => ({ ...currentManifest }));
    const manager = createAppUpdateManager({
      currentManifest,
      fetchManifest,
      now: () => clock,
    });

    const hasUpdate = await manager.checkForUpdate('startup', { bypassCooldown: true });
    expect(hasUpdate).toBe(false);
    expect(manager.getSnapshot()).toMatchObject({
      status: 'up-to-date',
      updateAvailable: false,
      latestManifest: null,
      dismissed: false,
      lastCheckedAt: 10_000,
      lastCheckReason: 'startup',
    });
  });

  it('detects a newer version on app return and triggers SW update check', async () => {
    let clock = 10_000;
    let remote: VersionManifest = { ...currentManifest };
    const fetchManifest = vi.fn(async () => remote);
    const swUpdate = vi.fn(async () => {});
    const reg: ServiceWorkerRegistrationLike = {
      waiting: null,
      installing: null,
      update: swUpdate,
    };

    const manager = createAppUpdateManager({
      currentManifest,
      fetchManifest,
      now: () => clock,
    });
    manager.setServiceWorkerRegistration(reg);

    await manager.checkForUpdate('startup', { bypassCooldown: true });
    expect(manager.getSnapshot().updateAvailable).toBe(false);
    expect(swUpdate).toHaveBeenCalledTimes(1);

    // Simulate a new deployment published while user was away
    remote = {
      version: '1.4.0',
      commit: '222bbbb',
      buildTime: '2026-11-29T14:00:00.000Z',
    };
    clock += 500; // Even within 3s, genuine return from hidden bypasses cooldown

    const hasUpdate = await manager.checkForUpdate('visibility', { bypassCooldown: true });
    expect(hasUpdate).toBe(true);
    expect(swUpdate).toHaveBeenCalledTimes(2);
    expect(manager.getSnapshot()).toMatchObject({
      status: 'available',
      updateAvailable: true,
      latestManifest: remote,
      dismissed: false,
    });
  });

  it('dedupes rapid automatic focus/visibility bursts within cooldown but allows manual checks', async () => {
    let clock = 50_000;
    const fetchManifest = vi.fn(async () => ({ ...currentManifest }));
    const manager = createAppUpdateManager({
      currentManifest,
      fetchManifest,
      now: () => clock,
      autoCheckCooldownMs: 3_000,
    });

    await manager.checkForUpdate('visibility', { bypassCooldown: true });
    expect(fetchManifest).toHaveBeenCalledTimes(1);

    // Focus event 20ms later is deduped
    clock += 20;
    await manager.checkForUpdate('focus');
    expect(fetchManifest).toHaveBeenCalledTimes(1);

    // Manual check always runs even inside cooldown
    await manager.checkForUpdate('manual');
    expect(fetchManifest).toHaveBeenCalledTimes(2);

    // After cooldown expires, automatic focus check runs again
    clock += 3_100;
    await manager.checkForUpdate('focus');
    expect(fetchManifest).toHaveBeenCalledTimes(3);
  });

  it('dismisses the banner for the current update and re-shows if an even newer version arrives', async () => {
    let clock = 10_000;
    let remote: VersionManifest = { version: '1.4.0', commit: '222bbbb' };
    const manager = createAppUpdateManager({
      currentManifest,
      fetchManifest: async () => remote,
      now: () => clock,
    });

    await manager.checkForUpdate('startup', { bypassCooldown: true });
    expect(manager.getSnapshot().updateAvailable).toBe(true);
    expect(manager.getSnapshot().dismissed).toBe(false);

    manager.dismissUpdate();
    expect(manager.getSnapshot().dismissed).toBe(true);

    // Checking again and finding the same version keeps it dismissed
    clock += 5_000;
    await manager.checkForUpdate('focus');
    expect(manager.getSnapshot().dismissed).toBe(true);

    // A newer version arrives -> banner re-appears automatically
    remote = { version: '1.5.0', commit: '333cccc' };
    clock += 5_000;
    await manager.checkForUpdate('focus');
    expect(manager.getSnapshot().dismissed).toBe(false);
    expect(manager.getSnapshot().latestManifest?.version).toBe('1.5.0');
  });

  it('activates a waiting service worker and reloads on controllerchange', async () => {
    const waitingWorker = makeMockWorker('installed');
    const reg: ServiceWorkerRegistrationLike = {
      waiting: waitingWorker,
      installing: null,
      update: vi.fn(async () => {}),
    };
    const updateSW = vi.fn(async () => {});
    const reloadPage = vi.fn();
    const controllerListeners = new Set<() => void>();

    const manager = createAppUpdateManager({
      currentManifest,
      fetchManifest: async () => ({ ...currentManifest }),
      reloadPage,
      addControllerChangeListener: (listener) => {
        controllerListeners.add(listener);
        return () => {
          controllerListeners.delete(listener);
        };
      },
    });

    manager.setServiceWorkerRegistration(reg, updateSW);
    expect(manager.getSnapshot().updateAvailable).toBe(true);
    expect(manager.getSnapshot().swNeedRefresh).toBe(true);

    await manager.applyUpdate();
    expect(updateSW).toHaveBeenCalledWith(true);
    expect(reloadPage).not.toHaveBeenCalled();

    // Service worker finishes taking control -> reload fires immediately
    for (const listener of [...controllerListeners]) listener();
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it('falls back to direct page reload when no service worker is registered', async () => {
    const reloadPage = vi.fn();
    const manager = createAppUpdateManager({
      currentManifest,
      fetchManifest: async () => ({ version: '2.0.0', commit: '999ffff' }),
      reloadPage,
    });

    await manager.checkForUpdate('startup', { bypassCooldown: true });
    expect(manager.getSnapshot().updateAvailable).toBe(true);

    await manager.applyUpdate();
    expect(reloadPage).toHaveBeenCalledTimes(1);
  });

  it('handles offline and network errors gracefully without clobbering detected updates', async () => {
    let online = false;
    let shouldFail = false;
    const manager = createAppUpdateManager({
      currentManifest,
      isOnline: () => online,
      fetchManifest: async () => {
        if (shouldFail) throw new Error('network error');
        return { version: '1.4.0', commit: '222bbbb' };
      },
    });

    // Offline manual check reports offline
    await manager.checkForUpdate('manual');
    expect(manager.getSnapshot().status).toBe('offline');
    expect(manager.getSnapshot().updateAvailable).toBe(false);

    // Online but failing manual check reports error
    online = true;
    shouldFail = true;
    await manager.checkForUpdate('manual');
    expect(manager.getSnapshot().status).toBe('error');

    // Online and succeeding detects update
    shouldFail = false;
    await manager.checkForUpdate('manual');
    expect(manager.getSnapshot().status).toBe('available');
    expect(manager.getSnapshot().updateAvailable).toBe(true);

    // Subsequent offline or failed check does NOT clear updateAvailable
    online = false;
    await manager.checkForUpdate('manual');
    expect(manager.getSnapshot().updateAvailable).toBe(true);
    expect(manager.getSnapshot().status).toBe('available');
  });
});
