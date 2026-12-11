import * as THREE from 'three/webgpu';
import { buildAcousticProfile } from './acoustics.js';
import { SCREEN, SCREEN_CENTER } from './layout.js';

const SPEAKERS = [
  [-SCREEN.width * 0.3, SCREEN_CENTER.y, 0.3],
  [SCREEN.width * 0.3, SCREEN_CENTER.y, 0.3],
];
const CROSSFADE_SECONDS = 0.45;
const DRY_MIX = 0.55;
const DIRECT_SPATIAL_MIX = 0.6;
const REFLECTION_SPATIAL_MIX = 0.65;
const REVERB_MIX = 0.8;
const MAKEUP_GAIN = 1.45;
const LOW_SHELF_GAIN = 1.5;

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

// The film comes from two speakers behind the screen. A seat-aware early-reflection
// layer and a changing room impulse make rows, sides and head turns sound different.
export class CinemaAudio {
  constructor(video) {
    this.video = video;
    this.context = null;
    this.muted = false;
    this.forward = new THREE.Vector3();
    this.up = new THREE.Vector3();
    this.lastUpdateAt = 0;
    this.lastPosition = null;
    this.reverbProfileTimer = 0;
    this.currentReverbSlot = -1;
    this.currentReverbKey = '';
    this.pendingReverbProfile = null;
  }

  // Needs a click or tap first (browsers only start audio after one).
  async start() {
    if (this.context) return this.context.resume();
    const context = (this.context = new AudioContext());
    const source = context.createMediaElementSource(this.video);
    const splitter = context.createChannelSplitter(2);
    this.master = context.createGain();
    this.master.gain.value = this.muted ? 0 : MAKEUP_GAIN;
    this.toneShelf = context.createBiquadFilter();
    this.toneShelf.type = 'lowshelf';
    this.toneShelf.frequency.value = 220;
    this.toneShelf.gain.value = LOW_SHELF_GAIN;
    this.dryMix = context.createGain();
    this.dryMix.gain.value = DRY_MIX;
    this.directSpatialMix = context.createGain();
    this.directSpatialMix.gain.value = DIRECT_SPATIAL_MIX;
    this.reflectionSpatialMix = context.createGain();
    this.reflectionSpatialMix.gain.value = REFLECTION_SPATIAL_MIX;
    source.connect(this.dryMix).connect(this.toneShelf);
    source.connect(splitter);

    this.directFilters = [];
    this.directPanners = [];
    for (let channel = 0; channel < 2; channel++) {
      const [x, y, z] = SPEAKERS[channel];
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
      panner.connect(this.directSpatialMix);
      this.directFilters.push(filter);
      this.directPanners.push(panner);
    }
    this.directSpatialMix.connect(this.toneShelf);
    this.reflectionSpatialMix.connect(this.toneShelf);
    this.toneShelf.connect(this.master);

    this.splitter = splitter;
    this.reflectionNodes = [];
    this.reverbSlots = [0, 1].map(() => {
      const convolver = context.createConvolver();
      const gain = context.createGain();
      gain.gain.value = 0;
      this.master.connect(convolver).connect(gain).connect(context.destination);
      return { convolver, gain, targetGain: 0 };
    });
    this.analyser = context.createAnalyser();
    this.analyser.fftSize = 256;
    this.master.connect(context.destination);
    this.master.connect(this.analyser);

    const defaultProfile = buildAcousticProfile([0, 1.3, 20]);
    this.ensureReflectionNodes(defaultProfile);
    this.applyAcousticProfile(defaultProfile);
    await context.resume();
  }

