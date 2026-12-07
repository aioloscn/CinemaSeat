const { ipcRenderer } = require('electron');

// Sandboxed Bilibili guest bridge: video-only surface and HUD playback commands.
const EVENT_CHANNEL = 'cinema:player-event';
const COMMAND_CHANNEL = 'cinema:player-command';
const STYLE_ID = 'cinema-bilibili-video-only';
const STATE_INTERVAL_MS = 250;
const LIGHT_SAMPLE_INTERVAL_MS = 80;
const PREVIEW_FRAME_INTERVAL_MS = 160;
const PREVIEW_FRAME_WIDTH = 320;
const PREVIEW_FRAME_HEIGHT = 180;
const LIGHT_CELLS_X = 8;
const LIGHT_CELLS_Y = 3;
const SPEAKER_POSITIONS = [
  [-3.6, 4.91, 0.3],
  [3.6, 4.91, 0.3],
];

let config = {
  platform: 'bilibili',
  mediaUrl: '',
  autoplay: false,
  startSeconds: 0,
  endSeconds: null,
  playbackId: 0,
  preferredQuality: 80,
  requestQuality: false,
  volume: 1,
  muted: false,
  previewCapture: false,
};
let video = null;
let attachedToken = 0;
let observer = null;
let scanTimer = 0;
let scanDebounceTimer = 0;
let lastStateAt = 0;
let startApplied = false;
let advanced = false;
let qualityOptionsState = [];
let qualityRequested = false;
let qualityTimer = 0;
let danmakuDisabled = false;
let pausedByUser = false;
let manualSeeked = false;
let playbackMuted = false;
let playbackVolume = 1;
let videoReadyAnnounced = false;
let videoReadyTimer = 0;
let lightCanvas = null;
let lightContext = null;
let lastLightSampleAt = 0;
let screenLightErrorReported = false;
let previewCanvas = null;
let previewContext = null;
let previewTimer = 0;
let previewFrameSequence = 0;
let previewCaptureActive = false;
let spatialAudio = null;
let spatialAudioState = {
  ready: false,
  contextState: null,
  panningModel: 'HRTF',
  error: null,
  level: 0,
};
let listenerPose = {
  position: [0, 0, 0],
  forward: [0, 0, -1],
  up: [0, 1, 0],
};

function send(type, payload = {}) {
  try {
    ipcRenderer.sendToHost(EVENT_CHANNEL, { type, ...payload });
  } catch {}
}

function finiteTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function roomResponse(context) {
  const length = Math.floor(context.sampleRate * 1.1);
  const buffer = context.createBuffer(2, length, context.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel);
    for (let i = 0; i < length; i++) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / length) ** 3.2;
    }
  }
  return buffer;
}

function updateSpatialListener() {
  if (!spatialAudio) return;
  const listener = spatialAudio.context.listener;
  const [x, y, z] = listenerPose.position;
  const [fx, fy, fz] = listenerPose.forward;
  const [ux, uy, uz] = listenerPose.up;
  const now = spatialAudio.context.currentTime;
  if (listener.positionX) {
    listener.positionX.setValueAtTime(x, now);
    listener.positionY.setValueAtTime(y, now);
    listener.positionZ.setValueAtTime(z, now);
    listener.forwardX.setValueAtTime(fx, now);
    listener.forwardY.setValueAtTime(fy, now);
    listener.forwardZ.setValueAtTime(fz, now);
    listener.upX.setValueAtTime(ux, now);
    listener.upY.setValueAtTime(uy, now);
    listener.upZ.setValueAtTime(uz, now);
  } else {
    listener.setPosition(x, y, z);
    listener.setOrientation(fx, fy, fz, ux, uy, uz);
  }
}

function applyPlaybackLevel() {
  const level = playbackMuted ? 0 : playbackVolume;
  if (spatialAudio) {
    spatialAudio.master.gain.setTargetAtTime(level, spatialAudio.context.currentTime, 0.05);
    video.muted = false;
    video.volume = 1;
    return;
  }
  if (video) {
    video.muted = playbackMuted;
    video.volume = playbackVolume;
  }
}

function disposeSpatialAudio() {
  if (!spatialAudio) return;
  try {
    spatialAudio.source.disconnect();
  } catch {}
  spatialAudio.context.close().catch(() => {});
  spatialAudio = null;
}

