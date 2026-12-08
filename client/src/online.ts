import type {
  ClientToServerMessage,
  DragAction,
  OnlineStatus,
  ServerToClientMessage,
  TeamId,
} from '@slingshot/shared';

interface MatchInfo {
  matchId: string;
  team: TeamId;
  mapId: string;
}

interface OnlineMatchEvents {
  onStatusChange(status: OnlineStatus, message?: string): void;
  onMatchFound(info: MatchInfo): void;
  onActionReceived(action: DragAction, team: TeamId): void;
  onStateSync(turn: number, stateJson: string): void;
  onTurnReady(turn: number): void;
  onSyncError(message: string): void;
  onOpponentLeft(): void;
}

const RECONNECT_BASE_DELAY = 1_000;
const RECONNECT_MAX_DELAY = 10_000;

export class OnlineMatchClient {
  private socket: WebSocket | null = null;

  private status: OnlineStatus = 'idle';

  private readonly events: OnlineMatchEvents;

  private matchId: string | null = null;

  private messageQueue: ClientToServerMessage[] = [];

  private clearQueuedMessages(): void {
    this.messageQueue = [];
  }

  private manualClose = false;

  private reconnectTimer: number | null = null;

  private reconnectDelay = RECONNECT_BASE_DELAY;

  private shouldAutoQueue = false;

  private desiredQueueMapId: string | null = null;

  private pendingReconnectQueue = false;

  constructor(events: OnlineMatchEvents) {
    this.events = events;
  }

  get currentStatus(): OnlineStatus {
    return this.status;
  }

  get currentMatchId(): string | null {
    return this.matchId;
  }

  private setStatus(status: OnlineStatus, message?: string) {
    this.status = status;
    this.events.onStatusChange(status, message);
  }

  private buildSocketUrl(): string {
    const configured = import.meta.env.VITE_MATCHMAKER_URL?.trim();
    const normalize = (raw: string): string => {
      let target: URL;
      try {
        target = new URL(raw);
      } catch {
        target = new URL(raw, window.location.origin);
      }
      if (target.protocol === 'http:') {
        target.protocol = 'ws:';
      } else if (target.protocol === 'https:') {
        target.protocol = 'wss:';
      }
      const basePath = target.pathname.replace(/\/+$/, '');
      const hasMatchSuffix = /(?:^|\/)match$/.test(basePath);
      target.pathname = hasMatchSuffix ? basePath : `${basePath}/match`;
      return target.toString();
    };

    if (configured) {
      return normalize(configured);
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const hostname = window.location.hostname || 'localhost';
    const port = import.meta.env.DEV
      ? import.meta.env.VITE_MATCHMAKER_PORT ?? '3001'
      : window.location.port;
    const url = new URL(`${protocol}//${hostname}${port ? `:${port}` : ''}`);
    url.pathname = '/match';
    return url.toString();
  }

  private ensureSocket(): void {
    if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.manualClose = false;
    const socketUrl = this.buildSocketUrl();
    const socket = new WebSocket(socketUrl);
    this.socket = socket;
    this.setStatus('connecting');
    // A socket this client has let go of (see disconnect(), or one replaced
    // while it was still closing) can fire events later; they are ignored, so
    // a dropped client never reconnects, re-queues or reports anything.
    const isCurrent = () => this.socket === socket;

    socket.addEventListener('open', () => {
      if (!isCurrent()) {
        return;
      }
      this.clearReconnectTimer();
      this.resetReconnectBackoff();
      this.flushQueue();
      const shouldRequeue = this.pendingReconnectQueue && this.shouldAutoQueue && this.desiredQueueMapId !== null;
      this.pendingReconnectQueue = false;
      if (shouldRequeue && this.desiredQueueMapId) {
        this.send({ type: 'queue', mapId: this.desiredQueueMapId });
      }
      if (this.status === 'connecting') {
        this.setStatus('idle');
      }
    });

    socket.addEventListener('message', (event) => {
      if (!isCurrent()) {
        return;
      }
      try {
        const payload = JSON.parse(event.data) as ServerToClientMessage;
        this.handleMessage(payload);
      } catch (error) {
        console.error('Failed to parse server message', error);
      }
    });

    socket.addEventListener('close', () => {
      if (!isCurrent()) {
        return;
      }
      this.socket = null;
      this.matchId = null;
      this.clearQueuedMessages();
      this.clearReconnectTimer();
      if (this.shouldAutoQueue && this.desiredQueueMapId) {
        this.pendingReconnectQueue = true;
      }
      if (this.status !== 'disconnected' && this.status !== 'error') {
        this.setStatus('disconnected');
      }
      this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      if (!isCurrent()) {
        return;
      }
      this.clearQueuedMessages();
      if (this.status !== 'error') {
        this.setStatus('error', 'Connection error');
      }
      if (this.shouldAutoQueue && this.desiredQueueMapId) {
        this.pendingReconnectQueue = true;
      }
      this.scheduleReconnect();
    });
  }

  private flushQueue(): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    for (const message of this.messageQueue) {
      this.socket.send(JSON.stringify(message));
    }
    this.messageQueue = [];
  }

