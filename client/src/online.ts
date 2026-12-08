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

// The requests the server answers one for one, in order: 'queued' for
// 'queue', 'queue-cancelled' for 'cancel-queue' and 'leave-match'.
type QueueRequest = Extract<ClientToServerMessage, { type: 'queue' | 'cancel-queue' | 'leave-match' }>['type'];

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

  /**
   * Queue requests sent on the current socket that the server has not answered
   * yet, oldest first. A reply or a match that comes in while a newer one is
   * still unanswered belongs to a search the player has since cancelled or
   * replaced.
   */
  private unanswered: QueueRequest[] = [];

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
    this.unanswered = [];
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
      // A search that waited for the connection has just been sent.
      if (this.shouldAutoQueue) {
        this.setStatus('queued');
      } else if (this.status === 'connecting') {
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
      this.unanswered = [];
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
      this.unanswered = [];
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
      this.transmit(this.socket, message);
    }
    this.messageQueue = [];
  }

  private send(message: ClientToServerMessage): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.transmit(this.socket, message);
    } else {
      this.messageQueue.push(message);
    }
  }

  private transmit(socket: WebSocket, message: ClientToServerMessage): void {
    socket.send(JSON.stringify(message));
    if (message.type === 'queue' || message.type === 'cancel-queue' || message.type === 'leave-match') {
      this.unanswered.push(message.type);
    }
  }

  private dropUnsentQueueRequest(): void {
    this.messageQueue = this.messageQueue.filter((message) => message.type !== 'queue');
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
        this.unanswered.shift();
        if (this.unanswered.length === 0) {
          this.setStatus('queued');
        }
        break;
      case 'queue-cancelled':
        // The answer to this client's own 'cancel-queue' or 'leave-match',
        // whose effects were applied when it was sent. It used to drop the
        // wish to search as well, which also undid the search sent right
        // after leaving a match, so a dropped connection never resumed it.
        this.unanswered.shift();
        break;
      case 'match-found':
        if (this.unanswered.length > 0) {
          // Made for a search the player has since cancelled or replaced. A
          // newer 'queue' takes the server out of the match by itself;
          // otherwise leave it, so the opponent hears at once.
          if (!this.unanswered.includes('queue')) {
            this.send({ type: 'leave-match', matchId: message.matchId });
          }
          break;
        }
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
        // The server has ended the match; a later search must not try to
        // leave it again.
        this.matchId = null;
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
    // A request still waiting for the connection is replaced, not repeated.
    this.dropUnsentQueueRequest();
    this.send({ type: 'queue', mapId });
    this.setStatus(this.socket.readyState === WebSocket.OPEN ? 'queued' : 'connecting');
  }

  /**
   * Stops searching, at once. While the server is still booting, the queue
   * request has not left yet and is simply dropped; it used to go out on
   * connect with a cancel behind it, and the server could match the player in
   * between.
   */
  cancelQueue(): void {
    this.shouldAutoQueue = false;
    this.desiredQueueMapId = null;
    this.pendingReconnectQueue = false;
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.send({ type: 'cancel-queue' });
    } else {
      this.dropUnsentQueueRequest();
    }
    if (this.status === 'queued' || this.status === 'connecting') {
      this.setStatus('idle');
    }
  }

  /**
   * Points a search that is waiting for the connection (to resume once a
   * dropped one is back) at another map. Does nothing when no search waits.
   */
  changeQueueMap(mapId: string): void {
    if (!this.shouldAutoQueue || this.desiredQueueMapId === mapId) {
      return;
    }
    this.desiredQueueMapId = mapId;
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      // Searching already: the server moves the search to the new map.
      this.send({ type: 'queue', mapId });
    } else {
      this.messageQueue = this.messageQueue.map((message) =>
        message.type === 'queue' ? { type: 'queue', mapId } : message,
      );
    }
  }

  leaveMatch(): void {
    if (!this.matchId) return;
    this.shouldAutoQueue = false;
    this.pendingReconnectQueue = false;
    this.desiredQueueMapId = null;
    this.send({ type: 'leave-match', matchId: this.matchId });
    this.matchId = null;
    this.setStatus('idle');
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
    this.unanswered = [];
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