async function ensureSpatialAudio() {
  if (!video || (spatialAudio && spatialAudio.video === video)) return;
  disposeSpatialAudio();
  spatialAudioState = {
    ready: false,
    contextState: null,
    panningModel: 'HRTF',
    error: null,
  };
  try {
    const context = new AudioContext();
    const source = context.createMediaElementSource(video);
    const splitter = context.createChannelSplitter(2);
    const master = context.createGain();
    master.gain.value = playbackMuted ? 0 : playbackVolume;
    source.connect(splitter);

    for (let channel = 0; channel < 2; channel++) {
      const [x, y, z] = SPEAKER_POSITIONS[channel];
      const panner = new PannerNode(context, {
        panningModel: 'HRTF',
        distanceModel: 'inverse',
        refDistance: 9,
        rolloffFactor: 0.5,
        positionX: x,
        positionY: y,
        positionZ: z,
      });
      splitter.connect(panner, channel);
      panner.connect(master);
    }

    const echo = context.createConvolver();
    echo.buffer = roomResponse(context);
    const wet = context.createGain();
    wet.gain.value = 0.16;
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    master.connect(context.destination);
    master.connect(echo).connect(wet).connect(context.destination);
    master.connect(analyser);

    spatialAudio = {
      video,
      context,
      source,
      master,
      analyser,
      samples: new Float32Array(analyser.fftSize),
    };
    video.muted = false;
    video.volume = 1;
    updateSpatialListener();
    await context.resume();
    spatialAudioState = {
      ready: true,
      contextState: context.state,
      panningModel: 'HRTF',
      error: null,
      level: 0,
    };
    send('spatial-audio', {
      ...spatialAudioState,
      observedAtMs: Date.now(),
    });
  } catch (error) {
    disposeSpatialAudio();
    applyPlaybackLevel();
    spatialAudioState = {
      ready: false,
      contextState: null,
      panningModel: 'HRTF',
      error: error?.message || String(error),
      level: 0,
    };
    send('spatial-audio', {
      ...spatialAudioState,
      observedAtMs: Date.now(),
    });
  }
}

function installVideoOnlyStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    html, body {
      width: 100% !important;
      height: 100% !important;
      margin: 0 !important;
      padding: 0 !important;
      overflow: hidden !important;
      background: #000 !important;
      cursor: none !important;
    }
    html:not(.cinema-video-ready) body {
      opacity: 0 !important;
      visibility: hidden !important;
    }
    html.cinema-video-ready body {
      opacity: 1 !important;
      visibility: visible !important;
    }
    body * {
      scrollbar-width: none !important;
    }
    #biliMainHeader, .bili-header, .international-header, .mini-header,
    .right-container, .commentapp, .recommend-list-v1, .bili-footer,
    .fixed-sidenav-storage, #arc_toolbar_report, .ad-report,
    .bpx-player-credit, .bpx-player-ad {
      display: none !important;
    }
    .left-container {
      display: block !important;
      width: 0 !important;
      height: 0 !important;
      min-height: 0 !important;
      overflow: visible !important;
      position: relative !important;
    }
    .left-container > :not(#playerWrap) {
      display: none !important;
    }
    #playerWrap, .playerWrap, #bilibili-player, .bpx-player-container,
    .bpx-player-video-area, .bpx-player-video-wrap {
      position: fixed !important;
      inset: 0 !important;
      width: 100vw !important;
      height: 100vh !important;
      min-width: 100vw !important;
      min-height: 100vh !important;
      margin: 0 !important;
      padding: 0 !important;
      border: 0 !important;
      border-radius: 0 !important;
      background: #000 !important;
      box-shadow: none !important;
    }
    .bpx-player-control-wrap, .bpx-player-top-wrap, .bpx-player-sending-bar,
    .bpx-player-ending-wrap, .bpx-player-context-area, .bpx-player-relation-wrap,
    .bpx-player-mini-warp, .bili-mini-mask, .bili-mini-login,
    .bpx-player-row-dm-wrap, .bpx-player-adv-dm-wrap, .bpx-player-bas-dm-wrap,
    .bpx-player-dm-root, .bpx-player-dm-setting, .bpx-player-dm-switch,
    .bpx-player-subtitle-wrap, .bpx-player-subtitle-panel,
    [class^="bpx-player-subtitle-panel"], [class^="bili-subtitle-x-subtitle-panel"],
    .bpx-player-logo, .bpx-player-watermark, .bili-player-video-btn,
    .bilibili-player-video-control, .bilibili-player-video-danmaku,
    [class*="bpx-player-dm"], [class*="bpx-player-ending"],
    [class*="bpx-player-skip"], [class*="bpx-player-toast"],
    [class*="bpx-player-tip"], [class*="bpx-player-guide"],
    [class*="bpx-player-popover"], [class*="bpx-player-mask"],
    [class*="bpx-player-tooltip"] {
      display: none !important;
    }
    video {
      width: 100% !important;
      height: 100% !important;
      max-width: none !important;
      max-height: none !important;
      object-fit: contain !important;
      background: #000 !important;
      pointer-events: none !important;
    }
  `;
  (document.head || document.documentElement)?.append(style);
}

function sampleVideoLight(target = video, force = false) {
  if (!target || target.readyState < 2 || !target.videoWidth || !target.videoHeight) return false;
  const now = performance.now();
  if (!force && now - lastLightSampleAt < LIGHT_SAMPLE_INTERVAL_MS) return false;
  lastLightSampleAt = now;
  try {
    if (!lightCanvas) {
      lightCanvas = document.createElement('canvas');
      lightCanvas.width = LIGHT_CELLS_X;
      lightCanvas.height = LIGHT_CELLS_Y;
      lightContext = lightCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!lightContext) return false;
    lightContext.drawImage(target, 0, 0, LIGHT_CELLS_X, LIGHT_CELLS_Y);
    const data = lightContext.getImageData(0, 0, LIGHT_CELLS_X, LIGHT_CELLS_Y).data;
    const cells = new Array(LIGHT_CELLS_X * LIGHT_CELLS_Y * 3);
    for (let index = 0; index < LIGHT_CELLS_X * LIGHT_CELLS_Y; index++) {
      cells[index * 3] = data[index * 4];
      cells[index * 3 + 1] = data[index * 4 + 1];
      cells[index * 3 + 2] = data[index * 4 + 2];
    }
    screenLightErrorReported = false;
    send('screen-light', {
      cells,
      observedAtMs: Date.now(),
    });
    return true;
  } catch (error) {
    if (!screenLightErrorReported) {
      screenLightErrorReported = true;
      send('screen-light-error', { message: error?.message || String(error) });
    }
    return false;
  }
}

function stopPreviewCapture() {
  previewCaptureActive = false;
  clearInterval(previewTimer);
  previewTimer = 0;
}

function capturePreviewFrame() {
  if (!previewCaptureActive || !video
    || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;
  try {
    if (!previewCanvas) {
      previewCanvas = document.createElement('canvas');
      previewCanvas.width = PREVIEW_FRAME_WIDTH;
      previewCanvas.height = PREVIEW_FRAME_HEIGHT;
      previewContext = previewCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (!previewContext) return false;
    previewContext.fillStyle = '#000';
    previewContext.fillRect(0, 0, PREVIEW_FRAME_WIDTH, PREVIEW_FRAME_HEIGHT);
    const scale = Math.min(
      PREVIEW_FRAME_WIDTH / video.videoWidth,
      PREVIEW_FRAME_HEIGHT / video.videoHeight,
    );
    const width = Math.max(1, Math.round(video.videoWidth * scale));
    const height = Math.max(1, Math.round(video.videoHeight * scale));
    const x = Math.round((PREVIEW_FRAME_WIDTH - width) / 2);
    const y = Math.round((PREVIEW_FRAME_HEIGHT - height) / 2);
    previewContext.drawImage(video, x, y, width, height);
    const pixels = previewContext.getImageData(
      0,
      0,
      PREVIEW_FRAME_WIDTH,
      PREVIEW_FRAME_HEIGHT,
    ).data;
    send('preview-frame', {
      width: PREVIEW_FRAME_WIDTH,
      height: PREVIEW_FRAME_HEIGHT,
      pixels: pixels.buffer,
      sequence: ++previewFrameSequence,
      observedAtMs: Date.now(),
    });
    return true;
  } catch (error) {
    stopPreviewCapture();
    send('preview-frame-error', { message: error?.message || String(error) });
    return false;
  }
}

function startPreviewCapture() {
  if (previewCaptureActive) return;
  previewCaptureActive = true;
  capturePreviewFrame();
  previewTimer = window.setInterval(capturePreviewFrame, PREVIEW_FRAME_INTERVAL_MS);
}

function followVideoLight(target, token) {
  const frame = target.requestVideoFrameCallback?.bind(target);
  if (!frame) return;
  const next = () => {
    if (video !== target || attachedToken !== token) return;
    sampleVideoLight(target);
    frame(next);
  };
  frame(next);
}

function activeEnd() {
  const configured = finiteTime(config.endSeconds);
  return configured === null ? finiteTime(video?.duration) : configured;
}

function qualityLabel(qn) {
  return { 16: '360P', 32: '480P', 64: '720P', 80: '1080P' }[Number(qn)] || '--';
}

function localQuality() {
  return qualityFromResolution() || normalizeQuality(config.preferredQuality) || 80;
}

function currentQualityOptions() {
  if (config.platform === 'local') {
    const quality = localQuality();
    return [{ quality, label: qualityLabel(quality), local: true }];
  }
  return qualityOptionsState.map((option) => ({ ...option }));
}

function normalizeQuality(qn) {
  const value = Number(qn);
  return [16, 32, 64, 80].includes(value) ? value : null;
}

function qualityFromResolution() {
  if (!video) return null;
  const longest = Math.max(Number(video.videoWidth) || 0, Number(video.videoHeight) || 0);
  if (longest >= 1800) return 80;
  if (longest >= 1200) return 64;
  if (longest >= 800) return 32;
  if (longest >= 600) return 16;
  return null;
}

function configureLocalVideo() {
  if (config.platform !== 'local' || !config.mediaUrl) return false;
  let next = video;
  if (!next) {
    next = document.createElement('video');
    next.id = 'cinema-local-video';
    next.playsInline = true;
    next.preload = 'metadata';
    document.body.replaceChildren(next);
    attachVideo(next);
  }
  const nextUrl = new URL(config.mediaUrl, location.href).href;
  if (next.src === nextUrl) return true;
  try {
    next.pause();
  } catch {}
  videoReadyAnnounced = false;
  startApplied = false;
  advanced = false;
  manualSeeked = false;
  qualityRequested = false;
  qualityOptionsState = [];
  clearTimeout(qualityTimer);
  clearTimeout(videoReadyTimer);
  lastLightSampleAt = 0;
  screenLightErrorReported = false;
  next.src = nextUrl;
  next.load();
  return true;
}

function findQualityItem(qn) {
  const root = document.querySelector('.bpx-player-ctrl-quality');
  if (!root) return null;
  return root.querySelector(`.bpx-player-ctrl-quality-menu-item[data-value="${Number(qn)}"]`);
}

function requestQuality(qn) {
  if (config.platform === 'local') return Number(qn) === localQuality();
  if (!document.querySelector('.bpx-player-ctrl-quality')) return false;
  if (currentQuality() === Number(qn) && qualityFromResolution() === Number(qn)) {
    send('quality-requested', { qn: Number(qn) });
    return true;
  }
  const item = findQualityItem(qn);
  if (!item) return false;
  if (item.getAttribute('aria-disabled') === 'true'
    || item.classList.contains('bpx-state-disabled')
    || item.disabled) return false;
  const result = document.querySelector('.bpx-player-ctrl-quality-result');
  try {
    result?.click();
    item.click();
    send('quality-requested', { qn: Number(qn) });
    return true;
  } catch (error) {
    send('quality-error', { qn: Number(qn), message: error?.message || String(error) });
    return false;
  }
}

function scheduleQuality(attempt = 0) {
  clearTimeout(qualityTimer);
  if (config.platform === 'local' || !config.requestQuality || qualityRequested) return;
  const qn = Number(config.preferredQuality);
  if (!Number.isFinite(qn) || qn < 0) return;
  qualityTimer = window.setTimeout(() => {
    if (qualityRequested) return;
    qualityRequested = requestQuality(qn);
    if (!qualityRequested && attempt < 20) scheduleQuality(attempt + 1);
  }, attempt === 0 ? 900 : 500);
}

function currentQuality() {
  if (config.platform === 'local') return localQuality();
  const active = document.querySelector(
    '.bpx-player-ctrl-quality-menu-item.bpx-state-active, '
      + '.bpx-player-ctrl-quality-menu-item[aria-checked="true"]',
  );
  const menuQuality = normalizeQuality(active?.dataset.value);
  let playerQuality = null;
  try {
    const raw = window.player?.getQuality?.();
    const value = raw && typeof raw === 'object'
      ? raw.realQ ?? raw.nowQ ?? raw.newQ
      : raw;
    playerQuality = normalizeQuality(value);
  } catch {}
  return menuQuality ?? playerQuality ?? qualityFromResolution();
}

function collectQualityOptions() {
  if (config.platform === 'local') {
    const quality = localQuality();
    qualityOptionsState = [{ quality, label: qualityLabel(quality), local: true }];
    return qualityOptionsState;
  }
  const options = [];
  for (const item of document.querySelectorAll('.bpx-player-ctrl-quality-menu-item')) {
    const quality = normalizeQuality(item.dataset.value);
    if (quality === null) continue;
    const text = String(item.textContent || '').replace(/\s+/g, ' ').trim();
    options.push({
      quality,
      label: text.split(' ')[0] || String(quality),
      loginRequired: /登录/.test(text),
      memberRequired: /大会员/.test(text),
    });
  }
  qualityOptionsState = options.sort((left, right) => right.quality - left.quality);
  return qualityOptionsState;
}

async function refreshQualityOptions() {
  if (config.platform === 'local') {
    collectQualityOptions();
    send('quality-options', { options: currentQualityOptions() });
    emitState(true);
    return;
  }
  collectQualityOptions();
  if (!qualityOptionsState.length) {
    const trigger = document.querySelector('.bpx-player-ctrl-quality-result')
      || document.querySelector('.bpx-player-ctrl-quality');
    try {
      trigger?.click();
      await delay(140);
      collectQualityOptions();
      trigger?.click();
    } catch {}
  }
  send('quality-options', { options: currentQualityOptions() });
  emitState(true);
}

function currentState(extra = {}) {
  if (!video) return { attached: false, ...extra };
  const resolvedQuality = currentQuality();
  let spatialLevel = spatialAudioState.level;
  if (spatialAudio?.analyser) {
    spatialAudio.analyser.getFloatTimeDomainData(spatialAudio.samples);
    let sum = 0;
    for (const sample of spatialAudio.samples) sum += sample * sample;
    spatialLevel = Math.sqrt(sum / spatialAudio.samples.length);
    spatialAudioState = { ...spatialAudioState, level: spatialLevel };
  }
  return {
    attached: true,
    playbackId: config.playbackId,
    currentTime: finiteTime(video.currentTime) || 0,
    duration: finiteTime(video.duration),
    paused: video.paused,
    ended: video.ended,
    readyState: video.readyState,
    muted: playbackMuted || playbackVolume === 0,
    volume: playbackVolume,
    quality: resolvedQuality,
    decodedQuality: qualityFromResolution(),
    width: Number(video.videoWidth) || 0,
    height: Number(video.videoHeight) || 0,
    qualityOptions: currentQualityOptions(),
    spatialAudio: { ...spatialAudioState, level: spatialLevel },
    ...extra,
  };
}

function emitState(force = false) {
  const now = Date.now();
  if (!force && now - lastStateAt < STATE_INTERVAL_MS) return;
  lastStateAt = now;
  send('state', currentState());
}

function disableDanmaku() {
  if (danmakuDisabled) return;
  try {
    window.player?.danmaku?.close?.();
    window.player?.setDanmaku?.({ close: true });
    const input = document.querySelector('.bpx-player-dm-switch input');
    if (input?.checked) input.click();
    danmakuDisabled = true;
  } catch {}
}

function applyStart() {
  if (!video || startApplied || video.readyState < 1) return;
  const start = finiteTime(config.startSeconds) || 0;
  startApplied = true;
  if (start > 0 && Math.abs(video.currentTime - start) > 2) {
    try {
      video.currentTime = start;
    } catch {}
  }
}

function playConfiguredVideo() {
  if (!video || !config.autoplay || pausedByUser) return;
  video.play().catch((error) => {
    send('playback-error', { message: error?.message || String(error) });
  });
}

function applyPlaybackIntent() {
  if (!video) return;
  if (config.autoplay) {
    pausedByUser = false;
    playConfiguredVideo();
    return;
  }
  pausedByUser = true;
  try {
    video.pause();
  } catch {}
}

function maybeAdvance(reason) {
  if (!video || advanced) return;
  if (video.paused && reason !== 'ended') return;
  const end = activeEnd();
  if (end === null || end <= 0) return;
  const reachedEnd = reason === 'ended' || video.currentTime + 0.75 >= end;
  if (!reachedEnd) return;
  advanced = true;
  try {
    video.pause();
  } catch {}
  send('edge', {
    reason,
    playbackId: config.playbackId,
    currentTime: reason === 'ended' ? end : video.currentTime,
    duration: finiteTime(video.duration),
    endSeconds: end,
  });
}

const delay = (milliseconds) => new Promise((resolveWait) => {
  window.setTimeout(resolveWait, milliseconds);
});

function announceVideoReady() {
  if (!video || videoReadyAnnounced) return;
  if (video.readyState < 1 || !video.videoWidth || !video.videoHeight) return;
  videoReadyAnnounced = true;
  document.documentElement?.classList.add('cinema-video-ready');
  sampleVideoLight(video, true);
  send('video-ready', currentState());
  emitState(true);
  void refreshQualityOptions();
}

function scheduleVideoReady() {
  clearTimeout(videoReadyTimer);
  if (!video || videoReadyAnnounced) return;
  const target = video;
  const token = attachedToken;
  const announce = () => {
    if (video !== target || attachedToken !== token) return;
    announceVideoReady();
  };
  const frame = target.requestVideoFrameCallback?.bind(target);
  if (target.readyState >= 1 && target.videoWidth > 0 && target.videoHeight > 0) {
    window.setTimeout(announce, 0);
    return;
  }
  if (frame) {
    frame(announce);
  }
  videoReadyTimer = window.setTimeout(announce, 250);
}

function attachVideo(next) {
  if (!next || next === video) return;
  video = next;
  document.documentElement?.classList.remove('cinema-video-ready');
  video.loop = false;
  video.controls = false;
  video.disablePictureInPicture = true;
  void ensureSpatialAudio();
  const token = ++attachedToken;
  startApplied = false;
  advanced = false;
  manualSeeked = false;
  pausedByUser = !config.autoplay;
  danmakuDisabled = false;
  videoReadyAnnounced = false;
  qualityRequested = false;
  clearTimeout(qualityTimer);
  clearTimeout(videoReadyTimer);
  lastLightSampleAt = 0;
  screenLightErrorReported = false;
  const events = [
    'loadedmetadata', 'durationchange', 'timeupdate', 'seeking', 'seeked',
    'loadeddata', 'canplay', 'play', 'playing', 'pause', 'ended', 'volumechange',
    'ratechange', 'error',
  ];
  for (const name of events) {
    next.addEventListener(name, () => {
      if (token !== attachedToken || video !== next) return;
      if (name === 'loadedmetadata') {
        applyStart();
        disableDanmaku();
        applyPlaybackIntent();
        scheduleVideoReady();
        scheduleQuality();
        window.setTimeout(() => void refreshQualityOptions(), 900);
      } else if (name === 'play' && pausedByUser) {
        try {
          next.pause();
        } catch {}
      } else if (name === 'loadeddata' || name === 'canplay' || name === 'playing') {
        scheduleVideoReady();
      } else if (name === 'ended') {
        maybeAdvance('ended');
      } else if (name === 'seeking' || name === 'seeked' || name === 'timeupdate') {
        maybeAdvance(name);
      }
      if (name === 'playing' || name === 'seeked' || name === 'timeupdate') {
        sampleVideoLight(next);
      }
      emitState(name !== 'timeupdate');
    });
  }
  emitState(true);
  send('video-attached', currentState());
  scheduleQuality();
  followVideoLight(next, token);
  if (next.readyState >= 1) scheduleVideoReady();
}

function scanVideo() {
  const candidates = [...document.querySelectorAll('video')]
    .filter((candidate) => !candidate.closest('.bpx-player-credit, .bpx-player-ad'));
  const next = candidates.sort(
    (left, right) => right.videoWidth * right.videoHeight - left.videoWidth * left.videoHeight,
  )[0] || null;
  if (next !== video) attachVideo(next);
  if (video?.loop) video.loop = false;
  installVideoOnlyStyle();
  disableDanmaku();
}

function scheduleVideoScan() {
  clearTimeout(scanDebounceTimer);
  scanDebounceTimer = window.setTimeout(scanVideo, 250);
}

function boot() {
  installVideoOnlyStyle();
  scanVideo();
  observer?.disconnect();
  if (document.body) {
    observer = new MutationObserver(scheduleVideoScan);
    observer.observe(document.body, { childList: true, subtree: true });
  }
  clearTimeout(scanDebounceTimer);
  scanDebounceTimer = 0;
  clearInterval(scanTimer);
  scanTimer = window.setInterval(scanVideo, 1200);
  send('ready');
}

ipcRenderer.on(COMMAND_CHANNEL, (_event, command) => {
  if (!command || typeof command !== 'object') return;
  if (command.type === 'configure') {
    config = {
      platform: String(command.platform || 'bilibili').toLowerCase() === 'local'
        ? 'local' : 'bilibili',
      mediaUrl: String(command.mediaUrl || ''),
      autoplay: Boolean(command.autoplay),
      startSeconds: finiteTime(command.startSeconds) || 0,
      endSeconds: finiteTime(command.endSeconds),
      playbackId: Number.isFinite(Number(command.playbackId)) ? Number(command.playbackId) : 0,
      preferredQuality: Number.isFinite(Number(command.preferredQuality))
        ? Number(command.preferredQuality) : 80,
      requestQuality: command.requestQuality !== false,
      volume: Number.isFinite(Number(command.volume))
        ? Math.max(0, Math.min(1, Number(command.volume))) : playbackVolume,
      muted: command.muted === undefined
        ? playbackMuted : Boolean(command.muted),
      previewCapture: Boolean(command.previewCapture),
    };
    playbackVolume = config.volume;
    playbackMuted = config.muted || playbackVolume === 0;
    pausedByUser = !config.autoplay;
    if (!manualSeeked) startApplied = false;
    advanced = false;
    qualityRequested = false;
    qualityOptionsState = [];
    configureLocalVideo();
    if (video) {
      applyStart();
      applyPlaybackIntent();
      scheduleQuality();
    }
    if (config.previewCapture) startPreviewCapture();
    else stopPreviewCapture();
    emitState(true);
    return;
  }
  if (command.type === 'preview-capture-start') {
    config.previewCapture = true;
    startPreviewCapture();
    return;
  }
  if (command.type === 'preview-capture-stop') {
    config.previewCapture = false;
    stopPreviewCapture();
    return;
  }
  if (command.type === 'play') {
    pausedByUser = false;
    video?.play().catch(() => {});
    return;
  }
  if (command.type === 'pause') {
    pausedByUser = true;
    video?.pause();
    return;
  }
  if (command.type === 'mute') {
    playbackMuted = Boolean(command.muted);
    applyPlaybackLevel();
    emitState(true);
    return;
  }
  if (command.type === 'volume') {
    const volume = Math.max(0, Math.min(1, Number(command.volume) || 0));
    playbackVolume = volume;
    if (volume > 0) playbackMuted = false;
    applyPlaybackLevel();
    emitState(true);
    return;
  }
  if (command.type === 'listener') {
    if (Array.isArray(command.position) && command.position.length === 3) {
      listenerPose.position = command.position.map(Number);
    }
    if (Array.isArray(command.forward) && command.forward.length === 3) {
      listenerPose.forward = command.forward.map(Number);
    }
    if (Array.isArray(command.up) && command.up.length === 3) {
      listenerPose.up = command.up.map(Number);
    }
    updateSpatialListener();
    return;
  }
  if (command.type === 'seek') {
    const target = finiteTime(command.time);
    if (target === null || !video) return;
    manualSeeked = true;
    startApplied = true;
    advanced = false;
    try {
      video.currentTime = target;
    } catch {}
    emitState(true);
    return;
  }
  if (command.type === 'quality') {
    const qn = Number(command.qn);
    qualityRequested = requestQuality(qn);
    send('quality-command-result', {
      qn,
      started: qualityRequested,
      error: qualityRequested ? '' : '清晰度菜单尚未就绪或当前档位不可用',
    });
    return;
  }
  if (command.type === 'refresh-quality') void refreshQualityOptions();
});

installVideoOnlyStyle();

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
