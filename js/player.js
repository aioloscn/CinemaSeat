import { buildAcousticProfile } from './acoustics.js';

// Config-driven video surface consumed by the cinema HUD.
const DEFAULT_CONFIG_URL = './videos.json';
const BVID_RE = /BV[0-9A-Za-z]+/;
const BANGUMI_ID_RE = /^(?:ss|ep)\d+$/i;
const BANGUMI_PATH_RE = /^\/bangumi\/play\/((?:ss|ep)\d+)(?:\/|$)/i;
const LOCAL_QUALITY = 80;
const COLLECTION_TITLE_MAX_LENGTH = 10;
const MAX_KEYWORDS = 12;
const MAX_KEYWORD_LENGTH = 40;
const PLAYBACK_START_TIMEOUT_MS = 25_000;
const PLAYBACK_READY_PAUSE_TIMEOUT_MS = 12_000;
const PLAYBACK_STALL_TIMEOUT_MS = 25_000;
const PLAYBACK_FAILURE_QUICK_DELAY_MS = 500;
const PLAYBACK_FAILURE_BACKOFF_BASE_MS = 2_000;
const PLAYBACK_FAILURE_BACKOFF_MAX_MS = 30_000;
const QUALITY_LABELS = new Map([
  [16, '360P'],
  [32, '480P'],
  [64, '720P'],
  [80, '1080P'],
]);

export function parseMediaTime(value) {
  if (value === null || value === undefined || value === '') return 0;
  const number = Number(value);
  if (Number.isFinite(number)) return Math.max(0, number);
  const parts = String(value).trim().split(':').map(Number);
  if (!parts.length || parts.some((part) => !Number.isFinite(part) || part < 0)) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

export function effectivePlaybackGain(volume, builtInVolumePercent = 100, muted = false) {
  if (muted) return 0;
  const uiVolume = Math.max(0, Math.min(1, Number(volume) || 0));
  const builtIn = Math.max(0, Math.min(100, Number(builtInVolumePercent) || 0));
  return uiVolume * builtIn / 100;
}

export function playbackFailureDelay(failedSourceCount, sourceCount) {
  const failures = Math.max(1, Math.trunc(Number(failedSourceCount)) || 1);
  const total = Math.max(1, Math.trunc(Number(sourceCount)) || 1);
  if (failures % total !== 0) return PLAYBACK_FAILURE_QUICK_DELAY_MS;
  const completedCycles = Math.floor(failures / total);
  return Math.min(
    PLAYBACK_FAILURE_BACKOFF_MAX_MS,
    PLAYBACK_FAILURE_BACKOFF_BASE_MS * 2 ** Math.max(0, completedCycles - 1),
  );
}

export function cyclicPlaylistTail(sources, currentIndex) {
  const list = Array.isArray(sources) ? sources : [];
  if (!list.length) return [];
  const numericIndex = Math.trunc(Number(currentIndex));
  const index = Number.isInteger(numericIndex)
    ? ((numericIndex % list.length) + list.length) % list.length
    : 0;
  return [...list.slice(index + 1), ...list.slice(0, index)];
}

export function previewPlaylistQueue(sources, currentIndex, capacity = 10) {
  const queue = cyclicPlaylistTail(sources, currentIndex);
  const limit = Math.max(0, Math.trunc(Number(capacity)) || 0);
  return queue.slice(0, limit);
}

function bilibiliVideoId(source) {
  const requested = String(source?.bvid || '').match(BVID_RE)?.[0];
  if (requested) return requested;
  return String(source?.url || '').match(BVID_RE)?.[0] || '';
}

function bilibiliBangumiId(source) {
  const requested = String(source?.bangumiId || '').trim();
  if (BANGUMI_ID_RE.test(requested)) return requested.toLowerCase();
  try {
    const url = new URL(String(source?.url || ''));
    if (url.hostname !== 'www.bilibili.com' && url.hostname !== 'bilibili.com') return '';
    return url.pathname.match(BANGUMI_PATH_RE)?.[1]?.toLowerCase() || '';
  } catch {
    return '';
  }
}

function localVideoPath(source) {
  return String(source?.path || '').trim();
}

function compactCollectionTitle(items) {
  const titles = (Array.isArray(items) ? items : [])
    .filter((item) => item?.display !== false)
    .map((item) => String(item?.title || '').trim())
    .filter(Boolean);
  if (!titles.length) return '';
  const full = titles.join('、');
  if (Array.from(full).length <= COLLECTION_TITLE_MAX_LENGTH) return full;
  let visible = '';
  for (const title of titles) {
    const candidate = visible ? `${visible}、${title}` : title;
    if (Array.from(candidate).length <= COLLECTION_TITLE_MAX_LENGTH) visible = candidate;
    else break;
  }
  const room = Math.max(0, COLLECTION_TITLE_MAX_LENGTH - 1);
  const lead = visible || titles[0];
  return `${Array.from(lead).slice(0, room).join('')}…`;
}

function configuredKeywords(value) {
  const parts = Array.isArray(value)
    ? value
    : typeof value === 'string' ? value.split(/[,，;；\n]/) : [];
  const seen = new Set();
  const keywords = [];
  for (const part of parts) {
    const keyword = String(part || '')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_KEYWORD_LENGTH);
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    keywords.push(keyword);
    if (keywords.length >= MAX_KEYWORDS) break;
  }
  return keywords;
}

function configuredVolumePercent(value, fallback = 100) {
  if (value === null || value === undefined || String(value).trim() === '') {
    return fallback;
  }
  const percent = Number(value);
  if (!Number.isFinite(percent)) return fallback;
  return Math.round(Math.max(0, Math.min(100, percent)) * 1000) / 1000;
}

function configuredCurtainPercent(value) {
  const text = typeof value === 'number'
    ? String(value)
    : typeof value === 'string' ? value.trim() : '';
  if (!text) return 0;
  const percent = Number.parseFloat(text.replace(/%$/, '').trim());
  if (!Number.isFinite(percent)) return 0;
  return Math.round(Math.max(0, Math.min(100, percent)) * 100) / 100;
}

function configuredCurtainCorner(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { width: 0, height: 0 };
  }
  return {
    width: configuredCurtainPercent(value.width),
    height: configuredCurtainPercent(value.height),
  };
}

function configuredCurtain(value, legacyTop, legacyBottom) {
  if (value !== undefined) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return {
        top: configuredCurtainPercent(value.top),
        bottom: configuredCurtainPercent(value.bottom),
        topLeft: configuredCurtainCorner(value.topLeft),
        topRight: configuredCurtainCorner(value.topRight),
        bottomLeft: configuredCurtainCorner(value.bottomLeft),
        bottomRight: configuredCurtainCorner(value.bottomRight),
      };
    }
    if (typeof value === 'number' || typeof value === 'string') {
      return {
        top: configuredCurtainPercent(value),
        bottom: 0,
        topLeft: { width: 0, height: 0 },
        topRight: { width: 0, height: 0 },
        bottomLeft: { width: 0, height: 0 },
        bottomRight: { width: 0, height: 0 },
      };
    }
    return {
      top: 0,
      bottom: 0,
      topLeft: { width: 0, height: 0 },
      topRight: { width: 0, height: 0 },
      bottomLeft: { width: 0, height: 0 },
      bottomRight: { width: 0, height: 0 },
    };
  }
  if (legacyTop !== undefined || legacyBottom !== undefined) {
    return {
      top: configuredCurtainPercent(legacyTop),
      bottom: configuredCurtainPercent(legacyBottom),
      topLeft: { width: 0, height: 0 },
      topRight: { width: 0, height: 0 },
      bottomLeft: { width: 0, height: 0 },
      bottomRight: { width: 0, height: 0 },
    };
  }
  return {
    top: 0,
    bottom: 0,
    topLeft: { width: 0, height: 0 },
    topRight: { width: 0, height: 0 },
    bottomLeft: { width: 0, height: 0 },
    bottomRight: { width: 0, height: 0 },
  };
}

