import * as THREE from 'three/webgpu';
import { pass } from 'three/tsl';
import {
  SCREEN,
  ROOM,
  SEATS,
  ROW_NUMBERS,
  isTaken,
} from './layout.js';
import { filmAverage, houseDim } from './light.js';
import { buildRoom } from './room.js';
import { Seats } from './seats.js';
import { Film } from './film.js';
import { Rig } from './rig.js';
import { CinemaAudio } from './audio.js';
import { SeatPreview } from './preview.js';
import { SeatMap } from './map.js';
import { Audience } from './audience.js';
import { LearningPanel } from './learning.js';
import { CSS3DObject, CSS3DRenderer } from './lib/addons/CSS3DRenderer.js';
import {
  BilibiliPlayer,
  curtainHasMasks,
  curtainClipPath,
  hasReachedLightsOnTime,
  previewPlaylistQueue,
} from './player.js';

const $ = (selector) => document.querySelector(selector);
const dom = {
  theater: $('.theater'),
  label: $('.seat-label'),
  labelText: $('.seat-label__pill'),
  playerShell: $('.player-shell'),
  progress: $('.player-progress__seek'),
  progressCurrent: $('.player-progress__current'),
  progressDuration: $('.player-progress__duration'),
  play: $('.dock__play'),
  previous: $('.dock__previous'),
  next: $('.dock__next'),
  title: $('.dock__title'),
  stand: $('.dock__stand'),
  qualityControl: $('.quality-control'),
  quality: $('.dock__quality'),
  qualityMenu: $('.quality-menu'),
  sound: $('.dock__sound'),
  volumeControl: $('.volume-control'),
  volumePopover: $('.volume-popover'),
  volumeSlider: $('.volume-slider'),
  playlist: $('.dock__playlist'),
  playlistPopover: $('.playlist-popover'),
  playlistList: $('.playlist-list'),
  seatsButton: $('.dock__seats'),
  toast: $('.toast'),
  fade: $('.fade'),
  video: $('.film'),
  panel: $('.panel'),
  panelTitle: $('.panel__title'),
  panelMeta: $('.panel__meta'),
  panelClose: $('.panel__close'),
  map: $('.map'),
  previewWindow: $('.preview__window'),
  previewUpNextList: $('.preview__upnext-list'),
  previewCaption: $('.preview__caption'),
  loaderLevel: $('.loader__level'),
  loaderPercent: $('.loader__percent'),
  learningPanel: $('.learning-panel'),
  learningStatusHint: $('.dock__learning-status'),
  learningStatus: $('.learning-panel__label'),
  learningStatusText: $('.learning-panel__message'),
  learningWords: $('.learning-panel__words'),
};

// The preloader: the battery from the film's first shot, charging as the demo loads.
// Each step is a real stage of loading; the page starts it at 2%, like the film.
const charge = { value: 2 };
function progress(value, duration = 0.45) {
  return new Promise((resolve) => {
    gsap.to(charge, {
      value,
      duration,
      ease: 'power2.out',
      overwrite: true,
      onUpdate: () => {
        dom.loaderPercent.textContent = `${Math.round(charge.value)}%`;
        dom.loaderLevel.style.transform = `scaleX(${charge.value / 100})`;
      },
      onComplete: resolve,
    });
  });
}

// Where the seat map is a sheet over the view (css/base.css).
const sheetLayout = window.matchMedia('(max-width: 900px), (max-height: 720px)');
const seatName = (seat) => `${ROW_NUMBERS[seat.row]}排${seat.number}座`;

