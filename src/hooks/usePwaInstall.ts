import { useCallback, useEffect, useState } from 'react';
import { logger } from '../debug/logger';
import {
  detectInstallEnvironment,
  detectIsStandalone,
  isInstallTipDismissed,
  markInstallTipDismissed,
  type BeforeInstallPromptEvent,
  type InstallEnvironmentInfo,
} from '../pwa/installPrompt';

export interface PwaInstallControls {
  env: InstallEnvironmentInfo;
  isInstalled: boolean;
  canNativeInstall: boolean;
  isPrompting: boolean;
  dismissed: boolean;
  guideOpen: boolean;
  shouldShowFirstVisitTip: boolean;
  promptInstall: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
  dismissTip: () => void;
  openGuide: () => void;
  closeGuide: () => void;
}

export function usePwaInstall(): PwaInstallControls {
  const [env] = useState<InstallEnvironmentInfo>(() => detectInstallEnvironment());
  const [isInstalled, setIsInstalled] = useState<boolean>(() => env.isStandalone);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isPrompting, setIsPrompting] = useState(false);
  const [dismissed, setDismissed] = useState<boolean>(() => isInstallTipDismissed());
  const [guideOpen, setGuideOpen] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      const promptEvent = event as BeforeInstallPromptEvent;
      setDeferredPrompt(promptEvent);
      logger.info('PWA', 'Captured beforeinstallprompt event', {
        platforms: promptEvent.platforms ?? [],
      });
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
      setDismissed(true);
      setGuideOpen(false);
      markInstallTipDismissed();
      logger.info('PWA', 'App installed as PWA');
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    let mediaQuery: MediaQueryList | null = null;
    const handleDisplayModeChange = () => {
      if (detectIsStandalone()) {
        setIsInstalled(true);
        setDeferredPrompt(null);
      }
    };

    if (typeof window.matchMedia === 'function') {
      try {
        mediaQuery = window.matchMedia('(display-mode: standalone)');
        mediaQuery.addEventListener?.('change', handleDisplayModeChange);
      } catch {
        mediaQuery = null;
      }
    }

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
      mediaQuery?.removeEventListener?.('change', handleDisplayModeChange);
    };
  }, []);

  const dismissTip = useCallback(() => {
    setDismissed(true);
    markInstallTipDismissed();
    logger.debug('PWA', 'Dismissed first-visit install tip');
  }, []);

  const openGuide = useCallback(() => {
    setGuideOpen(true);
    logger.debug('PWA', 'Opened PWA install guide sheet', {
      platform: env.platform,
      canNativeInstall: Boolean(deferredPrompt),
    });
  }, [env.platform, deferredPrompt]);

  const closeGuide = useCallback(() => {
    setGuideOpen(false);
  }, []);

  const promptInstall = useCallback(async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
    if (!deferredPrompt || isPrompting) {
      return 'unavailable';
    }
    setIsPrompting(true);
    try {
      logger.info('PWA', 'Triggering native PWA install prompt');
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      logger.info('PWA', 'User responded to PWA install prompt', {
        outcome: choice.outcome,
        platform: choice.platform,
      });
      setDeferredPrompt(null);
      if (choice.outcome === 'accepted') {
        setIsInstalled(true);
        setDismissed(true);
        setGuideOpen(false);
        markInstallTipDismissed();
      }
      return choice.outcome;
    } catch (err) {
      logger.warn('PWA', 'Native PWA install prompt failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      setDeferredPrompt(null);
      return 'unavailable';
    } finally {
      setIsPrompting(false);
    }
  }, [deferredPrompt, isPrompting]);

  return {
    env,
    isInstalled,
    canNativeInstall: Boolean(deferredPrompt) && !isInstalled,
    isPrompting,
    dismissed,
    guideOpen,
    shouldShowFirstVisitTip: !isInstalled && !dismissed,
    promptInstall,
    dismissTip,
    openGuide,
    closeGuide,
  };
}