  private send(message: ClientToServerMessage): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    } else {
      this.messageQueue.push(message);
    }
  }

  private scheduleReconnect(): void {
    if (this.manualClose) return;
    if (this.reconnectTimer !== null) {
      return;
    }
    const delay = this.reconnectDelay;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureSocket();
    }, delay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, RECONNECT_MAX_DELAY);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private resetReconnectBackoff(): void {
    this.reconnectDelay = RECONNECT_BASE_DELAY;
  }

  private handleMessage(message: ServerToClientMessage): void {
    switch (message.type) {
      case 'queued':
        this.setStatus('queued');
        break;
      case 'queue-cancelled':
        this.clearQueuedMessages();
        this.shouldAutoQueue = false;
        this.desiredQueueMapId = null;
        this.pendingReconnectQueue = false;
        this.setStatus('idle');
        break;
      case 'match-found':
        this.clearQueuedMessages();
        this.matchId = message.matchId;
        this.setStatus('matched');
        this.shouldAutoQueue = false;
        this.pendingReconnectQueue = false;
        this.desiredQueueMapId = null;
        this.events.onMatchFound({
          matchId: message.matchId,
          team: message.team,
          mapId: message.mapId,
        });
        break;
      case 'action':
        if (!this.matchId || this.matchId !== message.matchId) {
          return;
        }
        this.events.onActionReceived(message.action, message.team);
        break;
      case 'turn-ready':
        if (!this.matchId || this.matchId !== message.matchId) {
          return;
        }
        this.events.onTurnReady(message.turn);
        break;
      case 'state-sync':
        if (!this.matchId || this.matchId !== message.matchId) {
          return;
        }
        this.events.onStateSync(message.turn, message.stateJson);
        break;
      case 'sync-error':
        if (!this.matchId || this.matchId !== message.matchId) {
          return;
        }
        this.events.onSyncError(message.message);
        break;
      case 'opponent-left':
        if (!this.matchId || this.matchId !== message.matchId) {
          return;
        }
        this.clearQueuedMessages();
        this.setStatus('opponent-left');
        this.shouldAutoQueue = false;
        this.pendingReconnectQueue = false;
        this.desiredQueueMapId = null;
        this.events.onOpponentLeft();
        break;
      case 'error':
        this.setStatus('error', message.message);
        break;
      default:
        break;
    }
  }

  queueForMatch(mapId: string): void {
    this.ensureSocket();
    if (!this.socket) {
      return;
    }
    this.shouldAutoQueue = true;
    this.desiredQueueMapId = mapId;
    this.pendingReconnectQueue = false;
    if (this.matchId) {
      this.send({ type: 'leave-match', matchId: this.matchId });
      this.matchId = null;
    }
    this.send({ type: 'queue', mapId });
  }

  cancelQueue(): void {
    if (!this.socket) return;
    this.shouldAutoQueue = false;
    this.desiredQueueMapId = null;
    this.pendingReconnectQueue = false;
    this.send({ type: 'cancel-queue' });
  }

  leaveMatch(): void {
    if (!this.matchId) return;
    this.shouldAutoQueue = false;
    this.pendingReconnectQueue = false;
    this.desiredQueueMapId = null;
    this.send({ type: 'leave-match', matchId: this.matchId });
    this.matchId = null;
  }

  submitAction(action: DragAction, team: TeamId): void {
    if (!this.matchId) return;
    this.send({ type: 'action', matchId: this.matchId, team, action });
  }

  reportTurnComplete(team: TeamId, turn: number, stateHash: string, stateJson: string): void {
    if (!this.matchId) return;
    this.send({ type: 'turn-complete', matchId: this.matchId, team, turn, stateHash, stateJson });
  }

  /**
   * Stops for good: closes the socket if there is one, cancels a pending
   * reconnect (the socket is gone while the client waits to reconnect, which
   * used to leave the timer running) and drops any wish to re-queue. The
   * closed socket's late events are ignored, so the owner gets no more calls.
   */
  disconnect(): void {
    this.manualClose = true;
    this.shouldAutoQueue = false;
    this.desiredQueueMapId = null;
    this.pendingReconnectQueue = false;
    this.clearReconnectTimer();
    this.resetReconnectBackoff();
    this.clearQueuedMessages();
    this.matchId = null;
    // Quietly: the owner is the one letting go and keeps its own status.
    this.status = 'idle';
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch (error) {
        console.error('Failed to close WebSocket', error);
      }
    }
  }
}