  roomResponse(reverb = {}) {
    const context = this.context;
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
    const buffer = context.createBuffer(2, length, sampleRate);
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
        data[i] = filtered
          * Math.exp(-decay * elapsed)
          * Math.min(1, elapsed / 0.02)
          * channelGain
          * 0.72;
      }
    }
    return buffer;
  }

  ensureReflectionNodes(profile) {
    if (!this.context || !Array.isArray(profile?.reflections)) return;
    if (this.reflectionNodes.length === profile.reflections.length) return;
    for (const node of this.reflectionNodes) {
      try {
        node.panner.disconnect();
      } catch {}
    }
    this.reflectionNodes = profile.reflections.map((reflection, index) => {
      const panner = new PannerNode(this.context, {
        panningModel: 'HRTF',
        distanceModel: 'inverse',
        refDistance: 1,
        rolloffFactor: 0,
      });
      const delay = this.context.createDelay(0.2);
      const filter = this.context.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 8000;
      const gain = this.context.createGain();
      gain.gain.value = 0;
      panner.connect(delay).connect(filter).connect(gain).connect(this.reflectionSpatialMix);
      return { index, channel: reflection.channel, panner, delay, filter, gain };
    });
    for (const node of this.reflectionNodes) {
      try {
        this.splitter.connect(node.panner, node.channel === 1 ? 1 : 0);
      } catch {}
    }
  }

  applyAcousticProfile(profile) {
    if (!this.context || !profile) return false;
    const now = this.context.currentTime;
    for (const [index, entry] of (profile.direct || []).slice(0, 2).entries()) {
      const filter = this.directFilters[index];
      const panner = this.directPanners[index];
      if (!filter || !panner) continue;
      smoothParam(filter.frequency, Number(entry.cutoffHz) || 12000, now, 0.06);
      if (Array.isArray(entry.position)) {
        smoothParam(panner.positionX, Number(entry.position[0]), now, 0.04);
        smoothParam(panner.positionY, Number(entry.position[1]), now, 0.04);
        smoothParam(panner.positionZ, Number(entry.position[2]), now, 0.04);
      }
    }
    this.ensureReflectionNodes(profile);
    for (const node of this.reflectionNodes) {
      const reflection = profile.reflections[node.index] || {};
      if (Array.isArray(reflection.position)) {
        smoothParam(node.panner.positionX, Number(reflection.position[0]), now, 0.04);
        smoothParam(node.panner.positionY, Number(reflection.position[1]), now, 0.04);
        smoothParam(node.panner.positionZ, Number(reflection.position[2]), now, 0.04);
      }
      smoothParam(node.delay.delayTime, Number(reflection.delaySeconds) || 0.02, now, 0.035);
      smoothParam(node.filter.frequency, Number(reflection.cutoffHz) || 7000, now, 0.05);
      smoothParam(node.gain.gain, Number(reflection.gain) || 0.1, now, 0.05);
    }
    this.scheduleReverbProfile(profile);
    return true;
  }

  scheduleReverbProfile(profile) {
    if (!this.context || !profile?.reverb) return;
    const key = String(profile.reverb.key || '');
    if (!key) return;
    if (key === this.currentReverbKey) {
      clearTimeout(this.reverbProfileTimer);
      this.reverbProfileTimer = 0;
      this.pendingReverbProfile = null;
      return;
    }
    this.pendingReverbProfile = profile;
    if (!this.currentReverbKey) {
      clearTimeout(this.reverbProfileTimer);
      this.reverbProfileTimer = 0;
      this.switchReverbProfile(profile);
      return;
    }
    clearTimeout(this.reverbProfileTimer);
    this.reverbProfileTimer = window.setTimeout(() => {
      this.reverbProfileTimer = 0;
      if (this.pendingReverbProfile) this.switchReverbProfile(this.pendingReverbProfile);
    }, 180);
  }

  switchReverbProfile(profile) {
    if (!this.context || !profile?.reverb) return;
    const nextSlot = (this.currentReverbSlot + 1) % this.reverbSlots.length;
    const active = this.reverbSlots[nextSlot];
    active.convolver.buffer = this.roomResponse(profile.reverb);
    const now = this.context.currentTime;
    for (let index = 0; index < this.reverbSlots.length; index++) {
      this.reverbSlots[index].targetGain = index === nextSlot
        ? profile.reverb.wetGain
        : 0;
      rampParam(
        this.reverbSlots[index].gain.gain,
        this.reverbSlots[index].targetGain * REVERB_MIX,
        now,
        CROSSFADE_SECONDS,
      );
    }
    this.currentReverbSlot = nextSlot;
    this.currentReverbKey = String(profile.reverb.key || '');
    this.pendingReverbProfile = null;
  }

  setMuted(muted) {
    this.muted = muted;
    if (this.master) {
      this.master.gain.setTargetAtTime(
        muted ? 0 : MAKEUP_GAIN,
        this.context.currentTime,
        0.05,
      );
    } else {
      this.video.muted = muted;
    }
  }

  // The listener is the camera. Profiles are throttled to the same rate as the HUD.
  update(camera) {
    if (!this.context) return;
    const nowMs = performance.now();
    if (nowMs - this.lastUpdateAt < 50) return;
    this.lastUpdateAt = nowMs;
    const listener = this.context.listener;
    const p = camera.position;
    this.forward.set(0, 0, -1).applyQuaternion(camera.quaternion);
    this.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
    const now = this.context.currentTime;
    if (listener.positionX) {
      smoothParam(listener.positionX, p.x, now);
      smoothParam(listener.positionY, p.y, now);
      smoothParam(listener.positionZ, p.z, now);
      smoothParam(listener.forwardX, this.forward.x, now);
      smoothParam(listener.forwardY, this.forward.y, now);
      smoothParam(listener.forwardZ, this.forward.z, now);
      smoothParam(listener.upX, this.up.x, now);
      smoothParam(listener.upY, this.up.y, now);
      smoothParam(listener.upZ, this.up.z, now);
    } else {
      listener.setPosition(p.x, p.y, p.z);
      listener.setOrientation(
        this.forward.x,
        this.forward.y,
        this.forward.z,
        this.up.x,
        this.up.y,
        this.up.z,
      );
    }
    this.lastPosition = [p.x, p.y, p.z];
    const profile = buildAcousticProfile(this.lastPosition, { speakerSpread: 6 });
    this.applyAcousticProfile(profile);
  }
}
