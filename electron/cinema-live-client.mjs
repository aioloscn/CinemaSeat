const DEFAULT_WS_URL = 'ws://127.0.0.1:8088/ws/console?client=cinema-seat';
const CLEAR_STATUSES = new Set([
  'OFF',
  'WAITING',
  'STOPPED',
  'ERROR',
  'UNKNOWN',
  'RECONNECTING',
]);
const ACTIVITY_SYNC_TYPES = new Set([
  'LIVECHAT_RECEIVED',
  'GIFT_RECEIVED',
  'VIEWER_LIKED',
]);

function text(value, max) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

function normalizeViewer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const platform = text(value.platform, 16).toLowerCase();
  if (platform !== 'douyin' && platform !== 'bilibili' && platform !== 'mock') return null;
  const username = text(value.username, 100);
  if (!username) return null;
  return {
    platform,
    username,
    platformUserId: text(value.platformUserId, 128),
    presenceId: text(value.presenceId, 64),
    roomId: text(value.roomId, 128),
    eventId: text(value.eventId, 128),
  };
}

function normalizeDanmaku(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const platform = text(value.platform, 16).toLowerCase();
  if (platform !== 'douyin' && platform !== 'bilibili' && platform !== 'mock') return null;
  const username = text(value.nickname || value.username, 100);
  const content = text(value.content, 300);
  if (!username || !content) return null;
  return {
    platform,
    username,
    platformUserId: text(value.platformUserId, 128),
    eventId: text(value.eventId, 128),
    content,
  };
}

function parseJson(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

export class CinemaLiveAudienceClient {
  constructor({
    websocketUrl = DEFAULT_WS_URL,
    reconnectMinMs = 1000,
    reconnectMaxMs = 30_000,
    syncIntervalMs = 10_000,
    activitySyncDelayMs = 250,
    requestTimeoutMs = 1200,
    WebSocketImpl = globalThis.WebSocket,
    fetchImpl = globalThis.fetch,
    onEvent = () => {},
    log = console,
  } = {}) {
    this.websocketUrl = websocketUrl;
    this.reconnectMinMs = Math.max(250, reconnectMinMs);
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, reconnectMaxMs);
    this.syncIntervalMs = Math.max(2000, syncIntervalMs);
    this.activitySyncDelayMs = Math.max(0, activitySyncDelayMs);
    this.requestTimeoutMs = Math.max(200, requestTimeoutMs);
    this.WebSocketImpl = WebSocketImpl;
    this.fetchImpl = fetchImpl;
    this.onEvent = onEvent;
    this.log = log;
    this.socket = null;
    this.reconnectTimer = null;
    this.syncTimer = null;
    this.activitySyncTimer = null;
    this.attempt = 0;
    this.stopped = false;
    this.connectionGeneration = 0;
    const parsed = new URL(websocketUrl);
    this.audienceUrl = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}//${parsed.host}/api/live/audience`;
  }

  start() {
    if (this.stopped) return false;
    if (this.socket || this.syncTimer) return true;
    if (!this.WebSocketImpl) {
      this.log.warn?.('CinemaSeat audience WebSocket unavailable in this Electron runtime');
      return false;
    }
    this.#connect();
    this.syncTimer = setInterval(() => void this.requestAudienceSync(), this.syncIntervalMs);
    return true;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearInterval(this.syncTimer);
    this.syncTimer = null;
    clearTimeout(this.activitySyncTimer);
    this.activitySyncTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch {}
    }
  }

  async requestAudienceSync() {
    if (!this.fetchImpl) return [];
    try {
      const response = await this.fetchImpl(this.audienceUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      const viewers = Array.isArray(body?.data?.viewers)
        ? body.data.viewers.map(normalizeViewer).filter(Boolean)
        : [];
      this.onEvent({ type: 'sync', viewers });
      return viewers;
    } catch (error) {
      this.log.debug?.(`CinemaSeat audience sync unavailable: ${error?.message || error}`);
      return [];
    }
  }

  #connect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const generation = ++this.connectionGeneration;
    let socket;
    try {
      socket = new this.WebSocketImpl(this.websocketUrl);
    } catch (error) {
      this.#scheduleReconnect(error);
      return;
    }
    this.socket = socket;
    socket.addEventListener('open', () => {
      if (generation !== this.connectionGeneration || this.socket !== socket) return;
      this.attempt = 0;
      this.onEvent({ type: 'connection', connected: true });
      void this.requestAudienceSync();
    });
    socket.addEventListener('message', (event) => {
      if (generation !== this.connectionGeneration || this.socket !== socket) return;
      this.#handleMessage(event.data);
    });
    socket.addEventListener('error', () => {
      if (generation !== this.connectionGeneration || this.socket !== socket) return;
      this.onEvent({ type: 'connection', connected: false });
      this.onEvent({ type: 'clearAll', reason: 'backend-error' });
    });
    socket.addEventListener('close', () => {
      if (generation !== this.connectionGeneration || this.socket !== socket) return;
      this.socket = null;
      this.onEvent({ type: 'connection', connected: false });
      this.onEvent({ type: 'clearAll', reason: 'backend-disconnected' });
      this.#scheduleReconnect(new Error('websocket closed'));
    });
  }

  #handleMessage(raw) {
    const message = parseJson(raw);
    if (!message || typeof message.type !== 'string') return;
    const payload = parseJson(message.payload);
    if (message.type === 'LIVECHAT_RECEIVED') {
      const danmaku = normalizeDanmaku(payload);
      if (danmaku) this.onEvent({ type: 'danmaku', message: danmaku });
    }
    if (ACTIVITY_SYNC_TYPES.has(message.type)) this.#requestAudienceSyncSoon();
    if (message.type === 'VIEWER_ENTERED') {
      this.#requestAudienceSyncSoon();
      return;
    }
    if (message.type === 'VIEWER_LEFT') {
      const viewer = normalizeViewer(payload);
      if (!viewer) return;
      this.onEvent({
        type: 'leave',
        viewer,
      });
      return;
    }
    if (message.type === 'LIVE_STATUS_CHANGED') {
      const platform = text(payload?.platform, 16).toLowerCase();
      const status = text(payload?.status, 32).toUpperCase();
      if (platform && CLEAR_STATUSES.has(status)) {
        this.onEvent({ type: 'clear', platform, status });
      }
    }
  }

  #requestAudienceSyncSoon() {
    if (this.stopped || this.activitySyncTimer !== null) return;
    this.activitySyncTimer = setTimeout(() => {
      this.activitySyncTimer = null;
      void this.requestAudienceSync();
    }, this.activitySyncDelayMs);
  }

  #scheduleReconnect(error) {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectMinMs * 2 ** Math.min(5, this.attempt++),
    );
    this.log.debug?.(
      `CinemaSeat audience backend unavailable; retry in ${delay}ms (${error?.message || error})`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.#connect();
    }, delay);
  }
}
