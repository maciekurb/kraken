import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { logger, updateDiagnosticContext } from '../debug/logger';
import {
  acknowledgeRitualResult,
  addOrReconnectPlayer,
  cancelActivePhase,
  completeCabinSearch,
  completeFlogging,
  createLobbyState,
  dismissFeedKrakenNotice,
  forceAdvanceRitual,
  markPlayerOverboard,
  movePlayerSeat,
  pickFloggingCard,
  projectPlayerView,
  removePlayerFromLobby,
  resetToLobby,
  selectCabinSearchTarget,
  selectCutTongueTarget,
  selectFeedKrakenTarget,
  selectFloggingTarget,
  setCurrentCaptain,
  setEnlightenmentCommandTeam,
  setPlayerConnected,
  setVoyageMode,
  startCabinSearch,
  startCultRitualFromDeck,
  startCultRitualManual,
  startCutTongue,
  startFeedKraken,
  startFlogging,
  startGame,
  submitRitualAction,
  triggerGameEnd,
  type RitualSubmissionPayload,
} from '../engine/gameEngine';
import type {
  CommandTeamIds,
  HostGameState,
  PlayerView,
  RitualType,
  VoyageMode,
  WinningFaction,
} from '../engine/types';
import { LocalClientTransport, LocalHostTransport } from './localTransport';
import { NostrClientTransport, NostrHostTransport } from './nostrTransport';
import {
  generateActionId,
  generateRoomCode,
  normalizeRoomCode,
  type ClientAction,
  type ConnectionState,
  type TransportMode,
} from './protocol';
import {
  clearRoomIdentity,
  clearSession,
  detectTransportMode,
  getOrCreateRoomIdentity,
  loadHostState,
  loadSession,
  saveHostState,
  saveSession,
  type SavedSession,
} from './sessionStore';
import type { ClientTransport, HostTransport } from './transport';

const MAX_PROCESSED_ACTION_IDS = 64;
export const ACTION_RETRY_DELAYS_MS = [4000, 8000] as const;
export const ACTION_TIMEOUT_MS = 12_000;
export const SLOW_ACTION_RESPONSE_MS = 2000;
export const SLOW_JOIN_RESPONSE_MS = 3000;

export interface PendingRequest {
  kind: 'join' | 'action';
  actionType?: ClientAction['type'];
  actionId?: string;
  startedAt: number;
}

export function getPhaseSignature(view: PlayerView | null): string {
  if (!view) return 'none';
  if (!view.activePhase) return `${view.phase}:none`;
  if (view.activePhase.type === 'cult_ritual') {
    return `${view.phase}:${view.activePhase.type}:${view.activePhase.ritualType}:${view.activePhase.step}`;
  }
  return `${view.phase}:${view.activePhase.type}:${view.activePhase.step}`;
}

export function isActionSatisfiedByView(
  actionType: ClientAction['type'],
  phaseSignatureBefore: string,
  nextView: PlayerView
): boolean {
  if (actionType === 'ritual_submit') {
    return (
      nextView.activePhase?.type !== 'cult_ritual' ||
      nextView.activePhase.step !== 'acting' ||
      nextView.activePhase.hasSubmitted
    );
  }
  if (actionType === 'ritual_acknowledge') {
    return (
      nextView.activePhase?.type !== 'cult_ritual' ||
      nextView.activePhase.step !== 'result' ||
      nextView.activePhase.hasAcknowledged
    );
  }
  return getPhaseSignature(nextView) !== phaseSignatureBefore;
}

export interface HostActions {
  setVoyageMode: (mode: VoyageMode) => void;
  removePlayer: (playerId: string) => void;
  movePlayerSeat: (playerId: string, direction: -1 | 1) => void;
  startGame: () => void;
  resetToLobby: () => void;
  setCurrentCaptain: (captainId: string) => void;
  cancelActivePhase: () => void;
  startCabinSearch: (captainId?: string) => void;
  startFlogging: (captainId?: string) => void;
  startCutTongue: (captainId?: string) => void;
  startFeedKraken: (captainId?: string) => void;
  markPlayerOverboard: (targetId: string) => void;
  startCultRitualFromDeck: () => void;
  startCultRitualManual: (ritualType: RitualType) => void;
  setEnlightenmentCommandTeam: (team: CommandTeamIds) => void;
  forceAdvanceRitual: () => void;
  triggerGameEnd: (
    faction: WinningFaction,
    reason: 'port' | 'kraken_space' | 'cult_leader_fed'
  ) => void;
}

export interface PlayerActions {
  cabinSearchSelectTarget: (targetId: string) => void;
  cabinSearchComplete: () => void;
  floggingSelectTarget: (targetId: string) => void;
  floggingPickCard: (cardIndex: 0 | 1) => void;
  floggingComplete: () => void;
  cutTongueSelectTarget: (targetId: string) => void;
  feedKrakenSelectTarget: (targetId: string) => void;
  feedKrakenDismiss: () => void;
  submitRitual: (payload: RitualSubmissionPayload) => void;
  acknowledgeRitual: () => void;
}

export interface GameSession {
  view: PlayerView | null;
  hostPubkey: string | null;
  connectionState: ConnectionState;
  pendingRequest: PendingRequest | null;
  error: string | null;
  transportMode: TransportMode;
  savedSession: SavedSession | null;
  clearError: () => void;
  hostRoom: (hostName: string, voyageMode?: VoyageMode, customRoomCode?: string) => void;
  joinRoom: (
    roomCode: string,
    playerName: string,
    existingPlayerId?: string,
    expectedHostPubkey?: string
  ) => void;
  resumeSavedSession: () => void;
  discardSavedSession: () => void;
  leaveRoom: () => void;
  hostActions: HostActions;
  playerActions: PlayerActions;
}

