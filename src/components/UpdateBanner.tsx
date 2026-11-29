import React from 'react';
import { useI18n } from '../i18n/I18nContext';
import { formatAppVersion, type VersionManifest } from '../version';

interface UpdateBannerProps {
  visible: boolean;
  latestManifest: VersionManifest | null;
  isUpdating: boolean;
  onApply: () => void;
  onDismiss: () => void;
}

const RefreshIcon: React.FC = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    style={{ flexShrink: 0 }}
  >
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <polyline points="21 3 21 9 15 9" />
  </svg>
);

export const UpdateBanner: React.FC<UpdateBannerProps> = ({
  visible,
  latestManifest,
  isUpdating,
  onApply,
  onDismiss,
}) => {
  const { t } = useI18n();

  if (!visible) return null;

  const versionLabel = latestManifest ? formatAppVersion(latestManifest.version) : null;

  return (
    <div
      className="update-banner"
      role="status"
      aria-live="polite"
      data-testid="update-banner"
    >
      <div className="update-banner-main">
        <RefreshIcon />
        <span className="update-banner-title">
          {versionLabel
            ? t('updateAvailableWithVersion', { version: versionLabel })
            : t('updateAvailableTitle')}
        </span>
      </div>

      <div className="update-banner-actions">
        <button
          type="button"
          className="btn btn-gold btn-sm update-banner-btn"
          disabled={isUpdating}
          onClick={onApply}
          data-testid="update-apply-btn"
        >
          {isUpdating ? (
            <>
              <span className="btn-spinner" aria-hidden="true" />
              <span>{t('updateApplying')}</span>
            </>
          ) : (
            t('updateNowBtn')
          )}
        </button>

        <button
          type="button"
          className="update-banner-dismiss"
          disabled={isUpdating}
          onClick={onDismiss}
          aria-label={t('updateDismissLabel')}
          data-testid="update-dismiss-btn"
        >
          ✕
        </button>
      </div>
    </div>
  );
};
