import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { appUpdateManager, type UpdateSnapshot } from '../pwa/updateManager';

export interface AppUpdateControls extends UpdateSnapshot {
  checkNow: () => Promise<boolean>;
  applyUpdate: () => Promise<void>;
  dismissUpdate: () => void;
}

/**
 * Checks for a newer deployed app version on initial app open and every time
 * the user returns to the app (visibilitychange, pageshow, focus, online).
 */
export function useAppUpdate(): AppUpdateControls {
  const snapshot = useSyncExternalStore(
    appUpdateManager.subscribe,
    appUpdateManager.getSnapshot,
    appUpdateManager.getSnapshot
  );

  useEffect(() => {
    // Check immediately when the app opens
    void appUpdateManager.checkForUpdate('startup', { bypassCooldown: true });

    let wasHidden = document.visibilityState === 'hidden';

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        wasHidden = true;
        return;
      }
      if (document.visibilityState === 'visible') {
        const returningFromHidden = wasHidden;
        wasHidden = false;
        void appUpdateManager.checkForUpdate('visibility', {
          bypassCooldown: returningFromHidden,
        });
      }
    };

    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        wasHidden = false;
        void appUpdateManager.checkForUpdate('pageshow', { bypassCooldown: true });
      }
    };

    const onFocus = () => {
      if (document.visibilityState === 'visible') {
        void appUpdateManager.checkForUpdate('focus');
      }
    };

    const onOnline = () => {
      void appUpdateManager.checkForUpdate('online');
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  const checkNow = useCallback(() => appUpdateManager.checkForUpdate('manual'), []);
  const applyUpdate = useCallback(() => appUpdateManager.applyUpdate(), []);
  const dismissUpdate = useCallback(() => appUpdateManager.dismissUpdate(), []);

  return {
    ...snapshot,
    checkNow,
    applyUpdate,
    dismissUpdate,
  };
}