async function start() {
  const learningPanel = new LearningPanel({
    panel: dom.learningPanel,
    statusHint: dom.learningStatusHint,
    status: dom.learningStatus,
    statusText: dom.learningStatusText,
    list: dom.learningWords,
    getStatus: () => window.cinemaDesktop?.getLearningStatus?.(),
    onStatus: (callback) => window.cinemaDesktop?.onLearningStatus?.(callback),
    onCue: (callback) => window.cinemaDesktop?.onLearningCue?.(callback),
    onStatusApplied: (status) => window.cinemaPlayer?.applyLearningStatus?.(status),
  });
  window.cinemaLearning = learningPanel;
  void learningPanel.init();
  const updatePlayerShellMetrics = () => {
    document.documentElement.style.setProperty(
      '--player-shell-height',
      `${dom.playerShell.offsetHeight}px`,
    );
  };
  updatePlayerShellMetrics();
  new ResizeObserver(updatePlayerShellMetrics).observe(dom.playerShell);
  // three.js and the demo's code have loaded.
  progress(30);
  // The room is a broad light stage behind the video. Keep its GPU cost secondary and let
  // the CSS3D WebView retain the video's full native resolution.
  const renderer = new THREE.WebGPURenderer({ antialias: false });
  renderer.setPixelRatio(1);
  renderer.toneMapping = THREE.NeutralToneMapping;
  await renderer.init();
  dom.theater.append(renderer.domElement);
  progress(45);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.05, 120);

  const film = new Film(dom.video);
  await film.loadPoster('assets/charge-poster.jpg');
  progress(60);
  const { room, showFilm, screen, rearDownlights } = buildRoom({ poster: film.poster, video: film.texture });
  rearDownlights.visible = false;
  let rig = null;
  let map = null;
  let hovered = null;
  const seats = new Seats();
  const audience = new Audience({
    getExcludedSeatIndices: () => (rig?.seat ? [rig.seat.index] : []),
    getViewerSeat: () => rig?.seat || null,
    onSeatChange: ({ seat, occupied }) => {
      seats.setFolded(seat.index, !occupied, { duration: occupied ? 0.38 : 0.5 });
      map?.setTaken(seat.index, occupied);
      if (hovered === seat.index) setHovered(null);
    },
  });
  scene.add(room, seats.group, audience.group);

  const cssRenderer = new CSS3DRenderer();
  cssRenderer.domElement.className = 'css3d-layer';
  dom.theater.append(cssRenderer.domElement);
  const cssScene = new THREE.Scene();
  const playerSurface = document.createElement('div');
  playerSurface.className = 'cinema-screen-surface';
  // The platform picture leaves 7% of the front-wall width black on each side.
  const videoSurfaceWidth = ROOM.halfWidth * 2 * 0.86;
  const videoSurfaceHeight = videoSurfaceWidth * 9 / 16;
  const videoSurfaceBottom = 1;
  const videoSurfaceCenterY = videoSurfaceBottom + videoSurfaceHeight / 2;
  playerSurface.style.height = `${1200 * videoSurfaceHeight / videoSurfaceWidth}px`;
  playerSurface.style.display = 'none';
  let screenCurtainOpen = false;
  let screenCurtain = {
    top: 0,
    bottom: 0,
    topLeft: { width: 0, height: 0 },
    topRight: { width: 0, height: 0 },
    bottomLeft: { width: 0, height: 0 },
    bottomRight: { width: 0, height: 0 },
  };
  let configuredScreenCurtainSource = null;
  const syncScreenCurtain = () => {
    playerSurface.classList.toggle('has-curtain', screenCurtainOpen);
    playerSurface.dataset.curtain = screenCurtainOpen ? '1' : '0';
    playerSurface.dataset.curtainHeight = String(screenCurtain.top);
    playerSurface.dataset.curtainBottom = String(screenCurtain.bottom);
    playerSurface.style.setProperty('--cinema-curtain-path', curtainClipPath(screenCurtain));
  };
  const applyConfiguredScreenCurtains = (source) => {
    if (!source || source === configuredScreenCurtainSource) return;
    configuredScreenCurtainSource = source;
    screenCurtain = structuredClone(source.curtain);
    screenCurtainOpen = curtainHasMasks(screenCurtain);
    syncScreenCurtain();
  };
  syncScreenCurtain();
  window.cinemaDesktop?.onToggleCurtain?.(() => {
    const opening = !screenCurtainOpen;
    if (opening && !curtainHasMasks(screenCurtain)) {
      screenCurtain = { ...screenCurtain, top: 10 };
    }
    screenCurtainOpen = opening;
    syncScreenCurtain();
  });
  const playerMount = document.createElement('div');
  playerMount.className = 'cinema-screen-mount';
  playerMount.style.width = '100%';
  playerMount.style.height = '100%';
  playerSurface.append(playerMount);
  const playerLoading = document.createElement('div');
  playerLoading.className = 'cinema-screen-loading';
  playerLoading.setAttribute('aria-live', 'polite');
  playerLoading.hidden = true;
  const playerLoadingLabel = document.createElement('p');
  playerLoadingLabel.className = 'cinema-screen-loading__label';
  playerLoadingLabel.textContent = '下一场';
  const playerLoadingTitle = document.createElement('p');
  playerLoadingTitle.className = 'cinema-screen-loading__title';
  playerLoading.append(playerLoadingLabel, playerLoadingTitle);
  playerSurface.append(playerLoading);
  const hidePlayerLoading = () => {
    playerLoading.classList.remove('is-visible');
    playerLoading.hidden = true;
  };
  const showPlayerLoading = (source) => {
    playerLoadingTitle.textContent = source.title;
    playerLoading.hidden = false;
    playerLoading.classList.add('is-visible');
  };
  const playerObject = new CSS3DObject(playerSurface);
  playerObject.position.set(0, videoSurfaceCenterY, 0.02);
  playerObject.scale.setScalar(videoSurfaceWidth / 1200);
  cssScene.add(playerObject);

  let bilibiliPlayer = null;
  let externalState = null;
  let playerLoadingSource = null;
  let hasReadyExternalSource = false;
  let autoNextTimer = 0;
  const cancelAutoNext = () => {
    clearTimeout(autoNextTimer);
    autoNextTimer = 0;
  };
  const handleBilibiliEdge = () => {
    cancelAutoNext();
    if (!bilibiliPlayer || bilibiliPlayer.sources.length <= 1) return;
    const sourceIndex = bilibiliPlayer.sourceIndex;
    autoNextTimer = setTimeout(() => {
      autoNextTimer = 0;
      if (!bilibiliPlayer || bilibiliPlayer.sourceIndex !== sourceIndex) return;
      bilibiliPlayer.next();
    }, 650);
  };
  // The house lights start down, and come up once everything is ready.
  houseDim.value = 1;
  progress(72);

  rig = new Rig(camera, { fade: dom.fade });
  const audio = new CinemaAudio(dom.video);
  const preview = new SeatPreview(renderer, scene, dom.previewWindow, { screen });
  const previewFrameStats = {
    received: 0,
    applied: 0,
    rejected: 0,
    width: 0,
    height: 0,
    lastObservedAtMs: 0,
  };
  window.cinemaPreviewStats = previewFrameStats;

  // The preview overlay is only needed while a seat preview is visible. During normal
  // playback the scene is rendered directly, avoiding an extra full-screen pass.
  const pipeline = new THREE.RenderPipeline(renderer);
  const color = pass(scene, camera).getTextureNode('output');
  pipeline.outputNode = preview.composite(color);
  const renderDebug = {
    cssUpdates: 0,
    previewPipelineWarmed: false,
  };
  window.cinemaRenderDebug = renderDebug;

  function resize() {
    const width = window.innerWidth;
    const height = window.innerHeight;
    camera.aspect = width / height;
    // About 72° across in landscape; in portrait, keep a usable height of view.
    const vertical = 2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(36)) / camera.aspect);
    camera.fov = THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(vertical), 38, 78);
    camera.updateProjectionMatrix();
    renderer.setSize(width, height);
    cssRenderer.setSize(width, height);
    updatePlayerShellMetrics();
  }
  resize();
  window.addEventListener('resize', resize);

  // Compile the shaders before the first frame, so it doesn't stall.
  await renderer.compileAsync(scene, camera);
  // The preview composite uses a separate full-screen shader; warm it once behind the loader.
  pipeline.render();
  renderDebug.previewPipelineWarmed = true;
  await document.fonts.ready;
  progress(92);

  function updateSeatUI() {
    const seat = rig.seat;
    dom.stand.hidden = !seat;
    map.setCurrent(seat);
  }

  let toastTimer;
  function toast(text, duration = 2600) {
    dom.toast.textContent = text;
    dom.toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => dom.toast.classList.remove('is-visible'), duration);
  }

  const snapshotStatusRequest = window.cinemaDesktop?.getSnapshotStatus?.();
  const snapshotStatusReady = snapshotStatusRequest
    ? snapshotStatusRequest
      .then((status) => {
        window.cinemaSnapshotStatus = status || null;
        return status;
      })
      .catch(() => null)
    : Promise.resolve(null);

  async function announceSnapshotStatus() {
    const status = await snapshotStatusReady;
    if (!status) return;
    if (status.state === 'unavailable') {
      console.error('CinemaSeat snapshot unavailable', status);
      toast(`影院快照启动失败：${status.reason || '未知错误'}。AI 主播暂时看不到影院状态`, 8000);
      return;
    }
    if (!status.fallback) return;
    const cause = status.existingSourceId === 'cinema-seat'
      ? '另一个 CinemaSeat 实例已占用'
      : `端口 ${status.preferredPort} 被占用`;
    if (status.discoveryError) {
      console.warn('CinemaSeat snapshot discovery failed', status);
      toast(`${cause}，快照已切到 ${status.port}，但 AI 无法自动发现；请检查发现文件配置`, 8000);
      return;
    }
    console.warn('CinemaSeat snapshot used a fallback port', status);
    toast(`${cause}，影院快照已自动切换到 ${status.port}`, 6500);
  }

  // ---- Moving: fly to a seat, or back up ----

  const leave = (seat, instant) => seats.setFolded(seat.index, true, instant ? { duration: 0 } : { delay: 0.15 });
  const arrive = (seat, instant) => seats.setFolded(seat.index, false, instant ? { duration: 0 } : { duration: 0.4 });

  function go(seat, quick = false, { standing = false } = {}) {
    if (rig.busy || (seat && isTaken(seat)) || seat === rig.seat) return;
    rearDownlights.visible = Boolean(seat);
    setHovered(null);
    rig.flyTo(seat, { onLeave: leave, onArrive: arrive, quick, standing });
    // The dock catches up when the flight ends.
    const wait = () => (rig.busy ? requestAnimationFrame(wait) : updateSeatUI());
    requestAnimationFrame(wait);
    if (sheetLayout.matches) dom.panel.classList.remove('is-open');
  }

  // ---- Pointing at seats in the room ----

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const hoverAt = { x: 0, y: 0 };

  function setHovered(index) {
    if (index !== null && rig.seat && SEATS[index] === rig.seat) index = null;
    if (index === hovered) return;
    hovered = index;
    const seat = index === null ? null : SEATS[index];
    const free = !!seat && !isTaken(seat);
    seats.setHovered(free ? index : null);
    map.setHovered(index);
    dom.theater.classList.toggle('is-over-seat', free);
    dom.label.classList.toggle('is-visible', !!seat);
    if (seat) {
      dom.labelText.textContent = free ? seatName(seat) : `${seatName(seat)} · 已入座`;
      dom.label.classList.toggle('is-taken', !free);
    }
  }

  function pickAt(x, y) {
    ndc.set((x / window.innerWidth) * 2 - 1, -(y / window.innerHeight) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    return seats.pick(raycaster);
  }

  // ---- The map ----

  map = new SeatMap(dom.map, {
    onPreview: (seat) => {
      if (seat) {
        preview.show(seat);
        dom.previewCaption.textContent = `${seatName(seat)}${isTaken(seat) ? ' · 已入座' : ''}`;
        bilibiliPlayer?.startPreviewCapture();
      } else {
        bilibiliPlayer?.stopPreviewCapture();
        preview.hide();
      }
      dom.panel.classList.toggle('is-previewing', !!seat);
    },
    onPick: (seat) => go(seat),
  });

  const onAudienceEvent = (event) => {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'sync') {
      audience.sync(event.viewers);
      return;
    }
    if (event.type === 'enter') {
      audience.enter(event.viewer);
      return;
    }
    if (event.type === 'leave') {
      audience.leave(event.viewer);
      return;
    }
    if (event.type === 'danmaku' && event.message) {
      if (event.message.platform === 'mock') {
        audience.showEphemeral(event.message, event.message.content);
      } else {
        audience.speak(event.message, event.message.content);
      }
      return;
    }
    if (event.type === 'clear' && event.platform) audience.clear(event.platform);
    if (event.type === 'clearAll') audience.clearAll();
  };
  const unsubscribeAudience = window.cinemaDesktop?.onAudienceEvent?.(onAudienceEvent);
  window.addEventListener('pagehide', () => unsubscribeAudience?.(), { once: true });
  const syncAudience = async () => {
    try {
      const audienceState = await window.cinemaDesktop?.syncAudience?.();
      if (Array.isArray(audienceState?.viewers)) audience.sync(audienceState.viewers);
    } catch {}
  };
  void syncAudience();
  window.cinemaAudienceDebug = {
    snapshot: () => audience.snapshot(),
    labels: () => audience.labels(),
    npcState: () => audience.npcState(),
    toggleNpcs: () => audience.toggleNpcs(),
    labelState: () => audience.labelState(),
    bubbleState: () => audience.bubbleState(),
    bubbles: () => audience.bubbles(),
    speak: (viewer, content) => audience.speak(viewer, content),
    showEphemeral: (viewer, content) => audience.showEphemeral(viewer, content),
    enter: (viewer) => audience.enter(viewer),
    leave: (viewer) => audience.leave(viewer),
  };
  window.cinemaCameraDebug = {
    direction: () => camera.getWorldDirection(new THREE.Vector3()).toArray(),
    position: () => camera.position.toArray(),
    fov: () => camera.fov,
  };

  // ---- Pointer: drag to look, click or tap a seat ----

  const press = { id: null, x: 0, y: 0, lastX: 0, lastY: 0, time: 0, dragging: false };
  const canvas = renderer.domElement;
  canvas.addEventListener('pointerdown', (event) => {
    press.id = event.pointerId;
    press.x = press.lastX = event.clientX;
    press.y = press.lastY = event.clientY;
    press.time = performance.now();
    press.dragging = false;
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'mouse') {
      rig.setPointer((event.clientX / window.innerWidth) * 2 - 1, -(event.clientY / window.innerHeight) * 2 + 1);
      hoverAt.x = event.clientX;
      hoverAt.y = event.clientY;
    }
    if (press.id !== event.pointerId) return;
    if (!press.dragging && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6) {
      press.dragging = true;
      rig.startDrag();
      dom.theater.classList.add('is-dragging');
      setHovered(null);
    }
    if (press.dragging) {
      const now = performance.now();
      rig.dragBy(event.clientX - press.lastX, event.clientY - press.lastY, (now - press.time) / 1000);
      press.time = now;
    }
    press.lastX = event.clientX;
    press.lastY = event.clientY;
  });
  const release = (event) => {
    if (press.id !== event.pointerId) return;
    if (press.dragging) {
      rig.endDrag();
      dom.theater.classList.remove('is-dragging');
    } else if (event.type === 'pointerup') {
      // The seat lit up under the mouse, or (touch) the one under the finger.
      const index = hovered ?? pickAt(event.clientX, event.clientY);
      if (index !== null) go(SEATS[index]);
    }
    press.id = null;
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('pointerleave', () => {
    rig.pointer.active = false;
    setHovered(null);
  });

  // ---- Keyboard ----

  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    const hidden = dom.playerShell.classList.toggle('is-hidden');
    dom.playerShell.setAttribute('aria-hidden', String(hidden));
    document.body.classList.toggle('player-shell-hidden', hidden);
    dom.qualityMenu.hidden = true;
    dom.quality.setAttribute('aria-expanded', 'false');
    dom.volumePopover.hidden = true;
    dom.sound.setAttribute('aria-expanded', 'false');
    dom.playlistPopover.hidden = true;
    dom.playlist.setAttribute('aria-expanded', 'false');
  });

  const suppressSpaceButtonActivation = (event) => {
    if ((event.code !== 'Space' && event.key !== ' ') || !event.target.closest?.('button')) return;
    event.preventDefault();
    event.stopPropagation();
  };
  dom.playerShell.addEventListener('keydown', suppressSpaceButtonActivation);
  dom.playerShell.addEventListener('keyup', suppressSpaceButtonActivation);
  dom.playerShell.addEventListener('keypress', suppressSpaceButtonActivation);

  // ---- The dock ----

  dom.stand.addEventListener('click', () => go(null, false, { standing: true }));

  let pendingLightFrame = null;
  let decodingLightFrame = false;
  let nativeScreenLightSignaled = false;
  let screenLightingFallbackRequested = false;
  const screenLightingStats = {
    enabled: Boolean(window.cinemaDesktop?.isElectron),
    frameCount: 0,
    appliedFrameCount: 0,
    lastObservedAtMs: 0,
    average: [0, 0, 0],
    mode: 'none',
  };
  window.cinemaScreenLightingStats = screenLightingStats;

  const markScreenLightApplied = () => {
    screenLightingStats.appliedFrameCount += 1;
    screenLightingStats.enabled = true;
    screenLightingStats.average = [
      filmAverage.value.x,
      filmAverage.value.y,
      filmAverage.value.z,
    ];
  };

  async function consumeScreenLightFrames() {
    if (decodingLightFrame) return;
    decodingLightFrame = true;
    while (pendingLightFrame && bilibiliPlayer) {
      const imageUrl = pendingLightFrame;
      pendingLightFrame = null;
      try {
        const image = new Image();
        image.src = imageUrl;
        await image.decode();
        if (bilibiliPlayer) {
          film.sample(image);
          markScreenLightApplied();
        }
      } catch {}
    }
    decodingLightFrame = false;
  }

  const requestScreenLightingFallback = () => {
    if (screenLightingFallbackRequested) return;
    screenLightingFallbackRequested = true;
    screenLightingStats.mode = 'capture-fallback';
    window.cinemaDesktop?.requestScreenLightingFallback?.();
  };

  const applyGuestScreenLight = (payload) => {
    if (!payload || payload.enabled === false) {
      if (payload?.error) {
        nativeScreenLightSignaled = false;
        requestScreenLightingFallback();
      }
      return;
    }
    if (!Array.isArray(payload.cells)) return;
    screenLightingStats.frameCount += 1;
    screenLightingStats.lastObservedAtMs = Number(payload.observedAtMs) || Date.now();
    screenLightingStats.mode = 'guest-video';
    if (!film.applyExternalCells(payload.cells)) return;
    markScreenLightApplied();
    screenLightingFallbackRequested = false;
    if (!nativeScreenLightSignaled) {
      nativeScreenLightSignaled = true;
      window.cinemaDesktop?.signalNativeScreenLighting?.();
    }
  };

  window.cinemaDesktop?.onScreenLightFrame?.((payload) => {
    if (!payload || payload.enabled === false) {
      pendingLightFrame = null;
      if (bilibiliPlayer) film.clearExternalLight();
      return;
    }
    if (Array.isArray(payload.cells)) {
      applyGuestScreenLight(payload);
      return;
    }
    screenLightingStats.frameCount += 1;
    screenLightingStats.lastObservedAtMs = Number(payload.observedAtMs) || Date.now();
    screenLightingStats.mode = 'capture-fallback';
    pendingLightFrame = payload.image;
    void consumeScreenLightFrames();
  });

  const formatTime = (value) => {
    const seconds = Math.max(0, Math.floor(Number(value) || 0));
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const rest = seconds % 60;
    return hours > 0
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
      : `${minutes}:${String(rest).padStart(2, '0')}`;
  };

  const playbackTimeline = () => {
    if (bilibiliPlayer) {
      const source = bilibiliPlayer.currentSource;
      const start = Math.max(0, Number(source?.startSeconds) || 0);
      const configuredEnd = Number(source?.endSeconds);
      const end = Number.isFinite(configuredEnd) && configuredEnd > start
        ? configuredEnd
        : Math.max(start, Number(externalState?.duration) || start);
      return {
        start,
        end,
        current: Math.max(start, Number(externalState?.currentTime) || start),
        duration: Math.max(0, end - start),
      };
    }
    const duration = Number.isFinite(dom.video.duration) ? dom.video.duration : 0;
    return {
      start: 0,
      end: duration,
      current: Number(dom.video.currentTime) || 0,
      duration,
    };
  };

  const publishAudienceSnapshot = () => {
    const timeline = playbackTimeline();
    const hasPlayback = Boolean(
      bilibiliPlayer?.state?.attached || (!bilibiliPlayer && film.playing),
    );
    const title = String(
      bilibiliPlayer?.currentSource?.title || dom.title.textContent || '',
    ).trim();
    const keywords = bilibiliPlayer?.currentSource?.keywords || [];
    const source = bilibiliPlayer?.currentSource || null;
    const playback = hasPlayback && title
      ? {
        title,
        keywords,
        englishLearning: source?.englishLearning === true,
        playbackId: bilibiliPlayer ? bilibiliPlayer.sourceIndex + 1 : 1,
        platform: source?.platform || 'local',
        bvid: source?.bvid || '',
        bangumiId: source?.bangumiId || '',
        playKey: source?.playKey || '',
        localPath: source?.localPath || '',
        progressSeconds: Math.max(0, Math.round(timeline.current - timeline.start)),
        durationSeconds: timeline.duration > 0 ? Math.round(timeline.duration) : null,
        playing: bilibiliPlayer
          ? Boolean(externalState?.attached && !externalState.paused && !externalState.ended)
          : Boolean(film.playing),
      }
      : null;
    window.cinemaDesktop?.publishSnapshot?.({
      playback,
      audience: audience.snapshot(),
    });
  };

  let scrubbingProgress = false;
  const progressView = { value: '', max: '', current: '', duration: '' };
  const renderProgress = () => {
    const timeline = playbackTimeline();
    const relative = Math.max(0, Math.min(timeline.duration, timeline.current - timeline.start));
    const value = String(relative);
    const max = String(Math.max(timeline.duration, 0.001));
    const current = formatTime(relative);
    const duration = formatTime(timeline.duration);
    if (!scrubbingProgress && value !== progressView.value) {
      dom.progress.value = value;
      progressView.value = value;
      dom.progress.style.setProperty(
        '--player-progress',
        `${timeline.duration ? relative / timeline.duration * 100 : 0}%`,
      );
    }
    if (max !== progressView.max) {
      dom.progress.max = max;
      progressView.max = max;
    }
    if (current !== progressView.current) {
      dom.progressCurrent.textContent = current;
      progressView.current = current;
    }
    if (duration !== progressView.duration) {
      dom.progressDuration.textContent = duration;
      progressView.duration = duration;
    }
  };

  dom.progress.addEventListener('pointerdown', () => {
    scrubbingProgress = true;
  });
  dom.progress.addEventListener('input', () => {
    const timeline = playbackTimeline();
    const relative = Math.max(0, Math.min(timeline.duration, Number(dom.progress.value) || 0));
    dom.progress.style.setProperty(
      '--player-progress',
      `${timeline.duration ? relative / timeline.duration * 100 : 0}%`,
    );
    dom.progressCurrent.textContent = formatTime(relative);
  });
  dom.progress.addEventListener('change', () => {
    const timeline = playbackTimeline();
    const target = timeline.start + Math.max(0, Number(dom.progress.value) || 0);
    scrubbingProgress = false;
    if (bilibiliPlayer) bilibiliPlayer.seek(target);
    else if (Number.isFinite(dom.video.duration)) dom.video.currentTime = target;
    renderProgress();
  });

  const qualityLabels = new Map([
    [80, '1080P'],
    [64, '720P'],
    [32, '480P'],
    [16, '360P'],
  ]);
  let bilibiliLoggedIn = false;
  let lastQualityError = '';
  const refreshBilibiliLoginStatus = async () => {
    try {
      bilibiliLoggedIn = Boolean(await window.cinemaDesktop?.getBilibiliLoginStatus?.());
    } catch {
      bilibiliLoggedIn = false;
    }
    bilibiliPlayer?.setLoginState?.(bilibiliLoggedIn);
    syncQualityButton();
    return bilibiliLoggedIn;
  };
  const syncQualityButton = () => {
    const localSource = bilibiliPlayer?.currentSource?.platform === 'local';
    const fixedQuality = localSource ? 80 : null;
    const qn = localSource
      ? fixedQuality
      : Number(externalState?.decodedQuality || externalState?.quality);
    const requested = Number(externalState?.qualityRequested);
    const pending = externalState?.qualityStatus === 'pending';
    const label = qualityLabels.get(qn) || '--';
    dom.quality.textContent = pending
      ? `${qualityLabels.get(requested) || '切换'}…`
      : label;
    dom.quality.classList.toggle('is-pending', pending);
    const optionByQuality = new Map(
      (externalState?.qualityOptions || []).map((option) => [Number(option.quality), option]),
    );
    dom.qualityMenu.querySelectorAll('[data-quality]').forEach((button) => {
      const itemQuality = Number(button.dataset.quality);
      const option = optionByQuality.get(itemQuality);
      button.hidden = localSource && itemQuality !== fixedQuality;
      button.classList.toggle('is-active', itemQuality === qn);
      const needsLogin = !localSource && !bilibiliLoggedIn
        && (Boolean(option?.loginRequired) || itemQuality >= 64);
      const needsMember = !localSource && Boolean(option?.memberRequired);
      button.classList.toggle('needs-login', needsLogin || needsMember);
      const badge = button.querySelector('.quality-login');
      if (badge) {
        badge.textContent = needsMember ? '大会员' : '登录';
        badge.hidden = !needsLogin && !needsMember;
      }
    });
    const error = String(externalState?.qualityError || '');
    if (externalState?.qualityStatus === 'failed' && error && error !== lastQualityError) {
      lastQualityError = error;
      toast(error);
    } else if (externalState?.qualityStatus === 'confirmed') {
      lastQualityError = '';
    }
  };
  const closeQualityMenu = () => {
    dom.qualityMenu.hidden = true;
    dom.quality.setAttribute('aria-expanded', 'false');
  };
  dom.quality.addEventListener('click', () => {
    const open = dom.qualityMenu.hidden;
    if (open) {
      if (bilibiliPlayer?.currentSource?.platform !== 'local') {
        void refreshBilibiliLoginStatus();
      }
      bilibiliPlayer?.refreshQualityOptions();
      closePlaylist();
      dom.volumePopover.hidden = true;
      dom.sound.setAttribute('aria-expanded', 'false');
    }
    dom.qualityMenu.hidden = !open;
    dom.quality.setAttribute('aria-expanded', String(open));
  });
  dom.qualityMenu.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-quality]');
    if (!button) return;
    const qn = Number(button.dataset.quality);
    const localSource = bilibiliPlayer?.currentSource?.platform === 'local';
    if (localSource) {
      closeQualityMenu();
      return;
    }
    await refreshBilibiliLoginStatus();
    const option = (externalState?.qualityOptions || [])
      .find((candidate) => Number(candidate.quality) === qn);
    const needsLogin = !bilibiliLoggedIn
      && (Boolean(option?.loginRequired) || qn >= 64);
    if (needsLogin) {
      closeQualityMenu();
      toast('正在打开 B站登录...');
      const loginRequest = window.cinemaDesktop?.openBilibiliLogin?.();
      const loggedIn = loginRequest ? await loginRequest.catch(() => false) : false;
      bilibiliLoggedIn = Boolean(loggedIn);
      syncQualityButton();
      if (!bilibiliLoggedIn) {
        toast('未完成 B站登录，清晰度未更改');
        return;
      }
      toast(`登录成功，正在重新加载并切换至 ${qualityLabels.get(qn) || '所选清晰度'}`);
      bilibiliPlayer?.setLoginState?.(true);
      if (bilibiliPlayer?.reloadAtQuality(qn)) return;
    }
    closeQualityMenu();
    await bilibiliPlayer?.setQuality(qn);
  });

  let playlistSignature = '';
  let previewQueueSignature = '';
  let playlistGroupSequence = 0;
  let lastPlaylistCurrent = null;
  const expandedPlaylistGroups = new Set();
  const closePlaylist = () => {
    dom.playlistPopover.hidden = true;
    dom.playlist.setAttribute('aria-expanded', 'false');
  };

  const setPlaylistGroupExpanded = (group, expanded) => {
    if (!group) return;
    const id = group.dataset.collection;
    const button = group.querySelector('.playlist-group__button');
    const children = group.querySelector('.playlist-group__children');
    group.classList.toggle('is-expanded', expanded);
    button?.setAttribute('aria-expanded', String(expanded));
    if (children) children.hidden = !expanded;
    if (expanded) expandedPlaylistGroups.add(id);
    else expandedPlaylistGroups.delete(id);
  };

  const createPlaylistButton = (source, index, child = false) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = child ? 'playlist-item is-child' : 'playlist-item';
    item.dataset.index = String(index);
    item.setAttribute('role', 'menuitem');
    item.textContent = source.itemTitle || source.title;
    return item;
  };

  const buildPlaylistGroups = (sources) => {
    const groups = [];
    const collections = new Map();
    sources.forEach((source, index) => {
      if (!source.collectionId) {
        groups.push({ collection: false, source, index });
        return;
      }
      let group = collections.get(source.collectionId);
      if (!group) {
        group = {
          collection: true,
          id: source.collectionId,
          title: source.collectionTitle,
          entries: [],
        };
        collections.set(source.collectionId, group);
        groups.push(group);
      }
      group.entries.push({ source, index });
    });
    return groups;
  };

  const syncPreviewQueue = () => {
    const sources = bilibiliPlayer?.sources || [];
    const current = Number(bilibiliPlayer?.sourceIndex) || 0;
    const upcoming = previewPlaylistQueue(sources, current);
    const signature = `${current}\u0000${upcoming
      .map((source) => `${source.id}\u0000${source.itemTitle}\u0000${source.title}`)
      .join('\u0001')}`;
    if (signature === previewQueueSignature) return;
    previewQueueSignature = signature;
    dom.previewUpNextList.replaceChildren(...upcoming.map((source) => {
      const item = document.createElement('li');
      item.textContent = source.title;
      return item;
    }));
  };

  function syncPlaylist() {
    const sources = bilibiliPlayer?.sources || [];
    const current = Number(bilibiliPlayer?.sourceIndex) || 0;
    const signature = sources.map((source) => (
      `${source.id}\u0000${source.title}\u0000${source.collectionId}\u0000${source.collectionTitle}`
    )).join('\u0001');
    if (signature !== playlistSignature) {
      playlistSignature = signature;
      const groups = buildPlaylistGroups(sources);
      const collectionIds = new Set(
        groups.filter((group) => group.collection).map((group) => group.id),
      );
      for (const id of expandedPlaylistGroups) {
        if (!collectionIds.has(id)) expandedPlaylistGroups.delete(id);
      }
      const nodes = groups.map((group) => {
        if (!group.collection) return createPlaylistButton(group.source, group.index);
        const wrapper = document.createElement('div');
        wrapper.className = 'playlist-group';
        wrapper.dataset.collection = group.id;
        const panelId = `cinema-playlist-group-${++playlistGroupSequence}`;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'playlist-group__button';
        button.dataset.collectionToggle = group.id;
        button.setAttribute('role', 'menuitem');
        button.setAttribute('aria-controls', panelId);
        const title = document.createElement('span');
        title.className = 'playlist-group__title';
        title.textContent = group.title;
        const count = document.createElement('span');
        count.className = 'playlist-group__count';
        count.textContent = String(group.entries.length);
        const chevron = document.createElement('span');
        chevron.className = 'playlist-group__chevron';
        chevron.setAttribute('aria-hidden', 'true');
        button.append(title, count, chevron);
        const children = document.createElement('div');
        children.id = panelId;
        children.className = 'playlist-group__children';
        children.setAttribute('role', 'group');
        children.replaceChildren(...group.entries.map((entry) => (
          createPlaylistButton(entry.source, entry.index, true)
        )));
        wrapper.append(button, children);
        setPlaylistGroupExpanded(wrapper, expandedPlaylistGroups.has(group.id));
        return wrapper;
      });
      dom.playlistList.replaceChildren(...nodes);
      lastPlaylistCurrent = null;
    }
    dom.playlistList.querySelectorAll('[data-index]').forEach((item) => {
      const active = Number(item.dataset.index) === current;
      item.classList.toggle('is-current', active);
      if (active) item.setAttribute('aria-current', 'true');
      else item.removeAttribute('aria-current');
    });
    dom.playlistList.querySelectorAll('.playlist-group__button').forEach((button) => {
      const group = button.closest('.playlist-group');
      const active = Boolean(group?.querySelector('.playlist-item.is-current'));
      button.classList.toggle('is-current', active);
      if (active && current !== lastPlaylistCurrent) setPlaylistGroupExpanded(group, true);
    });
    lastPlaylistCurrent = current;
    const hasChoice = sources.length > 1;
    dom.previous.disabled = !hasChoice;
    dom.next.disabled = !hasChoice;
    dom.playlist.disabled = sources.length === 0;
    syncPreviewQueue();
  }

  dom.previous.addEventListener('click', () => {
    cancelAutoNext();
    bilibiliPlayer?.previous();
    closePlaylist();
  });
  dom.next.addEventListener('click', () => {
    cancelAutoNext();
    bilibiliPlayer?.next();
    closePlaylist();
  });
  dom.playlist.addEventListener('click', () => {
    const open = dom.playlistPopover.hidden;
    if (open) {
      closeQualityMenu();
      dom.volumePopover.hidden = true;
      dom.sound.setAttribute('aria-expanded', 'false');
    }
    dom.playlistPopover.hidden = !open;
    dom.playlist.setAttribute('aria-expanded', String(open));
  });
  dom.playlistList.addEventListener('click', (event) => {
    const toggle = event.target.closest('[data-collection-toggle]');
    if (toggle) {
      const group = toggle.closest('.playlist-group');
      setPlaylistGroupExpanded(group, toggle.getAttribute('aria-expanded') !== 'true');
      return;
    }
    const item = event.target.closest('[data-index]');
    if (!item) return;
    cancelAutoNext();
    bilibiliPlayer?.select(Number(item.dataset.index));
    closePlaylist();
  });

  let adjustingVolume = false;
  let volumeClickOpened = false;
  let manualVolumeZero = false;
  let lastAudibleVolume = 1;
  const MANUAL_ZERO_RESTORE_VOLUME = 0.65;
  const syncSoundButton = (muted, volume = 1) => {
    const numericVolume = Math.max(0, Math.min(1, Number(volume) || 0));
    const silent = Boolean(muted) || numericVolume <= 0;
    if (numericVolume > 0) lastAudibleVolume = numericVolume;
    if (!adjustingVolume) {
      dom.volumeSlider.value = String(silent ? 0 : Math.round(numericVolume * 100));
    }
    dom.sound.setAttribute('aria-pressed', String(silent));
    dom.sound.setAttribute('aria-label', silent ? '音量（静音，点击恢复）' : '音量');
  };

  let volumeHideTimer = 0;
  let volumeDismissTimer = 0;
  const hideVolumeNow = () => {
    clearTimeout(volumeHideTimer);
    clearTimeout(volumeDismissTimer);
    volumeClickOpened = false;
    dom.volumePopover.hidden = true;
    dom.sound.setAttribute('aria-expanded', 'false');
  };
  const showVolume = (autoHideMs = 0) => {
    clearTimeout(volumeHideTimer);
    clearTimeout(volumeDismissTimer);
    closeQualityMenu();
    closePlaylist();
    dom.volumePopover.hidden = false;
    dom.sound.setAttribute('aria-expanded', 'true');
    if (Number(autoHideMs) > 0) {
      volumeDismissTimer = setTimeout(hideVolumeNow, Number(autoHideMs));
    }
  };
  const hideVolume = () => {
    clearTimeout(volumeHideTimer);
    clearTimeout(volumeDismissTimer);
    volumeHideTimer = setTimeout(hideVolumeNow, 120);
  };
  dom.sound.addEventListener('click', () => {
    if (!volumeClickOpened) {
      volumeClickOpened = true;
      showVolume();
      return;
    }
    const state = bilibiliPlayer?.state;
    const currentVolume = Math.max(0, Math.min(1, Number(state?.volume ?? dom.video.volume) || 0));
    const silent = Boolean(state?.muted ?? dom.video.muted) || currentVolume <= 0;
    if (silent) {
      const restoredVolume = manualVolumeZero || currentVolume <= 0
        ? MANUAL_ZERO_RESTORE_VOLUME
        : lastAudibleVolume > 0 ? lastAudibleVolume : 1;
      if (bilibiliPlayer) {
        if (Number(state?.volume) <= 0) bilibiliPlayer.setVolume(restoredVolume);
        else bilibiliPlayer.setMuted(false);
      } else {
        dom.video.volume = restoredVolume;
        dom.video.muted = false;
        audio.setMuted(false);
      }
      syncSoundButton(false, restoredVolume);
      manualVolumeZero = false;
    } else {
      if (bilibiliPlayer) bilibiliPlayer.setMuted(true);
      else {
        dom.video.muted = true;
        audio.setMuted(true);
      }
      syncSoundButton(true, currentVolume);
    }
    showVolume();
  });
  dom.volumeControl.addEventListener('pointerenter', () => {
    clearTimeout(volumeHideTimer);
    clearTimeout(volumeDismissTimer);
  });
  dom.volumeControl.addEventListener('pointerleave', hideVolume);
  dom.volumeControl.addEventListener('focusin', showVolume);
  dom.volumeControl.addEventListener('focusout', (event) => {
    if (!dom.volumeControl.contains(event.relatedTarget)) hideVolume();
  });
  dom.volumeSlider.addEventListener('pointerdown', () => {
    adjustingVolume = true;
  });
  window.addEventListener('pointerup', () => {
    adjustingVolume = false;
  });
  dom.volumeSlider.addEventListener('input', () => {
    const volume = Math.max(0, Math.min(1, Number(dom.volumeSlider.value) / 100));
    manualVolumeZero = volume <= 0;
    if (volume > 0) lastAudibleVolume = volume;
    syncSoundButton(volume <= 0, volume);
    if (bilibiliPlayer) bilibiliPlayer.setVolume(volume);
    else {
      dom.video.volume = volume;
      dom.video.muted = volume <= 0;
      audio.setMuted(volume <= 0);
    }
  });

  window.cinemaDesktop?.onPlayerKey?.((key) => {
    if (key === 'ToggleNpcs') {
      const enabled = audience.toggleNpcs();
      toast(enabled ? 'NPC 测试观众已开启' : 'NPC 测试观众已关闭');
      return;
    }
    if (key === 'Space') {
      void togglePlay();
      return;
    }
    if (key === 'CurtainUp' || key === 'CurtainDown') {
      if (!screenCurtainOpen || screenCurtain.top <= 0) return;
      screenCurtain = {
        ...screenCurtain,
        top: Math.max(
          1,
          Math.min(100, screenCurtain.top + (key === 'CurtainUp' ? -1 : 1)),
        ),
      };
      syncScreenCurtain();
      return;
    }
    if (!bilibiliPlayer) return;
    if (key === 'ArrowLeft') {
      bilibiliPlayer.seekRelative(-5);
      return;
    }
    if (key === 'ArrowRight') {
      bilibiliPlayer.seekRelative(5);
      return;
    }
    if (key !== 'ArrowUp' && key !== 'ArrowDown') return;
    const current = Math.max(0, Math.min(1, Number(bilibiliPlayer.state.volume) || 0));
    const volume = Math.max(0, Math.min(1, current + (key === 'ArrowUp' ? 0.1 : -0.1)));
    bilibiliPlayer.setVolume(volume);
    syncSoundButton(volume <= 0, volume);
    showVolume(900);
  });

  document.addEventListener('pointerdown', (event) => {
    if (!dom.qualityControl.contains(event.target)) closeQualityMenu();
    if (!dom.playlist.closest('.playlist-control').contains(event.target)) closePlaylist();
    if (!dom.volumeControl.contains(event.target)) {
      hideVolumeNow();
    }
  });

  dom.seatsButton.addEventListener('click', () => dom.panel.classList.toggle('is-open'));
  dom.panelClose.addEventListener('click', () => dom.panel.classList.remove('is-open'));

  syncSoundButton(false, 1);
  syncPlaylist();

  // ---- The film and the house lights ----

  let lights = null;
  let houseLightsReady = false;
  let houseTarget = null;
  const houseLightStats = {
    ready: false,
    target: null,
    value: houseDim.value,
  };
  window.cinemaHouseLightStats = houseLightStats;
  const dimLights = (down) => {
    const target = down ? 1 : 0;
    houseLightStats.target = target;
    if (houseTarget === target && lights) return;
    houseTarget = target;
    if (!houseLightsReady) return;
    lights?.kill();
    lights = gsap.to(houseDim, {
      value: target,
      duration: down ? 3.2 : 2.4,
      ease: 'power1.inOut',
    });
  };

  const setPlaying = (playing) => {
    dom.play.classList.toggle('is-playing', playing);
    dom.play.setAttribute('aria-label', playing ? 'Pause the film' : 'Play the film');
  };

  function applyExternalPlayerState(state, source) {
    externalState = state;
    const ready = Boolean(bilibiliPlayer?.frameReady && state?.attached && !state?.error);
    if (ready) {
      hasReadyExternalSource = true;
      hidePlayerLoading();
    } else if (source && source !== playerLoadingSource && hasReadyExternalSource) {
      showPlayerLoading(source);
    }
    playerLoadingSource = source;
    if (source) {
      dom.title.textContent = source.title;
      dom.panelTitle.textContent = source.title;
      dom.panelMeta.textContent = 'Screen 1';
      applyConfiguredScreenCurtains(source);
    }
    syncSoundButton(Boolean(state?.muted), Number(state?.volume ?? 1));
    syncQualityButton();
    syncPlaylist();
    renderProgress();
    const playing = Boolean(state?.attached && !state.paused && !state.ended);
    setPlaying(playing);
    if (playing && !hasReachedLightsOnTime(source, state?.currentTime)) {
      dimLights(true);
    } else {
      dimLights(false);
    }
  }

  async function initializeBilibiliPlayer() {
    if (!window.cinemaDesktop?.isElectron) return;
    const player = new BilibiliPlayer({
      mount: playerMount,
      configUrl: './videos.json',
      onStateChange: applyExternalPlayerState,
      onEdge: handleBilibiliEdge,
      onScreenLight: applyGuestScreenLight,
      onPreviewFrame: (payload) => {
        previewFrameStats.received += 1;
        previewFrameStats.width = Number(payload?.width) || 0;
        previewFrameStats.height = Number(payload?.height) || 0;
        previewFrameStats.lastObservedAtMs = Number(payload?.observedAtMs) || Date.now();
        if (preview.setVideoFrame(payload)) previewFrameStats.applied += 1;
        else previewFrameStats.rejected += 1;
      },
      onVideoReady: () => hidePlayerLoading(),
      onPlaybackFailure: ({ source }) => {
        const title = String(source?.title || '当前视频');
        toast(`${title}无法播放，正在自动切换下一场`, 3500);
      },
    });
    bilibiliPlayer = player;
    try {
      await player.init();
      playerSurface.style.display = '';
      screen.visible = false;
      window.cinemaPlayer = player;
      applyExternalPlayerState(player.state, player.currentSource);
      void consumeScreenLightFrames();
      void refreshBilibiliLoginStatus();
      window.cinemaDesktop?.onVideosConfigChanged?.((payload) => {
        if (!bilibiliPlayer) return;
        if (!payload?.ok) {
          toast(`videos.json 更新失败：${payload?.error || '配置无效'}`);
          return;
        }
        try {
          cancelAutoNext();
          const result = bilibiliPlayer.applyVideoConfig(payload.config);
          syncPlaylist();
          toast(result.keptCurrent ? '播放列表已热更新' : '播放列表已更新，已切换到当前默认视频');
        } catch (error) {
          toast(`videos.json 更新失败：${error?.message || error}`);
        }
      });
    } catch (error) {
      bilibiliPlayer = null;
      externalState = null;
      playerSurface.style.display = 'none';
      screen.visible = true;
      console.error('Bilibili player initialization failed', error);
    }
  }

  async function togglePlay() {
    if (bilibiliPlayer) {
      bilibiliPlayer.toggle();
      return;
    }
    if (film.playing) {
      film.pause();
      setPlaying(false);
      return;
    }
    // Playing again right after a stop: rewind now rather than at the end of the fade.
    if (stopped) {
      stopped.kill();
      stopped = null;
      film.rewind();
    }
    try {
      await audio.start();
      await film.play();
    } catch (error) {
      console.warn(error);
      return;
    }
    setPlaying(true);
    gsap.to(showFilm, { value: 1, duration: 0.6 });
    dimLights(true);
  }
  dom.play.addEventListener('click', togglePlay);

  // Stop: back to the poster, and the house lights come up. The film rewinds once the
  // poster is back (its first frame is black, and would flash on the screen otherwise).
  let stopped = null;
  function stopFilm() {
    if (bilibiliPlayer) {
      bilibiliPlayer.pause();
      bilibiliPlayer.seek(bilibiliPlayer.currentSource?.startSeconds || 0);
      setPlaying(false);
      return;
    }
    film.pause();
    film.showPoster();
    setPlaying(false);
    stopped = gsap.to(showFilm, { value: 0, duration: 0.8, onComplete: () => film.rewind() });
    dimLights(false);
  }
  dom.video.addEventListener('ended', stopFilm);

  await initializeBilibiliPlayer();
  renderProgress();
  publishAudienceSnapshot();
  const audienceSnapshotTimer = setInterval(publishAudienceSnapshot, 1000);
  window.addEventListener('pagehide', () => clearInterval(audienceSnapshotTimer), { once: true });

  // ---- Render loop ----

  const timer = new THREE.Timer();
  const labelPoint = new THREE.Vector3();
  const listenerPosition = [0, 0, 0];
  const listenerForward = [0, 0, 0];
  const listenerUp = [0, 0, 0];
  const listenerForwardVector = new THREE.Vector3();
  const listenerUpVector = new THREE.Vector3();
  const cssView = {
    valid: false,
    x: 0,
    y: 0,
    z: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    fov: 0,
    width: 0,
    height: 0,
  };
  const cssViewChanged = () => {
    const p = camera.position;
    const q = camera.quaternion;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const changed = !cssView.valid
      || Math.abs(cssView.x - p.x) > 0.00001
      || Math.abs(cssView.y - p.y) > 0.00001
      || Math.abs(cssView.z - p.z) > 0.00001
      || Math.abs(cssView.qx - q.x) > 0.00001
      || Math.abs(cssView.qy - q.y) > 0.00001
      || Math.abs(cssView.qz - q.z) > 0.00001
      || Math.abs(cssView.qw - q.w) > 0.00001
      || Math.abs(cssView.fov - camera.fov) > 0.00001
      || cssView.width !== width
      || cssView.height !== height;
    if (!changed) return false;
    cssView.valid = true;
    cssView.x = p.x;
    cssView.y = p.y;
    cssView.z = p.z;
    cssView.qx = q.x;
    cssView.qy = q.y;
    cssView.qz = q.z;
    cssView.qw = q.w;
    cssView.fov = camera.fov;
    cssView.width = width;
    cssView.height = height;
    return true;
  };
  const ambientFrameMs = 1000 / 20;
  const activeFrameMs = 1000 / 60;
  let lastRenderedAt = -Infinity;
  let lastProgressAt = -Infinity;
  let first = true;
  renderer.setAnimationLoop((now) => {
    if (document.hidden && !first) return;
    const previewActive = Boolean(preview.seat && preview.opacity.value > 0.001);
    const activeMotion = rig.busy
      || rig.drag.active
      || Math.abs(rig.drag.vYaw) > 0.001
      || Math.abs(rig.drag.vPitch) > 0.001
      || previewActive;
    const frameMs = activeMotion ? activeFrameMs : ambientFrameMs;
    if (!first && now - lastRenderedAt < frameMs) return;
    lastRenderedAt = now;
    timer.update(now);
    const dt = Math.min(timer.getDelta(), 0.1);

    film.update(dt);
    seats.update(dt);
    rig.update(dt);
    audience.update(dt, camera);
    houseLightStats.value = houseDim.value;
    if (bilibiliPlayer) {
      camera.position.toArray(listenerPosition);
      listenerForwardVector.set(0, 0, -1).applyQuaternion(camera.quaternion).toArray(listenerForward);
      listenerUpVector.set(0, 1, 0).applyQuaternion(camera.quaternion).toArray(listenerUp);
      bilibiliPlayer.updateListener(
        listenerPosition,
        listenerForward,
        listenerUp,
        performance.now(),
      );
    }
    if (!bilibiliPlayer) audio.update(camera);
    if (now - lastProgressAt >= 250) {
      lastProgressAt = now;
      renderProgress();
    }

    // The view moves a little with the head turn, so keep the pointer pick in sync with the
    // room's deliberately low ambient frame rate.
    if (rig.pointer.active && press.id === null && !rig.busy) setHovered(pickAt(hoverAt.x, hoverAt.y));
    if (hovered !== null) {
      const seat = SEATS[hovered];
      labelPoint.copy(seat.position).setY(seat.position.y + 1.25).project(camera);
      dom.label.style.transform = `translate(${(labelPoint.x * 0.5 + 0.5) * window.innerWidth}px, ${(-labelPoint.y * 0.5 + 0.5) * window.innerHeight}px)`;
    }

    if (previewActive) {
      preview.layout();
      preview.render();
      pipeline.render();
    } else {
      renderer.render(scene, camera);
    }
    if (cssViewChanged()) {
      cssRenderer.render(cssScene, camera);
      renderDebug.cssUpdates += 1;
    }

    if (first) {
      first = false;
      progress(100, 0.35).then(() => {
        document.body.classList.remove('loading');
        houseLightsReady = true;
        houseLightStats.ready = true;
        lights = gsap.to(houseDim, {
          value: houseTarget ?? 0,
          duration: 2.6,
          delay: 0.3,
          ease: 'power1.inOut',
        });
        void announceSnapshotStatus();
      });
    }
  });
}

start().catch((error) => {
  console.error(error);
  document.body.classList.remove('loading');
  document.body.classList.add('no-3d');
});
