import React, { useEffect, useState } from 'react';
import { logger } from '../debug/logger';
import type { VoyageMode } from '../engine/types';
import { useI18n } from '../i18n/I18nContext';
import type { PendingRequest } from '../net/gameSession';
import type { ConnectionState, TransportMode } from '../net/protocol';
import { loadLastPlayerName, type SavedSession } from '../net/sessionStore';
import { CompassIcon, CultLeaderIcon, PirateIcon, SailorIcon } from '../components/icons/GameIcons';
import { PwaInstallIcon } from '../components/PwaInstallTip';
import { APP_VERSION_LABEL } from '../version';

interface HomeScreenProps {
  connectionState: ConnectionState;
  pendingRequest: PendingRequest | null;
  error: string | null;
  transportMode: TransportMode;
  savedSession: SavedSession | null;
  initialJoinCode: string;
  showInstallBadge: boolean;
  canNativeInstall: boolean;
  onHost: (name: string, voyageMode: VoyageMode) => void;
  onJoin: (roomCode: string, name: string) => void;
  onResume: () => void;
  onDiscardSaved: () => void;
  onOpenAid: () => void;
  onClearError: () => void;
  onOpenLogs: () => void;
  onInstallBadgeClick: () => void;
}

export const HomeScreen: React.FC<HomeScreenProps> = ({
  connectionState,
  pendingRequest,
  error,
  transportMode,
  savedSession,
  initialJoinCode,
  showInstallBadge,
  canNativeInstall,
  onHost,
  onJoin,
  onResume,
  onDiscardSaved,
  onOpenAid,
  onClearError,
  onOpenLogs,
  onInstallBadgeClick,
}) => {
  const { t } = useI18n();
  const [mode, setMode] = useState<'host' | 'join'>(initialJoinCode ? 'join' : 'host');
  const [name, setName] = useState<string>(() => loadLastPlayerName());
  const [roomCode, setRoomCode] = useState<string>(initialJoinCode);
  const [voyageMode, setVoyageMode] = useState<VoyageMode>('short');
  const [activeSubmitSource, setActiveSubmitSource] = useState<'form' | 'resume' | null>(null);

  const isAwaitingResponse =
    connectionState === 'connecting' || pendingRequest?.kind === 'join';
  const awaitingLabel =
    connectionState === 'connecting' ? t('connConnecting') : t('awaitingHostResponse');

  useEffect(() => {
    if (!isAwaitingResponse) {
      setActiveSubmitSource(null);
    }
  }, [isAwaitingResponse]);

  useEffect(() => {
    if (initialJoinCode) {
      setMode('join');
      setRoomCode(initialJoinCode);
    }
  }, [initialJoinCode]);

  const errorMessage = error
    ? error === 'room_not_found'
      ? t('errRoomNotFound')
      : error === 'room_full'
        ? t('errRoomFull')
        : error === 'game_in_progress'
          ? t('errGameInProgress')
          : error === 'room_closed'
            ? t('errRoomClosed')
            : error === 'removed_by_host'
              ? t('errRemovedByHost')
              : `${t('errGeneric')} (${error})`
    : null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isAwaitingResponse) return;
    onClearError();
    if (!name.trim()) {
      logger.warn('UI', 'HomeScreen form submit ignored: empty player name', { mode });
      return;
    }
    if (mode === 'host') {
      logger.info('UI', 'User submitted Host Room form', {
        name: name.trim(),
        voyageMode,
        transportMode,
      });
      setActiveSubmitSource('form');
      onHost(name.trim(), voyageMode);
    } else {
      if (!roomCode.trim()) {
        logger.warn('UI', 'HomeScreen join submit ignored: empty room code');
        return;
      }
      logger.info('UI', 'User submitted Join Room form', {
        roomCode: roomCode.trim(),
        name: name.trim(),
        transportMode,
      });
      setActiveSubmitSource('form');
      onJoin(roomCode.trim(), name.trim());
    }
  };

  return (
    <div className="screen-enter">
      {/* Hero Banner */}
      <div className="parchment-card brass center hero-card">
        <div className="hero-emblems">
          <SailorIcon size={40} />
          <CultLeaderIcon size={54} />
          <PirateIcon size={40} />
        </div>
        <h1 className="hero-title">{t('appTitle')}</h1>
        <div className="hero-subtitle">{t('appSubtitle')}</div>
        <p className="muted" style={{ margin: 0 }}>
          {t('tagline')}
        </p>
      </div>

      {transportMode === 'local' && (
        <div className="notice-box ocean small-text">{t('localModeBanner')}</div>
      )}

      {errorMessage && (
        <div className="notice-box" role="alert" data-testid="home-error">
          <div>{errorMessage}</div>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            style={{ marginTop: '0.45rem' }}
            onClick={onOpenLogs}
          >
            {t('openLogsInline')}
          </button>
        </div>
      )}

      {!errorMessage && connectionState === 'reconnecting' && (
        <div className="notice-box gold small-text" role="status" data-testid="home-reconnecting">
          <div>{t('reconnectingBanner')}</div>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            style={{ marginTop: '0.45rem' }}
            onClick={onOpenLogs}
          >
            {t('openLogsInline')}
          </button>
        </div>
      )}

      {savedSession && (
        <div className="parchment-card brass" aria-busy={isAwaitingResponse} data-testid="resume-session-card">
          <div style={{ fontFamily: 'var(--font-display)', fontWeight: 700, marginBottom: '0.25rem' }}>
            {t('resumeTitle')}
          </div>
          <p className="small-text" style={{ margin: '0 0 0.7rem' }}>
            {t('resumeDesc', {
              code: savedSession.roomCode,
              name: savedSession.playerName,
              role: savedSession.role === 'host' ? t('roleHost') : t('roleCrew'),
            })}
          </p>
          <div className="row-gap">
            <button
              type="button"
              className="btn btn-gold"
              style={{ flex: 1 }}
              disabled={isAwaitingResponse}
              onClick={() => {
                if (isAwaitingResponse) return;
                setActiveSubmitSource('resume');
                onResume();
              }}
              data-testid="resume-session-btn"
            >
              {isAwaitingResponse && activeSubmitSource === 'resume' ? (
                <>
                  <span className="btn-spinner" aria-hidden="true" />
                  <span>{awaitingLabel}</span>
                </>
              ) : (
                t('resumeBtn')
              )}
            </button>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              disabled={isAwaitingResponse}
              onClick={onDiscardSaved}
            >
              {t('discardBtn')}
            </button>
          </div>
        </div>
      )}

      {/* Host / Join Switcher */}
      <div className="parchment-card" aria-busy={isAwaitingResponse}>
        <div className="pill-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'host'}
            className={mode === 'host' ? 'active' : ''}
            disabled={isAwaitingResponse}
            onClick={() => {
              setMode('host');
              onClearError();
            }}
            data-testid="mode-host-tab"
          >
            {t('hostGame')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'join'}
            className={mode === 'join' ? 'active' : ''}
            disabled={isAwaitingResponse}
            onClick={() => {
              setMode('join');
              onClearError();
            }}
            data-testid="mode-join-tab"
          >
            {t('joinGame')}
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="field">
            <label htmlFor="player-name-input">{t('yourName')}</label>
            <input
              id="player-name-input"
              type="text"
              maxLength={24}
              autoComplete="nickname"
              placeholder={t('namePlaceholder')}
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={isAwaitingResponse}
              required
              data-testid="player-name-input"
            />
          </div>

          {mode === 'join' ? (
            <div className="field">
              <label htmlFor="room-code-input">{t('roomCode')}</label>
              <input
                id="room-code-input"
                type="text"
                maxLength={8}
                autoCapitalize="characters"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                className="room-code-input"
                placeholder={t('roomCodePlaceholder')}
                value={roomCode}
                onChange={(e) => setRoomCode(e.target.value.toUpperCase())}
                disabled={isAwaitingResponse}
                required
                data-testid="room-code-input"
              />
            </div>
          ) : (
            <div className="field">
              <label>{t('voyageModeTitle')}</label>
              <div className="action-grid" role="radiogroup" aria-label={t('voyageModeTitle')}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={voyageMode === 'short'}
                  className={`action-tile ${voyageMode === 'short' ? 'selected' : ''}`}
                  disabled={isAwaitingResponse}
                  onClick={() => setVoyageMode('short')}
                >
                  <span>{t('voyageShort')}</span>
                  <span
                    className="muted"
                    style={{ fontSize: '0.74rem', fontFamily: 'var(--font-body)', fontWeight: 400 }}
                  >
                    {t('voyageShortHint')}
                  </span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={voyageMode === 'long'}
                  className={`action-tile ${voyageMode === 'long' ? 'selected' : ''}`}
                  disabled={isAwaitingResponse}
                  onClick={() => setVoyageMode('long')}
                >
                  <span>{t('voyageLong')}</span>
                  <span
                    className="muted"
                    style={{ fontSize: '0.74rem', fontFamily: 'var(--font-body)', fontWeight: 400 }}
                  >
                    {t('voyageLongHint')}
                  </span>
                </button>
              </div>
            </div>
          )}

          <button
            type="submit"
            className="btn btn-primary btn-block"
            disabled={
              isAwaitingResponse ||
              !name.trim() ||
              (mode === 'join' && !roomCode.trim())
            }
            data-testid={mode === 'host' ? 'create-room-btn' : 'join-room-btn'}
          >
            {isAwaitingResponse && activeSubmitSource !== 'resume' ? (
              <>
                <span className="btn-spinner" aria-hidden="true" />
                <span>{awaitingLabel}</span>
              </>
            ) : mode === 'host' ? (
              t('createRoomBtn')
            ) : (
              t('joinRoomBtn')
            )}
          </button>
        </form>
      </div>

      {/* Offline Player Aid Shortcut */}
      <button
        type="button"
        className="btn btn-outline btn-block"
        onClick={onOpenAid}
        data-testid="open-offline-aid-btn"
      >
        <CompassIcon size={22} />
        {t('openPlayerAid')}
      </button>

      {showInstallBadge && (
        <div className="pwa-home-badge-wrap">
          <button
            type="button"
            className="pwa-home-badge-btn"
            onClick={onInstallBadgeClick}
            data-testid="home-pwa-install-badge"
          >
            <span className="pwa-tip-badge">
              <PwaInstallIcon size={12} />
              <span>{t('pwaTipBadge')}</span>
            </span>
            <span>{canNativeInstall ? t('pwaInstallNowBtn') : t('pwaHomeBadgeBtn')}</span>
            <span aria-hidden="true">→</span>
          </button>
        </div>
      )}

      <footer
        className="app-version-footer"
        aria-label={`${t('appVersionLabel')} ${APP_VERSION_LABEL}`}
        data-testid="home-app-version"
      >
        <span className="app-version-mono">{APP_VERSION_LABEL}</span>
      </footer>
    </div>
  );
};