function applyClientAction(
  state: HostGameState,
  actorId: string,
  action: ClientAction
): HostGameState {
  const actor = state.players.find((p) => p.id === actorId);
  if (!actor) {
    logger.warn('ENGINE', 'applyClientAction ignored: unknown actor', {
      actorId,
      actionType: action.type,
    });
    return state;
  }

  const isHostOrCaptain = (captainId?: string) => actor.isHost || actor.id === captainId;

  logger.debug('ENGINE', 'Applying client action', {
    actorId,
    actorName: actor.name,
    isHost: actor.isHost,
    actionType: action.type,
    activePhase: state.activePhase?.type ?? null,
    activeStep: state.activePhase?.step ?? null,
  });

  switch (action.type) {
    case 'cabin_search_select_target':
      if (state.activePhase?.type === 'cabin_search' && isHostOrCaptain(state.activePhase.captainId)) {
        return selectCabinSearchTarget(state, action.targetId);
      }
      return state;
    case 'cabin_search_complete':
      if (state.activePhase?.type === 'cabin_search' && isHostOrCaptain(state.activePhase.captainId)) {
        return completeCabinSearch(state);
      }
      return state;
    case 'flogging_select_target':
      if (state.activePhase?.type === 'flogging' && isHostOrCaptain(state.activePhase.captainId)) {
        return selectFloggingTarget(state, action.targetId);
      }
      return state;
    case 'flogging_pick_card':
      if (state.activePhase?.type === 'flogging' && isHostOrCaptain(state.activePhase.captainId)) {
        return pickFloggingCard(state, action.cardIndex);
      }
      return state;
    case 'flogging_complete':
      if (state.activePhase?.type === 'flogging' && isHostOrCaptain(state.activePhase.captainId)) {
        return completeFlogging(state);
      }
      return state;
    case 'cut_tongue_select_target':
      if (state.activePhase?.type === 'cut_tongue' && isHostOrCaptain(state.activePhase.captainId)) {
        return selectCutTongueTarget(state, action.targetId);
      }
      return state;
    case 'feed_kraken_select_target':
      if (state.activePhase?.type === 'feed_kraken' && isHostOrCaptain(state.activePhase.captainId)) {
        return selectFeedKrakenTarget(state, action.targetId);
      }
      return state;
    case 'feed_kraken_dismiss':
      if (state.activePhase?.type === 'feed_kraken' && isHostOrCaptain(state.activePhase.captainId)) {
        return dismissFeedKrakenNotice(state);
      }
      return state;
    case 'ritual_submit':
      return submitRitualAction(state, actorId, action.payload);
    case 'ritual_acknowledge':
      return acknowledgeRitualResult(state, actorId);
    default:
      return state;
  }
}

interface InFlightClientAction {
  actionId: string;
  actionType: ClientAction['type'];
  action: ClientAction;
  startedAt: number;
  phaseSignature: string;
  retries: number;
  retryTimers: Array<ReturnType<typeof setTimeout>>;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
}

