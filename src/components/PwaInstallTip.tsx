import React, { useEffect, useId, useState } from 'react';
import { useI18n } from '../i18n/I18nContext';
import type { InstallEnvironmentInfo, InstallGuideTab } from '../pwa/installPrompt';
import { OverlayPortal } from './OverlayPortal';

export const PwaInstallIcon: React.FC<{ size?: number }> = ({ size = 18 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    style={{ flexShrink: 0 }}
  >
    <rect x="5" y="2" width="14" height="20" rx="2.5" />
    <path d="M12 7v7" />
    <polyline points="9 11 12 14 15 11" />
    <line x1="9.5" y1="18" x2="14.5" y2="18" />
  </svg>
);

const IosShareIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className="pwa-inline-icon"
  >
    <path d="M12 3v12" />
    <polyline points="8 7 12 3 16 7" />
    <path d="M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" />
  </svg>
);

const AddSquareIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className="pwa-inline-icon"
  >
    <rect x="3" y="3" width="18" height="18" rx="3.5" />
    <line x1="12" y1="8" x2="12" y2="16" />
    <line x1="8" y1="12" x2="16" y2="12" />
  </svg>
);

const MenuDotsIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="currentColor"
    aria-hidden="true"
    className="pwa-inline-icon"
  >
    <circle cx="12" cy="5" r="2" />
    <circle cx="12" cy="12" r="2" />
    <circle cx="12" cy="19" r="2" />
  </svg>
);

const DesktopInstallIcon: React.FC<{ size?: number }> = ({ size = 16 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.1"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className="pwa-inline-icon"
  >
    <rect x="2" y="3" width="20" height="14" rx="2.5" />
    <line x1="8" y1="21" x2="16" y2="21" />
    <line x1="12" y1="17" x2="12" y2="21" />
    <path d="M12 6.5v6" />
    <polyline points="9.5 10 12 12.5 14.5 10" />
  </svg>
);

const ArrowUpRightCue: React.FC = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <line x1="6" y1="18" x2="18" y2="6" />
    <polyline points="9 6 18 6 18 15" />
  </svg>
);

const ArrowDownCue: React.FC = () => (
  <svg
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.6"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <line x1="12" y1="4" x2="12" y2="19" />
    <polyline points="6 13 12 19 18 13" />
  </svg>
);

export interface PwaInstallToastProps {
  visible: boolean;
  env: InstallEnvironmentInfo;
  canNativeInstall: boolean;
  isPrompting: boolean;
  onNativeInstall: () => void;
  onOpenGuide: () => void;
  onDismiss: () => void;
}

export const PwaInstallToast: React.FC<PwaInstallToastProps> = ({
  visible,
  env,
  canNativeInstall,
  isPrompting,
  onNativeInstall,
  onOpenGuide,
  onDismiss,
}) => {
  const { t } = useI18n();

  if (!visible) return null;

  const isBottom = env.arrowDirection === 'down-center';

  const getBodyCopy = (): React.ReactNode => {
    if (canNativeInstall) {
      return t('pwaTipBodyNative');
    }
    if (env.platform === 'ios-safari') {
      return (
        <>
          {t('pwaTipBodyIosBefore')}
          <span className="pwa-inline-pill">
            <IosShareIcon size={14} />
            <span>{t('pwaIosShareName')}</span>
          </span>
          {t('pwaTipBodyIosAfter')}
        </>
      );
    }
    if (env.platform === 'ios-other') {
      return (
        <>
          {t('pwaTipBodyIosOtherBefore')}
          <span className="pwa-inline-pill">
            <IosShareIcon size={14} />
            <span>{t('pwaIosShareName')}</span>
          </span>
          {t('pwaTipBodyIosOtherAfter')}
        </>
      );
    }
    if (env.platform === 'android') {
      return (
        <>
          {t('pwaTipBodyAndroidBefore')}
          <span className="pwa-inline-pill">
            <MenuDotsIcon size={14} />
          </span>
          {t('pwaTipBodyAndroidAfter')}
        </>
      );
    }
    if (env.platform === 'desktop-safari') {
      return t('pwaTipBodyDesktopSafari');
    }
    return t('pwaTipBodyDesktop');
  };

  return (
    <aside
      className={`pwa-install-toast ${isBottom ? 'pwa-install-toast-bottom' : 'pwa-install-toast-top'}`}
      role="status"
      aria-live="polite"
      aria-label={t('pwaTipTitle')}
      data-testid="pwa-install-toast"
      data-arrow={env.arrowDirection}
      data-platform={env.platform}
    >
      {/* Top-right animated arrow pointer towards browser install/menu chrome */}
      {!isBottom && !canNativeInstall && (
        <div className="pwa-arrow-indicator pwa-arrow-top-right" aria-hidden="true" data-testid="pwa-install-arrow">
          <span className="pwa-arrow-label">{t('pwaArrowLookUpRight')}</span>
          <span className="pwa-arrow-icon pwa-arrow-bounce-up-right">
            <ArrowUpRightCue />
          </span>
        </div>
      )}

      <div className="pwa-toast-header">
        <div className="pwa-toast-heading">
          <span className="pwa-tip-badge" data-testid="pwa-install-badge">
            <PwaInstallIcon size={13} />
            <span>{t('pwaTipBadge')}</span>
          </span>
          <strong className="pwa-toast-title">{t('pwaTipTitle')}</strong>
        </div>

        <button
          type="button"
          className="pwa-toast-close"
          onClick={onDismiss}
          aria-label={t('pwaDismissLabel')}
          data-testid="pwa-tip-dismiss-btn"
        >
          ✕
        </button>
      </div>

      <p className="pwa-toast-body">{getBodyCopy()}</p>

      <div className="pwa-toast-actions">
        {canNativeInstall ? (
          <>
            <button
              type="button"
              className="btn btn-gold btn-sm pwa-toast-primary-btn"
              disabled={isPrompting}
              onClick={onNativeInstall}
              data-testid="pwa-tip-install-btn"
            >
              {isPrompting ? (
                <>
                  <span className="btn-spinner" aria-hidden="true" />
                  <span>{t('pwaInstalling')}</span>
                </>
              ) : (
                <>
                  <PwaInstallIcon size={15} />
                  <span>{t('pwaInstallNowBtn')}</span>
                </>
              )}
            </button>
            <button
              type="button"
              className="btn btn-outline btn-sm pwa-toast-secondary-btn"
              onClick={onOpenGuide}
              data-testid="pwa-tip-help-btn"
            >
              {t('pwaHowBtnShort')}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-gold btn-sm pwa-toast-primary-btn"
              onClick={onOpenGuide}
              data-testid="pwa-tip-help-btn"
            >
              {t('pwaHowToInstallBtn')}
            </button>
            <button
              type="button"
              className="btn btn-outline btn-sm pwa-toast-secondary-btn"
              onClick={onDismiss}
              data-testid="pwa-tip-got-it-btn"
            >
              {t('pwaGotItBtn')}
            </button>
          </>
        )}
      </div>

      {/* Bottom-center animated arrow pointer towards iPhone Safari's Share bar */}
      {isBottom && (
        <div className="pwa-arrow-indicator pwa-arrow-bottom-center" aria-hidden="true" data-testid="pwa-install-arrow">
          <span className="pwa-arrow-label">{t('pwaArrowLookDown')}</span>
          <span className="pwa-arrow-icon pwa-arrow-bounce-down">
            <ArrowDownCue />
          </span>
        </div>
      )}
    </aside>
  );
};