export function curtainHasMasks(curtain) {
  return Number(curtain?.top) > 0
    || Number(curtain?.bottom) > 0
    || ['topLeft', 'topRight', 'bottomLeft', 'bottomRight']
      .some((corner) => Number(curtain?.[corner]?.width) > 0
        && Number(curtain?.[corner]?.height) > 0);
}

function fittedCurtainSizes(first, second, limit) {
  const total = first + second;
  if (total <= limit || total <= 0) return [first, second];
  const scale = limit / total;
  return [first * scale, second * scale];
}

export function curtainClipPath(curtain) {
  const top = Math.max(0, Math.min(100, Number(curtain?.top) || 0));
  const bottom = Math.max(0, Math.min(100 - top, Number(curtain?.bottom) || 0));
  const height = Math.max(0, 100 - top - bottom);
  const [topLeftWidth, topRightWidth] = fittedCurtainSizes(
    Math.max(0, Number(curtain?.topLeft?.width) || 0),
    Math.max(0, Number(curtain?.topRight?.width) || 0),
    100,
  );
  const [bottomLeftWidth, bottomRightWidth] = fittedCurtainSizes(
    Math.max(0, Number(curtain?.bottomLeft?.width) || 0),
    Math.max(0, Number(curtain?.bottomRight?.width) || 0),
    100,
  );
  const [topLeftHeight, bottomLeftHeight] = fittedCurtainSizes(
    Math.max(0, Number(curtain?.topLeft?.height) || 0),
    Math.max(0, Number(curtain?.bottomLeft?.height) || 0),
    height,
  );
  const [topRightHeight, bottomRightHeight] = fittedCurtainSizes(
    Math.max(0, Number(curtain?.topRight?.height) || 0),
    Math.max(0, Number(curtain?.bottomRight?.height) || 0),
    height,
  );
  if (height <= 0) return 'inset(50%)';
  const yTop = top;
  const yBottom = 100 - bottom;
  const points = [
    [topLeftWidth, yTop],
    [100 - topRightWidth, yTop],
  ];
  if (topRightHeight > 0) {
    points.push([100 - topRightWidth, yTop + topRightHeight], [100, yTop + topRightHeight]);
  } else {
    points.push([100, yTop]);
  }
  if (bottomRightHeight > 0) {
    points.push(
      [100, yBottom - bottomRightHeight],
      [100 - bottomRightWidth, yBottom - bottomRightHeight],
      [100 - bottomRightWidth, yBottom],
    );
  } else {
    points.push([100, yBottom]);
  }
  if (bottomLeftHeight > 0) {
    points.push(
      [bottomLeftWidth, yBottom],
      [bottomLeftWidth, yBottom - bottomLeftHeight],
      [0, yBottom - bottomLeftHeight],
    );
  } else {
    points.push([0, yBottom]);
  }
  if (topLeftHeight > 0) {
    points.push([0, yTop + topLeftHeight], [topLeftWidth, yTop + topLeftHeight]);
  } else {
    points.push([0, yTop]);
  }
  const unique = points.filter((point, index) => {
    const previous = points[index - 1];
    return !previous || point[0] !== previous[0] || point[1] !== previous[1];
  });
  if (unique.length > 1
    && unique[0][0] === unique[unique.length - 1][0]
    && unique[0][1] === unique[unique.length - 1][1]) unique.pop();
  const round = (value) => Math.round(value * 100) / 100;
  return `polygon(${unique.map(([x, y]) => `${round(x)}% ${round(y)}%`).join(', ')})`;
}

function configuredLightsOnSeconds(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  if (Number.isFinite(Number(value))) return Math.max(0, Number(value));
  const parts = String(value).trim().split(':').map(Number);
  if (parts.length < 2 || parts.length > 3
    || parts.some((part) => !Number.isFinite(part) || part < 0)) return null;
  return parseMediaTime(value);
}

export function hasReachedLightsOnTime(source, currentTime) {
  const cueSeconds = source?.lightsOnSeconds;
  return cueSeconds !== null
    && cueSeconds !== undefined
    && Number.isFinite(Number(cueSeconds))
    && Number(currentTime) >= Number(cueSeconds);
}

function sameSource(left, right) {
  if (!left || !right || left.platform !== right.platform) return false;
  if (left.platform === 'local') return left.localPath === right.localPath;
  return Boolean(left.playKey) && left.playKey === right.playKey;
}

function sourceMatchesPlayback(source, playback) {
  if (!source || !playback || source.platform !== playback.platform) return false;
  if (source.platform === 'local') return source.localPath === playback.localPath;
  if (source.playKey && source.playKey === playback.playKey) return true;
  if (source.bangumiId && source.bangumiId === playback.bangumiId) return true;
  return source.bvid === playback.bvid && source.page === Number(playback.page);
}

export function expandSources(config) {
  const sources = [];
  const defaultVolumePercent = configuredVolumePercent(
    config?.volume ?? config?.volumePercent,
    100,
  );
  for (const raw of Array.isArray(config?.sources) ? config.sources : []) {
    const platform = String(raw?.platform || 'bilibili').toLowerCase();
    if (!['bilibili', 'local'].includes(platform) || raw?.display === false) continue;
    const collection = Array.isArray(raw.items) && raw.items.length > 0;
    const items = collection ? raw.items : [null];
    const parentTitle = String(raw.title || '').trim();
    const collectionTitle = collection
      ? parentTitle || compactCollectionTitle(items)
      : '';
    for (const item of items) {
      if (item?.display === false) continue;
      const combined = { ...raw, ...item };
      const bvid = platform === 'bilibili' ? bilibiliVideoId(combined) : '';
      const bangumiId = platform === 'bilibili' ? bilibiliBangumiId(combined) : '';
      const localPath = platform === 'local' ? localVideoPath(combined) : '';
      if ((platform === 'bilibili' && !bvid && !bangumiId)
        || (platform === 'local' && !localPath)) continue;
      const page = platform === 'bilibili'
        ? Math.max(1, Number(item?.page) || Number(raw.page) || 1)
        : 1;
      const playKey = platform === 'bilibili'
        ? bvid ? `video:${bvid}:p${page}` : `bangumi:${bangumiId}`
        : '';
      const playUrl = platform === 'bilibili'
        ? bvid
          ? `https://www.bilibili.com/video/${bvid}/?p=${page}`
          : `https://www.bilibili.com/bangumi/play/${bangumiId}`
        : '';
      const startSeconds = parseMediaTime(item?.startSeconds ?? item?.start ?? raw.startSeconds ?? raw.start);
      const endValue = item?.endSeconds ?? item?.end ?? raw.endSeconds ?? raw.end;
      const endSeconds = endValue === null || endValue === undefined || endValue === ''
        ? null : parseMediaTime(endValue);
      const sourceLabel = bvid || bangumiId || localPath;
      const itemTitle = String(item?.title || parentTitle || sourceLabel).trim();
      const title = collection && parentTitle && itemTitle !== parentTitle
        ? `${parentTitle} · ${itemTitle}`
        : itemTitle || parentTitle || sourceLabel;
      const collectionId = collection
        ? String(raw.id || raw.url || raw.title || sourceLabel)
        : '';
      const fallbackId = platform === 'local' ? `local:${localPath}` : playKey;
      sources.push({
        id: String(item?.id || raw.id || fallbackId),
        title,
        itemTitle,
        keywords: configuredKeywords(combined.keywords),
        englishLearning: combined.englishLearning === true,
        volumePercent: configuredVolumePercent(
          combined.volume ?? combined.volumePercent,
          defaultVolumePercent,
        ),
        curtain: configuredCurtain(combined.curtain, combined.topCurtain, combined.bottomCurtain),
        lightsOnSeconds: configuredLightsOnSeconds(combined.lightsOnTime),
        collection,
        collectionId,
        collectionTitle: collectionTitle || (collection ? sourceLabel : ''),
        platform,
        bvid,
        bangumiId,
        playKey,
        playUrl,
        localPath,
        page,
        startSeconds,
        endSeconds,
        sort: Number(item?.sort ?? raw.sort) || 0,
      });
    }
  }
  return sources.sort((left, right) => left.sort - right.sort || left.title.localeCompare(right.title));
}

