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
const LEARNING_CHUNK_SECONDS = 8;
const LEARNING_OVERLAP_SECONDS = 0.8;
const LEARNING_MIN_FLUSH_SECONDS = 2.4;
const ACOUSTIC_PROFILE_VERSION = 1;
const ACOUSTIC_CROSSFADE_SECONDS = 0.45;
const DRY_MIX = 0.55;
const DIRECT_SPATIAL_MIX = 0.6;
const REFLECTION_SPATIAL_MIX = 0.65;
const REVERB_MIX = 0.8;
const MAKEUP_GAIN = 1.45;
const LOW_SHELF_GAIN = 1.5;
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
  volumePercent: 100,
  muted: false,
  previewCapture: false,
  learningCapture: false,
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
let learningTap = null;
let learningPcm = null;
let learningSampleRate = 0;
let learningLength = 0;
let learningStartSeconds = 0;
let learningSequence = 0;
let reverbProfileTimer = 0;
let spatialAudioState = {
  ready: false,
  contextState: null,
  panningModel: 'HRTF',
  error: null,
  level: 0,
  acoustics: null,
  mix: null,
};
let listenerPose = {
  position: [0, 0, 0],
  forward: [0, 0, -1],
  up: [0, 1, 0],
  acoustics: null,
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

function hashText(value) {
  let hash = 2166136261;
  for (const character of String(value || '')) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function seededNoise(seed) {
  let state = seed >>> 0;
  return () => {
    state = Math.imul(state, 1664525) + 1013904223;
    return (state >>> 0) / 2147483648 - 1;
  };
}

function roomResponse(context, reverb = {}) {
  const sampleRate = context.sampleRate;
  const decaySeconds = Math.max(0.65, Math.min(2.2, Number(reverb.decaySeconds) || 1.3));
  const predelaySeconds = Math.max(0, Math.min(0.06, Number(reverb.predelaySeconds) || 0.012));
  const dampingHz = Math.max(1800, Math.min(20000, Number(reverb.dampingHz) || 7000));
  const balance = Math.max(-0.15, Math.min(0.15, Number(reverb.balance) || 0));
  const startSample = Math.floor(sampleRate * predelaySeconds);
  const length = Math.min(
    Math.ceil(sampleRate * 2.2),
    Math.ceil(sampleRate * (predelaySeconds + decaySeconds + 0.12)),
  );
  const buffer = context.createBuffer(2, length, context.sampleRate);
  for (let channel = 0; channel < 2; channel++) {
    const data = buffer.getChannelData(channel);
    const random = seededNoise(hashText(`${reverb.key || 'room'}:${channel}`));
    const channelGain = channel === 0 ? 1 + balance : 1 - balance;
    const smoothing = 1 - Math.exp(-2 * Math.PI * dampingHz / sampleRate);
    const decay = Math.log(1_000_000) / decaySeconds;
    let filtered = 0;
    for (let i = startSample; i < length; i++) {
      const elapsed = (i - startSample) / sampleRate;
      const noise = random();
      filtered += smoothing * (noise - filtered);
      const fadeIn = Math.min(1, elapsed / 0.02);
      data[i] = filtered
        * Math.exp(-decay * elapsed)
        * fadeIn
        * channelGain
        * 0.72;
    }
  }
  return buffer;
}

function smoothParam(param, value, now, timeConstant = 0.025) {
  if (!param || !Number.isFinite(value)) return;
  param.cancelScheduledValues(now);
  param.setTargetAtTime(value, now, timeConstant);
}

function rampParam(param, value, now, duration) {
  if (!param || !Number.isFinite(value)) return;
  param.cancelScheduledValues(now);
  param.setValueAtTime(param.value, now);
  param.linearRampToValueAtTime(value, now + duration);
}

function boundedNumber(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
}

function updateSpatialListener() {
  if (!spatialAudio) return;
  const listener = spatialAudio.context.listener;
  const [x, y, z] = listenerPose.position;
  const [fx, fy, fz] = listenerPose.forward;
  const [ux, uy, uz] = listenerPose.up;
  const now = spatialAudio.context.currentTime;
  if (listener.positionX) {
    smoothParam(listener.positionX, x, now);
    smoothParam(listener.positionY, y, now);
    smoothParam(listener.positionZ, z, now);
    smoothParam(listener.forwardX, fx, now);
    smoothParam(listener.forwardY, fy, now);
    smoothParam(listener.forwardZ, fz, now);
    smoothParam(listener.upX, ux, now);
    smoothParam(listener.upY, uy, now);
    smoothParam(listener.upZ, uz, now);
  } else {
    listener.setPosition(x, y, z);
    listener.setOrientation(fx, fy, fz, ux, uy, uz);
  }
  applyAcousticProfile(listenerPose.acoustics);
}

function applyPlaybackLevel() {
  const level = playbackMuted
    ? 0
    : playbackVolume * (config.volumePercent / 100) * MAKEUP_GAIN;
  if (spatialAudio) {
    spatialAudio.master.gain.setTargetAtTime(level, spatialAudio.context.currentTime, 0.05);
    video.muted = false;
    video.volume = 1;
    return;
  }
  if (video) {
    video.muted = playbackMuted;
    video.volume = playbackVolume * (config.volumePercent / 100);
  }
}

function disposeLearningTap() {
  if (!learningTap) return;
  learningTap.processor.onaudioprocess = null;
  try {
    learningTap.source.disconnect(learningTap.processor);
  } catch {}
  try {
    learningTap.processor.disconnect();
  } catch {}
  try {
    learningTap.sink.disconnect();
  } catch {}
  learningTap = null;
  learningPcm = null;
  learningSampleRate = 0;
  learningLength = 0;
}

function resetLearningBuffer({ flush = false, notify = false, reason = '' } = {}) {
  if (flush) flushLearningChunk(LEARNING_MIN_FLUSH_SECONDS);
  learningLength = 0;
  learningStartSeconds = finiteTime(video?.currentTime) || 0;
  if (notify) {
    send('learning-reset', {
      playbackId: config.playbackId,
      currentTime: learningStartSeconds,
      reason,
    });
  }
}

function flushLearningChunk(minimumSeconds = LEARNING_MIN_FLUSH_SECONDS) {
  if (!learningPcm || !learningSampleRate || !video) return false;
  const minimumSamples = Math.ceil(learningSampleRate * minimumSeconds);
  if (learningLength < minimumSamples) return false;
  const samples = learningPcm.slice(0, learningLength);
  send('learning-audio', {
    playbackId: config.playbackId,
    sequence: ++learningSequence,
    startSeconds: Math.max(0, learningStartSeconds),
    endSeconds: Math.max(0, learningStartSeconds + learningLength / learningSampleRate),
    sampleRate: learningSampleRate,
    channels: 1,
    pcm: samples.buffer,
    observedAtMs: Date.now(),
  });
  learningLength = 0;
  learningStartSeconds = finiteTime(video.currentTime) || 0;
  return true;
}

function ensureLearningBuffer(sampleRate) {
  if (learningPcm && learningSampleRate === sampleRate) return;
  learningSampleRate = sampleRate;
  learningPcm = new Int16Array(
    Math.ceil(sampleRate * (LEARNING_CHUNK_SECONDS + 1)),
  );
  learningLength = 0;
  learningStartSeconds = finiteTime(video?.currentTime) || 0;
}

function mixLearningAudio(inputBuffer) {
  if (!config.learningCapture || !video || video.paused || video.ended) return;
  const sampleRate = Number(inputBuffer.sampleRate) || spatialAudio?.context?.sampleRate;
  if (!sampleRate) return;
  ensureLearningBuffer(sampleRate);
  if (!learningPcm) return;
  const channels = Math.max(1, Math.min(2, inputBuffer.numberOfChannels || 1));
  const channelData = [];
  for (let channel = 0; channel < channels; channel++) {
    channelData.push(inputBuffer.getChannelData(channel));
  }
  const frameCount = inputBuffer.length;
  const chunkSamples = Math.ceil(sampleRate * LEARNING_CHUNK_SECONDS);
  const overlapSamples = Math.ceil(sampleRate * LEARNING_OVERLAP_SECONDS);
  let frameOffset = 0;
  while (frameOffset < frameCount) {
    if (learningLength === 0) {
      learningStartSeconds = finiteTime(video.currentTime) || 0;
    }
    const available = chunkSamples - learningLength;
    const take = Math.min(available, frameCount - frameOffset);
    for (let frame = 0; frame < take; frame++) {
      let sample = 0;
      for (const data of channelData) sample += data[frameOffset + frame] || 0;
      sample = Math.max(-1, Math.min(1, sample / channels));
      learningPcm[learningLength + frame] = Math.round(
        sample < 0 ? sample * 32768 : sample * 32767,
      );
    }
    learningLength += take;
    frameOffset += take;
    if (learningLength < chunkSamples) continue;
    const completedStart = learningStartSeconds;
    flushLearningChunk(LEARNING_CHUNK_SECONDS);
    const retained = Math.min(overlapSamples, chunkSamples);
    if (retained > 0 && learningPcm) {
      learningPcm.copyWithin(0, chunkSamples - retained, chunkSamples);
      learningLength = retained;
      learningStartSeconds = completedStart + (chunkSamples - retained) / sampleRate;
    }
  }
}

function ensureLearningTap(context, source) {
  if (!config.learningCapture || !context || !source) return;
  if (learningTap
    && learningTap.context === context
    && learningTap.source === source) return;
  disposeLearningTap();
  const processor = context.createScriptProcessor(4096, 2, 1);
  const sink = context.createGain();
  sink.gain.value = 0;
  processor.onaudioprocess = (event) => mixLearningAudio(event.inputBuffer);
  source.connect(processor);
  processor.connect(sink).connect(context.destination);
  learningTap = {
    context,
    source,
    processor,
    sink,
  };
}

function disposeSpatialAudio() {
  if (!spatialAudio) return;
  clearTimeout(reverbProfileTimer);
  reverbProfileTimer = 0;
  disposeLearningTap();
  try {
    spatialAudio.source.disconnect();
  } catch {}
  spatialAudio.context.close().catch(() => {});
  spatialAudio = null;
}

function acousticSummary(profile) {
  if (!profile || profile.version !== ACOUSTIC_PROFILE_VERSION) return null;
  return {
    profileVersion: profile.version,
    zoneKey: String(profile.seat?.zoneKey || ''),
    reflections: Array.isArray(profile.reflections) ? profile.reflections.length : 0,
    directCutoffHz: Array.isArray(profile.direct)
      ? profile.direct.map((entry) => Math.round(Number(entry?.cutoffHz) || 0))
      : [],
    directPositions: Array.isArray(profile.direct)
      ? profile.direct.map((entry) => (
        Array.isArray(entry?.position) ? entry.position.map(Number) : []
      ))
      : [],
    reverb: {
      key: String(profile.reverb?.key || ''),
      decaySeconds: Number(profile.reverb?.decaySeconds) || 0,
      dampingHz: Number(profile.reverb?.dampingHz) || 0,
      wetGain: Number(profile.reverb?.wetGain) || 0,
    },
  };
}

function publishSpatialAudio(acoustics = spatialAudioState.acoustics) {
  spatialAudioState = {
    ready: Boolean(spatialAudio),
    contextState: spatialAudio?.context?.state || null,
    panningModel: 'HRTF',
    error: null,
    level: spatialAudioState.level || 0,
    acoustics: acoustics || null,
    mix: spatialAudio?.mix || spatialAudioState.mix || null,
  };
  send('spatial-audio', {
    ...spatialAudioState,
    observedAtMs: Date.now(),
  });
}

function ensureReflectionNodes(profile) {
  if (!spatialAudio || !Array.isArray(profile?.reflections)) return;
  if (spatialAudio.reflectionNodes.length === profile.reflections.length) return;
  for (const node of spatialAudio.reflectionNodes) {
    try {
      node.panner.disconnect();
    } catch {}
  }
  spatialAudio.reflectionNodes = profile.reflections.map((_entry, index) => {
    const panner = new PannerNode(spatialAudio.context, {
      panningModel: 'HRTF',
      distanceModel: 'inverse',
      refDistance: 1,
      rolloffFactor: 0,
    });
    const delay = spatialAudio.context.createDelay(0.2);
    const filter = spatialAudio.context.createBiquadFilter();
    const gain = spatialAudio.context.createGain();
    filter.type = 'lowpass';
    filter.frequency.value = 8000;
    gain.gain.value = 0;
    panner.connect(delay).connect(filter).connect(gain).connect(spatialAudio.reflectionSpatialMix);
    return { index, panner, delay, filter, gain };
  });
  for (const node of spatialAudio.reflectionNodes) {
    const reflection = profile.reflections[node.index] || {};
    const channel = reflection.channel === 1 ? 1 : 0;
    try {
      spatialAudio.splitter.connect(node.panner, channel);
    } catch {}
  }
}

function applyAcousticProfile(profile) {
  if (!spatialAudio || !profile || profile.version !== ACOUSTIC_PROFILE_VERSION) return false;
  const now = spatialAudio.context.currentTime;
  const direct = Array.isArray(profile.direct) ? profile.direct.slice(0, 2) : [];
  for (const entry of direct) {
    const channel = entry?.channel === 1 ? 1 : 0;
    const filter = spatialAudio.directFilters[channel];
    const panner = spatialAudio.directPanners[channel];
    if (!filter || !panner) continue;
    smoothParam(
      filter.frequency,
      boundedNumber(entry.cutoffHz, 1200, 20000, 12000),
      now,
      0.06,
    );
    if (Array.isArray(entry.position) && entry.position.length === 3) {
      smoothParam(panner.positionX, Number(entry.position[0]), now, 0.04);
      smoothParam(panner.positionY, Number(entry.position[1]), now, 0.04);
      smoothParam(panner.positionZ, Number(entry.position[2]), now, 0.04);
    }
  }
  ensureReflectionNodes(profile);
  for (const node of spatialAudio.reflectionNodes) {
    const reflection = profile.reflections[node.index] || {};
    if (Array.isArray(reflection.position) && reflection.position.length === 3) {
      smoothParam(node.panner.positionX, Number(reflection.position[0]), now, 0.04);
      smoothParam(node.panner.positionY, Number(reflection.position[1]), now, 0.04);
      smoothParam(node.panner.positionZ, Number(reflection.position[2]), now, 0.04);
    }
    smoothParam(
      node.delay.delayTime,
      boundedNumber(reflection.delaySeconds, 0, 0.18, 0.02),
      now,
      0.035,
    );
    smoothParam(
      node.filter.frequency,
      boundedNumber(reflection.cutoffHz, 800, 16000, 7000),
      now,
      0.05,
    );
    smoothParam(
      node.gain.gain,
      boundedNumber(reflection.gain, 0, 0.5, 0.1),
      now,
      0.05,
    );
  }
  spatialAudioState = {
    ...spatialAudioState,
    acoustics: acousticSummary(profile),
  };
  const profileSignature = [
    ...(profile.direct || []).flatMap((entry) => entry.position || []),
  ].join(':');
  if (spatialAudio.lastProfileSignature !== profileSignature) {
    spatialAudio.lastProfileSignature = profileSignature;
    publishSpatialAudio(acousticSummary(profile));
  }
  scheduleReverbProfile(profile);
  return true;
}

function switchReverbProfile(profile) {
  if (!spatialAudio || !profile?.reverb) return;
  const nextSlot = (spatialAudio.currentReverbSlot + 1) % spatialAudio.reverbSlots.length;
  const active = spatialAudio.reverbSlots[nextSlot];
  active.convolver.buffer = roomResponse(spatialAudio.context, profile.reverb);
  const now = spatialAudio.context.currentTime;
  for (let index = 0; index < spatialAudio.reverbSlots.length; index++) {
    const slot = spatialAudio.reverbSlots[index];
    slot.targetGain = index === nextSlot
      ? boundedNumber(profile.reverb.wetGain, 0, 0.35, 0.16)
      : 0;
    rampParam(
      slot.gain.gain,
      slot.targetGain * REVERB_MIX,
      now,
      ACOUSTIC_CROSSFADE_SECONDS,
    );
  }
  spatialAudio.currentReverbSlot = nextSlot;
  spatialAudio.currentReverbKey = String(profile.reverb.key || '');
  spatialAudio.pendingReverbProfile = null;
  publishSpatialAudio(acousticSummary(profile));
}

function scheduleReverbProfile(profile) {
  if (!spatialAudio || !profile?.reverb) return;
  const key = String(profile.reverb.key || '');
  if (!key) return;
  if (key === spatialAudio.currentReverbKey) {
    clearTimeout(reverbProfileTimer);
    reverbProfileTimer = 0;
    spatialAudio.pendingReverbProfile = null;
    return;
  }
  spatialAudio.pendingReverbProfile = profile;
  if (!spatialAudio.currentReverbKey) {
    clearTimeout(reverbProfileTimer);
    reverbProfileTimer = 0;
    switchReverbProfile(profile);
    return;
  }
  clearTimeout(reverbProfileTimer);
  reverbProfileTimer = window.setTimeout(() => {
    reverbProfileTimer = 0;
    const pending = spatialAudio?.pendingReverbProfile;
    if (pending) switchReverbProfile(pending);
  }, 180);
}

async function ensureSpatialAudio() {
  if (!video || (spatialAudio && spatialAudio.video === video)) return;
  disposeSpatialAudio();
  spatialAudioState = {
    ready: false,
    contextState: null,
    panningModel: 'HRTF',
    error: null,
    acoustics: null,
    mix: null,
  };
  try {
    const context = new AudioContext();
    const source = context.createMediaElementSource(video);
    ensureLearningTap(context, source);
    const splitter = context.createChannelSplitter(2);
    const master = context.createGain();
    master.gain.value = playbackMuted
      ? 0
      : playbackVolume * (config.volumePercent / 100) * MAKEUP_GAIN;
    const toneShelf = context.createBiquadFilter();
    toneShelf.type = 'lowshelf';
    toneShelf.frequency.value = 220;
    toneShelf.gain.value = LOW_SHELF_GAIN;
    const dryMix = context.createGain();
    dryMix.gain.value = DRY_MIX;
    const directSpatialMix = context.createGain();
    directSpatialMix.gain.value = DIRECT_SPATIAL_MIX;
    const reflectionSpatialMix = context.createGain();
    reflectionSpatialMix.gain.value = REFLECTION_SPATIAL_MIX;
    source.connect(dryMix).connect(toneShelf);
    source.connect(splitter);

    const directFilters = [];
    const directPanners = [];
    for (let channel = 0; channel < 2; channel++) {
      const [x, y, z] = SPEAKER_POSITIONS[channel];
      const filter = context.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 19000;
      const panner = new PannerNode(context, {
        panningModel: 'HRTF',
        distanceModel: 'inverse',
        refDistance: 9,
        rolloffFactor: 0.5,
        positionX: x,
        positionY: y,
        positionZ: z,
      });
      splitter.connect(filter, channel);
      filter.connect(panner);
      panner.connect(directSpatialMix);
      directFilters.push(filter);
      directPanners.push(panner);
    }
    directSpatialMix.connect(toneShelf);
    reflectionSpatialMix.connect(toneShelf);
    toneShelf.connect(master);

    const reverbSlots = [0, 1].map(() => {
      const convolver = context.createConvolver();
      const gain = context.createGain();
      gain.gain.value = 0;
      master.connect(convolver).connect(gain).connect(context.destination);
      return { convolver, gain, targetGain: 0 };
    });
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    master.connect(context.destination);
    master.connect(analyser);

    spatialAudio = {
      video,
      context,
      source,
      splitter,
      master,
      toneShelf,
      dryMix,
      analyser,
      directFilters,
      directPanners,
      directSpatialMix,
      reflectionSpatialMix,
      reflectionNodes: [],
      reverbSlots,
      currentReverbSlot: -1,
      currentReverbKey: '',
      pendingReverbProfile: null,
      lastProfileSignature: '',
      mix: {
        dry: DRY_MIX,
        directSpatial: DIRECT_SPATIAL_MIX,
        reflections: REFLECTION_SPATIAL_MIX,
        reverb: REVERB_MIX,
        makeupGain: MAKEUP_GAIN,
        lowShelfGain: LOW_SHELF_GAIN,
      },
      samples: new Float32Array(analyser.fftSize),
    };
    video.muted = false;
    video.volume = 1;
    updateSpatialListener();
    await context.resume();
    publishSpatialAudio(spatialAudioState.acoustics);
  } catch (error) {
    disposeSpatialAudio();
    applyPlaybackLevel();
    spatialAudioState = {
      ready: false,
      contextState: null,
      panningModel: 'HRTF',
      error: error?.message || String(error),
      level: 0,
      acoustics: null,
      mix: null,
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
    volumePercent: config.volumePercent,
    effectiveVolume: playbackMuted ? 0 : playbackVolume * (config.volumePercent / 100),
    learningCapture: Boolean(config.learningCapture),
    learningTapActive: Boolean(learningTap),
    learningSequence,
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
    send('playback-error', {
      message: error?.message || String(error),
      name: error?.name || '',
      fatal: false,
      playbackId: config.playbackId,
    });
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
  const reachedEnd = reason === 'ended' || video.currentTime >= end;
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
        resetLearningBuffer();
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
        flushLearningChunk(LEARNING_MIN_FLUSH_SECONDS);
        learningLength = 0;
        maybeAdvance('ended');
      } else if (name === 'seeking' || name === 'seeked' || name === 'timeupdate') {
        if (name === 'seeking') {
          resetLearningBuffer({ notify: true, reason: 'seek' });
        }
        maybeAdvance(name);
      } else if (name === 'pause') {
        flushLearningChunk(LEARNING_MIN_FLUSH_SECONDS);
        learningLength = 0;
        learningStartSeconds = finiteTime(next.currentTime) || 0;
      } else if (name === 'error') {
        const mediaError = next.error;
        send('playback-error', {
          message: mediaError?.message || '视频无法播放',
          name: mediaError?.name || 'MediaError',
          mediaErrorCode: Number(mediaError?.code) || 0,
          fatal: true,
          playbackId: config.playbackId,
        });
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
      volumePercent: Number.isFinite(Number(command.volumePercent))
        ? Math.max(0, Math.min(100, Number(command.volumePercent))) : 100,
      muted: command.muted === undefined
        ? playbackMuted : Boolean(command.muted),
      previewCapture: Boolean(command.previewCapture),
      learningCapture: Boolean(command.learningCapture),
    };
    playbackVolume = config.volume;
    playbackMuted = config.muted || playbackVolume === 0;
    applyPlaybackLevel();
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
    if (config.learningCapture && spatialAudio) {
      ensureLearningTap(spatialAudio.context, spatialAudio.source);
      resetLearningBuffer({ notify: true, reason: 'configure' });
    } else {
      disposeLearningTap();
    }
    emitState(true);
    return;
  }
  if (command.type === 'preview-capture-start') {
    config.previewCapture = true;
    startPreviewCapture();
    return;
  }
  if (command.type === 'learning-capture') {
    config.learningCapture = Boolean(command.active);
    if (config.learningCapture && spatialAudio) {
      ensureLearningTap(spatialAudio.context, spatialAudio.source);
      resetLearningBuffer({ notify: true, reason: 'learning-start' });
    } else {
      disposeLearningTap();
    }
    return;
  }
  if (command.type === 'preview-capture-stop') {
    config.previewCapture = false;
    stopPreviewCapture();
    return;
  }
  if (command.type === 'play') {
    pausedByUser = false;
    video?.play().catch((error) => {
      send('playback-error', {
        message: error?.message || String(error),
        name: error?.name || '',
        fatal: false,
        playbackId: config.playbackId,
      });
    });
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
  if (command.type === 'volume-percent') {
    config.volumePercent = Number.isFinite(Number(command.volumePercent))
      ? Math.max(0, Math.min(100, Number(command.volumePercent))) : 100;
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
    if (command.acoustics && typeof command.acoustics === 'object') {
      listenerPose.acoustics = command.acoustics;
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
