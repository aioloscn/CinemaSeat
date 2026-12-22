import { app, BrowserWindow, ipcMain, Menu, session, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandBilibiliVideoPages } from './electron/bilibili-video-config.mjs';
import { CinemaLiveAudienceClient } from './electron/cinema-live-client.mjs';
import {
  CinemaLearningService,
  defaultLearningConfig,
} from './electron/cinema-asr-service.mjs';
import {
  defaultSnapshotDiscoveryFile,
  startCinemaSeatSnapshotRuntime,
  stopCinemaSeatSnapshotRuntime,
} from './electron/cinema-snapshot-runtime.mjs';

const projectRoot = dirname(fileURLToPath(import.meta.url));
const appIconPath = join(projectRoot, 'assets', 'app-icon.ico');
const bundledVideosConfigPath = join(projectRoot, 'videos.json');
const rendererPreload = join(projectRoot, 'renderer-preload.cjs');
const playerPreload = join(projectRoot, 'preload.cjs');
const bilibiliPartition = 'persist:cinema-bilibili';
const smokeTest = process.argv.includes('--smoke-test');
const localSmokeTest = smokeTest && process.argv.includes('--smoke-local');
const persistenceSmoke = smokeTest && process.argv.includes('--smoke-persistence');
const learningSmokeTest = smokeTest && process.env.CINEMA_SEAT_SMOKE_LEARNING === '1';
const createShortcutRequested = process.argv.includes('--create-desktop-shortcut');
if (smokeTest) {
  app.setPath('userData', join(app.getPath('temp'), 'cinema-seat-smoke-profile'));
} else {
  const portableUserData = join(projectRoot, '.local', 'user-data');
  mkdirSync(portableUserData, { recursive: true });
  app.setPath('userData', portableUserData);
}
const playbackStatePath = join(app.getPath('userData'), 'playback-state.json');

const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.woff2', 'font/woff2'],
]);

let mainWindow = null;
let loginWindow = null;
let staticServer = null;
let staticServerOrigin = '';
let audienceSnapshotRuntime = null;
let audienceSnapshotStatus = {
  state: 'starting',
  preferredPort: 5195,
  port: null,
  snapshotUrl: '',
  fallback: false,
  reason: '',
  discoveryFile: '',
  discoveryError: '',
};
let audienceLiveClient = null;
let videoGuest = null;
let bilibiliSession = null;
let videosConfigPath = bundledVideosConfigPath;
let videosConfigWatcher = null;
let videosConfigWatchTimer = null;
let videosConfigRevision = 0;
const bilibiliVideoPagesCache = new Map();
let lastPlaybackState = null;
let playbackStateSaveTimer = null;
let persistenceSmokePosition = null;
let screenLightingActive = false;
let screenLightingTimer = null;
let screenLightingBusy = false;
let screenLightingFallbackTimer = null;
let nativeScreenLightingReady = false;
let lastScreenLightingAt = 0;
let qualityGeneration = 0;
let qualityQueue = Promise.resolve();
let learningService = null;
const mediaControlToken = randomUUID();

app.setName('Cinema Seat');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('lang', 'zh-CN');
app.commandLine.appendSwitch(
  'host-resolver-rules',
  'MAP hw-v2-web-player-tracker.biliapi.net 0.0.0.0, '
    + 'MAP hw-v2-web-player-tracker.biliapi.net. 0.0.0.0',
);

function browserUserAgent() {
  const chromeVersion = process.versions.chrome || '143.0.0.0';
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 `
    + `(KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

function sendToMainWindow(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const contents = mainWindow.webContents;
  if (!contents || contents.isDestroyed()) return false;
  contents.send(channel, payload);
  return true;
}

function sendLearningStatus(status) {
  sendToMainWindow('cinema:learning-status', status);
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const script = `window.cinemaPlayer?.applyLearningStatus?.(${JSON.stringify(status)});`;
  void mainWindow.webContents.executeJavaScript(script).catch(() => {});
}

function normalizePlaybackState(value) {
  if (!value || typeof value !== 'object') return null;
  const platform = String(value.platform
    || (value.localPath ? 'local' : 'bilibili')).toLowerCase();
  const bvid = String(value.bvid || '');
  const bangumiId = String(value.bangumiId || '').toLowerCase();
  const playKey = String(value.playKey || '');
  const localPath = String(value.localPath || value.path || '').trim();
  const page = Number(value.page);
  const positionSeconds = Number(value.positionSeconds);
  const validSource = platform === 'local'
    ? Boolean(localPath)
    : platform === 'bilibili'
      && ((/^BV[0-9A-Za-z]+$/.test(bvid)
        && Number.isSafeInteger(page) && page >= 1)
        || /^(?:ss|ep)\d+$/.test(bangumiId));
  if (!validSource || !Number.isFinite(positionSeconds) || positionSeconds < 0) {
    return null;
  }
  return {
    version: 1,
    platform,
    bvid,
    bangumiId,
    playKey,
    page: platform === 'bilibili' ? page : 1,
    localPath: platform === 'local' ? localPath : '',
    quality: [16, 32, 64, 80].includes(Number(value.quality))
      ? Number(value.quality) : null,
    volume: Number.isFinite(Number(value.volume))
      ? Math.max(0, Math.min(1, Number(value.volume))) : 1,
    muted: Boolean(value.muted),
    sourceIndex: Number.isSafeInteger(Number(value.sourceIndex)) ? Number(value.sourceIndex) : null,
    title: String(value.title || ''),
    positionSeconds: Math.floor(positionSeconds),
    durationSeconds: Number.isFinite(Number(value.durationSeconds))
      ? Math.floor(Number(value.durationSeconds)) : null,
    updatedAtMs: Number.isFinite(Number(value.updatedAtMs))
      ? Number(value.updatedAtMs) : Date.now(),
  };
}

async function loadStoredPlaybackState() {
  try {
    return normalizePlaybackState(JSON.parse(await readFile(playbackStatePath, 'utf8')));
  } catch {
    return null;
  }
}

async function writeStoredPlaybackState() {
  if (!lastPlaybackState) return;
  await mkdir(dirname(playbackStatePath), { recursive: true });
  await writeFile(playbackStatePath, `${JSON.stringify(lastPlaybackState, null, 2)}\n`);
}

function schedulePlaybackStateSave(value) {
  const normalized = normalizePlaybackState(value);
  if (!normalized) return false;
  lastPlaybackState = normalized;
  clearTimeout(playbackStateSaveTimer);
  playbackStateSaveTimer = setTimeout(() => {
    playbackStateSaveTimer = null;
    void writeStoredPlaybackState().catch((error) => {
      console.warn(`Playback state save failed: ${error.message}`);
    });
  }, 180);
  return true;
}

function flushPlaybackStateSync() {
  clearTimeout(playbackStateSaveTimer);
  playbackStateSaveTimer = null;
  if (!lastPlaybackState) return;
  try {
    mkdirSync(dirname(playbackStatePath), { recursive: true });
    writeFileSync(playbackStatePath, `${JSON.stringify(lastPlaybackState, null, 2)}\n`);
  } catch (error) {
    console.warn(`Playback state flush failed: ${error.message}`);
  }
}

async function loadExpandedVideosConfig() {
  const config = JSON.parse(await readFile(videosConfigPath, 'utf8'));
  return expandBilibiliVideoPages(config, {
    cache: bilibiliVideoPagesCache,
    onError: (error) => {
      console.warn(`Bilibili 分 P 解析失败：${error?.message || error}`);
    },
  });
}

async function publishVideosConfig() {
  videosConfigRevision += 1;
  try {
    const config = await loadExpandedVideosConfig();
    if (!config || !Array.isArray(config.sources) || config.sources.length === 0) {
      throw new Error('videos.json 中没有可用的 sources');
    }
    sendToMainWindow('cinema:videos-config-changed', {
      ok: true,
      config,
      revision: videosConfigRevision,
      path: videosConfigPath,
    });
  } catch (error) {
    sendToMainWindow('cinema:videos-config-changed', {
      ok: false,
      revision: videosConfigRevision,
      path: videosConfigPath,
      error: error?.message || String(error),
    });
  }
}

function scheduleVideosConfigBroadcast() {
  clearTimeout(videosConfigWatchTimer);
  videosConfigWatchTimer = setTimeout(() => {
    videosConfigWatchTimer = null;
    void publishVideosConfig();
  }, 180);
}

async function prepareVideosConfig() {
  let candidate = process.env.CINEMA_SEAT_VIDEOS?.trim();
  if (!candidate) {
    candidate = smokeTest
      ? join(app.getPath('userData'), 'videos.json')
      : join(app.isPackaged ? dirname(process.execPath) : projectRoot, 'videos.json');
  }
  try {
    await mkdir(dirname(candidate), { recursive: true });
    if (smokeTest || !existsSync(candidate)) {
      await copyFile(bundledVideosConfigPath, candidate);
    }
    videosConfigPath = candidate;
  } catch {
    const fallback = join(app.getPath('userData'), 'videos.json');
    try {
      await mkdir(dirname(fallback), { recursive: true });
      if (!existsSync(fallback)) await copyFile(bundledVideosConfigPath, fallback);
      videosConfigPath = fallback;
    } catch {
      videosConfigPath = bundledVideosConfigPath;
    }
  }
  videosConfigWatcher?.close();
  try {
    videosConfigWatcher = watch(dirname(videosConfigPath), { persistent: false }, (_event, filename) => {
      if (!filename || basename(filename) === basename(videosConfigPath)) {
        scheduleVideosConfigBroadcast();
      }
    });
    videosConfigWatcher.on('error', (error) => {
      console.warn(`videos.json watcher failed: ${error.message}`);
    });
  } catch (error) {
    videosConfigWatcher = null;
    console.warn(`videos.json watcher unavailable: ${error.message}`);
  }
  console.log(`Video config: ${videosConfigPath}`);
}

async function seedPersistenceSmokeState() {
  if (!persistenceSmoke) return;
  const config = JSON.parse(await readFile(videosConfigPath, 'utf8'));
  const first = config.sources.find((source) => {
    const url = String(source.url || source.bvid || '');
    return /BV[0-9A-Za-z]+/.test(url);
  });
  const bvid = String(first?.url || first?.bvid || '').match(/BV[0-9A-Za-z]+/)?.[0];
  if (!bvid) return;
  const startSeconds = (() => {
    const raw = String(first?.startSeconds ?? first?.start ?? '0');
    if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
    const parts = raw.split(':').map(Number);
    return parts.length >= 2 && parts.every((part) => Number.isFinite(part))
      ? parts.reduce((total, part) => total * 60 + part, 0) : 0;
  })();
  persistenceSmokePosition = startSeconds + 120;
  const fixture = normalizePlaybackState({
    version: 1,
    bvid,
    page: 1,
    sourceIndex: 0,
    title: String(first.title || ''),
    positionSeconds: persistenceSmokePosition,
    durationSeconds: 1200,
    volume: 0.73,
    muted: false,
    updatedAtMs: Date.now(),
  });
  if (!fixture) return;
  lastPlaybackState = fixture;
  await writeStoredPlaybackState();
}

function stopVideosConfigWatcher() {
  clearTimeout(videosConfigWatchTimer);
  videosConfigWatchTimer = null;
  videosConfigWatcher?.close();
  videosConfigWatcher = null;
}

function comparablePath(filePath) {
  const resolved = resolve(String(filePath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function configuredLocalVideoPath(rawPath) {
  const requested = String(rawPath || '').trim();
  if (!requested || !['.mp4', '.webm'].includes(extname(requested).toLowerCase())) {
    return null;
  }
  try {
    const config = JSON.parse(await readFile(videosConfigPath, 'utf8'));
    const configDirectory = dirname(videosConfigPath);
    const requestedKey = comparablePath(resolve(configDirectory, requested));
    for (const source of Array.isArray(config?.sources) ? config.sources : []) {
      if (String(source?.platform || '').toLowerCase() !== 'local') continue;
      const entries = Array.isArray(source.items) && source.items.length > 0
        ? source.items
        : [source];
      for (const entry of entries) {
        const candidate = String(entry?.path || '').trim();
        const resolvedCandidate = candidate ? resolve(configDirectory, candidate) : '';
        if (resolvedCandidate && comparablePath(resolvedCandidate) === requestedKey) {
          const info = await stat(resolvedCandidate);
          return info.isFile() ? resolvedCandidate : null;
        }
      }
    }
  } catch {}
  return null;
}

function isAllowedBilibiliVideo(rawUrl) {
  if (rawUrl === '' || rawUrl === 'about:blank') return true;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:'
      || (url.hostname !== 'www.bilibili.com' && url.hostname !== 'bilibili.com')) {
      return false;
    }
    return url.pathname.startsWith('/video/')
      || /^\/bangumi\/play\/(?:ss|ep)\d+\/?$/i.test(url.pathname);
  } catch {
    return false;
  }
}

function isBilibiliHost(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/\.$/, '').toLowerCase();
    return host === 'bilibili.com' || host.endsWith('.bilibili.com');
  } catch {
    return false;
  }
}

function isAllowedVideoSurface(rawUrl) {
  if (isAllowedBilibiliVideo(rawUrl)) return true;
  if (!staticServerOrigin) return false;
  try {
    const url = new URL(rawUrl);
    return url.origin === staticServerOrigin && url.pathname === '/local-player.html';
  } catch {
    return false;
  }
}

function configureBilibiliSession() {
  if (bilibiliSession) return bilibiliSession;
  const biliSession = session.fromPartition(bilibiliPartition);
  bilibiliSession = biliSession;
  biliSession.setUserAgent(browserUserAgent(), 'zh-CN,zh;q=0.9,en;q=0.7');
  biliSession.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp');
  biliSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    let host = '';
    try {
      host = new URL(details.url).hostname.replace(/\.$/, '');
    } catch {}
    callback({ cancel: /(?:^|\.)biliapi\.net$/i.test(host) && /web-player-tracker/i.test(host) });
  });
  biliSession.setPermissionCheckHandler(() => false);
  biliSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  biliSession.on('will-download', (event) => event.preventDefault());
  return biliSession;
}