export function useGameSession(): GameSession {
  const transportMode = useMemo(() => detectTransportMode(), []);
  const [view, setView] = useState<PlayerView | null>(null);
  const [hostPubkey, setHostPubkey] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('disconnected');
  const [pendingRequest, setPendingRequest] = useState<PendingRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedSession, setSavedSession] = useState<SavedSession | null>(() =>
    loadSession(transportMode)
  );

  // Authoritative host state lives in a ref so it is NEVER accidentally rendered directly;
  // only the projected PlayerView for hostPlayerId goes into React state!
  const hostStateRef = useRef<HostGameState | null>(null);
  const hostPlayerIdRef = useRef<string | null>(null);
  const hostTransportRef = useRef<HostTransport | null>(null);
  const hostStateVersionRef = useRef<number>(1);
  const peerKeyToPlayerIdRef = useRef<Map<string, string>>(new Map());
  const playerIdToPeerKeyRef = useRef<Map<string, string>>(new Map());
  const lastAckActionIdByPlayerRef = useRef<Map<string, string>>(new Map());
  const processedActionIdsRef = useRef<Set<string>>(new Set());
  const processedActionOrderRef = useRef<string[]>([]);

  const clientTransportRef = useRef<ClientTransport | null>(null);
  const clientPlayerIdRef = useRef<string | null>(null);
  const clientNameRef = useRef<string>('');
  const clientRoomCodeRef = useRef<string>('');
  const clientJoinedRef = useRef<boolean>(false);
  const clientStateVersionRef = useRef<number>(0);

  const viewRef = useRef<PlayerView | null>(null);
  const connectionStateRef = useRef<ConnectionState>('disconnected');
  const pendingActionRef = useRef<InFlightClientAction | null>(null);
  const resyncSentAtRef = useRef<number | null>(null);

  const hiddenAtRef = useRef<number | null>(null);

  viewRef.current = view;
  connectionStateRef.current = connectionState;

  const clearPendingAction = useCallback(() => {
    const pending = pendingActionRef.current;
    if (pending) {
      for (const t of pending.retryTimers) clearTimeout(t);
      if (pending.timeoutTimer) clearTimeout(pending.timeoutTimer);
      pendingActionRef.current = null;
    }
    setPendingRequest((curr) => (curr?.kind === 'action' ? null : curr));
  }, []);

  useEffect(() => {
    updateDiagnosticContext({
      transportMode,
      connectionState,
      error,
      roomCode: view?.roomCode ?? (clientRoomCodeRef.current || null),
      phase: view?.phase ?? null,
      playerCount: view?.players.length ?? 0,
      playerId: view?.me.id ?? clientPlayerIdRef.current ?? hostPlayerIdRef.current ?? null,
      playerName: view?.me.name ?? (clientNameRef.current || null),
      role: hostStateRef.current ? 'host' : clientTransportRef.current ? 'client' : 'none',
    });
  }, [transportMode, connectionState, error, view]);

  const cleanupTransports = useCallback(() => {
    const hadHost = Boolean(hostTransportRef.current);
    const hadClient = Boolean(clientTransportRef.current);
    if (hadHost || hadClient) {
      logger.info('SESSION', 'Cleaning up active transports', { hadHost, hadClient });
    }
    clearPendingAction();
    setPendingRequest(null);
    resyncSentAtRef.current = null;
    if (hostTransportRef.current) {
      hostTransportRef.current.destroy();
      hostTransportRef.current = null;
    }
    if (clientTransportRef.current) {
      clientTransportRef.current.destroy();
      clientTransportRef.current = null;
    }
    peerKeyToPlayerIdRef.current.clear();
    playerIdToPeerKeyRef.current.clear();
    lastAckActionIdByPlayerRef.current.clear();
    processedActionIdsRef.current.clear();
    processedActionOrderRef.current = [];
    hostStateRef.current = null;
    hostPlayerIdRef.current = null;
    hostStateVersionRef.current = 1;
    clientPlayerIdRef.current = null;
    clientRoomCodeRef.current = '';
    clientJoinedRef.current = false;
    clientStateVersionRef.current = 0;
    setHostPubkey(null);
    updateDiagnosticContext({ relaysSummary: null });
  }, [clearPendingAction]);

  useEffect(() => {
    return () => {
      cleanupTransports();
    };
  }, [cleanupTransports]);

  // Unified iOS Safari / mobile lifecycle handler for BOTH Host and Client.
  // Immediately puts relay pool into VERIFYING mode (queuing outgoing replies instead of writing
  // into dying code-1006 sockets), probes liveness via EOSE, and replaces dead sockets.
  useEffect(() => {
    const triggerResume = (source: string) => {
      if (hostTransportRef.current) {
        logger.info('SESSION', `Host resumed (${source}) — verifying relay pool`);
        hostTransportRef.current.onAppResume?.();
      } else if (clientTransportRef.current) {
        logger.info('SESSION', `Client resumed (${source}) — verifying relay pool`);
        clientTransportRef.current.onAppResume?.();
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now();
        return;
      }
      if (document.visibilityState === 'visible') {
        const awayMs = hiddenAtRef.current ? Date.now() - hiddenAtRef.current : 0;
        hiddenAtRef.current = null;
        if (hostTransportRef.current || clientTransportRef.current) {
          triggerResume(`visibility:${awayMs}ms`);
        }
      }
    };

    const onPageShow = (ev: PageTransitionEvent) => {
      if (ev.persisted) {
        triggerResume('pageshow:persisted');
      }
    };

    const onOnline = () => {
      triggerResume('network:online');
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  const broadcastStateFromHost = useCallback(
    (nextState: HostGameState, options?: { skipPeerKey?: string }): number => {
      hostStateRef.current = nextState;
      hostStateVersionRef.current += 1;
      const stateVersion = hostStateVersionRef.current;
      saveHostState(transportMode, nextState);

      const hostId = hostPlayerIdRef.current;
      if (hostId) {
        setView(projectPlayerView(nextState, hostId));
      }

      const transport = hostTransportRef.current;
      if (!transport) return stateVersion;

      // Defensively prune any stale peer mappings for players no longer in state.players
      const activePlayerIds = new Set(nextState.players.map((p) => p.id));
      for (const [playerId, peerKey] of [...playerIdToPeerKeyRef.current.entries()]) {
        if (!activePlayerIds.has(playerId)) {
          playerIdToPeerKeyRef.current.delete(playerId);
          peerKeyToPlayerIdRef.current.delete(peerKey);
          lastAckActionIdByPlayerRef.current.delete(playerId);
          transport.forgetPeer?.(peerKey);
        }
      }

      const peerEntries = [...playerIdToPeerKeyRef.current.entries()];
      logger.debug('SESSION', 'Host broadcasting STATE_SYNC', {
        roomCode: nextState.roomCode,
        stateVersion,
        phase: nextState.phase,
        activePhase: nextState.activePhase?.type ?? null,
        activeStep: nextState.activePhase?.step ?? null,
        totalPlayers: nextState.players.length,
        connectedPeers: peerEntries.length,
      });

      for (const [playerId, peerKey] of peerEntries) {
        if (options?.skipPeerKey && peerKey === options.skipPeerKey) continue;
        const ackActionId = lastAckActionIdByPlayerRef.current.get(playerId);
        transport.sendToPeer(peerKey, {
          type: 'STATE_SYNC',
          stateVersion,
          view: projectPlayerView(nextState, playerId),
          ...(ackActionId ? { ackActionId } : {}),
        });
      }

      return stateVersion;
    },
    [transportMode]
  );

  const mutateHostState = useCallback(
    (updater: (current: HostGameState) => HostGameState, label = 'mutateHostState'): boolean => {
      const current = hostStateRef.current;
      if (!current) {
        logger.warn('SESSION', `Ignored ${label}: no hostStateRef`);
        return false;
      }
      const startedAt = Date.now();
      try {
        const next = updater(current);
        if (next !== current) {
          broadcastStateFromHost(next);
          const responseTimeMs = Math.max(0, Date.now() - startedAt);
          logger.info('ENGINE', `Host state updated (${label}, ${responseTimeMs}ms)`, {
            phase: `${current.phase}->${next.phase}`,
            players: `${current.players.length}->${next.players.length}`,
            activePhase: next.activePhase ? `${next.activePhase.type}:${next.activePhase.step}` : null,
            responseTimeMs,
          });
          return true;
        } else {
          logger.debug('ENGINE', `Host state unchanged (${label})`);
          return false;
        }
      } catch (err) {
        logger.error('ENGINE', `Host state mutation failed (${label})`, err);
        setError(err instanceof Error ? err.message : 'action_failed');
        return false;
      }
    },
    [broadcastStateFromHost]
  );

  const startHostWithState = useCallback(
    (initialState: HostGameState, hostId: string, savedSecretKeyHex?: string) => {
      cleanupTransports();
      setError(null);
      setConnectionState('connecting');

      const identity = getOrCreateRoomIdentity(
        transportMode,
        initialState.roomCode,
        hostId,
        savedSecretKeyHex
      );

      logger.info('SESSION', 'Starting host session', {
        roomCode: initialState.roomCode,
        hostId: identity.playerId,
        playerCount: initialState.players.length,
        phase: initialState.phase,
        voyageMode: initialState.voyageMode,
        transportMode,
      });

      hostPlayerIdRef.current = identity.playerId;
      hostStateRef.current = initialState;
      hostStateVersionRef.current = 1;

      const hostPlayer = initialState.players.find((p) => p.id === identity.playerId);
      const session: SavedSession = {
        role: 'host',
        roomCode: initialState.roomCode,
        playerId: identity.playerId,
        playerName: hostPlayer?.name ?? 'Captain',
        transportMode,
        secretKeyHex: identity.secretKeyHex,
      };
      saveSession(session);
      setSavedSession(session);
      saveHostState(transportMode, initialState);
      setView(projectPlayerView(initialState, identity.playerId));
      updateDiagnosticContext({
        role: 'host',
        roomCode: initialState.roomCode,
        playerId: identity.playerId,
        playerName: session.playerName,
      });

      const transport: HostTransport =
        transportMode === 'local' ? new LocalHostTransport() : new NostrHostTransport();
      hostTransportRef.current = transport;
      const hostStartAt = Date.now();

      transport.start(
        initialState.roomCode,
        {
          onReady: (readyRoomCode, pubkey) => {
            const responseTimeMs = Math.max(0, Date.now() - hostStartAt);
            updateDiagnosticContext({ lastResponseTimeMs: responseTimeMs });
            logger.info('SESSION', `Host transport ready & accepting joins (${responseTimeMs}ms)`, {
              roomCode: readyRoomCode,
              transportMode,
              hasHostPubkey: Boolean(pubkey),
              responseTimeMs,
            });
            setHostPubkey(pubkey ?? null);
            setConnectionState('connected');
            // Notify any already-waiting or sleeping clients that Host is live
            transport.broadcastAwake?.(hostStateVersionRef.current);
          },
          onMessage: (peerKey, msg) => {
            if (msg.type === 'HEARTBEAT') {
              const authenticatedPlayerId = peerKeyToPlayerIdRef.current.get(peerKey);
              if (authenticatedPlayerId && authenticatedPlayerId === msg.playerId) {
                const current = hostStateRef.current;
                const player = current?.players.find((p) => p.id === authenticatedPlayerId);
                if (player && !player.connected) {
                  mutateHostState(
                    (curr) => setPlayerConnected(curr, authenticatedPlayerId, true),
                    'heartbeatReconnect'
                  );
                }
              }
              return;
            }

            if (msg.type === 'RESYNC_REQ') {
              const current = hostStateRef.current;
              if (!current) return;

              let authenticatedPlayerId = peerKeyToPlayerIdRef.current.get(peerKey);
              // Allow seamless recovery if Host reloaded from localStorage (peerKey map cleared)
              if (!authenticatedPlayerId) {
                const existing = current.players.find((p) => p.id === msg.playerId);
                const boundPeer = playerIdToPeerKeyRef.current.get(msg.playerId);
                if (existing && !existing.isHost && (!boundPeer || boundPeer === peerKey)) {
                  authenticatedPlayerId = existing.id;
                  peerKeyToPlayerIdRef.current.set(peerKey, existing.id);
                  playerIdToPeerKeyRef.current.set(existing.id, peerKey);
                  if (!existing.connected) {
                    const updated = setPlayerConnected(current, existing.id, true);
                    broadcastStateFromHost(updated);
                    return;
                  }
                }
              }

              if (!authenticatedPlayerId || authenticatedPlayerId !== msg.playerId) {
                logger.warn('SESSION', 'Host ignored unauthenticated RESYNC_REQ', {
                  peerKeyPrefix: peerKey.slice(0, 12),
                  claimedPlayerId: msg.playerId,
                });
                return;
              }

              const currentState = hostStateRef.current;
              if (!currentState) return;
              logger.debug('SESSION', 'Host answering RESYNC_REQ with current STATE_SYNC', {
                playerId: authenticatedPlayerId,
                clientVersion: msg.lastStateVersion,
                hostVersion: hostStateVersionRef.current,
              });
              transport.sendToPeer(peerKey, {
                type: 'STATE_SYNC',
                stateVersion: hostStateVersionRef.current,
                view: projectPlayerView(currentState, authenticatedPlayerId),
              });
              return;
            }

            if (msg.type === 'JOIN') {
              const current = hostStateRef.current;
              if (!current) {
                logger.warn('SESSION', 'Host received JOIN but hostStateRef is null');
                return;
              }
              logger.info('SESSION', 'Host processing JOIN request', {
                peerKeyPrefix: peerKey.slice(0, 12),
                playerId: msg.playerId,
                name: msg.name,
                currentPhase: current.phase,
                currentPlayerCount: current.players.length,
              });

              const existingBefore = current.players.find((p) => p.id === msg.playerId);
              const res = addOrReconnectPlayer(current, msg.playerId, msg.name);
              if (!res.accepted) {
                logger.warn('SESSION', 'Host REJECTED JOIN request', {
                  peerKeyPrefix: peerKey.slice(0, 12),
                  playerId: msg.playerId,
                  name: msg.name,
                  reason: res.reason ?? 'join_rejected',
                });
                transport.sendToPeer(peerKey, {
                  type: 'JOIN_REJECTED',
                  reason: res.reason ?? 'join_rejected',
                });
                return;
              }

              // Map peerKey <-> playerId cleanly (forgetting stale peerKey if player changed key)
              const oldPeerKey = playerIdToPeerKeyRef.current.get(msg.playerId);
              if (oldPeerKey && oldPeerKey !== peerKey) {
                logger.info('SESSION', 'Replacing old peerKey mapping for reconnecting player', {
                  playerId: msg.playerId,
                  oldPeerKeyPrefix: oldPeerKey.slice(0, 12),
                  newPeerKeyPrefix: peerKey.slice(0, 12),
                });
                peerKeyToPlayerIdRef.current.delete(oldPeerKey);
                transport.forgetPeer?.(oldPeerKey);
              }
              peerKeyToPlayerIdRef.current.set(peerKey, msg.playerId);
              playerIdToPeerKeyRef.current.set(msg.playerId, peerKey);

              const rosterChanged =
                !existingBefore ||
                !existingBefore.connected ||
                existingBefore.name !==
                  res.state.players.find((p) => p.id === msg.playerId)?.name;

              const stateVersion = rosterChanged
                ? broadcastStateFromHost(res.state, { skipPeerKey: peerKey })
                : hostStateVersionRef.current;

              logger.info('SESSION', 'Host ACCEPTED JOIN — sending JOIN_ACCEPTED', {
                peerKeyPrefix: peerKey.slice(0, 12),
                playerId: msg.playerId,
                stateVersion,
                rosterChanged,
                newPlayerCount: res.state.players.length,
              });

              transport.sendToPeer(peerKey, {
                type: 'JOIN_ACCEPTED',
                playerId: msg.playerId,
                stateVersion,
                view: projectPlayerView(res.state, msg.playerId),
              });
              return;
            }

            if (msg.type === 'ACTION') {
              const authenticatedPlayerId = peerKeyToPlayerIdRef.current.get(peerKey);
              if (!authenticatedPlayerId || authenticatedPlayerId !== msg.playerId) {
                logger.warn('SESSION', 'Host rejected unauthenticated ACTION', {
                  peerKeyPrefix: peerKey.slice(0, 12),
                  claimedPlayerId: msg.playerId,
                  authenticatedPlayerId: authenticatedPlayerId ?? null,
                  actionType: msg.action.type,
                });
                return;
              }
              if (msg.actionId) {
                lastAckActionIdByPlayerRef.current.set(authenticatedPlayerId, msg.actionId);
              }
              if (msg.actionId && processedActionIdsRef.current.has(msg.actionId)) {
                logger.debug('SESSION', 'Re-sending STATE_SYNC ACK for duplicate retransmitted ACTION', {
                  actionId: msg.actionId,
                  actionType: msg.action.type,
                });
                const currentState = hostStateRef.current;
                if (currentState) {
                  transport.sendToPeer(peerKey, {
                    type: 'STATE_SYNC',
                    stateVersion: hostStateVersionRef.current,
                    view: projectPlayerView(currentState, authenticatedPlayerId),
                    ackActionId: msg.actionId,
                  });
                }
                return;
              }
              if (msg.actionId) {
                processedActionIdsRef.current.add(msg.actionId);
                processedActionOrderRef.current.push(msg.actionId);
                while (processedActionOrderRef.current.length > MAX_PROCESSED_ACTION_IDS) {
                  const oldest = processedActionOrderRef.current.shift();
                  if (oldest) processedActionIdsRef.current.delete(oldest);
                }
              }
              const changed = mutateHostState(
                (curr) => applyClientAction(curr, authenticatedPlayerId, msg.action),
                `clientAction:${msg.action.type}`
              );
              // Even when an action is a no-op (e.g. phase race), send an ACK STATE_SYNC so the client unblocks
              if (!changed && msg.actionId) {
                const currentState = hostStateRef.current;
                if (currentState) {
                  transport.sendToPeer(peerKey, {
                    type: 'STATE_SYNC',
                    stateVersion: hostStateVersionRef.current,
                    view: projectPlayerView(currentState, authenticatedPlayerId),
                    ackActionId: msg.actionId,
                  });
                }
              }
            }
          },
          onPeerDisconnect: (peerKey) => {
            const pid = peerKeyToPlayerIdRef.current.get(peerKey);
            logger.warn('SESSION', 'Host observed peer disconnect', {
              peerKeyPrefix: peerKey.slice(0, 12),
              playerId: pid ?? null,
            });
            if (!pid) return;
            peerKeyToPlayerIdRef.current.delete(peerKey);
            if (playerIdToPeerKeyRef.current.get(pid) === peerKey) {
              playerIdToPeerKeyRef.current.delete(pid);
            }
            mutateHostState((curr) => setPlayerConnected(curr, pid, false), 'peerDisconnect');
          },
          onError: (err) => {
            logger.error('SESSION', 'Host transport reported error', { error: err });
            setError(err);
            setConnectionState('error');
          },
        },
        {
          secretKeyHex: identity.secretKeyHex,
        }
      );
    },
    [broadcastStateFromHost, cleanupTransports, mutateHostState, transportMode]
  );

  const hostRoom = useCallback(
    (hostName: string, voyageMode: VoyageMode = 'short', customRoomCode?: string) => {
      const code = normalizeRoomCode(customRoomCode || generateRoomCode(4)).slice(0, 8);
      const identity = getOrCreateRoomIdentity(transportMode, code);
      logger.info('SESSION', 'hostRoom() called', {
        hostName,
        voyageMode,
        roomCode: code,
        hostId: identity.playerId,
      });
      const initial = createLobbyState(code, identity.playerId, hostName, voyageMode);
      startHostWithState(initial, identity.playerId, identity.secretKeyHex);
    },
    [startHostWithState, transportMode]
  );

  const joinRoom = useCallback(
    (
      roomCode: string,
      playerName: string,
      existingPlayerId?: string,
      expectedHostPubkey?: string
    ) => {
      cleanupTransports();
      setError(null);
      const cleanCode = normalizeRoomCode(roomCode);
      const cleanName = playerName.trim() || 'Sailor';

      // Reuse stable per-room playerId + secretKeyHex so retries never create ghost duplicates!
      const identity = getOrCreateRoomIdentity(transportMode, cleanCode, existingPlayerId);
      const playerId = identity.playerId;

      logger.info('SESSION', 'joinRoom() called', {
        cleanCode,
        playerName: cleanName,
        playerId,
        isReconnect: Boolean(existingPlayerId),
        hasExpectedHostPubkey: Boolean(expectedHostPubkey),
        transportMode,
      });

      clientPlayerIdRef.current = playerId;
      clientNameRef.current = cleanName;
      clientRoomCodeRef.current = cleanCode;
      clientJoinedRef.current = false;
      clientStateVersionRef.current = 0;

      const baseSession: SavedSession = {
        role: 'client',
        roomCode: cleanCode,
        playerId,
        playerName: cleanName,
        transportMode,
        secretKeyHex: identity.secretKeyHex,
        ...(expectedHostPubkey ? { hostPubkey: expectedHostPubkey } : {}),
      };
      saveSession(baseSession);
      setSavedSession(baseSession);
      updateDiagnosticContext({
        role: 'client',
        roomCode: cleanCode,
        playerId,
        playerName: cleanName,
      });

      const transport: ClientTransport =
        transportMode === 'local' ? new LocalClientTransport() : new NostrClientTransport();
      clientTransportRef.current = transport;

      const joinStartedAt = Date.now();
      let joinSentAt: number | null = null;
      let joinTimingLogged = false;
      setPendingRequest({ kind: 'join', startedAt: joinStartedAt });

      transport.connect(
        cleanCode,
        {
          onStateChange: (state) => {
            logger.info('SESSION', `Client connectionState -> ${state}`, {
              roomCode: cleanCode,
              playerId,
            });
            setConnectionState(state);
            if (state === 'error' || state === 'disconnected') {
              setPendingRequest((curr) => (curr?.kind === 'join' ? null : curr));
            }
            if (state === 'connected') {
              if (!clientJoinedRef.current) {
                const connectMs = Math.max(0, Date.now() - joinStartedAt);
                joinSentAt = Date.now();
                logger.info('SESSION', `Client connected (${connectMs}ms) — sending idempotent JOIN handshake`, {
                  roomCode: cleanCode,
                  playerId,
                  name: cleanName,
                  connectMs,
                });
                transport.send({
                  type: 'JOIN',
                  playerId,
                  name: cleanName,
                });
              } else {
                resyncSentAtRef.current = Date.now();
                logger.info('SESSION', 'Client reconnected — sending RESYNC_REQ', {
                  roomCode: cleanCode,
                  playerId,
                  lastStateVersion: clientStateVersionRef.current,
                });
                transport.send({
                  type: 'RESYNC_REQ',
                  playerId,
                  lastStateVersion: clientStateVersionRef.current,
                });
              }
            }
          },
          onMessage: (msg) => {
            if (msg.type === 'JOIN_ACCEPTED') {
              const now = Date.now();
              const totalResponseTimeMs = Math.max(0, now - joinStartedAt);
              const handshakeMs = joinSentAt ? Math.max(0, now - joinSentAt) : totalResponseTimeMs;
              if (!joinTimingLogged) {
                joinTimingLogged = true;
                updateDiagnosticContext({ lastResponseTimeMs: handshakeMs });
                const isSlow = totalResponseTimeMs >= SLOW_JOIN_RESPONSE_MS;
                (isSlow ? logger.warn : logger.info)(
                  'SESSION',
                  `Join response received: JOIN_ACCEPTED (handshake: ${handshakeMs}ms, total: ${totalResponseTimeMs}ms)`,
                  {
                    playerId: msg.playerId,
                    roomCode: msg.view.roomCode,
                    stateVersion: msg.stateVersion,
                    phase: msg.view.phase,
                    playerCount: msg.view.players.length,
                    handshakeMs,
                    totalResponseTimeMs,
                  }
                );
              }
              clientJoinedRef.current = true;
              clientStateVersionRef.current = Math.max(
                clientStateVersionRef.current,
                msg.stateVersion
              );
              setPendingRequest((curr) => (curr?.kind === 'join' ? null : curr));
              setError(null);
              setView(msg.view);
            } else if (msg.type === 'STATE_SYNC') {
              if (msg.stateVersion < clientStateVersionRef.current) {
                logger.debug('SESSION', 'Ignored stale out-of-order STATE_SYNC', {
                  receivedVersion: msg.stateVersion,
                  currentVersion: clientStateVersionRef.current,
                });
                return;
              }
              const now = Date.now();
              if (!clientJoinedRef.current && !joinTimingLogged) {
                joinTimingLogged = true;
                const totalResponseTimeMs = Math.max(0, now - joinStartedAt);
                const handshakeMs = joinSentAt ? Math.max(0, now - joinSentAt) : totalResponseTimeMs;
                updateDiagnosticContext({ lastResponseTimeMs: handshakeMs });
                logger.info(
                  'SESSION',
                  `Join response received via STATE_SYNC (handshake: ${handshakeMs}ms, total: ${totalResponseTimeMs}ms)`,
                  {
                    roomCode: msg.view.roomCode,
                    stateVersion: msg.stateVersion,
                    handshakeMs,
                    totalResponseTimeMs,
                  }
                );
              }
              clientJoinedRef.current = true;
              clientStateVersionRef.current = msg.stateVersion;
              setPendingRequest((curr) => (curr?.kind === 'join' ? null : curr));

              if (resyncSentAtRef.current !== null) {
                const resyncMs = Math.max(0, now - resyncSentAtRef.current);
                resyncSentAtRef.current = null;
                updateDiagnosticContext({ lastResponseTimeMs: resyncMs });
                const isSlowResync = resyncMs >= SLOW_ACTION_RESPONSE_MS;
                (isSlowResync ? logger.warn : logger.info)(
                  'SESSION',
                  `Resync response received (${resyncMs}ms)`,
                  {
                    stateVersion: msg.stateVersion,
                    responseTimeMs: resyncMs,
                  }
                );
              }

              const pending = pendingActionRef.current;
              if (pending) {
                const matchedByAck = Boolean(msg.ackActionId && msg.ackActionId === pending.actionId);
                const matchedByState =
                  !matchedByAck &&
                  isActionSatisfiedByView(pending.actionType, pending.phaseSignature, msg.view);
                if (matchedByAck || matchedByState) {
                  const responseTimeMs = Math.max(0, now - pending.startedAt);
                  clearPendingAction();
                  updateDiagnosticContext({ lastResponseTimeMs: responseTimeMs });
                  const isSlow = responseTimeMs >= SLOW_ACTION_RESPONSE_MS;
                  (isSlow ? logger.warn : logger.info)(
                    'SESSION',
                    `${isSlow ? 'Slow action response' : 'Action response received'}: ${pending.actionType} (${responseTimeMs}ms)`,
                    {
                      actionType: pending.actionType,
                      actionId: pending.actionId,
                      responseTimeMs,
                      stateVersion: msg.stateVersion,
                      matchedBy: matchedByAck ? 'ack' : 'state_change',
                      retries: pending.retries,
                    }
                  );
                }
              }

              logger.debug('SESSION', 'Client received STATE_SYNC', {
                roomCode: msg.view.roomCode,
                stateVersion: msg.stateVersion,
                phase: msg.view.phase,
                activePhase: msg.view.activePhase?.type ?? null,
                playerCount: msg.view.players.length,
                ackActionId: msg.ackActionId ?? null,
              });
              setView(msg.view);
            } else if (msg.type === 'HOST_AWAKE') {
              if (!clientJoinedRef.current) {
                joinSentAt = Date.now();
                logger.info('SESSION', 'Observed HOST_AWAKE while waiting — resending JOIN');
                transport.send({
                  type: 'JOIN',
                  playerId,
                  name: cleanName,
                });
              } else if (msg.stateVersion > clientStateVersionRef.current) {
                resyncSentAtRef.current = Date.now();
                logger.info('SESSION', 'Observed newer HOST_AWAKE — requesting RESYNC_REQ', {
                  hostVersion: msg.stateVersion,
                  localVersion: clientStateVersionRef.current,
                });
                transport.send({
                  type: 'RESYNC_REQ',
                  playerId,
                  lastStateVersion: clientStateVersionRef.current,
                });
              }
            } else if (msg.type === 'KICKED') {
              logger.warn('SESSION', 'Client was removed by Host (KICKED)', {
                reason: msg.reason,
              });
              setError(msg.reason);
              cleanupTransports();
              clearSession(transportMode);
              clearRoomIdentity(transportMode, cleanCode);
              setSavedSession(null);
              setView(null);
              setConnectionState('disconnected');
            } else if (msg.type === 'JOIN_REJECTED') {
              const totalResponseTimeMs = Math.max(0, Date.now() - joinStartedAt);
              logger.error('SESSION', `Client received JOIN_REJECTED (${totalResponseTimeMs}ms)`, {
                reason: msg.reason,
                responseTimeMs: totalResponseTimeMs,
              });
              setError(msg.reason);
              setConnectionState('error');
              cleanupTransports();
              clearSession(transportMode);
              clearRoomIdentity(transportMode, cleanCode);
              setSavedSession(null);
            } else if (msg.type === 'ROOM_CLOSED') {
              logger.warn('SESSION', 'Client received ROOM_CLOSED from host');
              setError('room_closed');
              cleanupTransports();
              clearSession(transportMode);
              clearRoomIdentity(transportMode, cleanCode);
              setSavedSession(null);
              setView(null);
              setConnectionState('disconnected');
            }
          },
          onError: (err) => {
            const elapsedMs = !clientJoinedRef.current ? Math.max(0, Date.now() - joinStartedAt) : undefined;
            logger.error(
              'SESSION',
              elapsedMs !== undefined
                ? `Client transport reported error (${elapsedMs}ms)`
                : 'Client transport reported error',
              {
                roomCode: cleanCode,
                error: err,
                ...(elapsedMs !== undefined ? { responseTimeMs: elapsedMs } : {}),
              }
            );
            setPendingRequest((curr) => (curr?.kind === 'join' ? null : curr));
            setError(err);
          },
        },
        {
          secretKeyHex: identity.secretKeyHex,
          expectedHostPubkey,
          onHostPubkeyLearned: (learnedPubkey) => {
            const updated: SavedSession = { ...baseSession, hostPubkey: learnedPubkey };
            saveSession(updated);
            setSavedSession(updated);
          },
        }
      );
    },
    [clearPendingAction, cleanupTransports, transportMode]
  );

  const resumeSavedSession = useCallback(() => {
    const saved = loadSession(transportMode);
    logger.info('SESSION', 'resumeSavedSession() called', {
      role: saved?.role,
      roomCode: saved?.roomCode,
      playerId: saved?.playerId,
    });
    if (!saved) return;
    if (saved.role === 'host') {
      const savedHostState = loadHostState(transportMode);
      if (savedHostState && savedHostState.roomCode === saved.roomCode) {
        const restored: HostGameState = {
          ...savedHostState,
          players: savedHostState.players.map((p) =>
            p.id === saved.playerId ? { ...p, connected: true } : { ...p, connected: false }
          ),
        };
        startHostWithState(restored, saved.playerId, saved.secretKeyHex);
      } else {
        hostRoom(saved.playerName, 'short', saved.roomCode);
      }
    } else {
      joinRoom(saved.roomCode, saved.playerName, saved.playerId, saved.hostPubkey);
    }
  }, [hostRoom, joinRoom, startHostWithState, transportMode]);

  const discardSavedSession = useCallback(() => {
    logger.info('SESSION', 'discardSavedSession() called');
    const saved = loadSession(transportMode);
    if (saved) {
      clearRoomIdentity(transportMode, saved.roomCode);
    }
    clearSession(transportMode);
    setSavedSession(null);
  }, [transportMode]);

  const leaveRoom = useCallback(() => {
    const activeCode = hostStateRef.current?.roomCode || clientRoomCodeRef.current;
    logger.info('SESSION', 'leaveRoom() called', {
      wasHost: Boolean(hostTransportRef.current),
      wasClient: Boolean(clientTransportRef.current),
      roomCode: activeCode || null,
    });
    if (hostTransportRef.current) {
      hostTransportRef.current.broadcastClose();
    }
    cleanupTransports();
    clearSession(transportMode);
    if (activeCode) {
      clearRoomIdentity(transportMode, activeCode);
    }
    setSavedSession(null);
    setView(null);
    setError(null);
    setConnectionState('disconnected');
  }, [cleanupTransports, transportMode]);

  const dispatchPlayerAction = useCallback(
    (action: ClientAction) => {
      // If we are Host, execute directly on Host state
      if (hostStateRef.current && hostPlayerIdRef.current) {
        const actorId = hostPlayerIdRef.current;
        logger.debug('SESSION', 'Dispatching host self playerAction', {
          actorId,
          actionType: action.type,
        });
        mutateHostState(
          (curr) => applyClientAction(curr, actorId, action),
          `hostPlayerAction:${action.type}`
        );
        return;
      }
      // Otherwise send encrypted E2EE ACTION over Nostr relays to Host
      const transport = clientTransportRef.current;
      const playerId = clientPlayerIdRef.current;
      if (transport && playerId) {
        // Guard against double clicks / conflicting actions while awaiting Host response
        if (pendingActionRef.current) {
          logger.debug('SESSION', 'Blocked duplicate playerAction while awaiting host response', {
            requestedType: action.type,
            pendingType: pendingActionRef.current.actionType,
            pendingElapsedMs: Math.max(0, Date.now() - pendingActionRef.current.startedAt),
          });
          return;
        }

        const actionId = generateActionId();
        const startedAt = Date.now();
        const phaseSignature = getPhaseSignature(viewRef.current);

        const inFlight: InFlightClientAction = {
          actionId,
          actionType: action.type,
          action,
          startedAt,
          phaseSignature,
          retries: 0,
          retryTimers: [],
          timeoutTimer: null,
        };

        for (const retryDelayMs of ACTION_RETRY_DELAYS_MS) {
          const timer = setTimeout(() => {
            const curr = pendingActionRef.current;
            if (!curr || curr.actionId !== actionId || clientTransportRef.current !== transport) {
              return;
            }
            curr.retries += 1;
            const elapsedMs = Math.max(0, Date.now() - curr.startedAt);
            logger.warn(
              'SESSION',
              `Action response delayed (${elapsedMs}ms) — retrying ${action.type}`,
              {
                actionType: action.type,
                actionId,
                elapsedMs,
                retry: curr.retries,
              }
            );
            transport.send({
              type: 'ACTION',
              playerId,
              actionId,
              action,
            });
          }, retryDelayMs);
          inFlight.retryTimers.push(timer);
        }

        inFlight.timeoutTimer = setTimeout(() => {
          const curr = pendingActionRef.current;
          if (!curr || curr.actionId !== actionId) return;
          const responseTimeMs = Math.max(0, Date.now() - curr.startedAt);
          clearPendingAction();
          logger.warn(
            'SESSION',
            `Action response timed out (${responseTimeMs}ms): ${action.type} — unblocking UI & requesting resync`,
            {
              actionType: action.type,
              actionId,
              responseTimeMs,
              retries: curr.retries,
            }
          );
          if (clientTransportRef.current === transport) {
            resyncSentAtRef.current = Date.now();
            transport.send({
              type: 'RESYNC_REQ',
              playerId,
              lastStateVersion: clientStateVersionRef.current,
            });
          }
        }, ACTION_TIMEOUT_MS);

        pendingActionRef.current = inFlight;
        setPendingRequest({
          kind: 'action',
          actionType: action.type,
          actionId,
          startedAt,
        });

        logger.info('SESSION', `Action sent: ${action.type} — awaiting host response`, {
          playerId,
          actionId,
          actionType: action.type,
          connectionState: connectionStateRef.current,
        });
        transport.send({
          type: 'ACTION',
          playerId,
          actionId,
          action,
        });
      } else {
        logger.warn('SESSION', 'Dropped playerAction: neither host state nor client transport active', {
          actionType: action.type,
        });
      }
    },
    [clearPendingAction, mutateHostState]
  );

  const hostActions: HostActions = useMemo(
    () => ({
      setVoyageMode: (mode) => mutateHostState((s) => setVoyageMode(s, mode), `setVoyageMode:${mode}`),
      removePlayer: (pid) => {
        const peerKey = playerIdToPeerKeyRef.current.get(pid);
        if (peerKey) {
          hostTransportRef.current?.sendToPeer(peerKey, {
            type: 'KICKED',
            reason: 'removed_by_host',
          });
          playerIdToPeerKeyRef.current.delete(pid);
          peerKeyToPlayerIdRef.current.delete(peerKey);
          lastAckActionIdByPlayerRef.current.delete(pid);
          hostTransportRef.current?.forgetPeer?.(peerKey);
          logger.info('SESSION', 'Removed peer mapping and sent KICKED on removePlayer', {
            playerId: pid,
            peerKeyPrefix: peerKey.slice(0, 12),
          });
        }
        mutateHostState((s) => removePlayerFromLobby(s, pid), 'removePlayer');
      },
      movePlayerSeat: (pid, dir) => mutateHostState((s) => movePlayerSeat(s, pid, dir), 'movePlayerSeat'),
      startGame: () => mutateHostState((s) => startGame(s), 'startGame'),
      resetToLobby: () => mutateHostState((s) => resetToLobby(s), 'resetToLobby'),
      setCurrentCaptain: (cid) => mutateHostState((s) => setCurrentCaptain(s, cid), 'setCurrentCaptain'),
      cancelActivePhase: () => mutateHostState((s) => cancelActivePhase(s), 'cancelActivePhase'),
      startCabinSearch: (cid) => mutateHostState((s) => startCabinSearch(s, cid), 'startCabinSearch'),
      startFlogging: (cid) => mutateHostState((s) => startFlogging(s, cid), 'startFlogging'),
      startCutTongue: (cid) => mutateHostState((s) => startCutTongue(s, cid), 'startCutTongue'),
      startFeedKraken: (cid) => mutateHostState((s) => startFeedKraken(s, cid), 'startFeedKraken'),
      markPlayerOverboard: (tid) => mutateHostState((s) => markPlayerOverboard(s, tid), 'markPlayerOverboard'),
      startCultRitualFromDeck: () => mutateHostState((s) => startCultRitualFromDeck(s), 'startCultRitualFromDeck'),
      startCultRitualManual: (rt) => mutateHostState((s) => startCultRitualManual(s, rt), `startCultRitualManual:${rt}`),
      setEnlightenmentCommandTeam: (team) =>
        mutateHostState((s) => setEnlightenmentCommandTeam(s, team), 'setEnlightenmentCommandTeam'),
      forceAdvanceRitual: () => mutateHostState((s) => forceAdvanceRitual(s), 'forceAdvanceRitual'),
      triggerGameEnd: (faction, reason) =>
        mutateHostState((s) => triggerGameEnd(s, faction, reason), `triggerGameEnd:${faction}:${reason}`),
    }),
    [mutateHostState]
  );

  const playerActions: PlayerActions = useMemo(
    () => ({
      cabinSearchSelectTarget: (targetId) =>
        dispatchPlayerAction({ type: 'cabin_search_select_target', targetId }),
      cabinSearchComplete: () => dispatchPlayerAction({ type: 'cabin_search_complete' }),
      floggingSelectTarget: (targetId) =>
        dispatchPlayerAction({ type: 'flogging_select_target', targetId }),
      floggingPickCard: (cardIndex) =>
        dispatchPlayerAction({ type: 'flogging_pick_card', cardIndex }),
      floggingComplete: () => dispatchPlayerAction({ type: 'flogging_complete' }),
      cutTongueSelectTarget: (targetId) =>
        dispatchPlayerAction({ type: 'cut_tongue_select_target', targetId }),
      feedKrakenSelectTarget: (targetId) =>
        dispatchPlayerAction({ type: 'feed_kraken_select_target', targetId }),
      feedKrakenDismiss: () => dispatchPlayerAction({ type: 'feed_kraken_dismiss' }),
      submitRitual: (payload) => dispatchPlayerAction({ type: 'ritual_submit', payload }),
      acknowledgeRitual: () => dispatchPlayerAction({ type: 'ritual_acknowledge' }),
    }),
    [dispatchPlayerAction]
  );

  return {
    view,
    hostPubkey,
    connectionState,
    pendingRequest,
    error,
    transportMode,
    savedSession,
    clearError: () => setError(null),
    hostRoom,
    joinRoom,
    resumeSavedSession,
    discardSavedSession,
    leaveRoom,
    hostActions,
    playerActions,
  };
}