export async function loadVideoConfig(url = DEFAULT_CONFIG_URL) {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`视频配置加载失败：HTTP ${response.status}`);
  const config = await response.json();
  const sources = expandSources(config);
  if (!sources.length) throw new Error('视频配置中没有可用的视频');
  return { raw: config, sources };
}

function findDefaultIndex(config, sources) {
  const selector = String(config.raw.defaultVideo || '').trim();
  if (!selector) return 0;
  if (/^\d+$/.test(selector)) {
    const index = Number(selector);
    return index >= 0 && index < sources.length ? index : 0;
  }
  const index = sources.findIndex((source) => (
    source.id === selector
      || source.bvid === selector
      || source.bangumiId === selector
      || source.playKey === selector
      || source.playUrl === selector
      || source.localPath === selector
      || source.title === selector
  ));
  return index >= 0 ? index : 0;
}

function normalizedMediaQuery(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase('zh-CN')
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function sourceMatchScore(source, query) {
  const normalizedQuery = normalizedMediaQuery(query);
  if (!normalizedQuery) return 0;
  const title = normalizedMediaQuery(source?.title);
  const itemTitle = normalizedMediaQuery(source?.itemTitle);
  const keywords = (Array.isArray(source?.keywords) ? source.keywords : [])
    .map(normalizedMediaQuery)
    .filter(Boolean);
  if (title === normalizedQuery || itemTitle === normalizedQuery) return 100;
  if (keywords.includes(normalizedQuery)) return 85;
  if (title.startsWith(normalizedQuery) || itemTitle.startsWith(normalizedQuery)) return 80;
  if (title.includes(normalizedQuery) || itemTitle.includes(normalizedQuery)) return 70;
  if (normalizedQuery.includes(title) && title) return 65;
  if (keywords.some((keyword) => keyword.includes(normalizedQuery)
    || normalizedQuery.includes(keyword))) return 55;
  return 0;
}

export function resolveSourceQuery(sources, query) {
  const list = Array.isArray(sources) ? sources : [];
  const scored = list
    .map((source, index) => ({
      index,
      title: String(source?.title || '').trim(),
      platform: String(source?.platform || '').trim(),
      score: sourceMatchScore(source, query),
    }))
    .filter((entry) => entry.score > 0);
  if (!scored.length) return { status: 'NOT_FOUND', index: -1, candidates: [] };
  const bestScore = Math.max(...scored.map((entry) => entry.score));
  const best = scored.filter((entry) => entry.score === bestScore);
  const candidates = best.slice(0, 5).map(({ index, title, platform }) => ({
    index,
    title,
    platform,
  }));
  return best.length === 1
    ? { status: 'UNIQUE', index: best[0].index, candidates }
    : { status: 'AMBIGUOUS', index: -1, candidates };
}

export class BilibiliPlayer {
  constructor({
    mount,
    configUrl = DEFAULT_CONFIG_URL,
    onStateChange = null,
    onEdge = null,
    onScreenLight = null,
    onPreviewFrame = null,
    onVideoReady = null,
    onPlaybackFailure = null,
  }) {
    this.mount = mount;
    this.configUrl = configUrl;
    this.onStateChange = onStateChange;
    this.onEdge = onEdge;
    this.onScreenLight = onScreenLight;
    this.onPreviewFrame = onPreviewFrame;
    this.onVideoReady = onVideoReady;
    this.onPlaybackFailure = onPlaybackFailure;
    this.webview = null;
    this.domReady = false;
    this.guestReady = false;
    this.frameReady = false;
    this.pendingCommands = [];
    this.lastListenerAt = 0;
    this.lastListenerPose = null;
    this.sources = [];
    this.sourceIndex = 0;
    this.preferredQuality = 80;
    this.volumePreference = 1;
    this.mutedPreference = false;
    this.previewCaptureActive = false;
    this.learningEnabled = false;
    this.learningActive = false;
    this.unsubscribeLearningStatus = null;
    this.bilibiliLoggedIn = false;
    this.qualityAutoRetryKey = '';
    this.autoplay = false;
    this.playbackRequested = false;
    this.failureSkipTimer = 0;
    this.startupFailureTimer = 0;
    this.startupFailureSourceIndex = -1;
    this.failingCurrentSource = false;
    this.failedSourceCount = 0;
    this.lastPlaybackProgressAt = 0;
    this.lastPlaybackProgressTime = null;
    this.persistenceEnabled = !globalThis.cinemaDesktop?.isSmokeTest
      || Boolean(globalThis.cinemaDesktop?.isPersistenceTest);
    this.persistenceReady = false;
    this.lastSaveSignature = '';
    this.lastSaveAt = 0;
    this.restoredPlayback = null;
    this.loadStartedAt = 0;
    this.readyLatencyMs = null;
    this.domReadyLatencyMs = null;
    this.guestReadyLatencyMs = null;
    this.videoAttachedLatencyMs = null;
    this.resumeSeconds = null;
    this.state = Object.freeze({
      attached: false,
      paused: true,
      ended: false,
      currentTime: 0,
      duration: null,
      muted: false,
      volume: 1,
      quality: null,
      decodedQuality: null,
      qualityTarget: 80,
      readyState: 0,
    });
    this.healthTimer = globalThis.setInterval?.(
      () => this.checkPlaybackHealth(),
      1000,
    ) || 0;
    this.unsubscribeInvalidVideo = globalThis.cinemaDesktop?.onBilibiliInvalidVideo?.(
      (payload) => this.handleInvalidBilibiliVideo(payload),
    ) || null;
    window.addEventListener('pagehide', () => {
      this.flushPlaybackState();
      this.dispose();
    });
  }

  get currentSource() {
    return this.sources[this.sourceIndex] || null;
  }

  get currentPlatform() {
    return this.currentSource?.platform || 'bilibili';
  }

  localMediaUrl(source = this.currentSource) {
    if (!source?.localPath) return '';
    const origin = globalThis.location?.origin || 'http://127.0.0.1';
    const url = new URL('/local-media', origin);
    url.searchParams.set('path', source.localPath);
    return url.href;
  }

  localSurfaceUrl() {
    const origin = globalThis.location?.origin || 'http://127.0.0.1';
    const url = new URL('/local-player.html', origin);
    url.searchParams.set('revision', String(Date.now()));
    return url.href;
  }

  qualityTarget(source = this.currentSource) {
    return source?.platform === 'local' ? LOCAL_QUALITY : this.preferredQuality;
  }

  get playing() {
    return Boolean(this.state.attached && !this.state.paused && !this.state.ended);
  }

  clearStartupFailureTimer() {
    clearTimeout(this.startupFailureTimer);
    this.startupFailureTimer = 0;
    this.startupFailureSourceIndex = -1;
  }

  clearFailureSkipTimer() {
    clearTimeout(this.failureSkipTimer);
    this.failureSkipTimer = 0;
  }

  resetPlaybackFailureBudget() {
    this.clearFailureSkipTimer();
    this.clearStartupFailureTimer();
    this.failingCurrentSource = false;
    this.failedSourceCount = 0;
    this.lastPlaybackProgressAt = 0;
    this.lastPlaybackProgressTime = null;
  }

  armStartupFailureTimer() {
    this.clearStartupFailureTimer();
    if (!this.currentSource) return;
    const sourceIndex = this.sourceIndex;
    this.startupFailureSourceIndex = sourceIndex;
    this.startupFailureTimer = globalThis.setTimeout(() => {
      this.startupFailureTimer = 0;
      if (this.sourceIndex !== sourceIndex || this.frameReady || !this.currentSource) return;
      this.handlePlaybackFailure({
        reason: 'startup-timeout',
        message: '视频在限定时间内没有出现可播放画面',
      });
    }, PLAYBACK_START_TIMEOUT_MS);
  }

  checkPlaybackHealth() {
    if (this.failingCurrentSource
      || !this.frameReady
      || !this.playbackRequested
      || this.state.ended) {
      this.lastPlaybackProgressAt = 0;
      this.lastPlaybackProgressTime = null;
      return;
    }
    const now = performance.now();
    if (this.state.paused) {
      if (this.lastPlaybackProgressAt <= 0) {
        this.lastPlaybackProgressAt = now;
        this.lastPlaybackProgressTime = Number(this.state.currentTime) || 0;
        return;
      }
      if (now - this.lastPlaybackProgressAt < PLAYBACK_READY_PAUSE_TIMEOUT_MS) return;
      this.handlePlaybackFailure({
        reason: 'playback-not-started',
        message: '视频已加载，但播放没有开始',
      });
      return;
    }
    const currentTime = Number(this.state.currentTime) || 0;
    if (this.lastPlaybackProgressAt <= 0
      || this.lastPlaybackProgressTime === null
      || Math.abs(currentTime - this.lastPlaybackProgressTime) >= 0.2) {
      this.lastPlaybackProgressAt = now;
      this.lastPlaybackProgressTime = currentTime;
      return;
    }
    if (now - this.lastPlaybackProgressAt < PLAYBACK_STALL_TIMEOUT_MS) return;
    this.handlePlaybackFailure({
      reason: 'playback-stalled',
      message: '视频播放长时间没有推进',
    });
  }

  handlePlaybackFailure({ reason = 'playback-error', message = '' } = {}) {
    if (!this.currentSource || this.failingCurrentSource) return false;
    this.failingCurrentSource = true;
    this.clearStartupFailureTimer();
    this.frameReady = false;
    this.failedSourceCount += 1;
    const delayMs = playbackFailureDelay(this.failedSourceCount, this.sources.length);
    const source = this.currentSource;
    const failureMessage = String(message || '视频播放失败');
    this.publishState({
      attached: false,
      paused: true,
      ended: false,
      readyState: 0,
      error: failureMessage,
    }, true);
    if (this.webview) {
      this.webview.style.opacity = '0';
      this.webview.style.visibility = 'hidden';
    }
    try {
      this.onPlaybackFailure?.({
        source,
        reason,
        message: failureMessage,
        delayMs,
        failedSourceCount: this.failedSourceCount,
      });
    } catch {}
    this.failureSkipTimer = globalThis.setTimeout(() => {
      this.failureSkipTimer = 0;
      if (!this.currentSource || !this.failingCurrentSource) return;
      const autoplay = this.playbackRequested;
      if (this.sources.length <= 1) {
        this.loadCurrentSource({ autoplay, forceReload: true });
        return;
      }
      const nextIndex = (this.sourceIndex + 1) % this.sources.length;
      this.select(nextIndex, { autoplay, resetFailureBudget: false });
    }, delayMs);
    return true;
  }

  handleInvalidBilibiliVideo(payload = {}) {
    if (this.currentPlatform !== 'bilibili') return false;
    return this.handlePlaybackFailure({
      reason: 'invalid-navigation',
      message: `B站片源跳转失败${payload.url ? `：${payload.url}` : ''}`,
    });
  }

  dispose() {
    this.clearStartupFailureTimer();
    this.clearFailureSkipTimer();
    clearInterval(this.healthTimer);
    this.healthTimer = 0;
    this.unsubscribeInvalidVideo?.();
    this.unsubscribeInvalidVideo = null;
    this.unsubscribeLearningStatus?.();
    this.unsubscribeLearningStatus = null;
  }

  async init() {
    this.unsubscribeLearningStatus = globalThis.cinemaDesktop?.onLearningStatus?.(
      (status) => this.applyLearningStatus(status),
    ) || null;
    try {
      const learningStatus = await globalThis.cinemaDesktop?.getLearningStatus?.();
      this.applyLearningStatus(learningStatus);
    } catch {
      this.learningEnabled = false;
      this.learningActive = false;
    }
    try {
      this.bilibiliLoggedIn = Boolean(
        await globalThis.cinemaDesktop?.getBilibiliLoginStatus?.(),
      );
    } catch {
      this.bilibiliLoggedIn = false;
    }
    const config = await loadVideoConfig(this.configUrl);
    this.rawConfig = config.raw;
    this.sources = config.sources;
    let restored = null;
    if (this.persistenceEnabled) {
      try {
        restored = await globalThis.cinemaDesktop?.loadPlaybackState?.();
      } catch {}
    }
    const restoredIndex = restored
      ? this.sources.findIndex((source) => sourceMatchesPlayback(source, restored))
      : -1;
    this.sourceIndex = restoredIndex >= 0
      ? restoredIndex
      : findDefaultIndex(config, this.sources);
    const source = this.currentSource;
    const restoredPosition = restoredIndex >= 0
      ? Math.max(
        Number(source?.startSeconds) || 0,
        Number(restored.positionSeconds) || 0,
      )
      : null;
    this.restoredPlayback = restoredIndex >= 0
      ? { ...restored, positionSeconds: restoredPosition }
      : null;
    const restoredQuality = Number(restored?.quality);
    if ([16, 32, 64, 80].includes(restoredQuality)) {
      this.preferredQuality = restoredQuality;
    }
    const restoredVolume = Number(restored?.volume);
    if (Number.isFinite(restoredVolume)) {
      const volume = Math.max(0, Math.min(1, restoredVolume));
      this.volumePreference = volume;
      this.mutedPreference = Boolean(restored?.muted) || volume === 0;
      this.state = Object.freeze({
        ...this.state,
        volume,
        muted: this.mutedPreference,
      });
    }
    this.createWebview();
    if (restoredIndex >= 0) {
      this.loadCurrentSource({ autoplay: false, startSeconds: restoredPosition });
    }
    return this;
  }

  applyVideoConfig(config) {
    const sources = expandSources(config);
    if (!sources.length) throw new Error('视频配置中没有可用的视频');
    const current = this.currentSource;
    const currentIndex = current
      ? sources.findIndex((source) => sameSource(source, current))
      : -1;
    this.rawConfig = config;
    this.sources = sources;
    if (currentIndex >= 0) {
      this.sourceIndex = currentIndex;
      this.publishState({}, true);
      this.send({
        type: 'volume-percent',
        volumePercent: this.currentSource?.volumePercent,
      });
      return {
        keptCurrent: true,
        switched: false,
        source: this.currentSource,
      };
    }
    const shouldAutoplay = this.playing;
    this.resetPlaybackFailureBudget();
    this.sourceIndex = findDefaultIndex({ raw: config }, sources);
    this.loadCurrentSource({ autoplay: shouldAutoplay });
    return {
      keptCurrent: false,
      switched: true,
      source: this.currentSource,
    };
  }

  createWebview() {
    const webview = document.createElement('webview');
    webview.className = 'cinema-bilibili-webview';
    webview.style.opacity = '0';
    webview.style.visibility = 'hidden';
    webview.setAttribute('partition', 'persist:cinema-bilibili');
    webview.setAttribute('allowpopups', 'false');
    webview.addEventListener('dom-ready', () => {
      this.domReady = true;
      this.domReadyLatencyMs = this.loadStartedAt > 0
        ? Math.round(performance.now() - this.loadStartedAt)
        : null;
      this.flushCommands();
    });
    webview.addEventListener('did-fail-load', (event) => {
      if (event.errorCode === -3 || event.isMainFrame === false) return;
      const surface = this.currentPlatform === 'local' ? '本地视频页面' : 'B站页面';
      this.handlePlaybackFailure({
        reason: 'webview-load',
        message: `${surface}加载失败：${event.errorDescription || event.errorCode}`,
      });
    });
    webview.addEventListener('ipc-message', (event) => {
      const payload = event.args?.[0] || {};
      this.handleGuestEvent(payload);
    });
    this.webview = webview;
    this.mount.replaceChildren(webview);
  }

  handleGuestEvent(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.type === 'learning-audio') {
      globalThis.cinemaDesktop?.submitLearningAudio?.(payload);
      return;
    }
    if (payload.type === 'learning-reset') {
      globalThis.cinemaDesktop?.resetLearningAudio?.(payload);
      return;
    }
    if (payload.type === 'screen-light') {
      this.onScreenLight?.(payload);
      return;
    }
    if (payload.type === 'screen-light-error') {
      this.onScreenLight?.({ enabled: false, error: payload.message || '视频采光不可用' });
      return;
    }
    if (payload.type === 'preview-frame') {
      this.onPreviewFrame?.(payload);
      return;
    }
    if (payload.type === 'ready') {
      this.guestReady = true;
      this.guestReadyLatencyMs = this.loadStartedAt > 0
        ? Math.round(performance.now() - this.loadStartedAt)
        : null;
      this.configureGuest();
      if (this.lastListenerPose) {
        this.updateListener(
          this.lastListenerPose.position,
          this.lastListenerPose.forward,
          this.lastListenerPose.up,
          performance.now(),
          true,
        );
      }
      this.flushCommands();
      return;
    }
    if (payload.type === 'video-attached') {
      this.videoAttachedLatencyMs = this.loadStartedAt > 0
        ? Math.round(performance.now() - this.loadStartedAt)
        : null;
      return;
    }
    if (payload.type === 'video-ready') {
      const playbackId = Number(payload.playbackId);
      if (Number.isFinite(playbackId) && playbackId !== this.sourceIndex + 1) return;
      this.clearStartupFailureTimer();
      this.clearFailureSkipTimer();
      this.frameReady = true;
      this.failingCurrentSource = false;
      this.failedSourceCount = 0;
      this.lastPlaybackProgressAt = performance.now();
      this.lastPlaybackProgressTime = Number(payload.currentTime) || 0;
      this.persistenceReady = true;
      this.readyLatencyMs = this.loadStartedAt > 0
        ? Math.round(performance.now() - this.loadStartedAt)
        : null;
      this.onVideoReady?.(payload, this.currentSource);
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (this.webview) {
          this.webview.style.opacity = '1';
          this.webview.style.visibility = 'visible';
          globalThis.cinemaDesktop?.signalVideoReady?.();
        }
      }));
      const preferred = Number(this.preferredQuality);
      this.publishState({
        ...payload,
        volume: this.volumePreference,
        muted: this.mutedPreference,
        quality: Number(payload.decodedQuality) || payload.quality,
        qualityTarget: this.currentPlatform === 'local'
          ? LOCAL_QUALITY
          : [16, 32, 64, 80].includes(preferred) ? preferred : this.preferredQuality,
        decodedQuality: Number(payload.decodedQuality) || null,
      });
      return;
    }
    if (payload.type === 'state') {
      this.publishState({
        ...payload,
        volume: this.volumePreference,
        muted: this.mutedPreference,
        quality: Number(payload.decodedQuality) || payload.quality,
        qualityTarget: this.qualityTarget(),
        decodedQuality: Number(payload.decodedQuality) || null,
      });
      this.checkPlaybackHealth();
      return;
    }
    if (payload.type === 'spatial-audio') {
      this.publishState({
        ...this.state,
        spatialAudio: {
          ready: Boolean(payload.ready),
          contextState: payload.contextState || null,
          panningModel: payload.panningModel || 'HRTF',
          error: payload.error || null,
          acoustics: payload.acoustics || this.state.spatialAudio?.acoustics || null,
          mix: payload.mix || this.state.spatialAudio?.mix || null,
          observedAtMs: payload.observedAtMs || Date.now(),
        },
      }, true);
      return;
    }
    if (payload.type === 'quality-state') {
      this.publishState({
        ...this.state,
        quality: payload.quality ?? null,
        width: payload.width || 0,
        height: payload.height || 0,
        qualityStatus: payload.status || 'idle',
        qualityRequested: payload.requested ?? null,
        qualityError: payload.error || null,
      }, true);
      return;
    }
    if (payload.type === 'quality-options') {
      const options = Array.isArray(payload.options)
        ? payload.options.map((option) => ({ ...option }))
        : [];
      this.publishState({
        ...this.state,
        qualityOptions: this.currentPlatform === 'local'
          ? [{ quality: LOCAL_QUALITY, label: QUALITY_LABELS.get(LOCAL_QUALITY) }]
          : options,
      }, true);
      return;
    }
    if (payload.type === 'quality-command-result') {
      this.lastQualityCommandResult = {
        qn: Number(payload.qn),
        started: Boolean(payload.started),
        error: String(payload.error || ''),
      };
      return;
    }
    if (payload.type === 'edge') {
      this.publishState({ ...this.state, currentTime: payload.currentTime, ended: true });
      this.onEdge?.(payload);
      return;
    }
    if (payload.type === 'playback-error') {
      if (payload.name === 'AbortError') return;
      const playbackId = Number(payload.playbackId);
      if (Number.isFinite(playbackId) && playbackId !== this.sourceIndex + 1) return;
      this.handlePlaybackFailure({
        reason: payload.name || (payload.fatal ? 'media-error' : 'playback-command'),
        message: payload.message || '播放失败',
      });
    }
  }

  applyLearningStatus(status) {
    const enabled = Boolean(status?.available);
    const active = enabled && Boolean(status?.active);
    const changed = enabled !== this.learningEnabled || active !== this.learningActive;
    this.learningEnabled = enabled;
    this.learningActive = active;
    if (changed && this.webview) {
      this.send({
        type: 'learning-capture',
        active: this.learningEnabled && this.learningActive,
      });
    }
    return active;
  }

  publishState(next, force = false) {
    const previous = this.state;
    this.state = Object.freeze({ ...this.state, ...next, playbackId: next.playbackId ?? this.state.playbackId });
    const changed = force
      || previous.attached !== this.state.attached
      || previous.paused !== this.state.paused
      || previous.muted !== this.state.muted
      || Math.abs(Number(previous.volume) - Number(this.state.volume)) > 0.0001
      || previous.quality !== this.state.quality
      || previous.width !== this.state.width
      || previous.height !== this.state.height
      || previous.qualityStatus !== this.state.qualityStatus
      || previous.qualityError !== this.state.qualityError
      || Math.floor(previous.currentTime) !== Math.floor(this.state.currentTime);
    if (changed) this.onStateChange?.(this.state, this.currentSource);
    if (changed) this.persistPlaybackState();
  }

  loadCurrentSource({ autoplay = true, startSeconds = null, forceReload = false } = {}) {
    const source = this.currentSource;
    if (!source || !this.webview) return;
    this.clearFailureSkipTimer();
    this.clearStartupFailureTimer();
    this.failingCurrentSource = false;
    this.autoplay = Boolean(autoplay);
    this.playbackRequested = Boolean(autoplay);
    this.domReady = false;
    this.guestReady = false;
    this.frameReady = false;
    this.qualityAutoRetryKey = '';
    this.loadStartedAt = performance.now();
    this.readyLatencyMs = null;
    this.domReadyLatencyMs = null;
    this.guestReadyLatencyMs = null;
    this.videoAttachedLatencyMs = null;
    if (this.webview) {
      this.webview.style.opacity = '0';
      this.webview.style.visibility = 'hidden';
    }
    this.pendingCommands = [];
    this.startApplied = false;
    this.resumeSeconds = Math.max(
      Number(source.startSeconds) || 0,
      Number(startSeconds) || Number(source.startSeconds) || 0,
    );
    const local = source.platform === 'local';
    this.publishState({
      attached: false,
      paused: true,
      ended: false,
      currentTime: this.resumeSeconds,
      duration: null,
      quality: local ? LOCAL_QUALITY : null,
      width: 0,
      height: 0,
      qualityOptions: local
        ? [{ quality: LOCAL_QUALITY, label: QUALITY_LABELS.get(LOCAL_QUALITY) }]
        : [],
      qualityStatus: local ? 'confirmed' : 'idle',
      qualityRequested: local ? LOCAL_QUALITY : null,
      qualityError: null,
      error: null,
      qualityTarget: this.qualityTarget(source),
    }, true);
    const nextUrl = local
      ? this.localSurfaceUrl()
      : source.playUrl;
    if (forceReload && this.webview.src === nextUrl) this.webview.reload();
    else this.webview.src = nextUrl;
    this.armStartupFailureTimer();
  }

  configureGuest() {
    const source = this.currentSource;
    if (!source) return;
    const local = source.platform === 'local';
    this.send({
      type: 'configure',
      platform: source.platform,
      mediaUrl: local ? this.localMediaUrl(source) : '',
      autoplay: this.autoplay,
      startSeconds: this.resumeSeconds ?? source.startSeconds,
      endSeconds: source.endSeconds,
      playbackId: this.sourceIndex + 1,
      preferredQuality: local ? LOCAL_QUALITY : this.preferredQuality,
      requestQuality: !local && (this.bilibiliLoggedIn || this.preferredQuality <= 32),
      volume: this.volumePreference,
      volumePercent: source.volumePercent,
      muted: this.mutedPreference,
      previewCapture: this.previewCaptureActive,
      learningCapture: this.learningEnabled && this.learningActive,
    });
  }

  startPreviewCapture() {
    if (this.previewCaptureActive) return false;
    this.previewCaptureActive = true;
    this.send({ type: 'preview-capture-start' });
    return true;
  }

  stopPreviewCapture() {
    if (!this.previewCaptureActive) return false;
    this.previewCaptureActive = false;
    this.send({ type: 'preview-capture-stop' });
    return true;
  }

  setLoginState(loggedIn) {
    this.bilibiliLoggedIn = Boolean(loggedIn);
    if (this.currentPlatform === 'local') return this.bilibiliLoggedIn;
    this.configureGuest();
    return this.bilibiliLoggedIn;
  }

  reloadAtQuality(qn) {
    const source = this.currentSource;
    const quality = Number(qn);
    if (!source || source.platform === 'local' || !this.webview
      || ![16, 32, 64, 80].includes(quality)) return false;
    this.autoplay = this.playing;
    this.preferredQuality = quality;
    this.resumeSeconds = Math.max(
      Number(source.startSeconds) || 0,
      Number(this.state.currentTime) || Number(source.startSeconds) || 0,
    );
    this.domReady = false;
    this.guestReady = false;
    this.frameReady = false;
    this.qualityAutoRetryKey = '';
    this.loadStartedAt = performance.now();
    this.readyLatencyMs = null;
    this.domReadyLatencyMs = null;
    this.guestReadyLatencyMs = null;
    this.videoAttachedLatencyMs = null;
    if (this.webview) {
      this.webview.style.opacity = '0';
      this.webview.style.visibility = 'hidden';
    }
    this.pendingCommands = [];
    this.publishState({
      ...this.state,
      attached: false,
      paused: true,
      ended: false,
      currentTime: this.resumeSeconds,
      qualityStatus: 'pending',
      qualityRequested: quality,
      qualityError: null,
    }, true);
    try {
      this.webview.reload();
    } catch {
      this.loadCurrentSource({ autoplay: this.autoplay });
      return false;
    }
    return true;
  }

  send(command) {
    if (!this.webview) return false;
    if (!this.domReady || !this.guestReady || typeof this.webview.send !== 'function') {
      this.pendingCommands.push(command);
      if (this.pendingCommands.length > 32) this.pendingCommands.shift();
      return false;
    }
    try {
      this.webview.send('cinema:player-command', command);
      return true;
    } catch {
      return false;
    }
  }

  flushCommands() {
    if (!this.domReady || !this.guestReady) return;
    const commands = this.pendingCommands.splice(0);
    for (const command of commands) this.send(command);
  }

  play() {
    this.playbackRequested = true;
    if (!this.frameReady || this.state.error || !this.state.attached) {
      this.resetPlaybackFailureBudget();
      this.loadCurrentSource({ autoplay: true, forceReload: true });
      return;
    }
    this.lastPlaybackProgressAt = performance.now();
    this.lastPlaybackProgressTime = Number(this.state.currentTime) || 0;
    this.send({ type: 'play' });
  }

  pause() {
    this.playbackRequested = false;
    this.send({ type: 'pause' });
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  seek(time) {
    this.send({ type: 'seek', time: Math.max(0, Number(time) || 0) });
  }

  seekRelative(seconds) {
    const duration = Number(this.state.duration);
    const next = Math.max(0, Math.min(
      Number.isFinite(duration) ? duration : Number.POSITIVE_INFINITY,
      Number(this.state.currentTime || 0) + Number(seconds || 0),
    ));
    this.seek(next);
  }

  updateListener(position, forward, up, now = performance.now(), force = false) {
    if (!this.guestReady || !position || !forward || !up) return false;
    if (!force && now - this.lastListenerAt < 50) return false;
    const pose = {
      position: Array.from(position, Number),
      forward: Array.from(forward, Number),
      up: Array.from(up, Number),
    };
    if (!force && this.lastListenerPose
      && pose.position.every((value, index) => value === this.lastListenerPose.position[index])
      && pose.forward.every((value, index) => value === this.lastListenerPose.forward[index])
      && pose.up.every((value, index) => value === this.lastListenerPose.up[index])) {
      return false;
    }
    this.lastListenerAt = now;
    this.lastListenerPose = pose;
    return this.send({
      type: 'listener',
      ...pose,
      acoustics: buildAcousticProfile(pose.position, {
        speakerSpread: 6,
      }),
    });
  }

  setMuted(muted) {
    this.mutedPreference = Boolean(muted);
    this.publishState({ muted: this.mutedPreference });
    this.send({ type: 'mute', muted: this.mutedPreference });
  }

  setVolume(volume) {
    const normalized = Math.max(0, Math.min(1, Number(volume) || 0));
    this.volumePreference = normalized;
    this.mutedPreference = normalized === 0;
    this.publishState({ volume: normalized, muted: this.mutedPreference });
    this.send({ type: 'volume', volume: normalized });
  }

  controlSnapshot() {
    return {
      attached: Boolean(this.state.attached),
      title: this.currentSource?.title || '',
      playing: this.playing,
      paused: Boolean(this.state.paused),
      sourceIndex: this.sourceIndex,
      volumePercent: Math.round(
        Math.max(0, Math.min(1, Number(this.state.volume) || 0)) * 100,
      ),
    };
  }

  mediaControl(action, options = {}) {
    const normalizedAction = String(action || '').trim().toUpperCase();
    if (normalizedAction === 'PAUSE') {
      this.pause();
      return { status: 'APPLIED', action: normalizedAction, ...this.controlSnapshot() };
    }
    if (normalizedAction === 'RESUME') {
      this.play();
      return { status: 'APPLIED', action: normalizedAction, ...this.controlSnapshot() };
    }
    if (normalizedAction === 'SET_VOLUME') {
      const percent = Math.max(0, Math.min(100, Number(options.volumePercent) || 0));
      this.setVolume(percent / 100);
      return { status: 'APPLIED', action: normalizedAction, ...this.controlSnapshot() };
    }
    if (normalizedAction === 'ADJUST_VOLUME') {
      const current = Math.round(
        Math.max(0, Math.min(1, Number(this.state.volume) || 0)) * 100,
      );
      const delta = Math.max(-100, Math.min(100, Number(options.deltaPercent) || 0));
      const percent = Math.max(0, Math.min(100, current + delta));
      this.setVolume(percent / 100);
      return { status: 'APPLIED', action: normalizedAction, ...this.controlSnapshot() };
    }
    if (normalizedAction === 'NEXT' || normalizedAction === 'PREVIOUS') {
      if (this.sources.length <= 1) {
        return {
          status: 'UNAVAILABLE',
          action: normalizedAction,
          message: '当前没有上一集或下一集',
          ...this.controlSnapshot(),
        };
      }
      const changed = normalizedAction === 'NEXT' ? this.next() : this.previous();
      return {
        status: changed ? 'ACCEPTED' : 'UNAVAILABLE',
        action: normalizedAction,
        message: changed ? '切换已发出，等待播放器确认' : '播放列表没有完成切换',
        ...this.controlSnapshot(),
      };
    }
    if (normalizedAction === 'PLAY_TITLE') {
      const query = String(options.query || '').trim();
      const resolved = resolveSourceQuery(this.sources, query);
      if (resolved.status !== 'UNIQUE') {
        return {
          status: resolved.status,
          action: normalizedAction,
          message: resolved.status === 'AMBIGUOUS'
            ? '片名匹配到多个条目' : '播放目录中没有匹配的片名',
          candidates: resolved.candidates,
          ...this.controlSnapshot(),
        };
      }
      const selected = this.select(resolved.index);
      if (!selected && resolved.index === this.sourceIndex) this.play();
      return {
        status: 'ACCEPTED',
        action: normalizedAction,
        message: '播放请求已发出，等待播放器确认',
        ...this.controlSnapshot(),
      };
    }
    return {
      status: 'REJECTED',
      action: normalizedAction,
      message: '不支持的播放器动作',
      ...this.controlSnapshot(),
    };
  }

  async setQuality(qn) {
    const target = Number(qn);
    if (![16, 32, 64, 80].includes(target)) {
      return { ok: false, requested: target, error: '不支持的清晰度' };
    }
    if (this.currentPlatform === 'local') {
      if (target !== LOCAL_QUALITY) {
        const error = `本地视频固定为 ${QUALITY_LABELS.get(LOCAL_QUALITY)}`;
        this.publishState({
          ...this.state,
          quality: LOCAL_QUALITY,
          decodedQuality: LOCAL_QUALITY,
          qualityStatus: 'failed',
          qualityTarget: LOCAL_QUALITY,
          qualityRequested: target,
          qualityError: error,
        }, true);
        return { ok: false, requested: target, quality: LOCAL_QUALITY, error };
      }
      this.publishState({
        ...this.state,
        quality: LOCAL_QUALITY,
        decodedQuality: LOCAL_QUALITY,
        qualityStatus: 'confirmed',
        qualityTarget: LOCAL_QUALITY,
        qualityRequested: LOCAL_QUALITY,
        qualityError: null,
      }, true);
      return {
        ok: true,
        requested: LOCAL_QUALITY,
        quality: LOCAL_QUALITY,
        final: { ...this.state },
      };
    }
    this.preferredQuality = target;
    const decodedQuality = () => {
      const decoded = Number(this.state.decodedQuality);
      if ([16, 32, 64, 80].includes(decoded)) return decoded;
      const width = Number(this.state.width) || 0;
      const height = Number(this.state.height) || 0;
      if (width >= 1920 || height >= 1080) return 80;
      if (width >= 1280 || height >= 720) return 64;
      if (width >= 854 || height >= 480) return 32;
      if (width >= 640 || height >= 360) return 16;
      return null;
    };
    const confirm = (width = this.state.width, height = this.state.height) => {
      this.publishState({
        ...this.state,
        quality: target,
        decodedQuality: target,
        width: Number(width) || this.state.width || 0,
        height: Number(height) || this.state.height || 0,
        qualityStatus: 'confirmed',
        qualityRequested: target,
        qualityError: null,
      }, true);
      this.refreshQualityOptions();
      return { ok: true, requested: target, quality: target, final: { ...this.state } };
    };
    const currentDecoded = decodedQuality();
    if (currentDecoded === target) return confirm();

    this.publishState({
      ...this.state,
      qualityStatus: 'pending',
      qualityRequested: target,
      qualityError: null,
    }, true);
    this.lastQualityCommandResult = null;
    const commandSent = this.send({ type: 'quality', qn: target });
    if (commandSent) {
      let commandRejected = false;
      const wait = (milliseconds) => new Promise((resolveWait) => {
        setTimeout(resolveWait, milliseconds);
      });
      const startedAt = performance.now();
      const deadline = startedAt + 8000;
      while (performance.now() < deadline) {
        await wait(250);
        if (decodedQuality() === target) return confirm();
        const command = this.lastQualityCommandResult;
        if (command?.qn === target && !command.started && performance.now() > startedAt + 1_500) {
          commandRejected = true;
          break;
        }
      }
      if (!commandRejected) {
        const actual = decodedQuality();
        const label = QUALITY_LABELS.get(target);
        const error = `播放器已接受 ${label} 选择，但实际解码分辨率仍为 ${actual || '未知'}`;
        this.publishState({
          ...this.state,
          quality: actual || this.state.quality,
          qualityStatus: 'failed',
          qualityRequested: target,
          qualityError: error,
        }, true);
        return { ok: false, requested: target, quality: actual, error };
      }
    }

    const bridge = globalThis.cinemaDesktop;
    if (bridge?.setBilibiliQuality) {
      this.publishState({
        ...this.state,
        qualityStatus: 'pending',
        qualityRequested: target,
        qualityError: null,
      }, true);
      try {
        const result = await bridge.setBilibiliQuality(target);
        if (result?.superseded) return result;
        const final = result?.final || {};
        const finalQuality = Number(
          final.dimensionQuality ?? final.activeQn ?? final.reportedQuality ?? final.quality
            ?? result?.quality ?? this.state.quality,
        );
        const actualQuality = [16, 32, 64, 80].includes(finalQuality)
          ? finalQuality : this.state.quality;
        const confirmed = Boolean(result?.ok) || actualQuality === target;
        if (confirmed) {
          this.publishState({
            ...this.state,
            quality: actualQuality,
            width: Number(final.width) || this.state.width || 0,
            height: Number(final.height) || this.state.height || 0,
            qualityStatus: 'confirmed',
            qualityRequested: target,
            qualityError: null,
          }, true);
        } else {
          this.publishState({
            ...this.state,
            quality: actualQuality,
            width: Number(final.width) || this.state.width || 0,
            height: Number(final.height) || this.state.height || 0,
            qualityStatus: 'failed',
            qualityRequested: target,
            qualityError: result?.error || '清晰度切换失败',
          }, true);
        }
        this.refreshQualityOptions();
        return confirmed ? { ...result, ok: true, quality: actualQuality } : result;
      } catch (error) {
        this.publishState({
          ...this.state,
          qualityStatus: 'failed',
          qualityRequested: target,
          qualityError: error?.message || String(error),
        }, true);
        return { ok: false, requested: target, error: error?.message || String(error) };
      }
    }
    this.send({ type: 'quality', qn: target });
    return null;
  }

  refreshQualityOptions() {
    if (this.currentPlatform === 'local') {
      this.publishState({
        ...this.state,
        quality: LOCAL_QUALITY,
        decodedQuality: LOCAL_QUALITY,
        qualityOptions: [{ quality: LOCAL_QUALITY, label: QUALITY_LABELS.get(LOCAL_QUALITY) }],
        qualityTarget: LOCAL_QUALITY,
        qualityStatus: 'confirmed',
        qualityRequested: LOCAL_QUALITY,
        qualityError: null,
      }, true);
      return;
    }
    this.send({ type: 'refresh-quality' });
  }

  playbackSnapshot() {
    const source = this.currentSource;
    if (!source || !this.state.attached) return null;
    return {
      version: 1,
      platform: source.platform,
      bvid: source.bvid || '',
      bangumiId: source.bangumiId || '',
      playKey: source.playKey || '',
      playUrl: source.playUrl || '',
      page: source.page || 1,
      localPath: source.localPath || '',
      sourceIndex: this.sourceIndex,
      title: source.title,
      keywords: source.keywords || [],
      positionSeconds: Math.max(
        Number(source.startSeconds) || 0,
        Math.floor(Number(this.state.currentTime) || 0),
      ),
      durationSeconds: Number.isFinite(Number(this.state.duration))
        ? Math.floor(Number(this.state.duration)) : null,
      quality: this.qualityTarget(source),
      volume: this.volumePreference,
      volumePercent: source.volumePercent,
      muted: this.mutedPreference,
      updatedAtMs: Date.now(),
    };
  }

  persistPlaybackState(force = false) {
    if (!this.persistenceEnabled || !this.persistenceReady) return false;
    const snapshot = this.playbackSnapshot();
    if (!snapshot) return false;
    const signature = [
      snapshot.platform,
      snapshot.bvid,
      snapshot.playKey,
      snapshot.page,
      snapshot.localPath,
      snapshot.positionSeconds,
      snapshot.quality,
      snapshot.volume,
      snapshot.volumePercent,
      snapshot.muted,
    ].join(':');
    const now = Date.now();
    if (!force && signature === this.lastSaveSignature) return false;
    if (!force && now - this.lastSaveAt < 900) return false;
    this.lastSaveSignature = signature;
    this.lastSaveAt = now;
    globalThis.cinemaDesktop?.savePlaybackState?.(snapshot);
    return true;
  }

  flushPlaybackState() {
    const snapshot = this.playbackSnapshot();
    if (!snapshot) return false;
    globalThis.cinemaDesktop?.flushPlaybackState?.(snapshot);
    return true;
  }

  select(index, { autoplay = true, resetFailureBudget = true } = {}) {
    const next = Number(index);
    if (!Number.isInteger(next) || next < 0 || next >= this.sources.length) {
      return false;
    }
    if (resetFailureBudget) this.resetPlaybackFailureBudget();
    if (next === this.sourceIndex && !this.frameReady && !this.state.attached) {
      this.loadCurrentSource({ autoplay, forceReload: true });
      return true;
    }
    if (next === this.sourceIndex) return false;
    this.sourceIndex = next;
    this.loadCurrentSource({ autoplay });
    return true;
  }

  previous() {
    return this.select((this.sourceIndex - 1 + this.sources.length) % this.sources.length);
  }

  next() {
    return this.select((this.sourceIndex + 1) % this.sources.length);
  }

  debugState() {
    const sourceVolumePercent = Number(this.currentSource?.volumePercent) || 0;
    const effectiveVolume = effectivePlaybackGain(
      this.volumePreference,
      sourceVolumePercent,
      this.mutedPreference,
    );
    return Object.freeze({
      ...this.state,
      sourceIndex: this.sourceIndex,
      preferredQuality: this.preferredQuality,
      sourceTitle: this.currentSource?.title || '',
      sourcePlatform: this.currentSource?.platform || '',
      sourceVolumePercent,
      effectiveVolume,
      sourceUrl: this.currentSource?.platform === 'local'
        ? this.localMediaUrl(this.currentSource)
        : this.currentSource?.playUrl || '',
      domReady: this.domReady,
      guestReady: this.guestReady,
      frameReady: this.frameReady,
      readyLatencyMs: this.readyLatencyMs,
      domReadyLatencyMs: this.domReadyLatencyMs,
      guestReadyLatencyMs: this.guestReadyLatencyMs,
      videoAttachedLatencyMs: this.videoAttachedLatencyMs,
      learningEnabled: this.learningEnabled,
      learningActive: this.learningActive,
      autoplay: this.autoplay,
      persistenceEnabled: this.persistenceEnabled,
      restoredFromPersistence: Boolean(this.restoredPlayback),
      restoredPositionSeconds: this.restoredPlayback?.positionSeconds ?? null,
    });
  }
}