async function hasBilibiliLogin() {
  const cookies = await configureBilibiliSession().cookies.get({
    url: 'https://www.bilibili.com/',
    name: 'SESSDATA',
  });
  return cookies.some((cookie) => Boolean(cookie.value));
}

async function applyBilibiliQuality(qn) {
  if (!Number.isInteger(qn) || ![0, 16, 32, 64, 80].includes(qn)) {
    throw new Error('不支持的 B站清晰度');
  }
  if (!videoGuest || videoGuest.isDestroyed()) {
    return { ok: false, requested: qn, error: 'B站播放器尚未加载' };
  }
  return videoGuest.executeJavaScript(`(async () => {
    const requested = ${qn};
    const wait = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));
    const player = window.player;
    const reportedQuality = () => {
      try {
        const raw = typeof player?.getQuality === 'function' ? player.getQuality() : null;
        const value = raw && typeof raw === 'object'
          ? raw.realQ ?? raw.nowQ ?? raw.newQ
          : raw;
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? number : null;
      } catch {
        return null;
      }
    };
    const qualityFromDimensions = (width, height) => {
      if (width >= 1920 || height >= 1080) return 80;
      if (width >= 1280 || height >= 720) return 64;
      if (width >= 854 || height >= 480) return 32;
      if (width >= 640 || height >= 360) return 16;
      return null;
    };
    const snapshot = () => {
      const active = document.querySelector(
        '.bpx-player-ctrl-quality-menu-item.bpx-state-active, '
          + '.bpx-player-ctrl-quality-menu-item[aria-checked="true"]',
      );
      const activeQn = Number.isFinite(Number(active?.dataset.value))
        ? Number(active.dataset.value) : null;
      const playerQuality = reportedQuality();
      const media = player?.mediaElement
        || [...document.querySelectorAll('video')]
          .sort((left, right) => right.videoWidth * right.videoHeight - left.videoWidth * left.videoHeight)[0]
        || null;
      const width = Number(media?.videoWidth) || 0;
      const height = Number(media?.videoHeight) || 0;
      const dimensionQuality = qualityFromDimensions(width, height);
      return { quality: playerQuality ?? activeQn, reportedQuality: playerQuality, activeQn, dimensionQuality, width, height };
    };
    const selected = (state) => state.dimensionQuality === requested;
    const actual = (state) => state.dimensionQuality ?? state.quality ?? state.activeQn ?? requested;
    const initial = snapshot();
    if (selected(initial)) {
      return { ok: true, requested, quality: actual(initial), initial, final: initial };
    }
    let apiRequested = false;
    if (typeof player?.requestQuality === 'function') {
      apiRequested = true;
      try { await player.requestQuality(requested); } catch {}
      for (let attempt = 0; attempt < 24; attempt++) {
        await wait(250);
        const current = snapshot();
        if (selected(current)) {
          return { ok: true, requested, quality: actual(current), initial, final: current, apiRequested };
        }
      }
    }
    const root = document.querySelector('.bpx-player-ctrl-quality');
    const trigger = root?.querySelector('.bpx-player-ctrl-quality-result') || root;
    try {
      trigger?.click();
      await wait(120);
      const item = root?.querySelector(
        '.bpx-player-ctrl-quality-menu-item[data-value="' + requested + '"]',
      );
      if (!item) {
        const final = snapshot();
        return {
          ok: false,
          requested,
          quality: actual(final),
          initial,
          final,
          apiRequested,
          error: '当前视频没有这个清晰度',
        };
      }
      if (item.getAttribute('aria-disabled') === 'true'
        || item.classList.contains('bpx-state-disabled')
        || item.disabled) {
        const final = snapshot();
        return {
          ok: false,
          requested,
          quality: actual(final),
          initial,
          final,
          apiRequested,
          requiresLogin: /登录|大会员/.test(String(item.textContent || '')),
          error: '该清晰度需要登录、大会员或当前片源不可用',
        };
      }
      item.click();
    } catch {}
    for (let attempt = 0; attempt < 30; attempt++) {
      await wait(200);
      const current = snapshot();
      if (selected(current)) {
        return { ok: true, requested, quality: actual(current), initial, final: current, apiRequested };
      }
    }
    const final = snapshot();
    return {
      ok: false,
      requested,
      quality: actual(final),
      initial,
      final,
      apiRequested,
      error: '播放器没有确认清晰度切换',
    };
  })()`);
}

function setBilibiliQuality(qn) {
  const generation = ++qualityGeneration;
  const request = qualityQueue.then(() => generation === qualityGeneration
    ? applyBilibiliQuality(qn)
    : { ok: false, superseded: true, error: '清晰度请求已被更新' });
  qualityQueue = request.catch(() => {});
  return request;
}

async function openBilibiliLogin(parent) {
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.show();
    loginWindow.focus();
    return hasBilibiliLogin();
  }
  const window = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 860,
    minHeight: 620,
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    show: !smokeTest,
    backgroundColor: '#ffffff',
    title: '登录哔哩哔哩',
    webPreferences: {
      partition: bilibiliPartition,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  loginWindow = window;
  window.setMenu(null);
  window.webContents.setUserAgent(browserUserAgent());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const closed = new Promise((resolveClosed) => window.once('closed', resolveClosed));
  await window.loadURL('https://passport.bilibili.com/login');
  const loginPoll = setInterval(async () => {
    if (window.isDestroyed()) return;
    try {
      if (await hasBilibiliLogin()) {
        clearInterval(loginPoll);
        if (!window.isDestroyed()) window.close();
      }
    } catch {}
  }, 700);
  window.once('closed', () => clearInterval(loginPoll));
  await closed;
  if (loginWindow === window) loginWindow = null;
  return hasBilibiliLogin();
}

function installWebviewPolicy(window) {
  window.webContents.on('will-attach-webview', (event, preferences, params) => {
    if (!isAllowedVideoSurface(params.src)) {
      event.preventDefault();
      return;
    }
    delete preferences.preloadURL;
    preferences.preload = playerPreload;
    preferences.partition = bilibiliPartition;
    preferences.nodeIntegration = false;
    preferences.nodeIntegrationInSubFrames = false;
    preferences.contextIsolation = true;
    preferences.sandbox = true;
    preferences.backgroundThrottling = false;
    preferences.webSecurity = true;
    preferences.allowRunningInsecureContent = false;
  });

  window.webContents.on('did-attach-webview', (_event, guest) => {
    videoGuest = guest;
    guest.setUserAgent(browserUserAgent());
    guest.setWindowOpenHandler(() => ({ action: 'deny' }));
    guest.on('before-input-event', handleElectronPlayerInput);
    const guard = (event, url) => {
      if (isAllowedVideoSurface(url)) return;
      event.preventDefault();
      if (isBilibiliHost(url)) {
        sendToMainWindow('cinema:bilibili-invalid-video', {
          url: String(url || '').slice(0, 2048),
        });
      }
    };
    guest.on('will-navigate', guard);
    guest.on('will-redirect', guard);
  });
}

function handleElectronPlayerInput(event, input) {
  if (input.type !== 'keyDown' || input.isAutoRepeat) return;
  if (input.control && input.shift && !input.alt && !input.meta
    && String(input.key || '').toLowerCase() === 'l') {
    event.preventDefault();
    learningService?.toggleActive();
    return;
  }
  if (input.control && !input.alt && !input.meta
    && String(input.key || '').toLowerCase() === 'y') {
    event.preventDefault();
    sendToMainWindow('cinema:toggle-curtain');
    return;
  }
  if (input.control && !input.alt && !input.meta
    && String(input.key || '').toLowerCase() === 'h') {
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
    }
    return;
  }
  if (input.control && !input.alt && !input.meta
    && String(input.key || '').toLowerCase() === 'n') {
    event.preventDefault();
    sendToMainWindow('cinema:player-key', 'ToggleNpcs');
    return;
  }
  const arrowKey = {
    Up: 'ArrowUp',
    Down: 'ArrowDown',
  }[input.key] || input.key;
  if (input.control && !input.alt && !input.meta
    && (arrowKey === 'ArrowUp' || arrowKey === 'ArrowDown')) {
    event.preventDefault();
    sendToMainWindow('cinema:player-key', arrowKey === 'ArrowUp' ? 'CurtainUp' : 'CurtainDown');
    return;
  }
  if (input.control || input.alt || input.meta) return;
  if (input.code === 'Space' || input.key === ' ' || input.key === 'Spacebar') {
    event.preventDefault();
    sendToMainWindow('cinema:player-key', 'Space');
    return;
  }
  const aliases = {
    Left: 'ArrowLeft',
    Right: 'ArrowRight',
    Up: 'ArrowUp',
    Down: 'ArrowDown',
  };
  const key = aliases[input.key] || input.key;
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) return;
  event.preventDefault();
  sendToMainWindow('cinema:player-key', key);
}

function dispatchLearningToggleShortcut() {
  let prevented = false;
  handleElectronPlayerInput({
    preventDefault() {
      prevented = true;
    },
  }, {
    type: 'keyDown',
    key: 'L',
    code: 'KeyL',
    control: true,
    shift: true,
    alt: false,
    meta: false,
    isAutoRepeat: false,
  });
  return prevented;
}

function sendScreenLightingFrame(image) {
  if (!screenLightingActive || !mainWindow || mainWindow.isDestroyed()) return;
  if (!image || image.isEmpty?.()) return;
  const now = Date.now();
  if (now - lastScreenLightingAt < 66) return;
  lastScreenLightingAt = now;
  const thumbnail = image.resize({ width: 64, height: 27, quality: 'good' });
  sendToMainWindow('cinema:screen-light', {
    enabled: true,
    observedAtMs: now,
    image: thumbnail.toDataURL(),
  });
}

function stopScreenLighting() {
  const wasActive = screenLightingActive || Boolean(screenLightingTimer);
  screenLightingActive = false;
  clearInterval(screenLightingTimer);
  screenLightingTimer = null;
  screenLightingBusy = false;
  if (wasActive) sendToMainWindow('cinema:screen-light', { enabled: false });
}

async function captureScreenLighting() {
  if (!screenLightingActive || screenLightingBusy || !videoGuest || videoGuest.isDestroyed()) return;
  if (Date.now() - lastScreenLightingAt < 80) return;
  screenLightingBusy = true;
  try {
    let timeout = null;
    const image = await Promise.race([
      videoGuest.capturePage(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('屏幕采光截图超时')), 900);
      }),
    ]);
    clearTimeout(timeout);
    if (!screenLightingActive) return;
    sendScreenLightingFrame(image);
  } catch {
    // A transient capture failure should not stop the next sample.
  } finally {
    screenLightingBusy = false;
  }
}

function startScreenLighting() {
  if (screenLightingTimer) return;
  screenLightingActive = true;
  screenLightingTimer = setInterval(() => {
    void captureScreenLighting();
  }, 250);
  void captureScreenLighting();
}

function armScreenLightingFallback() {
  clearTimeout(screenLightingFallbackTimer);
  if (nativeScreenLightingReady) return;
  screenLightingFallbackTimer = setTimeout(() => {
    screenLightingFallbackTimer = null;
    if (!nativeScreenLightingReady) startScreenLighting();
  }, 2500);
}

function resolveStaticPath(requestUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(requestUrl, 'http://127.0.0.1').pathname);
  } catch {
    return null;
  }
  const target = resolve(projectRoot, `.${pathname === '/' ? '/index.html' : pathname}`);
  const suffix = relative(projectRoot, target);
  if (suffix === '' || suffix.startsWith(`..${sep}`) || suffix === '..') return null;
  if (suffix === 'main.mjs' || suffix === 'renderer-preload.cjs' || suffix === 'preload.cjs') {
    return null;
  }
  if (suffix === '.git' || suffix.startsWith(`.git${sep}`) || suffix.startsWith(`node_modules${sep}`)) {
    return null;
  }
  return target;
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!match) return null;
  let start;
  let end;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Number(match[2]);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) {
    return null;
  }
  return { start, end: Math.min(end, size - 1) };
}

function writeTextResponse(response, status, text) {
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end(text);
}