export interface PwaInstallGuideSheetProps {
  open: boolean;
  onClose: () => void;
  env: InstallEnvironmentInfo;
  canNativeInstall: boolean;
  isPrompting: boolean;
  onNativeInstall: () => void;
  onDismissTip: () => void;
}

export const PwaInstallGuideSheet: React.FC<PwaInstallGuideSheetProps> = ({
  open,
  onClose,
  env,
  canNativeInstall,
  isPrompting,
  onNativeInstall,
  onDismissTip,
}) => {
  const { t } = useI18n();
  const titleId = useId();
  const [activeTab, setActiveTab] = useState<InstallGuideTab>(env.defaultGuideTab);

  useEffect(() => {
    if (open) {
      setActiveTab(env.defaultGuideTab);
    }
  }, [open, env.defaultGuideTab]);

  return (
    <OverlayPortal
      open={open}
      onClose={onClose}
      variant="sheet"
      zIndex={90}
      ariaLabelledBy={titleId}
      testId="pwa-install-guide-sheet"
    >
      <div className="crimson-ribbon" style={{ marginTop: 0 }}>
        <h3 id={titleId}>{t('pwaGuideTitle')}</h3>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          style={{ minHeight: 34, padding: '0.2rem 0.6rem' }}
          onClick={onClose}
          aria-label={t('closeLabel')}
          data-testid="close-pwa-guide-btn"
        >
          ✕
        </button>
      </div>

      <p className="small-text muted" style={{ margin: '0 0 0.65rem' }}>
        {t('pwaGuideSubtitle')}
      </p>

      {/* Benefits Strip */}
      <div className="pwa-benefits-row">
        <span className="pwa-benefit-chip">✦ {t('pwaBenefitFullscreen')}</span>
        <span className="pwa-benefit-chip">✦ {t('pwaBenefitOffline')}</span>
        <span className="pwa-benefit-chip">✦ {t('pwaBenefitQuick')}</span>
      </div>

      {/* Direct one-tap install card when browser supports beforeinstallprompt */}
      {canNativeInstall && (
        <div className="parchment-card brass" style={{ marginBottom: '0.8rem', padding: '0.8rem' }}>
          <div className="row-between" style={{ flexWrap: 'wrap', gap: '0.6rem' }}>
            <div style={{ flex: '1 1 170px' }}>
              <div style={{ fontFamily: 'var(--font-display)', fontWeight: 700, fontSize: '0.86rem' }}>
                {t('pwaNativeReadyTitle')}
              </div>
              <div className="muted" style={{ fontSize: '0.8rem' }}>
                {t('pwaNativeReadyDesc')}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-gold btn-sm"
              disabled={isPrompting}
              onClick={onNativeInstall}
              data-testid="pwa-guide-install-btn"
            >
              {isPrompting ? (
                <>
                  <span className="btn-spinner" aria-hidden="true" />
                  <span>{t('pwaInstalling')}</span>
                </>
              ) : (
                <>
                  <PwaInstallIcon size={15} />
                  <span>{t('pwaInstallNowBtn')}</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* Platform Switcher */}
      <div className="pill-tabs" role="tablist" aria-label={t('pwaGuidePlatformLabel')}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'ios'}
          className={activeTab === 'ios' ? 'active' : ''}
          onClick={() => setActiveTab('ios')}
          data-testid="pwa-guide-tab-ios"
        >
          {t('pwaTabIos')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'android'}
          className={activeTab === 'android' ? 'active' : ''}
          onClick={() => setActiveTab('android')}
          data-testid="pwa-guide-tab-android"
        >
          {t('pwaTabAndroid')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'desktop'}
          className={activeTab === 'desktop' ? 'active' : ''}
          onClick={() => setActiveTab('desktop')}
          data-testid="pwa-guide-tab-desktop"
        >
          {t('pwaTabDesktop')}
        </button>
      </div>

      {/* Step-by-step Instructions */}
      {activeTab === 'ios' && (
        <div className="pwa-steps-list" data-testid="pwa-guide-panel-ios">
          <div className="pwa-step-item">
            <span className="pwa-step-num">1</span>
            <div className="pwa-step-text">
              <div className="pwa-step-title">
                <IosShareIcon size={16} />
                <span>{t('pwaStepIos1Title')}</span>
              </div>
              <p className="muted">{t('pwaStepIos1Desc')}</p>
            </div>
          </div>

          <div className="pwa-step-item">
            <span className="pwa-step-num">2</span>
            <div className="pwa-step-text">
              <div className="pwa-step-title">
                <AddSquareIcon size={16} />
                <span>{t('pwaStepIos2Title')}</span>
              </div>
              <p className="muted">{t('pwaStepIos2Desc')}</p>
            </div>
          </div>

          <div className="pwa-step-item">
            <span className="pwa-step-num">3</span>
            <div className="pwa-step-text">
              <div className="pwa-step-title">
                <PwaInstallIcon size={16} />
                <span>{t('pwaStepIos3Title')}</span>
              </div>
              <p className="muted">{t('pwaStepIos3Desc')}</p>
            </div>
          </div>

          <div className="notice-box gold small-text" style={{ marginTop: '0.25rem', marginBottom: 0 }}>
            {t('pwaIosSafariNote')}
          </div>
        </div>
      )}

      {activeTab === 'android' && (
        <div className="pwa-steps-list" data-testid="pwa-guide-panel-android">
          <div className="pwa-step-item">
            <span className="pwa-step-num">1</span>
            <div className="pwa-step-text">
              <div className="pwa-step-title">
                <MenuDotsIcon size={16} />
                <span>{t('pwaStepAndroid1Title')}</span>
              </div>
              <p className="muted">{t('pwaStepAndroid1Desc')}</p>
            </div>
          </div>

          <div className="pwa-step-item">
            <span className="pwa-step-num">2</span>
            <div className="pwa-step-text">
              <div className="pwa-step-title">
                <PwaInstallIcon size={16} />
                <span>{t('pwaStepAndroid2Title')}</span>
              </div>
              <p className="muted">{t('pwaStepAndroid2Desc')}</p>
            </div>
          </div>

          <div className="pwa-step-item">
            <span className="pwa-step-num">3</span>
            <div className="pwa-step-text">
              <div className="pwa-step-title">
                <AddSquareIcon size={16} />
                <span>{t('pwaStepAndroid3Title')}</span>
              </div>
              <p className="muted">{t('pwaStepAndroid3Desc')}</p>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'desktop' && (
        <div className="pwa-steps-list" data-testid="pwa-guide-panel-desktop">
          <div className="pwa-step-item">
            <span className="pwa-step-num">1</span>
            <div className="pwa-step-text">
              <div className="pwa-step-title">
                <DesktopInstallIcon size={16} />
                <span>{t('pwaStepDesktop1Title')}</span>
              </div>
              <p className="muted">{t('pwaStepDesktop1Desc')}</p>
            </div>
          </div>

          <div className="pwa-step-item">
            <span className="pwa-step-num">2</span>
            <div className="pwa-step-text">
              <div className="pwa-step-title">
                <PwaInstallIcon size={16} />
                <span>{t('pwaStepDesktop2Title')}</span>
              </div>
              <p className="muted">{t('pwaStepDesktop2Desc')}</p>
            </div>
          </div>
        </div>
      )}

      <div style={{ marginTop: '0.9rem' }}>
        <button
          type="button"
          className="btn btn-primary btn-block"
          onClick={() => {
            onDismissTip();
            onClose();
          }}
          data-testid="pwa-guide-done-btn"
        >
          {t('pwaGuideDoneBtn')}
        </button>
      </div>
    </OverlayPortal>
  );
};
