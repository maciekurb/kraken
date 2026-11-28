import type {
  ClientToHostMessage,
  ConnectionState,
  HostToClientMessage,
  TransportMode,
} from './protocol';

export interface HostStartOptions {
  secretKeyHex?: string;
  onRelayStatusChange?: (summary: string) => void;
}

export interface ClientConnectOptions {
  secretKeyHex?: string;
  expectedHostPubkey?: string;
  onRelayStatusChange?: (summary: string) => void;
  onHostPubkeyLearned?: (hostPubkey: string) => void;
}

export interface HostTransportCallbacks {
  onReady: (roomCode: string, hostPubkey?: string) => void;
  onMessage: (peerKey: string, msg: ClientToHostMessage) => void;
  onPeerDisconnect: (peerKey: string) => void;
  onError: (error: string) => void;
}

export interface HostTransport {
  readonly mode: TransportMode;
  start(roomCode: string, callbacks: HostTransportCallbacks, options?: HostStartOptions): void;
  sendToPeer(peerKey: string, msg: HostToClientMessage): void;
  broadcastAwake?(stateVersion: number): void;
  broadcastClose(): void;
  forgetPeer?(peerKey: string): void;
  onAppResume?(): void;
  getHostPubkey?(): string | null;
  destroy(): void;
}

export interface ClientTransportCallbacks {
  onStateChange: (state: ConnectionState) => void;
  onMessage: (msg: HostToClientMessage) => void;
  onError: (error: string) => void;
}

export interface ClientTransport {
  readonly mode: TransportMode;
  connect(
    roomCode: string,
    callbacks: ClientTransportCallbacks,
    options?: ClientConnectOptions
  ): void;
  send(msg: ClientToHostMessage): void;
  reconnect(): void;
  onAppResume?(): void;
  destroy(): void;
}