async function serveFile(request, response, path) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    writeTextResponse(response, 405, 'Method not allowed');
    return;
  }
  const info = await stat(path);
  if (!info.isFile()) throw new Error('Not a file');
  const size = info.size;
  const rangeHeader = request.headers.range;
  const range = rangeHeader ? parseRange(rangeHeader, size) : null;
  if (rangeHeader && !range) {
    response.writeHead(416, {
      'Content-Range': `bytes */${size}`,
      'Accept-Ranges': 'bytes',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    response.end('Range not satisfiable');
    return;
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? Math.max(0, size - 1);
  const length = size === 0 ? 0 : end - start + 1;
  response.writeHead(range ? 206 : 200, {
    'Content-Type': mimeTypes.get(extname(path).toLowerCase()) || 'application/octet-stream',
    'Content-Length': length,
    'Accept-Ranges': 'bytes',
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    'Cache-Control': 'no-cache',
  });
  if (request.method === 'HEAD' || length === 0) {
    response.end();
    return;
  }
  const stream = createReadStream(path, { start, end });
  stream.on('error', (error) => response.destroy(error));
  response.on('close', () => stream.destroy());
  stream.pipe(response);
}

async function serveConfiguredLocalVideo(request, response, pathname) {
  if (pathname !== '/local-media') return false;
  let requestedPath = '';
  try {
    requestedPath = new URL(request.url || '/', 'http://127.0.0.1').searchParams.get('path') || '';
  } catch {}
  const mediaPath = await configuredLocalVideoPath(requestedPath);
  if (!mediaPath) {
    writeTextResponse(response, 404, 'Not found');
    return true;
  }
  try {
    await serveFile(request, response, mediaPath);
  } catch {
    if (!response.headersSent) writeTextResponse(response, 404, 'Not found');
    else response.destroy();
  }
  return true;
}

async function serveStatic(request, response) {
  let pathname = '';
  try {
    pathname = new URL(request.url || '/', 'http://127.0.0.1').pathname;
  } catch {}
  if (await serveConfiguredLocalVideo(request, response, pathname)) return;
  if (pathname === '/videos.json') {
    try {
      const config = await loadExpandedVideosConfig();
      const body = Buffer.from(JSON.stringify(config));
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch (error) {
      writeTextResponse(response, 500, `videos.json 解析失败：${error?.message || error}`);
    }
    return;
  }
  const path = resolveStaticPath(request.url || '/');
  if (!path) {
    writeTextResponse(response, 404, 'Not found');
    return;
  }
  try {
    await serveFile(request, response, path);
  } catch {
    if (!response.headersSent) writeTextResponse(response, 404, 'Not found');
    else response.destroy();
  }
}

async function startStaticServer() {
  staticServer = createServer((request, response) => {
    void serveStatic(request, response);
  });
  await new Promise((resolveListening, reject) => {
    staticServer.once('error', reject);
    staticServer.listen(0, '127.0.0.1', resolveListening);
  });
  staticServerOrigin = `http://127.0.0.1:${staticServer.address().port}`;
  return `${staticServerOrigin}/`;
}

async function startAudienceSnapshotServer() {
  const requestedPort = Number(process.env.CINEMA_SEAT_SNAPSHOT_PORT || (smokeTest ? 0 : 5195));
  const port = Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535
    ? requestedPort : 5195;
  try {
    audienceSnapshotRuntime = await startCinemaSeatSnapshotRuntime({
      preferredPort: port,
      sessionId: randomUUID(),
      controlToken: mediaControlToken,
      onCommand: executeCinemaMediaCommand,
      discoveryFile: smokeTest
        ? ''
        : process.env.CINEMA_SEAT_DISCOVERY_FILE?.trim() || defaultSnapshotDiscoveryFile(),
    });
    audienceSnapshotStatus = audienceSnapshotRuntime.status;
  } catch (error) {
    audienceSnapshotStatus = {
      ...audienceSnapshotStatus,
      state: 'unavailable',
      reason: error?.message || String(error),
    };
    console.error('CinemaSeat snapshot runtime startup failed', error);
  }
}

async function executeCinemaMediaCommand(input) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return {
      ok: false,
      status: 'UNAVAILABLE',
      error: 'CinemaSeat window is unavailable',
    };
  }
  const action = String(input?.action || '').trim().toUpperCase();
  const supported = new Set([
    'PAUSE',
    'RESUME',
    'NEXT',
    'PREVIOUS',
    'SET_VOLUME',
    'ADJUST_VOLUME',
    'PLAY_TITLE',
  ]);
  if (!supported.has(action)) {
    return {
      ok: false,
      status: 'REJECTED',
      error: 'Unsupported media action',
    };
  }
  const options = {
    volumePercent: Number(input?.volumePercent),
    deltaPercent: Number(input?.deltaPercent),
    query: String(input?.query || '').trim().slice(0, 200),
  };
  const script = `(async () => {
    const wait = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));
    const player = window.cinemaPlayer;
    if (!player || typeof player.mediaControl !== 'function') {
      return { status: 'UNAVAILABLE', message: '播放器尚未就绪' };
    }
    const result = player.mediaControl(${JSON.stringify(action)}, ${JSON.stringify(options)});
    if (['PAUSE', 'RESUME'].includes(${JSON.stringify(action)})) {
      const expectedPaused = ${JSON.stringify(action === 'PAUSE')};
      for (let attempt = 0; attempt < 20; attempt++) {
        const current = player.controlSnapshot?.() || {};
        if (current.attached === true && Boolean(current.paused) === expectedPaused) break;
        await wait(125);
      }
    }
    const playback = player.controlSnapshot?.() || null;
    const confirmed = ${JSON.stringify(action === 'PAUSE')}
      ? playback?.attached === true && playback?.paused === true
      : ${JSON.stringify(action === 'RESUME')}
        ? playback?.attached === true && playback?.paused === false
        : result.status === 'APPLIED';
    return {
      ...result,
      status: result.status === 'APPLIED' && !confirmed ? 'ACCEPTED' : result.status,
      confirmed,
      playback,
    };
  })()`;
  try {
    const result = await mainWindow.webContents.executeJavaScript(script);
    return {
      ok: result?.status === 'APPLIED',
      status: String(result?.status || 'FAILED').slice(0, 40),
      action,
      message: String(result?.message || '').slice(0, 300),
      confirmed: result?.confirmed === true,
      playback: result?.playback || null,
      candidates: Array.isArray(result?.candidates)
        ? result.candidates.slice(0, 5) : [],
      requestId: String(input?.requestId || '').trim().slice(0, 160),
    };
  } catch (error) {
    return {
      ok: false,
      status: 'FAILED',
      action,
      error: String(error?.message || error).slice(0, 300),
      requestId: String(input?.requestId || '').trim().slice(0, 160),
    };
  }
}

function startAudienceLiveClient() {
  if (smokeTest && !process.env.CINEMA_SEAT_BACKEND_WS_URL?.trim()) return;
  const websocketUrl = process.env.CINEMA_SEAT_BACKEND_WS_URL?.trim()
    || 'ws://127.0.0.1:8088/ws/console?client=cinema-seat';
  audienceLiveClient = new CinemaLiveAudienceClient({
    websocketUrl,
    onEvent: (event) => sendToMainWindow('cinema:audience-event', event),
  });
  audienceLiveClient.start();
}

async function runLocalSmokeTest(window) {
  const deadline = Date.now() + 30_000;
  const wait = (milliseconds) => new Promise((resolveWait) => {
    setTimeout(resolveWait, milliseconds);
  });
  try {
    let sourceIndex = -1;
    while (Date.now() < deadline) {
      sourceIndex = await window.webContents.executeJavaScript(
        'window.cinemaPlayer?.sources.findIndex((source) => source.platform === \'local\') ?? -1',
      );
      if (sourceIndex >= 0) break;
      await wait(100);
    }
    if (sourceIndex < 0) throw new Error('videos.json 中没有本地视频');

    await window.webContents.executeJavaScript(
      `window.cinemaPlayer.select(${sourceIndex})`,
    );
    let state = null;
    while (Date.now() < deadline) {
      state = await window.webContents.executeJavaScript(
        'window.cinemaPlayer?.debugState?.() || null',
      );
      if (state?.sourcePlatform === 'local'
        && state.frameReady
        && state.quality === 80
        && state.width >= 1920
        && state.height >= 1080) {
        break;
      }
      await wait(150);
    }
    if (state?.sourcePlatform !== 'local'
      || !state.frameReady
      || state.quality !== 80
      || state.width < 1920
      || state.height < 1080) {
      throw new Error(`本地视频未加载为 1080P：${JSON.stringify(state)}`);
    }

    const source = await window.webContents.executeJavaScript(
      'window.cinemaPlayer.currentSource',
    );
    await window.webContents.executeJavaScript('window.cinemaPlayer.play()');
    const playbackDeadline = Math.min(deadline, Date.now() + 8_000);
    while (Date.now() < playbackDeadline) {
      state = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState()',
      );
      if (!state.paused
        && state.currentTime >= Number(source.startSeconds) + 0.5
        && state.currentTime < Number(source.endSeconds)) {
        break;
      }
      await wait(150);
    }
    if (state.paused
      || state.currentTime < Number(source.startSeconds) + 0.5
      || state.currentTime >= Number(source.endSeconds)) {
      throw new Error(`本地视频未从配置起点播放：${JSON.stringify(state)}`);
    }

    await wait(800);
    const ui = await window.webContents.executeJavaScript(`(() => {
      const quality = document.querySelector('.dock__quality');
      const menu = document.querySelector('.quality-menu');
      quality.click();
      const visibleQualityOptions = [...menu.querySelectorAll('[data-quality]')]
        .filter((button) => !button.hidden)
        .map((button) => Number(button.dataset.quality));
      quality.click();
      return {
        title: document.querySelector('.dock__title')?.textContent || '',
        qualityLabel: quality.textContent || '',
        visibleQualityOptions,
        lightingFrames: window.cinemaScreenLightingStats?.frameCount || 0,
      };
    })()`);
    if (ui.qualityLabel !== '1080P'
      || ui.visibleQualityOptions.length !== 1
      || ui.visibleQualityOptions[0] !== 80
      || ui.lightingFrames <= 0) {
      throw new Error(`本地视频 HUD 校验失败：${JSON.stringify(ui)}`);
    }

    const image = await window.webContents.capturePage();
    const screenshot = join(app.getPath('temp'), 'cinema-seat-local-smoke.png');
    await writeFile(screenshot, image.toPNG());
    const firstState = state;
    await window.webContents.executeJavaScript('window.cinemaPlayer.next()');
    const nextDeadline = Math.min(deadline, Date.now() + 8_000);
    let nextState = null;
    let nextSource = null;
    while (Date.now() < nextDeadline) {
      nextState = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState()',
      );
      nextSource = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.currentSource',
      );
      if (nextState.sourceIndex === sourceIndex + 1
        && nextState.sourcePlatform === 'local'
        && nextState.frameReady
        && !nextState.paused
        && nextState.currentTime >= Number(nextSource?.startSeconds) + 0.5) {
        break;
      }
      await wait(150);
    }
    if (nextState?.sourceIndex !== sourceIndex + 1
      || nextState.sourcePlatform !== 'local'
      || !nextState.frameReady
      || nextState.paused
      || !String(nextSource?.title || '').includes('第2集')) {
      throw new Error(`本地视频切集失败：${JSON.stringify(nextState)}`);
    }
    console.log(JSON.stringify({
      ok: true,
      screenshot,
      sourceIndex,
      source: {
        title: source.title,
        startSeconds: source.startSeconds,
        endSeconds: source.endSeconds,
      },
      state: firstState,
      nextState,
      nextTitle: nextSource.title,
      ui,
    }));
    window.close();
    setTimeout(() => app.exit(0), 1200);
  } catch (error) {
    console.error(JSON.stringify({
      ok: false,
      error: error?.message || String(error),
    }));
    app.exit(1);
  }
}

async function runSmokeTest(window) {
  const deadline = Date.now() + 35_000;
  let state = null;
  while (Date.now() < deadline) {
    state = await window.webContents.executeJavaScript(`(() => ({
      loading: document.body.classList.contains('loading'),
      electron: Boolean(window.cinemaDesktop?.isElectron),
      player: window.cinemaPlayer?.debugState?.() || null,
      lighting: window.cinemaScreenLightingStats || null,
      houseLighting: window.cinemaHouseLightStats || null,
    }))()`).catch(() => null);
    if (!state?.loading && state?.electron && state.player
      && state.lighting?.enabled
      && (persistenceSmoke
        ? state.player.frameReady && state.player.readyState > 0
        : !state.player.attached && !state.player.frameReady)) {
      const startupPaused = state.player.paused === true;
      const startupIdle = !state.player.attached && !state.player.frameReady;
      const startupVolume = Number(state.player.volume);
      const startupRestoredPosition = Number(state.player.currentTime) || 0;
      const startupHouseTarget = state.houseLighting?.target;
      if (learningSmokeTest) {
        learningService?.setPlaybackAllowed(true);
        dispatchLearningToggleShortcut();
        await new Promise((resolveWait) => setTimeout(resolveWait, 250));
      }
      await window.webContents.executeJavaScript('window.cinemaPlayer.play()');
      let activeState = state;
      for (let attempt = 0; attempt < 80; attempt++) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 250));
        activeState = await window.webContents.executeJavaScript(`(() => ({
          loading: document.body.classList.contains('loading'),
          electron: Boolean(window.cinemaDesktop?.isElectron),
          player: window.cinemaPlayer?.debugState?.() || null,
          lighting: window.cinemaScreenLightingStats || null,
          houseLighting: window.cinemaHouseLightStats || null,
        }))()`).catch(() => null);
        if (activeState?.player?.attached
          && activeState.player.paused === false
          && activeState.player.readyState > 0
          && activeState.player.quality
          && activeState.player.frameReady
          && activeState.player.spatialAudio?.ready) break;
      }
      state = activeState;
      const activeHouseTarget = state?.houseLighting?.target;
      if (!state?.player?.attached || !state.player.frameReady) {
        console.error(JSON.stringify({ ok: false, reason: 'player did not start', state }));
        app.exit(1);
        return;
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 1400));
      const audioTarget = Math.max(
        0,
        Math.min(
          Number(state.player.duration || Number.POSITIVE_INFINITY) - 10,
          Number(state.player.currentTime || 0) + 120,
        ),
      );
      await window.webContents.executeJavaScript(
        `window.cinemaPlayer.seek(${Math.max(0, audioTarget)})`,
      );
      await new Promise((resolveWait) => setTimeout(resolveWait, 2600));
      const audioProbe = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState().spatialAudio',
      );
      const builtInVolumeProbe = await window.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
        const player = window.cinemaPlayer;
        const configured = Number(player.currentSource?.volumePercent) || 100;
        const uiVolume = Number(player.state.volume) || 0;
        player.send({ type: 'volume-percent', volumePercent: 50 });
        await wait(300);
        const scaled = Number(player.state.effectiveVolume);
        const scaledUiVolume = Number(player.state.volume);
        player.send({ type: 'volume-percent', volumePercent: configured });
        await wait(300);
        return {
          configured,
          uiVolume,
          scaled,
          scaledUiVolume,
          restored: Number(player.state.effectiveVolume),
        };
      })()`);
      const uiState = await window.webContents.executeJavaScript(`(() => {
        const quality = document.querySelector('.dock__quality');
        const stand = document.querySelector('.dock__stand');
        return {
          hasProgress: Boolean(document.querySelector('.player-progress__seek')),
          progressMax: Number(document.querySelector('.player-progress__seek')?.max) || 0,
          hasKeys: Boolean(document.querySelector('.keys')),
          hasTickets: Boolean(document.querySelector('.tickets')),
          hasSeatStatus: Boolean(document.querySelector('.dock__status')),
          hasMeta: Boolean(document.querySelector('.dock__meta')),
          hasDividers: document.querySelectorAll('.dock__divider').length > 0,
          panelTitle: document.querySelector('.panel__title')?.textContent || '',
          panelMeta: document.querySelector('.panel__meta')?.textContent || '',
          legends: [...document.querySelectorAll('.legend__item')].map((item) => item.textContent.trim()),
          firstSeatLabel: document.querySelector('.map__seat')?.getAttribute('aria-label') || '',
          rowLabels: [...document.querySelectorAll('.map__row')].map((item) => item.textContent.trim()),
          qualityLabel: document.querySelector('.dock__quality')?.textContent || '',
          qualityLoginBadges: document.querySelectorAll('.quality-menu .needs-login').length,
          qualityBeforeStand: Boolean(quality && stand
            && (quality.compareDocumentPosition(stand) & Node.DOCUMENT_POSITION_FOLLOWING)),
          previousBeforePlay: Boolean(document.querySelector('.dock__previous')
            && document.querySelector('.dock__previous').compareDocumentPosition(document.querySelector('.dock__play'))
            & Node.DOCUMENT_POSITION_FOLLOWING),
          nextAfterPlay: Boolean(document.querySelector('.dock__next')
            && document.querySelector('.dock__play').compareDocumentPosition(document.querySelector('.dock__next'))
            & Node.DOCUMENT_POSITION_FOLLOWING),
          playlistAfterVolume: Boolean(document.querySelector('.dock__playlist')
            && document.querySelector('.dock__sound').compareDocumentPosition(document.querySelector('.dock__playlist'))
            & Node.DOCUMENT_POSITION_FOLLOWING),
          oldPromptAbsent: !document.body.innerText.includes('Pick a seat to see its view'),
        };
      })()`);
      const audienceEntered = await window.webContents.executeJavaScript(`(() => {
        const first = window.cinemaAudienceDebug.enter({
          platform: 'douyin', username: '测试抖音', platformUserId: 'smoke-douyin',
        });
        const second = window.cinemaAudienceDebug.enter({
          platform: 'bilibili', username: '测试B站', platformUserId: 'smoke-bilibili',
        });
        window.cinemaAudienceDebug.speak({
          platform: 'douyin', username: '测试抖音', platformUserId: 'smoke-douyin',
        }, '这个镜头好漂亮');
        window.cinemaAudienceDebug.showEphemeral({
          platform: 'mock', username: '测试观众', platformUserId: 'smoke-mock',
        }, '模拟弹幕也显示');
        return {
          first: first?.index ?? null,
          second: second?.index ?? null,
        };
      })()`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 1200));
      const audienceSnapshot = audienceSnapshotRuntime?.server
        ? await fetch(audienceSnapshotStatus.snapshotUrl)
          .then((response) => response.json())
        : null;
      const audienceUiState = await window.webContents.executeJavaScript(`(() => {
        const freeSeat = document.querySelector('.map__seat:not(.is-taken)');
        const takenSeats = [...document.querySelectorAll('.map__seat.is-taken')];
        const freeFill = freeSeat ? getComputedStyle(freeSeat).fill : '';
        const takenFill = takenSeats[0] ? getComputedStyle(takenSeats[0]).fill : '';
        const seatColourChanged = takenSeats.length > 0
          && Boolean(takenFill) && takenFill !== freeFill
          && takenSeats.every((seat) => getComputedStyle(seat).fill === takenFill);
        return {
          count: window.cinemaAudienceDebug.snapshot().count,
          waitingCount: window.cinemaAudienceDebug.snapshot().waitingCount,
          labels: window.cinemaAudienceDebug.labels(),
          npc: window.cinemaAudienceDebug.npcState(),
          label: window.cinemaAudienceDebug.labelState(),
          bubbleStyle: window.cinemaAudienceDebug.bubbleState(),
          bubbles: window.cinemaAudienceDebug.bubbles(),
          takenSeats: takenSeats.length,
          seatColourChanged,
        };
      })()`);
      let learningCardsSmoke = null;
      if (process.env.CINEMA_SEAT_SMOKE_LEARNING_CARDS === '1') {
        await window.webContents.executeJavaScript(`(() => {
          window.cinemaLearning.applyStatus({
            available: true,
            active: true,
            state: 'idle',
            message: '本地生词识别已就绪',
          });
          window.cinemaLearning.showCue({
            transcript: 'The reluctant witness will take every consequence into account.',
            words: [
              {
                word: 'reluctant', phonetic: "ri'lʌktənt", translation: '不情愿的；勉强的',
                labels: ['IELTS', 'CET-6'],
              },
              {
                word: 'consequence', phonetic: "'kɒnsikwəns", translation: '结果；后果；重要性',
                labels: ['IELTS', 'CET-6'],
              },
            ],
          });
          window.cinemaLearning.showCue({
            transcript: 'Their commitment changed what the inspection would perceive under scrutiny.',
            words: [
              {
                word: 'reluctant', phonetic: "ri'lʌktənt", translation: '不情愿的；勉强的',
                labels: ['IELTS', 'CET-6'],
              },
              {
                word: 'take into account', phonetic: '', translation: '考虑到；把……纳入考虑',
                labels: ['IELTS', 'CET-6'],
              },
              {
                word: 'commitment', phonetic: "kә'mitmәnt", translation: '承诺；投入；献身',
                labels: ['IELTS', 'CET-6'],
              },
              {
                word: 'perceive', phonetic: "pә'si:v", translation: '察觉；理解；认为',
                labels: ['IELTS', 'CET-6'],
              },
              {
                word: 'scrutiny', phonetic: "'skru:tini", translation: '仔细检查；详细审查',
                labels: ['IELTS'],
              },
            ],
          });
        })()`);
        await new Promise((resolveWait) => setTimeout(resolveWait, 450));
        learningCardsSmoke = await window.webContents.executeJavaScript(`(() => ({
          slotCount: document.querySelectorAll('.learning-slot').length,
          filledSlots: document.querySelectorAll('.learning-slot.is-filled').length,
          words: [...document.querySelectorAll('.learning-card__word')].map((node) => node.textContent),
          skipped: window.cinemaLearningStats.skippedForFullSlots,
          cooldownSkipped: window.cinemaLearningStats.skippedByCooldown,
          hasContext: Boolean(document.querySelector('.learning-card__context')),
          hasHeardLabel: document.body.textContent.includes('听到'),
        }))()`);
      }
      const image = await window.webContents.capturePage();
      const screenshot = join(app.getPath('temp'), 'cinema-seat-smoke.png');
      await writeFile(screenshot, image.toPNG());
      const learningLayoutSmoke = learningCardsSmoke
        ? await window.webContents.executeJavaScript(`(async () => {
            const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
            const panel = document.querySelector('.learning-panel');
            const status = document.querySelector('.dock__learning-status');
            const shownBottom = panel.getBoundingClientRect().bottom;
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await wait(450);
            const hiddenBottom = panel.getBoundingClientRect().bottom;
            const result = {
              bodyHidden: document.body.classList.contains('player-shell-hidden'),
              panelHidden: panel.hidden,
              statusOpacity: Number(getComputedStyle(status).opacity),
              shownBottom,
              hiddenBottom,
              movedDown: hiddenBottom > shownBottom + 20,
            };
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            await wait(450);
            return result;
          })()`)
        : null;
      const labelUpdatesBeforeIdle = await window.webContents.executeJavaScript(
        'window.cinemaAudienceDebug.labelState().updateCount',
      );
      const cssUpdatesBeforeIdle = await window.webContents.executeJavaScript(
        'window.cinemaRenderDebug.cssUpdates',
      );
      const previewPipelineWarmed = await window.webContents.executeJavaScript(
        'window.cinemaRenderDebug.previewPipelineWarmed',
      );
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      const labelUpdatesAfterIdle = await window.webContents.executeJavaScript(
        'window.cinemaAudienceDebug.labelState().updateCount',
      );
      const cssUpdatesAfterIdle = await window.webContents.executeJavaScript(
        'window.cinemaRenderDebug.cssUpdates',
      );
      await new Promise((resolveWait) => setTimeout(resolveWait, 5200));
      const ephemeralRemoved = await window.webContents.executeJavaScript(`(() => ({
        labels: window.cinemaAudienceDebug.labels(),
        bubbles: window.cinemaAudienceDebug.bubbles(),
        takenSeats: document.querySelectorAll('.map__seat.is-taken').length,
      }))()`);
      const audienceReleased = await window.webContents.executeJavaScript(`(() => {
        window.cinemaAudienceDebug.leave({
          platform: 'douyin', username: '测试抖音', platformUserId: 'smoke-douyin',
        });
        window.cinemaAudienceDebug.leave({
          platform: 'bilibili', username: '测试B站', platformUserId: 'smoke-bilibili',
        });
        return {
          remaining: window.cinemaAudienceDebug.snapshot().count,
          remainingTakenSeats: document.querySelectorAll('.map__seat.is-taken').length,
        };
      })()`);
      const pendingBubbleFlow = await window.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
        const viewer = {
          platform: 'douyin',
          username: '待入座观众',
          platformUserId: 'smoke-pending-bubble',
        };
        const queuedWithoutSeat = window.cinemaAudienceDebug.speak(viewer, '先分配座位再显示') === false;
        const assignedSeat = window.cinemaAudienceDebug.enter(viewer);
        await wait(700);
        const bubbleSeen = window.cinemaAudienceDebug.bubbles()
          .some((bubble) => bubble.username === viewer.username
            && bubble.content === '先分配座位再显示');
        window.cinemaAudienceDebug.leave(viewer);
        return {
          queuedWithoutSeat,
          assignedSeat: assignedSeat?.index ?? null,
          bubbleSeen,
          remaining: window.cinemaAudienceDebug.snapshot().count,
        };
      })()`);
      let npcShortcutPrevented = false;
      handleElectronPlayerInput({
        preventDefault() {
          npcShortcutPrevented = true;
        },
      }, {
        type: 'keyDown',
        key: 'n',
        code: 'KeyN',
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      const npcEnabled = await window.webContents.executeJavaScript(`(() => ({
        npc: window.cinemaAudienceDebug.npcState(),
        takenSeats: document.querySelectorAll('.map__seat.is-taken').length,
      }))()`);
      const npcImage = await window.webContents.capturePage();
      const npcScreenshot = join(app.getPath('temp'), 'cinema-seat-npc.png');
      await writeFile(npcScreenshot, npcImage.toPNG());
      handleElectronPlayerInput({
        preventDefault() {
          npcShortcutPrevented = true;
        },
      }, {
        type: 'keyDown',
        key: 'n',
        code: 'KeyN',
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      const npcDisabled = await window.webContents.executeJavaScript(`(() => ({
        npc: window.cinemaAudienceDebug.npcState(),
        takenSeats: document.querySelectorAll('.map__seat.is-taken').length,
      }))()`);
      const originalConfigText = await readFile(videosConfigPath, 'utf8');
      const originalConfig = JSON.parse(originalConfigText);
      const updatedConfig = structuredClone(originalConfig);
      const hotUpdateStart = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState()',
      );
      const originalSourceIndex = hotUpdateStart.sourceIndex;
      const originalCurrentTitle = hotUpdateStart.sourceTitle;
      for (const source of updatedConfig.sources) {
        if (source.title) source.title = `${source.title} · 热更新`;
        for (const item of Array.isArray(source.items) ? source.items : []) {
          if (item.title) item.title = `${item.title} · 热更新`;
        }
      }
      await writeFile(videosConfigPath, `${JSON.stringify(updatedConfig, null, 2)}\n`);
      let hotUpdateTitle = '';
      for (let attempt = 0; attempt < 40; attempt++) {
        hotUpdateTitle = await window.webContents.executeJavaScript(
          'window.cinemaPlayer.debugState().sourceTitle',
        );
        if (hotUpdateTitle.includes('热更新')) break;
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      await writeFile(videosConfigPath, originalConfigText);
      let restoredConfigTitle = '';
      for (let attempt = 0; attempt < 40; attempt++) {
        restoredConfigTitle = await window.webContents.executeJavaScript(
          'window.cinemaPlayer.debugState().sourceTitle',
        );
        if (restoredConfigTitle === originalCurrentTitle) break;
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      const hotUpdate = {
        path: videosConfigPath,
        updatedTitle: hotUpdateTitle,
        restoredTitle: restoredConfigTitle,
        originalTitle: originalCurrentTitle,
        keptPlaying: await window.webContents.executeJavaScript(
          `window.cinemaPlayer.debugState().sourceIndex === ${originalSourceIndex}`,
        ),
      };
      const bilibiliLoggedIn = await hasBilibiliLogin();
      const qualityProbe = await window.webContents.executeJavaScript(`(async (loginAvailable) => {
        const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
        const before = window.cinemaPlayer.debugState();
        const choose = async (target) => {
          if (!loginAvailable) {
            await window.cinemaPlayer.setQuality(target);
            return;
          }
          const quality = document.querySelector('.dock__quality');
          const menu = document.querySelector('.quality-menu');
          quality.click();
          await wait(240);
          menu.querySelector('[data-quality="' + target + '"]')?.click();
        };
        const waitForQuality = async (target) => {
          let state = window.cinemaPlayer.debugState();
          for (let attempt = 0; attempt < 60; attempt++) {
            await wait(250);
            state = window.cinemaPlayer.debugState();
            if (state.qualityStatus === 'confirmed' && state.quality === target) break;
          }
          return state;
        };
        const targets = loginAvailable ? [32, 16, 80, 16] : [32, 16];
        const transitions = [];
        for (const target of targets) {
          await choose(target);
          const state = await waitForQuality(target);
          transitions.push({
            target,
            quality: state.quality,
            decodedQuality: state.decodedQuality,
            status: state.qualityStatus,
            error: state.qualityError,
            width: state.width,
            height: state.height,
          });
        }
        let pausedHigh = null;
        if (loginAvailable) {
          window.cinemaPlayer.pause();
          await wait(450);
          await choose(80);
          const state = await waitForQuality(80);
          pausedHigh = {
            target: 80,
            quality: state.quality,
            decodedQuality: state.decodedQuality,
            status: state.qualityStatus,
            error: state.qualityError,
            width: state.width,
            height: state.height,
            paused: state.paused,
          };
          window.cinemaPlayer.play();
          await wait(450);
          await choose(16);
          const restoredState = await waitForQuality(16);
          transitions.push({
            target: 16,
            quality: restoredState.quality,
            decodedQuality: restoredState.decodedQuality,
            status: restoredState.qualityStatus,
            error: restoredState.qualityError,
            width: restoredState.width,
            height: restoredState.height,
          });
        }
        const lower = transitions[0];
        const restored = transitions[transitions.length - 1];
        const high = transitions.find((item) => item.target === 80) || null;
        return {
          before: {
            quality: before.quality,
            width: before.width,
            height: before.height,
          },
          usedUi: loginAvailable,
          transitions,
          lowerTarget: lower?.target,
          lowerQuality: lower.quality,
          lowerStatus: lower.status,
          lowerWidth: lower.width,
          lowerHeight: lower.height,
          highTarget: high?.target ?? null,
          highQuality: high?.quality ?? null,
          highStatus: high?.status ?? null,
          highWidth: high?.width ?? 0,
          highHeight: high?.height ?? 0,
          pausedHigh,
          restoreTarget: restored?.target,
          restoredQuality: restored.quality,
          restoredStatus: restored.status,
          width: restored.width,
          height: restored.height,
          label: document.querySelector('.dock__quality')?.textContent || '',
          loginOptions: (restored.qualityOptions || [])
            .filter((option) => option.loginRequired || option.memberRequired)
            .map((option) => option.quality),
        };
      })(${JSON.stringify(bilibiliLoggedIn)})`);
      const previewCapture = await window.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
        const svg = document.querySelector('.map__svg');
        const seat = document.querySelector('.map__seat:not(.is-taken)');
        if (!svg || !seat) return { started: false, stopped: false };
        seat.dispatchEvent(new PointerEvent('pointerover', {
          bubbles: true,
          pointerType: 'mouse',
        }));
        await wait(1400);
        const stats = { ...window.cinemaPreviewStats };
        const started = window.cinemaPlayer.previewCaptureActive === true;
        svg.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' }));
        await wait(250);
        return {
          started,
          stopped: window.cinemaPlayer.previewCaptureActive === false,
          ...stats,
        };
      })()`);
      const framesBeforeLightingCheck = await window.webContents.executeJavaScript(
        'window.cinemaScreenLightingStats.frameCount',
      );
      const removedEffectShortcutPrevented = [];
      for (let number = 1; number <= 6; number++) {
        handleElectronPlayerInput({
          preventDefault() {
            removedEffectShortcutPrevented.push(number);
          },
        }, {
          type: 'keyDown',
          key: String(number),
          code: `Digit${number}`,
          control: true,
          alt: false,
          meta: false,
          isAutoRepeat: false,
        });
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 1700));
      const screenLightingAfterPlayback = await window.webContents.executeJavaScript(`(() => ({
        enabled: window.cinemaScreenLightingStats.enabled,
        frames: window.cinemaScreenLightingStats.frameCount,
        appliedFrames: window.cinemaScreenLightingStats.appliedFrameCount,
        has4DButton: Boolean(document.querySelector('.dock__fx')),
        hasEffectsLayer: Boolean(document.querySelector('.cinema-effects-layer')),
      }))()`);
      const popoverState = await window.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
        const volumeControl = document.querySelector('.volume-control');
        const volume = document.querySelector('.volume-popover');
        const volumeSlider = volume.querySelector('.volume-slider');
        const sound = document.querySelector('.dock__sound');
        sound.click();
        const volumeOpened = !volume.hidden;
        const volumeSliderStyle = getComputedStyle(volumeSlider);
        const volumeSliderBox = volumeSlider.getBoundingClientRect();
        const volumeVertical = volumeSliderStyle.writingMode.includes('vertical')
          && volumeSliderBox.height > volumeSliderBox.width;
        const volumeBeforeMute = Number(window.cinemaPlayer.debugState().volume);
        sound.click();
        const volumeMutedBySecondClick = window.cinemaPlayer.debugState().muted;
        const volumeStillOpenAfterMute = !volume.hidden;
        const volumeSliderAtMute = Number(volumeSlider.value);
        sound.click();
        const volumeRestoredByThirdClick = !window.cinemaPlayer.debugState().muted;
        const volumeRestoredValue = Number(window.cinemaPlayer.debugState().volume);
        const volumeStillOpenAfterRestore = !volume.hidden;
        const volumeSliderAfterRestore = Number(volumeSlider.value);
        volumeSlider.value = '0';
        volumeSlider.dispatchEvent(new Event('input', { bubbles: true }));
        const manualZeroMuted = window.cinemaPlayer.debugState().muted;
        const volumeSliderAtManualZero = Number(volumeSlider.value);
        sound.click();
        const manualZeroRestored = !window.cinemaPlayer.debugState().muted;
        const manualZeroRestoredValue = Number(window.cinemaPlayer.debugState().volume);
        const manualZeroRestoredSlider = Number(volumeSlider.value);
        const manualZeroStillOpen = !volume.hidden;
        window.cinemaPlayer.setVolume(1);
        volumeControl.dispatchEvent(new PointerEvent('pointerleave', { bubbles: true }));
        await wait(180);
        const volumeClosed = volume.hidden;
        const quality = document.querySelector('.dock__quality');
        const qualityMenu = document.querySelector('.quality-menu');
        quality.click();
        const qualityOpened = !qualityMenu.hidden;
        qualityMenu.querySelector('[data-quality="80"]')
          ?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        const qualitySurvivesPointerDown = !qualityMenu.hidden;
        quality.click();
        const qualityClosed = qualityMenu.hidden;
        const playlist = document.querySelector('.dock__playlist');
        const playlistPopover = document.querySelector('.playlist-popover');
        playlist.click();
        const playlistOpened = !playlistPopover.hidden;
        const playlistItems = playlistPopover.querySelectorAll('[data-index]').length;
        const playlistGroups = playlistPopover.querySelectorAll('.playlist-group').length;
        const firstGroup = [...playlistPopover.querySelectorAll('.playlist-group')]
          .find((group) => group.querySelector('.playlist-group__button')
            ?.getAttribute('aria-expanded') === 'false')
          || playlistPopover.querySelector('.playlist-group');
        const firstGroupButton = firstGroup?.querySelector('.playlist-group__button');
        const firstGroupChildren = firstGroup?.querySelector('.playlist-group__children');
        const firstGroupCount = firstGroupButton?.querySelector('.playlist-group__count');
        const firstGroupChevron = firstGroupButton?.querySelector('.playlist-group__chevron');
        const countBox = firstGroupCount?.getBoundingClientRect();
        const chevronBox = firstGroupChevron?.getBoundingClientRect();
        const arrowCentered = Boolean(countBox && chevronBox)
          && Math.abs(
            countBox.top + countBox.height / 2 - (chevronBox.top + chevronBox.height / 2),
          ) <= 1;
        const groupInitiallyCollapsed = firstGroupChildren?.hidden === true;
        const groupInitiallyExpanded = firstGroupButton?.getAttribute('aria-expanded') === 'true';
        const groupInitiallyHidden = firstGroupChildren?.hidden;
        firstGroupButton?.click();
        const groupExpanded = firstGroupButton?.getAttribute('aria-expanded')
          === String(!groupInitiallyExpanded)
          && firstGroupChildren?.hidden === groupInitiallyExpanded;
        firstGroupButton?.click();
        const groupCollapsedAgain = firstGroupButton?.getAttribute('aria-expanded')
          === String(groupInitiallyExpanded)
          && firstGroupChildren?.hidden === groupInitiallyHidden;
        const playlistScrollbar = getComputedStyle(playlistPopover).scrollbarWidth;
        playlist.click();
        const playlistClosed = playlistPopover.hidden;
        return {
          volumeOpened,
          volumeClosed,
          volumeVertical,
          volumeMutedBySecondClick,
          volumeStillOpenAfterMute,
          volumeSliderAtMute,
          volumeRestoredByThirdClick,
          volumeStillOpenAfterRestore,
          volumeBeforeMute,
          volumeRestoredValue,
          volumeSliderAfterRestore,
          manualZeroMuted,
          volumeSliderAtManualZero,
          manualZeroRestored,
          manualZeroRestoredValue,
          manualZeroRestoredSlider,
          manualZeroStillOpen,
          qualityOpened,
          qualitySurvivesPointerDown,
          qualityClosed,
          playlistOpened,
          playlistItems,
          playlistGroups,
          arrowCentered,
          groupInitiallyCollapsed,
          groupExpanded,
          groupCollapsedAgain,
          playlistScrollbar,
          playlistClosed,
        };
      })()`);
      const shellToggleState = await window.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
        const shell = document.querySelector('.player-shell');
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const hidden = shell.classList.contains('is-hidden');
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(30);
        return { hidden, shown: !shell.classList.contains('is-hidden') };
      })()`);
      const spaceKeyState = await window.webContents.executeJavaScript(`(() => {
        const play = document.querySelector('.dock__play');
        const progress = document.querySelector('.player-progress__seek');
        play.focus();
        const keydown = new KeyboardEvent('keydown', {
          key: ' ', code: 'Space', bubbles: true, cancelable: true,
        });
        const keyup = new KeyboardEvent('keyup', {
          key: ' ', code: 'Space', bubbles: true, cancelable: true,
        });
        const state = {
          keydownPrevented: !play.dispatchEvent(keydown),
          keyupPrevented: !play.dispatchEvent(keyup),
        };
        const buttonStyle = getComputedStyle(play);
        progress.focus();
        const progressStyle = getComputedStyle(progress);
        return {
          ...state,
          buttonOutline: buttonStyle.outlineStyle,
          buttonBorderWidth: buttonStyle.borderTopWidth,
          progressOutline: progressStyle.outlineStyle,
          progressBorderWidth: progressStyle.borderTopWidth,
        };
      })()`);
      const seekBefore = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState().currentTime',
      );
      let electronInputPrevented = false;
      const dispatchElectronInput = (key, code = key) => {
        let prevented = false;
        handleElectronPlayerInput({
          preventDefault() {
            prevented = true;
            electronInputPrevented = true;
          },
        }, {
          type: 'keyDown',
          key,
          code,
          control: false,
          alt: false,
          meta: false,
          isAutoRepeat: false,
        });
        return prevented;
      };
      dispatchElectronInput('ArrowRight');
      await new Promise((resolveWait) => setTimeout(resolveWait, 600));
      const seekAfter = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState().currentTime',
      );
      dispatchElectronInput('ArrowDown');
      await new Promise((resolveWait) => setTimeout(resolveWait, 350));
      const volumeDown = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState().volume',
      );
      const volumeVisibleAfterDown = await window.webContents.executeJavaScript(
        `!document.querySelector('.volume-popover').hidden`,
      );
      dispatchElectronInput('ArrowUp');
      await new Promise((resolveWait) => setTimeout(resolveWait, 350));
      const volumeUp = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState().volume',
      );
      const volumeVisibleAfterUp = await window.webContents.executeJavaScript(
        `!document.querySelector('.volume-popover').hidden`,
      );
      await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
      const volumeHiddenAfterDelay = await window.webContents.executeJavaScript(
        `document.querySelector('.volume-popover').hidden`,
      );
      const spacePausedBefore = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState().paused',
      );
      const spaceInputPrevented = dispatchElectronInput(' ', 'Space');
      await new Promise((resolveWait) => setTimeout(resolveWait, 800));
      const spacePausedAfter = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState().paused',
      );
      dispatchElectronInput(' ', 'Space');
      await new Promise((resolveWait) => setTimeout(resolveWait, 800));
      const spacePausedRestored = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.debugState().paused',
      );
      handleElectronPlayerInput({
        preventDefault() {
          electronInputPrevented = true;
        },
      }, {
        type: 'keyDown',
        key: 'h',
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
      });
      const fullScreenEntered = window.isFullScreen();
      handleElectronPlayerInput({
        preventDefault() {
          electronInputPrevented = true;
        },
      }, {
        type: 'keyDown',
        key: 'h',
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
      });
      const fullScreenExited = !window.isFullScreen();
      handleElectronPlayerInput({
        preventDefault() {
          electronInputPrevented = true;
        },
      }, {
        type: 'keyDown',
        key: 'y',
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
      const curtainClosed = await window.webContents.executeJavaScript(`(() => {
        const surface = document.querySelector('.cinema-screen-surface');
        const view = document.querySelector('.cinema-screen-mount');
        return {
          classOff: !surface?.classList.contains('has-curtain'),
          dataOff: surface?.dataset.curtain === '0',
          height: Number(surface?.dataset.curtainHeight),
          bottom: Number(surface?.dataset.curtainBottom),
          clip: view ? getComputedStyle(view).clipPath : '',
        };
      })()`);
      handleElectronPlayerInput({
        preventDefault() {
          electronInputPrevented = true;
        },
      }, {
        type: 'keyDown',
        key: 'y',
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
      const curtainOn = await window.webContents.executeJavaScript(`(() => {
        const surface = document.querySelector('.cinema-screen-surface');
        const view = document.querySelector('.cinema-screen-mount');
        return {
          classOn: surface?.classList.contains('has-curtain') || false,
          dataOn: surface?.dataset.curtain === '1',
          height: Number(surface?.dataset.curtainHeight),
          bottom: Number(surface?.dataset.curtainBottom),
          clip: view ? getComputedStyle(view).clipPath : '',
        };
      })()`);
      handleElectronPlayerInput({
        preventDefault() {
          electronInputPrevented = true;
        },
      }, {
        type: 'keyDown',
        key: 'ArrowUp',
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 300));
      const curtainUp = await window.webContents.executeJavaScript(`(() => {
        const surface = document.querySelector('.cinema-screen-surface');
        const view = document.querySelector('.cinema-screen-mount');
        return {
          height: Number(surface?.dataset.curtainHeight),
          clip: view ? getComputedStyle(view).clipPath : '',
        };
      })()`);
      handleElectronPlayerInput({
        preventDefault() {
          electronInputPrevented = true;
        },
      }, {
        type: 'keyDown',
        key: 'ArrowDown',
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 300));
      const curtainDown = await window.webContents.executeJavaScript(`(() => {
        const surface = document.querySelector('.cinema-screen-surface');
        const view = document.querySelector('.cinema-screen-mount');
        return {
          height: Number(surface?.dataset.curtainHeight),
          clip: view ? getComputedStyle(view).clipPath : '',
        };
      })()`);
      handleElectronPlayerInput({
        preventDefault() {
          electronInputPrevented = true;
        },
      }, {
        type: 'keyDown',
        key: 'y',
        control: true,
        alt: false,
        meta: false,
        isAutoRepeat: false,
      });
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
      const curtainOff = await window.webContents.executeJavaScript(`(() => {
        const surface = document.querySelector('.cinema-screen-surface');
        const view = document.querySelector('.cinema-screen-mount');
        return {
          classOff: !surface?.classList.contains('has-curtain'),
          dataOff: surface?.dataset.curtain === '0',
          clip: view ? getComputedStyle(view).clipPath : '',
        };
      })()`);
      const keyboardState = {
        electronInputPrevented,
        seekDelta: Number(seekAfter) - Number(seekBefore),
        volumeDown,
        volumeUp,
        volumeVisibleAfterDown,
        volumeVisibleAfterUp,
        volumeHiddenAfterDelay,
        spaceInputPrevented,
        spacePausedBefore,
        spacePausedAfter,
        spacePausedRestored,
        fullScreenEntered,
        fullScreenExited,
        curtainClosed,
        curtainOn,
        curtainUp,
        curtainDown,
        curtainOff,
      };
      const curtainTopPercent = Number.parseFloat(
        keyboardState.curtainOn.clip.match(/polygon\(\s*[\d.]+%\s+([\d.]+)%/)?.[1] || '',
      );
      const curtainUpPercent = Number.parseFloat(
        keyboardState.curtainUp.clip.match(/polygon\(\s*[\d.]+%\s+([\d.]+)%/)?.[1] || '',
      );
      const curtainDownPercent = Number.parseFloat(
        keyboardState.curtainDown.clip.match(/polygon\(\s*[\d.]+%\s+([\d.]+)%/)?.[1] || '',
      );
      await window.webContents.executeJavaScript('window.cinemaPlayer.pause()');
      await new Promise((resolveWait) => setTimeout(resolveWait, 450));
      const paused = await window.webContents.executeJavaScript('window.cinemaPlayer.debugState().paused');
      await window.webContents.executeJavaScript('window.cinemaPlayer.setMuted(true)');
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
      const muted = await window.webContents.executeJavaScript('window.cinemaPlayer.debugState().muted');
      await window.webContents.executeJavaScript('window.cinemaPlayer.seek(12)');
      await new Promise((resolveWait) => setTimeout(resolveWait, 550));
      const seekedTo = await window.webContents.executeJavaScript('window.cinemaPlayer.debugState().currentTime');
      await window.webContents.executeJavaScript(`
        window.cinemaPlayer.setMuted(false);
        window.cinemaPlayer.play();
      `);
      const episodeNavigation = await window.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
        const webview = document.querySelector('.cinema-bilibili-webview');
        const waitForSource = async (index) => {
          let state = window.cinemaPlayer.debugState();
          for (let attempt = 0; attempt < 60; attempt++) {
            await wait(250);
            state = window.cinemaPlayer.debugState();
            if (state.sourceIndex === index && state.frameReady) break;
          }
          return state;
        };
        const waitForVisible = async () => {
          for (let attempt = 0; attempt < 20; attempt++) {
            const style = getComputedStyle(webview);
            if (Number(style.opacity) === 1 && style.visibility === 'visible') return true;
            await wait(50);
          }
          return false;
        };
        const switchVolume = 0.37;
        window.cinemaPlayer.setVolume(switchVolume);
        await wait(250);
        const switchVolumeBefore = window.cinemaPlayer.debugState().volume;
        document.querySelector('.dock__next').click();
        const nextHiddenStyle = getComputedStyle(webview);
        const nextHiddenImmediately = Number(nextHiddenStyle.opacity) === 0
          && nextHiddenStyle.visibility === 'hidden';
        const nextLoading = document.querySelector('.cinema-screen-loading');
        const nextLoadingVisibleImmediately = nextLoading.classList.contains('is-visible');
        const nextLoadingTitleElement = nextLoading.querySelector('.cinema-screen-loading__title');
        const nextLoadingTitle = nextLoadingTitleElement?.textContent || '';
        const nextLoadingTitleFits = Boolean(nextLoadingTitleElement
          && nextLoadingTitleElement.scrollWidth <= nextLoadingTitleElement.clientWidth + 1);
        const nextLoadingWidthRatio = nextLoadingTitleElement
          ? nextLoadingTitleElement.offsetWidth
            / document.querySelector('.cinema-screen-surface').offsetWidth
          : 0;
        const nextState = await waitForSource(1);
        const nextVisibleAfterReady = await waitForVisible();
        document.querySelector('.dock__previous').click();
        const previousHiddenStyle = getComputedStyle(webview);
        const previousHiddenImmediately = Number(previousHiddenStyle.opacity) === 0
          && previousHiddenStyle.visibility === 'hidden';
        const previousState = await waitForSource(0);
        const previousVisibleAfterReady = await waitForVisible();
        window.cinemaPlayer.setVolume(1);
        await wait(200);
        return {
          nextIndex: nextState.sourceIndex,
          previousIndex: previousState.sourceIndex,
          nextHiddenImmediately,
          nextLoadingVisibleImmediately,
          nextLoadingTitle,
          nextLoadingTitleFits,
          nextLoadingWidthRatio,
          nextLoadingHiddenAfterReady: nextLoading.hidden
            && !nextLoading.classList.contains('is-visible'),
          nextSourceTitle: nextState.sourceTitle,
          previousHiddenImmediately,
          nextVisibleAfterReady,
          previousVisibleAfterReady,
          nextLatencyMs: nextState.readyLatencyMs,
          previousLatencyMs: previousState.readyLatencyMs,
          switchVolumeBefore,
          nextVolume: nextState.volume,
          previousVolume: previousState.volume,
        };
      })()`);
      const autoNext = await window.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
        const player = window.cinemaPlayer;
        const before = player.sourceIndex;
        player.handleGuestEvent({
          type: 'edge',
          playbackId: player.state.playbackId,
          currentTime: Number(player.state.currentTime) || 0,
          duration: Number(player.state.duration) || 0,
        });
        let after = before;
        for (let attempt = 0; attempt < 60; attempt++) {
          await wait(250);
          after = player.sourceIndex;
          if (after !== before && player.frameReady) {
            await wait(80);
            break;
          }
        }
        const style = getComputedStyle(document.querySelector('.cinema-bilibili-webview'));
        return {
          before,
          after,
          frameReady: player.frameReady,
          visible: Number(style.opacity) === 1 && style.visibility === 'visible',
        };
      })()`);
      if (persistenceSmoke) {
        await window.webContents.executeJavaScript(
          'window.cinemaPlayer.setVolume(0.42)',
        );
        await new Promise((resolveWait) => setTimeout(resolveWait, 1200));
      }
      const savedPlayback = persistenceSmoke ? await loadStoredPlaybackState() : null;
      const houseLighting = await window.webContents.executeJavaScript(`(async () => {
        const player = window.cinemaPlayer;
        player.publishState({
          ...player.state,
          attached: true,
          paused: false,
          ended: false,
        }, true);
        const playing = window.cinemaHouseLightStats.target;
        player.publishState({
          ...player.state,
          attached: true,
          paused: true,
          ended: false,
        }, true);
        const paused = window.cinemaHouseLightStats.target;
        player.publishState({
          ...player.state,
          attached: true,
          paused: true,
          ended: true,
        }, true);
        const ended = window.cinemaHouseLightStats.target;
        player.publishState({
          ...player.state,
          attached: false,
          paused: true,
          ended: false,
        }, true);
        const betweenEpisodes = window.cinemaHouseLightStats.target;
        return { playing, paused, ended, betweenEpisodes };
      })()`);
      const seatedView = await window.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
        if (!window.cinemaAudienceDebug.npcState().enabled) {
          window.cinemaAudienceDebug.toggleNpcs();
          await wait(500);
        }
        const freeSeats = [...document.querySelectorAll('.map__seat:not(.is-taken)')];
        const freeSeat = freeSeats.find((seat) => (
          seat.getAttribute('aria-label') === '12排1座'
        )) || freeSeats.find((seat) => seat.getAttribute('aria-label')?.startsWith('12排'))
          || freeSeats[0];
        if (!freeSeat) return { ok: false, reason: 'no-free-seat' };
        freeSeat.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        const stand = document.querySelector('.dock__stand');
        for (let attempt = 0; attempt < 50 && stand.hidden; attempt++) await wait(50);
        await wait(900);
        return {
          ok: true,
          visible: !stand.hidden,
          label: window.cinemaAudienceDebug.labelState(),
          cssUpdates: window.cinemaRenderDebug.cssUpdates,
          acoustics: window.cinemaPlayer.debugState().spatialAudio?.acoustics || null,
          seatLabel: freeSeat.getAttribute('aria-label') || '',
          cameraPosition: window.cinemaCameraDebug.position(),
        };
      })()`);
      const seatedImage = await window.webContents.capturePage();
      const seatedScreenshot = join(app.getPath('temp'), 'cinema-seat-seated.png');
      await writeFile(seatedScreenshot, seatedImage.toPNG());
      const standView = await window.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
        const stand = document.querySelector('.dock__stand');
        stand.click();
        let direction = window.cinemaCameraDebug.direction();
        for (let attempt = 0; attempt < 60 && direction[1] > -0.15; attempt++) {
          await wait(50);
          direction = window.cinemaCameraDebug.direction();
        }
        return {
          ok: true,
          direction,
          fov: window.cinemaCameraDebug.fov(),
          label: window.cinemaAudienceDebug.labelState(),
        };
      })()`);
      const standImage = await window.webContents.capturePage();
      const standScreenshot = join(app.getPath('temp'), 'cinema-seat-stand.png');
      await writeFile(standScreenshot, standImage.toPNG());
      await window.webContents.executeJavaScript(
        'window.cinemaAudienceDebug.npcState().enabled && window.cinemaAudienceDebug.toggleNpcs()',
      );
      const mediaControlBefore = await window.webContents.executeJavaScript(
        'window.cinemaPlayer.controlSnapshot()',
      );
      const mediaControlDelta = mediaControlBefore.volumePercent >= 5 ? -5 : 5;
      const mediaControlResponse = await fetch(audienceSnapshotStatus.controlUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Anchor-Control-Token': mediaControlToken,
        },
        body: JSON.stringify({
          requestId: 'cinema-smoke-control',
          action: 'ADJUST_VOLUME',
          deltaPercent: mediaControlDelta,
        }),
      });
      const mediaControlResult = await mediaControlResponse.json();
      const pauseControlResponse = await fetch(audienceSnapshotStatus.controlUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Anchor-Control-Token': mediaControlToken,
        },
        body: JSON.stringify({
          requestId: 'cinema-smoke-pause',
          action: 'PAUSE',
        }),
      });
      const pauseControlResult = await pauseControlResponse.json();
      const resumeControlResponse = await fetch(audienceSnapshotStatus.controlUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Anchor-Control-Token': mediaControlToken,
        },
        body: JSON.stringify({
          requestId: 'cinema-smoke-resume',
          action: 'RESUME',
        }),
      });
      const resumeControlResult = await resumeControlResponse.json();
      await fetch(audienceSnapshotStatus.controlUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Anchor-Control-Token': mediaControlToken,
        },
        body: JSON.stringify({
          requestId: 'cinema-smoke-restore',
          action: 'SET_VOLUME',
          volumePercent: mediaControlBefore.volumePercent,
        }),
      });
      const mediaControlSmoke = {
        responseOk: mediaControlResponse.ok,
        status: mediaControlResult.status,
        pauseStatus: pauseControlResult.status,
        resumeStatus: resumeControlResult.status,
        before: mediaControlBefore.volumePercent,
        after: mediaControlResult.playback?.volumePercent,
      };
      let learningShortcut = null;
      if (learningSmokeTest) {
        const before = learningService?.snapshot().active;
        const playbackBefore = await window.webContents.executeJavaScript(
          'window.cinemaPlayer.debugState().paused',
        );
        const preventedOff = dispatchLearningToggleShortcut();
        await new Promise((resolveWait) => setTimeout(resolveWait, 350));
        const off = learningService?.snapshot().active;
        const playbackOff = await window.webContents.executeJavaScript(
          'window.cinemaPlayer.debugState().paused',
        );
        const preventedOn = dispatchLearningToggleShortcut();
        await new Promise((resolveWait) => setTimeout(resolveWait, 350));
        const on = learningService?.snapshot().active;
        const playbackOn = await window.webContents.executeJavaScript(
          'window.cinemaPlayer.debugState().paused',
        );
        learningShortcut = {
          before,
          off,
          on,
          preventedOff,
          preventedOn,
          playbackBefore,
          playbackOff,
          playbackOn,
        };
      }
      const learningSmoke = {
        enabled: learningSmokeTest,
        status: learningService?.snapshot() || null,
        ui: await window.webContents.executeJavaScript(`(() => ({
          statusState: document.querySelector('.dock__learning-status')?.dataset.state || '',
          statusHidden: Boolean(document.querySelector('.dock__learning-status')?.hidden),
          panelHidden: Boolean(document.querySelector('.learning-panel')?.hidden),
          cardCount: document.querySelectorAll('.learning-card').length,
          stats: window.cinemaLearningStats || null,
          player: (() => {
            const state = window.cinemaPlayer?.debugState?.() || {};
            return {
              learningCapture: Boolean(state.learningCapture),
              learningTapActive: Boolean(state.learningTapActive),
              learningSequence: Number(state.learningSequence) || 0,
              learningEnabled: Boolean(state.learningEnabled),
              learningActive: Boolean(state.learningActive),
              paused: Boolean(state.paused),
              attached: Boolean(state.attached),
            };
          })(),
        }))()`).catch(() => null),
      };
      const controls = { paused, muted, seekedTo };
      const curtainStartsUnconfigured = !curtainClosed.classOff
        && curtainClosed.dataOff === false
        && curtainClosed.clip.includes('polygon(');
      const ok = audioProbe?.ready
        && (!learningCardsSmoke || (
          learningCardsSmoke.slotCount === 5
          && learningCardsSmoke.filledSlots === 5
          && learningCardsSmoke.words.length === 5
          && learningCardsSmoke.skipped === 1
          && learningCardsSmoke.cooldownSkipped === 1
          && !learningCardsSmoke.hasContext
          && !learningCardsSmoke.hasHeardLabel
        ))
        && (!learningLayoutSmoke || (
          learningLayoutSmoke.bodyHidden
          && !learningLayoutSmoke.panelHidden
          && learningLayoutSmoke.statusOpacity > 0.9
          && learningLayoutSmoke.movedDown
        ))
        && (!learningSmokeTest || (
          learningSmoke.status?.available
          && learningSmoke.status?.active
          && learningSmoke.status?.vadEnabled
          && learningSmoke.ui?.statusHidden === false
          && learningSmoke.ui?.player?.learningTapActive === true
          && learningShortcut?.preventedOff
          && learningShortcut?.off === false
          && learningShortcut?.preventedOn
          && learningShortcut?.on === true
          && learningShortcut?.playbackOff === learningShortcut?.playbackBefore
          && learningShortcut?.playbackOn === learningShortcut?.playbackBefore
        ))
        && mediaControlSmoke.responseOk
        && mediaControlSmoke.status === 'APPLIED'
        && mediaControlSmoke.pauseStatus === 'APPLIED'
        && mediaControlSmoke.resumeStatus === 'APPLIED'
        && Math.abs(mediaControlSmoke.after
          - Math.max(0, Math.min(100, mediaControlSmoke.before + mediaControlDelta))) < 0.01
        && audioProbe?.acoustics?.profileVersion === 1
        && audioProbe.acoustics.reflections >= 8
        && audioProbe.acoustics.reverb?.wetGain > 0
        && audioProbe.mix?.dry === 0.55
        && audioProbe.mix.directSpatial === 0.6
        && audioProbe.mix.reflections === 0.65
        && audioProbe.mix.reverb === 0.8
        && audioProbe.mix.makeupGain === 1.45
        && audioProbe.mix.lowShelfGain === 1.5
        && Math.abs(audioProbe.acoustics.directPositions[0][0] + 6) < 0.01
        && Math.abs(audioProbe.acoustics.directPositions[1][0] - 6) < 0.01
        && Math.abs(builtInVolumeProbe.scaled - builtInVolumeProbe.uiVolume * 0.5) < 0.01
        && Math.abs(builtInVolumeProbe.scaledUiVolume - builtInVolumeProbe.uiVolume) < 0.001
        && Math.abs(
          builtInVolumeProbe.restored
            - builtInVolumeProbe.uiVolume * builtInVolumeProbe.configured / 100,
        ) < 0.01
        && startupPaused
        && startupHouseTarget === 0 && activeHouseTarget === 1
        && (persistenceSmoke ? !startupIdle : startupIdle)
        && (!persistenceSmoke
          || (state.player.restoredFromPersistence
            && Math.abs(startupRestoredPosition - persistenceSmokePosition) < 4
            && Math.abs(startupVolume - 0.73) < 0.02
            && savedPlayback?.bvid
            && savedPlayback?.page >= 1
            && Math.abs(Number(savedPlayback.volume) - 0.42) < 0.02))
        && screenLightingAfterPlayback.enabled
        && screenLightingAfterPlayback.frames >= framesBeforeLightingCheck + 2
        && screenLightingAfterPlayback.appliedFrames > 0
        && previewCapture.applied > 0
        && previewCapture.width === 320 && previewCapture.height === 180
        && previewCapture.started && previewCapture.stopped
        && !screenLightingAfterPlayback.has4DButton
        && !screenLightingAfterPlayback.hasEffectsLayer
        && removedEffectShortcutPrevented.length === 0
        && paused && muted && Math.abs(Number(seekedTo) - 12) < 3
        && uiState.hasProgress && uiState.progressMax > 0
        && !uiState.hasKeys && !uiState.hasTickets && !uiState.hasSeatStatus
        && !uiState.hasMeta && !uiState.hasDividers && !uiState.panelMeta.includes('Bilibili')
        && uiState.panelTitle !== 'Choose your seats'
        && uiState.legends.join('|') === '空座|已入座|最佳观影区'
        && uiState.firstSeatLabel.startsWith('1排1座')
        && uiState.rowLabels.length > 0
        && uiState.rowLabels.every((label) => /^\d+$/.test(label))
        && uiState.qualityLabel !== '--'
        && uiState.qualityBeforeStand && uiState.previousBeforePlay && uiState.nextAfterPlay
        && uiState.playlistAfterVolume && uiState.oldPromptAbsent
        && popoverState.volumeOpened && popoverState.volumeClosed && popoverState.volumeVertical
        && popoverState.volumeMutedBySecondClick && popoverState.volumeStillOpenAfterMute
        && popoverState.volumeSliderAtMute === 0
        && popoverState.volumeRestoredByThirdClick && popoverState.volumeStillOpenAfterRestore
        && Math.abs(popoverState.volumeBeforeMute - popoverState.volumeRestoredValue) < 0.02
        && Math.abs(popoverState.volumeSliderAfterRestore
          - popoverState.volumeBeforeMute * 100) < 2
        && popoverState.manualZeroMuted && popoverState.volumeSliderAtManualZero === 0
        && popoverState.manualZeroRestored && popoverState.manualZeroStillOpen
        && Math.abs(popoverState.manualZeroRestoredValue - 0.65) < 0.01
        && popoverState.manualZeroRestoredSlider === 65
        && popoverState.qualityOpened && popoverState.qualityClosed
        && popoverState.qualitySurvivesPointerDown
        && popoverState.playlistOpened && popoverState.playlistItems > 1 && popoverState.playlistClosed
        && popoverState.playlistGroups > 0
        && popoverState.arrowCentered
        && popoverState.groupExpanded
        && popoverState.groupCollapsedAgain && popoverState.playlistScrollbar === 'none'
        && hotUpdate.updatedTitle.includes('热更新')
        && hotUpdate.restoredTitle === hotUpdate.originalTitle
        && hotUpdate.keptPlaying
        && audienceEntered.first !== null && audienceEntered.second !== null
        && audienceSnapshot?.audience?.count === 2
        && audienceSnapshot?.playback?.title
        && audienceUiState.count === 2 && audienceUiState.waitingCount === 0
        && audienceUiState.labels.includes('测试抖音') && audienceUiState.labels.includes('测试B站')
        && audienceUiState.npc.enabled === false && audienceUiState.npc.count === 0
        && audienceUiState.label.allSizesMatchRows
        && audienceUiState.label.minScreenFontPx >= 11.99
        && audienceUiState.label.maxScreenFontPx <= 26.01
        && audienceUiState.label.depthTestCount === 0
        && audienceUiState.label.color === '#d8d8d8'
        && audienceUiState.bubbleStyle.count === 2
        && audienceUiState.bubbleStyle.screenFontPx.every((size) => size === 18)
        && audienceUiState.bubbleStyle.tailGapPx.every((gap) => gap === 3)
        && audienceUiState.bubbleStyle.paddingX.every((padding) => padding === 12)
        && audienceUiState.bubbleStyle.paddingY.every((padding) => padding === 12)
        && audienceUiState.bubbleStyle.backgroundAlpha.every((alpha) => alpha === 0.6)
        && audienceUiState.bubbles.length === 2
        && audienceUiState.bubbles.some((bubble) => bubble.content === '这个镜头好漂亮')
        && audienceUiState.bubbles.some((bubble) => bubble.content === '模拟弹幕也显示')
        && audienceUiState.bubbles.every((bubble) => bubble.topY < 2.4)
        && audienceUiState.labels.includes('测试观众')
        && audienceUiState.takenSeats === 3
        && audienceUiState.seatColourChanged
        && !ephemeralRemoved.labels.includes('测试观众')
        && ephemeralRemoved.bubbles.length === 0
        && ephemeralRemoved.takenSeats === 2
        && audienceReleased.remaining === 0 && audienceReleased.remainingTakenSeats === 0
        && labelUpdatesAfterIdle === labelUpdatesBeforeIdle
        && cssUpdatesAfterIdle === cssUpdatesBeforeIdle
        && previewPipelineWarmed
        && pendingBubbleFlow.queuedWithoutSeat
        && pendingBubbleFlow.assignedSeat !== null && pendingBubbleFlow.bubbleSeen
        && pendingBubbleFlow.remaining === 0
        && npcShortcutPrevented
        && npcEnabled.npc.enabled && npcEnabled.npc.count === 208
        && npcEnabled.npc.rows.length === 12 && npcEnabled.takenSeats === 208
        && npcEnabled.npc.rowCounts.slice(0, 8).every((count) => count === 22)
        && npcEnabled.npc.rowCounts.slice(8).every((count) => count === 8)
        && npcEnabled.npc.names.every((name) => /^测{2,8}$/.test(name))
        && npcDisabled.npc.enabled === false && npcDisabled.npc.count === 0
        && npcDisabled.takenSeats === 0
        && (qualityProbe.lowerStatus === 'confirmed'
          ? qualityProbe.lowerQuality === qualityProbe.lowerTarget && qualityProbe.lowerWidth > 0
          : !bilibiliLoggedIn && qualityProbe.lowerStatus === 'failed'
            && qualityProbe.lowerQuality === 16 && qualityProbe.lowerWidth === 640)
        && qualityProbe.restoredStatus === 'confirmed'
        && qualityProbe.restoredQuality === qualityProbe.restoreTarget
        && (!bilibiliLoggedIn
          || (qualityProbe.highStatus === 'confirmed'
            && qualityProbe.highQuality === 80
            && qualityProbe.highWidth > 0
            && qualityProbe.highHeight >= 1080
            && qualityProbe.pausedHigh?.status === 'confirmed'
            && qualityProbe.pausedHigh.width >= 1920
            && qualityProbe.pausedHigh.height >= 1080))
        && qualityProbe.width > 0 && qualityProbe.height > 0
        && qualityProbe.label === ([16, 32, 64, 80].includes(qualityProbe.restoredQuality)
          ? ({ 16: '360P', 32: '480P', 64: '720P', 80: '1080P' })[qualityProbe.restoredQuality]
          : '--')
        && episodeNavigation.nextIndex === 1 && episodeNavigation.previousIndex === 0
        && episodeNavigation.nextHiddenImmediately && episodeNavigation.previousHiddenImmediately
        && episodeNavigation.nextVisibleAfterReady && episodeNavigation.previousVisibleAfterReady
        && episodeNavigation.nextLatencyMs > 0 && episodeNavigation.nextLatencyMs < 8000
        && episodeNavigation.previousLatencyMs > 0 && episodeNavigation.previousLatencyMs < 8000
        && Math.abs(episodeNavigation.switchVolumeBefore - 0.37) < 0.01
        && Math.abs(episodeNavigation.nextVolume - 0.37) < 0.01
        && Math.abs(episodeNavigation.previousVolume - 0.37) < 0.01
        && autoNext.before === 0 && autoNext.after === 1
        && autoNext.frameReady && autoNext.visible
        && episodeNavigation.nextLoadingVisibleImmediately
        && episodeNavigation.nextLoadingTitle === episodeNavigation.nextSourceTitle
        && episodeNavigation.nextLoadingTitleFits
        && Math.abs(episodeNavigation.nextLoadingWidthRatio - 0.9) < 0.02
        && episodeNavigation.nextLoadingHiddenAfterReady
        && houseLighting.playing === 1 && houseLighting.paused === 0
        && houseLighting.ended === 0 && houseLighting.betweenEpisodes === 0
        && seatedView.ok && seatedView.visible && standView.ok
        && seatedView.acoustics?.reflections >= 8
        && seatedView.acoustics?.zoneKey
        && seatedView.acoustics.zoneKey !== audioProbe.acoustics.zoneKey
        && seatedView.cssUpdates > cssUpdatesAfterIdle
        && seatedView.label.previousRowVisibleCount > 0
        && seatedView.label.maxPreviousRowHorizontalErrorPx < 2
        && seatedView.label.allSizesMatchRows && standView.label.allSizesMatchRows
        && Math.abs(seatedView.label.maxScreenFontPx - standView.label.maxScreenFontPx) < 0.01
        && Math.abs(seatedView.label.minScreenFontPx - standView.label.minScreenFontPx) < 0.01
        && standView.direction[1] <= -0.15 && standView.direction[2] < -0.9
        && shellToggleState.hidden && shellToggleState.shown
        && spaceKeyState.keydownPrevented && spaceKeyState.keyupPrevented
        && spaceKeyState.buttonOutline === 'none' && Number.parseFloat(spaceKeyState.buttonBorderWidth) === 0
        && spaceKeyState.progressOutline === 'none' && Number.parseFloat(spaceKeyState.progressBorderWidth) === 0
        && keyboardState.electronInputPrevented
        && keyboardState.seekDelta >= 4 && keyboardState.seekDelta <= 8
        && Math.abs(keyboardState.volumeDown - (persistenceSmoke ? 0.63 : 0.9)) < 0.06
        && Math.abs(keyboardState.volumeUp - (persistenceSmoke ? 0.73 : 1)) < 0.06
        && keyboardState.volumeVisibleAfterDown && keyboardState.volumeVisibleAfterUp
        && keyboardState.volumeHiddenAfterDelay
        && keyboardState.spaceInputPrevented
        && keyboardState.spacePausedBefore !== keyboardState.spacePausedAfter
        && keyboardState.spacePausedRestored === keyboardState.spacePausedBefore
        && keyboardState.fullScreenEntered && keyboardState.fullScreenExited
        && keyboardState.curtainClosed.height === keyboardState.curtainOn.height
        && keyboardState.curtainClosed.bottom === keyboardState.curtainOn.bottom
        && (curtainStartsUnconfigured
          ? !keyboardState.curtainClosed.classOff && !keyboardState.curtainClosed.dataOff
            && keyboardState.curtainClosed.clip.includes('polygon(')
            && !keyboardState.curtainOn.classOn && !keyboardState.curtainOn.dataOn
            && !keyboardState.curtainOn.clip.includes('polygon(')
            && keyboardState.curtainUp.height === keyboardState.curtainClosed.height
            && keyboardState.curtainDown.height === keyboardState.curtainClosed.height
            && !keyboardState.curtainOff.classOff && !keyboardState.curtainOff.dataOff
            && keyboardState.curtainOff.clip.includes('polygon(')
          : keyboardState.curtainClosed.classOff && keyboardState.curtainClosed.dataOff
            && !keyboardState.curtainClosed.clip.includes('polygon(')
            && keyboardState.curtainOn.classOn && keyboardState.curtainOn.dataOn
            && Number.isFinite(curtainTopPercent)
            && Math.abs(curtainTopPercent - keyboardState.curtainOn.height) < 0.2
            && keyboardState.curtainUp.height === (
              keyboardState.curtainOn.height > 0
                ? Math.max(1, keyboardState.curtainOn.height - 1)
                : 0
            )
            && Number.isFinite(curtainUpPercent)
            && Math.abs(curtainUpPercent - keyboardState.curtainUp.height) < 0.2
            && keyboardState.curtainDown.height === keyboardState.curtainOn.height
            && Number.isFinite(curtainDownPercent)
            && Math.abs(curtainDownPercent - keyboardState.curtainDown.height) < 0.2
            && keyboardState.curtainOff.classOff && keyboardState.curtainOff.dataOff
            && !keyboardState.curtainOff.clip.includes('polygon('));
      console.log(JSON.stringify({
        ok,
        screenshot,
        state,
        startupPaused,
        startupIdle,
        startupVolume,
        startupHouseTarget,
        activeHouseTarget,
        startupRestoredPosition,
        savedPlayback,
        controls,
        audioProbe,
        builtInVolumeProbe,
        uiState,
        audienceEntered,
        audienceSnapshot,
        audienceUiState,
        ephemeralRemoved,
        audienceReleased,
        labelUpdatesBeforeIdle,
        labelUpdatesAfterIdle,
        cssUpdatesBeforeIdle,
        cssUpdatesAfterIdle,
        previewPipelineWarmed,
        learningCardsSmoke,
        learningLayoutSmoke,
        pendingBubbleFlow,
        npcEnabled,
        npcDisabled,
        npcScreenshot,
        popoverState,
        hotUpdate,
        qualityProbe,
        previewCapture,
        screenLightingAfterPlayback,
        removedEffectShortcutPrevented,
        seatedView,
        seatedScreenshot,
        standView,
        standScreenshot,
        episodeNavigation,
        autoNext,
        houseLighting,
        shellToggleState,
        spaceKeyState,
        keyboardState,
        mediaControlSmoke,
        learningShortcut,
        learningSmoke,
      }));
      if (ok) {
        window.close();
        setTimeout(() => app.exit(0), 1200);
      } else {
        app.exit(1);
      }
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  const failureState = await window.webContents.executeJavaScript(`(() => ({
    loading: document.body.classList.contains('loading'),
    electron: Boolean(window.cinemaDesktop?.isElectron),
    player: window.cinemaPlayer?.debugState?.() || null,
    lighting: window.cinemaScreenLightingStats || null,
  }))()`).catch(() => null);
  console.error(JSON.stringify({ ok: false, state: failureState }));
  app.exit(1);
}

function createMainWindow(url) {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 620,
    show: false,
    backgroundColor: '#000000',
    icon: appIconPath,
    title: 'Cinema Seat',
    webPreferences: {
      preload: rendererPreload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      backgroundThrottling: false,
      additionalArguments: [
        ...(smokeTest ? ['--cinema-smoke-test'] : []),
        ...(persistenceSmoke ? ['--cinema-persistence-test'] : []),
      ],
    },
  });
  window.setMenu(null);
  installWebviewPolicy(window);
  window.webContents.on('before-input-event', handleElectronPlayerInput);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.once('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });
  window.loadURL(url);
  if (smokeTest) {
    window.setOpacity(0.01);
    window.setSkipTaskbar(true);
    window.showInactive();
  }
  window.once('ready-to-show', () => {
    if (!smokeTest) {
      window.maximize();
      window.show();
    }
  });
  if (localSmokeTest) void runLocalSmokeTest(window);
  else if (smokeTest) void runSmokeTest(window);
  return window;
}

function createDesktopShortcut(
  shortcutPath = join(app.getPath('desktop'), 'Cinema Seat.lnk'),
) {
  if (process.platform !== 'win32') return null;
  const args = app.isPackaged ? '' : `"${projectRoot}"`;
  const operation = existsSync(shortcutPath) ? 'update' : 'create';
  const written = shell.writeShortcutLink(shortcutPath, operation, {
    target: process.execPath,
    args,
    cwd: projectRoot,
    description: 'Cinema Seat',
    icon: appIconPath,
    iconIndex: 0,
    appUserModelId: 'com.cinema.seat',
  });
  return written ? shortcutPath : null;
}

ipcMain.handle('cinema-bilibili:login-status', () => hasBilibiliLogin());
ipcMain.handle('cinema-bilibili:open-login', () => openBilibiliLogin(mainWindow));
ipcMain.handle('cinema-bilibili:set-quality', (_event, qn) => setBilibiliQuality(Number(qn)));
ipcMain.handle('cinema-playback:load', () => loadStoredPlaybackState());
ipcMain.on('cinema-playback:save', (event, state) => {
  if (mainWindow && event.sender === mainWindow.webContents) schedulePlaybackStateSave(state);
});
ipcMain.on('cinema-playback:flush', (event, state) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  schedulePlaybackStateSave(state);
  flushPlaybackStateSync();
});
ipcMain.on('cinema:video-ready', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  armScreenLightingFallback();
});
ipcMain.on('cinema:screen-light-native', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  nativeScreenLightingReady = true;
  clearTimeout(screenLightingFallbackTimer);
  screenLightingFallbackTimer = null;
  stopScreenLighting();
});
ipcMain.on('cinema:screen-light-fallback', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  nativeScreenLightingReady = false;
  clearTimeout(screenLightingFallbackTimer);
  screenLightingFallbackTimer = null;
  startScreenLighting();
});
ipcMain.on('cinema:snapshot-publish', (event, payload) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  audienceSnapshotRuntime?.server?.update(payload);
  const playback = payload?.playback;
  if (playback) {
    const englishLearningAllowed = learningSmokeTest || playback.englishLearning === true;
    learningService?.setPlaybackAllowed(englishLearningAllowed);
    learningService?.setPlaybackContext({
      title: playback.title,
      keywords: playback.keywords,
      englishLearning: englishLearningAllowed,
      playbackId: playback.playbackId,
      platform: playback.platform,
      bvid: playback.bvid,
      bangumiId: playback.bangumiId,
      playKey: playback.playKey,
      localPath: playback.localPath,
    });
  } else {
    if (!learningSmokeTest) learningService?.setPlaybackAllowed(false);
  }
});
ipcMain.handle('cinema:audience-sync', async () => {
  const viewers = await audienceLiveClient?.requestAudienceSync();
  return { viewers: Array.isArray(viewers) ? viewers : [] };
});
ipcMain.handle('cinema:snapshot-status', () => ({ ...audienceSnapshotStatus }));
ipcMain.handle('cinema:learning-status', () => learningService?.snapshot() || {
  available: false,
  enabled: false,
  state: 'unavailable',
  message: '本地生词识别尚未启动',
  vocabularyEntries: 0,
});
ipcMain.on('cinema:learning-audio', (event, payload) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  const bytes = payload?.pcm instanceof ArrayBuffer
    ? payload.pcm.byteLength
    : ArrayBuffer.isView(payload?.pcm) ? payload.pcm.byteLength : 0;
  if (bytes <= 0 || bytes > 8 * 1024 * 1024) return;
  learningService?.acceptAudio(payload);
});
ipcMain.on('cinema:learning-reset', (event, payload) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  learningService?.reset(payload);
});

app.whenReady().then(async () => {
  app.setAppUserModelId('com.cinema.seat');
  configureBilibiliSession();
  Menu.setApplicationMenu(null);
  await prepareVideosConfig();
  await seedPersistenceSmokeState();
  const url = await startStaticServer();
  await startAudienceSnapshotServer();
  const learningConfig = defaultLearningConfig();
  learningService = new CinemaLearningService({
    ...learningConfig,
    enabled: learningConfig.enabled && (!smokeTest || learningSmokeTest),
    vocabularyPath: join(projectRoot, 'data', 'exam-vocabulary.json'),
    threads: 8,
    onStatus: (status) => sendLearningStatus(status),
    onCue: (cue) => sendToMainWindow('cinema:learning-cue', cue),
  });
  await learningService.init();
  mainWindow = createMainWindow(url);
  startAudienceLiveClient();
  if (createShortcutRequested) {
    const shortcut = createDesktopShortcut(
      process.env.CINEMA_SEAT_SHORTCUT_PATH?.trim() || undefined,
    );
    if (shortcut) console.log(`Desktop shortcut: ${shortcut}`);
    else console.warn('Cinema Seat desktop shortcut was not created');
  }
}).catch((error) => {
  console.error('Cinema Seat startup failed', error);
  app.exit(1);
});

app.on('window-all-closed', () => app.quit());
process.once('exit', () => {
  void learningService?.stop();
});
app.on('before-quit', () => {
  stopVideosConfigWatcher();
  flushPlaybackStateSync();
  clearTimeout(screenLightingFallbackTimer);
  screenLightingFallbackTimer = null;
  stopScreenLighting();
  void learningService?.stop();
  learningService = null;
  audienceLiveClient?.stop();
  audienceLiveClient = null;
  void stopCinemaSeatSnapshotRuntime(audienceSnapshotRuntime);
  audienceSnapshotRuntime = null;
  staticServer?.close();
  staticServer = null;
});
