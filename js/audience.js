import * as THREE from 'three/webgpu';
import { vec3, positionWorld, normalWorld } from 'three/tsl';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { ROWS, SCREEN, SEATS, TAKEN } from './layout.js';
import { lit } from './light.js';
import {
  audienceDisplayName,
  audienceNpcName,
  audienceViewerKey,
  normalizeAudienceViewer,
  pickRandomFreeSeat,
} from './audience-directory.js';

// The person stays below the original 1.2 m sightline. The requested platform
// name floats above that head as a camera-facing sprite.
const HEAD_TOP = 1.2;
const BUBBLE_DURATION_MS = 5000;
const BUBBLE_PENDING_MS = 10_000;
const BUBBLE_WORLD_HEIGHT = 0.34;
const BUBBLE_FONT_PX = 34;
const BUBBLE_LINE_HEIGHT_PX = 44;
const BUBBLE_SCREEN_FONT_PX = 18;
const BUBBLE_TAIL_GAP_PX = 3;
const BUBBLE_PADDING_X = 12;
const BUBBLE_PADDING_Y = 12;
const BUBBLE_BACKGROUND_ALPHA = 0.6;
const LABEL_TEXT_COLOR = '#d8d8d8';
const LABEL_FONT_PX = 34;
const LABEL_CANVAS_HEIGHT = 64;
const LABEL_FIRST_ROW_SCREEN_FONT_PX = 12;
const LABEL_LAST_ROW_SCREEN_FONT_PX = 26;
const LABEL_HEAD_GAP = 0.05;
const LABEL_ROW_LIFT = 0.008;
const LABEL_CHANGE_RATE = 7;
const NPCS_PER_ROW = 8;
const FULL_NPC_ROWS = 8;
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const CLOTHES = [
  [0.035, 0.03, 0.028],
  [0.05, 0.035, 0.025],
  [0.02, 0.02, 0.024],
  [0.06, 0.055, 0.05],
  [0.03, 0.025, 0.035],
];
const HAIR = [
  [0.008, 0.006, 0.005],
  [0.012, 0.008, 0.006],
  [0.03, 0.018, 0.01],
  [0.05, 0.048, 0.046],
  [0.055, 0.04, 0.03],
];

const pick = (list) => list[Math.floor(Math.random() * list.length)];
const labelScreenFontPx = (row) => THREE.MathUtils.lerp(
  LABEL_FIRST_ROW_SCREEN_FONT_PX,
  LABEL_LAST_ROW_SCREEN_FONT_PX,
  ROWS > 1 ? row / (ROWS - 1) : 0,
);

function materialFor(palette) {
  const material = new THREE.MeshBasicNodeMaterial();
  const color = pick(palette);
  material.colorNode = lit(vec3(color[0], color[1], color[2]), positionWorld, normalWorld);
  return material;
}

function createLabelTexture(label) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  const font = `600 ${LABEL_FONT_PX}px Inter, "Segoe UI", sans-serif`;
  context.font = font;
  const width = Math.max(96, Math.ceil(context.measureText(label).width + 24));
  canvas.width = width;
  canvas.height = LABEL_CANVAS_HEIGHT;
  context.font = font;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillStyle = 'rgba(5, 4, 4, 0.78)';
  context.beginPath();
  context.roundRect(1, 3, canvas.width - 2, canvas.height - 6, 18);
  context.fill();
  context.strokeStyle = 'rgba(255, 240, 225, 0.18)';
  context.lineWidth = 1.5;
  context.stroke();
  context.fillStyle = LABEL_TEXT_COLOR;
  context.fillText(label, canvas.width / 2, canvas.height / 2 + 1);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.userData.textColor = LABEL_TEXT_COLOR;
  return texture;
}

function createLabelSprite(viewer, y) {
  const texture = createLabelTexture(audienceDisplayName(viewer));
  const material = new THREE.SpriteNodeMaterial({
    map: texture,
    transparent: true,
    depthTest: true,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(material);
  const worldHeight = 0.12;
  sprite.position.set(0, y, -0.02);
  sprite.scale.set(worldHeight * texture.image.width / texture.image.height, worldHeight, 1);
  sprite.center.set(0.5, 0);
  sprite.renderOrder = 20;
  sprite.userData.aspect = texture.image.width / texture.image.height;
  sprite.userData.textColor = texture.userData.textColor;
  return sprite;
}

function bubbleLines(context, content, maxWidth, maxLines) {
  const characters = [...content];
  const lines = [];
  let current = '';
  for (let index = 0; index < characters.length; index++) {
    const candidate = current + characters[index];
    if (current && context.measureText(candidate).width > maxWidth) {
      lines.push(current);
      current = characters[index];
      if (lines.length === maxLines) break;
    } else {
      current = candidate;
    }
  }
  if (lines.length < maxLines && current) lines.push(current);
  if (lines.length === maxLines) {
    const consumed = lines.join('').length;
    if (consumed < characters.length) {
      const last = [...lines[maxLines - 1]];
      while (last.length && context.measureText(`${last.join('')}…`).width > maxWidth) last.pop();
      lines[maxLines - 1] = `${last.join('')}…`;
    }
  }
  return lines.length ? lines : ['…'];
}

function createBubbleTexture(content) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  const font = `600 ${BUBBLE_FONT_PX}px Inter, "Segoe UI", sans-serif`;
  const lineHeight = BUBBLE_LINE_HEIGHT_PX;
  const paddingX = BUBBLE_PADDING_X;
  const paddingY = BUBBLE_PADDING_Y;
  const tailHeight = 16;
  context.font = font;
  const normalized = String(content || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96);
  const lines = bubbleLines(context, normalized || '…', 420, 3);
  const textWidth = Math.max(...lines.map((line) => context.measureText(line).width));
  canvas.width = Math.max(180, Math.ceil(textWidth + paddingX * 2));
  canvas.height = Math.ceil(paddingY * 2 + lineHeight * lines.length + tailHeight);
  context.font = font;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.save();
  context.shadowColor = 'rgba(0, 0, 0, 0.34)';
  context.shadowBlur = 9;
  context.shadowOffsetY = 4;
  context.fillStyle = `rgba(248, 244, 238, ${BUBBLE_BACKGROUND_ALPHA})`;
  context.beginPath();
  context.roundRect(2, 2, canvas.width - 4, canvas.height - tailHeight - 4, 24);
  context.fill();
  context.beginPath();
  context.moveTo(canvas.width / 2 - 12, canvas.height - tailHeight - 2);
  context.lineTo(canvas.width / 2, canvas.height);
  context.lineTo(canvas.width / 2 + 12, canvas.height - tailHeight - 2);
  context.closePath();
  context.fill();
  context.restore();
  context.fillStyle = '#17110d';
  lines.forEach((line, index) => {
    context.fillText(
      line,
      canvas.width / 2,
      paddingY + lineHeight * (index + 0.5),
    );
  });
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.userData.backgroundAlpha = BUBBLE_BACKGROUND_ALPHA;
  return texture;
}

function createBubbleSprite(content, y) {
  const texture = createBubbleTexture(content);
  const material = new THREE.SpriteNodeMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(material);
  sprite.position.set(0, y, -0.025);
  const width = BUBBLE_WORLD_HEIGHT * texture.image.width / texture.image.height;
  sprite.scale.set(width, BUBBLE_WORLD_HEIGHT, 1);
  sprite.center.set(0.5, 0);
  sprite.renderOrder = 21;
  sprite.userData.aspect = texture.image.width / texture.image.height;
  sprite.userData.canvasHeight = texture.image.height;
  sprite.userData.paddingX = BUBBLE_PADDING_X;
  sprite.userData.paddingY = BUBBLE_PADDING_Y;
  sprite.userData.backgroundAlpha = texture.userData.backgroundAlpha;
  sprite.userData.topY = y + BUBBLE_WORLD_HEIGHT;
  return sprite;
}

export class Audience {
  constructor({
    onSeatChange = () => {},
    getExcludedSeatIndices = () => [],
    getViewerSeat = () => null,
    random = Math.random,
  } = {}) {
    this.group = new THREE.Group();
    this.people = new Map();
    this.npcsEnabled = false;
    this.waiting = new Map();
    this.pendingBubbles = new Map();
    this.ephemeralCounter = 0;
    this.onSeatChange = onSeatChange;
    this.getExcludedSeatIndices = getExcludedSeatIndices;
    this.getViewerSeat = getViewerSeat;
    this.random = random;
    this.nextShift = 2;
    this.nextBubbleSweep = 0;
    this.labelsDirty = true;
    this.labelUpdateHold = 0;
    this.labelUpdateCount = 0;
    this.cameraView = {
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
    this.labelWorldPosition = new THREE.Vector3();
    this.headWorldPosition = new THREE.Vector3();
    this.headCameraPosition = new THREE.Vector3();
    this.labelCameraPosition = new THREE.Vector3();
    this.cameraRightVector = new THREE.Vector3();

    this.bodyGeometry = new RoundedBoxGeometry(0.44, 0.52, 0.26, 3, 0.11);
    this.bodyGeometry.translate(0, 0.74, 0);
    this.headGeometry = new THREE.SphereGeometry(0.1, 20, 14);
    this.headGeometry.scale(0.86, 1.05, 1);
    this.clothesMaterials = CLOTHES.map((palette) => materialFor(palette));
    this.hairMaterials = HAIR.map((palette) => materialFor(palette));
  }

  enter(viewer, { excluded = this.getExcludedSeatIndices() } = {}) {
    const normalized = normalizeAudienceViewer(viewer);
    if (!normalized) return null;
    const key = audienceViewerKey(normalized);
    if (this.people.has(key)) return this.people.get(key).seat;
    if (this.waiting.has(key)) return null;
    const seat = this.#assign(key, normalized, excluded);
    if (!seat) this.waiting.set(key, normalized);
    return seat;
  }

  leave(viewer) {
    const key = this.#findKey(viewer);
    if (!key) return null;
    if (this.waiting.delete(key)) return null;
    const removed = this.#remove(key, true);
    return removed?.seat || null;
  }

  sync(viewers, { excluded = this.getExcludedSeatIndices() } = {}) {
    const desired = new Map();
    for (const candidate of Array.isArray(viewers) ? viewers : []) {
      const normalized = normalizeAudienceViewer(candidate);
      if (!normalized) continue;
      desired.set(audienceViewerKey(normalized), normalized);
    }
    for (const key of [...this.people.keys()]) {
      const person = this.people.get(key);
      if (!person?.transient && !person?.npc && !desired.has(key)) this.#remove(key, false);
    }
    for (const key of [...this.waiting.keys()]) {
      if (!desired.has(key)) this.waiting.delete(key);
    }
    this.#fillWaiting(excluded);
    for (const [key, viewer] of desired) {
      if (!this.people.has(key) && !this.waiting.has(key)) {
        const seat = this.#assign(key, viewer, excluded);
        if (!seat) this.waiting.set(key, viewer);
      }
    }
  }

  clear(platform) {
    const normalizedPlatform = String(platform || '').toLowerCase();
    for (const [key, person] of [...this.people]) {
      if (!person.npc && person.viewer.platform === normalizedPlatform) this.#remove(key, false);
    }
    for (const [key, viewer] of [...this.waiting]) {
      if (viewer.platform === normalizedPlatform) this.waiting.delete(key);
    }
    for (const [key, pending] of [...this.pendingBubbles]) {
      if (pending.viewer.platform === normalizedPlatform) this.pendingBubbles.delete(key);
    }
    this.#fillWaiting();
  }

  clearAll() {
    for (const [key, person] of [...this.people]) {
      if (!person.npc) this.#remove(key, false);
    }
    this.waiting.clear();
    this.pendingBubbles.clear();
  }

  snapshot() {
    const seated = [...this.people.values()]
      .filter((person) => !person.transient && !person.npc)
      .sort((left, right) => left.seat.index - right.seat.index)
      .map((person) => ({
        platform: person.viewer.platform,
        username: person.viewer.username,
        seatLabel: `${person.seat.row + 1}排${person.seat.number}座`,
        seatIndex: person.seat.index,
      }));
    return {
      count: seated.length,
      waitingCount: this.waiting.size,
      seated,
    };
  }

  labels() {
    return [...this.people.values()]
      .sort((left, right) => left.seat.index - right.seat.index)
      .map((person) => audienceDisplayName(person.viewer));
  }

  npcState() {
    const npcs = [...this.people.values()].filter((person) => person.npc);
    const rowCounts = Array.from({ length: ROWS }, (_, row) =>
      npcs.filter((person) => person.seat.row === row).length);
    return {
      enabled: this.npcsEnabled,
      count: npcs.length,
      rows: [...new Set(npcs.map((person) => person.seat.row))].sort((left, right) => left - right),
      rowCounts,
      names: npcs.map((person) => person.viewer.username),
    };
  }

  setNpcsEnabled(enabled) {
    const next = Boolean(enabled);
    if (next === this.npcsEnabled) return this.npcsEnabled;
    this.npcsEnabled = next;
    if (next) {
      this.#seedNpcs();
    } else {
      for (const [key, person] of [...this.people]) {
        if (person.npc) this.#remove(key, false);
      }
      this.#fillWaiting();
    }
    return this.npcsEnabled;
  }

  toggleNpcs() {
    return this.setNpcsEnabled(!this.npcsEnabled);
  }

  labelState() {
    const people = [...this.people.values()];
    const labels = people.map((person) => person.label);
    const sizes = labels
      .map((label) => Number(label.userData.screenFontPx))
      .filter(Number.isFinite);
    const viewerSeat = this.getViewerSeat?.();
    const previousRow = viewerSeat ? viewerSeat.row - 1 : null;
    return {
      maxScreenFontPx: sizes.length ? Math.max(...sizes) : 0,
      minScreenFontPx: sizes.length ? Math.min(...sizes) : 0,
      depthTestCount: labels.filter((label) => label.material.depthTest).length,
      previousRowOccludedCount: people.filter((person) => (
        person.seat.row === previousRow && person.label.material.depthTest
      )).length,
      previousRowVisibleCount: people.filter((person) => (
        person.seat.row === previousRow && !person.label.material.depthTest
      )).length,
      maxPreviousRowHorizontalErrorPx: Math.max(
        0,
        ...people
          .filter((person) => person.seat.row === previousRow)
          .map((person) => Number(person.label.userData.horizontalErrorPx) || 0),
      ),
      viewerRow: viewerSeat?.row ?? null,
      allSizesMatchRows: people.every((person) => (
        Math.abs(person.label.userData.screenFontPx - labelScreenFontPx(person.seat.row)) < 0.01
      )),
      color: labels[0]?.userData.textColor ?? null,
      updateCount: this.labelUpdateCount,
    };
  }

  bubbleState() {
    const bubbles = [...this.people.values()]
      .map((person) => person.bubble)
      .filter(Boolean);
    return {
      count: bubbles.length,
      screenFontPx: bubbles.map((bubble) => bubble.userData.screenFontPx ?? null),
      tailGapPx: bubbles.map((bubble) => bubble.userData.tailGapPx ?? null),
      paddingX: bubbles.map((bubble) => bubble.userData.paddingX ?? null),
      paddingY: bubbles.map((bubble) => bubble.userData.paddingY ?? null),
      backgroundAlpha: bubbles.map((bubble) => bubble.userData.backgroundAlpha ?? null),
    };
  }

  speak(viewer, content) {
    const normalized = normalizeAudienceViewer(viewer);
    const message = String(content || '').trim();
    if (!normalized || !message) return false;
    const personKey = this.#findPersonKey(normalized);
    if (personKey) {
      this.#showBubble(this.people.get(personKey), message);
      return true;
    }
    const pendingKey = audienceViewerKey(normalized);
    if (!pendingKey) return false;
    if (this.pendingBubbles.size >= 100) {
      this.pendingBubbles.delete(this.pendingBubbles.keys().next().value);
    }
    this.pendingBubbles.set(pendingKey, {
      viewer: normalized,
      content: message,
      expiresAt: Date.now() + BUBBLE_PENDING_MS,
    });
    return false;
  }

  showEphemeral(viewer, content) {
    const normalized = normalizeAudienceViewer(viewer);
    const message = String(content || '').trim();
    if (!normalized || normalized.platform !== 'mock' || !message) return false;
    const key = `mock:transient:${++this.ephemeralCounter}`;
    const seat = pickRandomFreeSeat(SEATS, TAKEN, {
      random: this.random,
      excluded: this.getExcludedSeatIndices(),
    });
    if (!seat) return false;
    TAKEN.add(seat.index);
    const person = this.#createPerson(key, normalized, seat);
    person.transient = true;
    person.removeAt = Date.now() + 320 + BUBBLE_DURATION_MS;
    this.people.set(key, person);
    this.onSeatChange({ seat, occupied: true, viewer: normalized });
    this.#showBubbleSoon(person, message, 320);
    return true;
  }

  bubbles() {
    return [...this.people.values()]
      .filter((person) => person.bubble && person.bubbleExpiresAt > Date.now())
      .map((person) => ({
        username: person.viewer.username,
        content: person.bubble.userData.content,
        seatIndex: person.seat.index,
        topY: person.bubble.userData.topY,
      }));
  }

  #assign(key, viewer, excluded) {
    const seat = pickRandomFreeSeat(SEATS, TAKEN, {
      random: this.random,
      excluded: [...excluded, ...this.getExcludedSeatIndices()],
    });
    if (!seat) return null;
    if (this.people.has(key)) return this.people.get(key).seat;
    this.waiting.delete(key);
    TAKEN.add(seat.index);
    const person = this.#createPerson(key, viewer, seat);
    this.people.set(key, person);
    this.onSeatChange({ seat, occupied: true, viewer });
    this.#flushPendingBubbles();
    return seat;
  }

  #seedNpcs() {
    for (let row = 0; row < ROWS; row++) {
      const pool = SEATS.filter((seat) => seat.row === row && !TAKEN.has(seat.index));
      const count = row < FULL_NPC_ROWS ? pool.length : Math.min(NPCS_PER_ROW, pool.length);
      for (let index = 0; index < count; index++) {
        const seatIndex = Math.floor(this.random() * pool.length);
        const [seat] = pool.splice(seatIndex, 1);
        const viewer = {
          platform: 'mock',
          username: audienceNpcName(this.random),
          platformUserId: '',
          presenceId: '',
          eventId: '',
        };
        const key = `npc:${row + 1}:${seat.number}`;
        TAKEN.add(seat.index);
        const person = this.#createPerson(key, viewer, seat);
        person.npc = true;
        this.people.set(key, person);
        this.onSeatChange({ seat, occupied: true, viewer });
      }
    }
  }

  #createPerson(key, viewer, seat) {
    const height = 0.94 + Math.random() * 0.06;
    const width = 0.9 + Math.random() * 0.2;
    const root = new THREE.Group();
    root.userData.viewerKey = key;
    root.position.copy(seat.position);
    root.rotation.y = seat.angle;

    const body = new THREE.Mesh(this.bodyGeometry, pick(this.clothesMaterials));
    body.scale.set(width, height, 1);
    const torsoHeight = 0;
    body.position.set(0, torsoHeight, 0);
    const head = new THREE.Mesh(this.headGeometry, pick(this.hairMaterials));
    const headCenterY = HEAD_TOP * height - 0.105;
    const turn = (Math.random() - 0.5) * 0.3;
    const tilt = (Math.random() - 0.5) * 0.12;
    head.position.set(0, headCenterY, -0.02);
    head.rotation.set(tilt, turn, 0, 'YXZ');
    const headY = HEAD_TOP * height;
    const labelY = headY + LABEL_HEAD_GAP + seat.row * LABEL_ROW_LIFT;
    const label = createLabelSprite(viewer, labelY);
    label.userData.headY = headY;
    label.userData.headCenterY = headCenterY;
    root.add(body, head, label);
    this.group.add(root);
    this.#markLabelsDirty(0.5);
    return {
      key, viewer, seat, root, body, head, label, height, width, turn, tilt,
      bubble: null, bubbleExpiresAt: 0, bubbleShowTimer: null,
      transient: false, removeAt: 0,
    };
  }

  #findKey(viewer) {
    const normalized = normalizeAudienceViewer(viewer);
    if (!normalized) return '';
    const personKey = this.#findPersonKey(normalized);
    if (personKey) return personKey;
    for (const [key, waiting] of this.waiting) {
      if (waiting.platform === normalized.platform
        && waiting.username.toLocaleLowerCase() === normalized.username.toLocaleLowerCase()) return key;
    }
    return '';
  }

  #findPersonKey(normalized) {
    const direct = audienceViewerKey(normalized);
    if (this.people.has(direct)) return direct;
    for (const [key, person] of this.people) {
      if (person.npc) continue;
      if (person.viewer.platform !== normalized.platform) continue;
      if (normalized.platformUserId && person.viewer.platformUserId
        && normalized.platformUserId !== person.viewer.platformUserId) continue;
      if (person.viewer.username.toLocaleLowerCase()
        === normalized.username.toLocaleLowerCase()) return key;
    }
    return '';
  }

  #showBubble(person, content, durationMs = BUBBLE_DURATION_MS) {
    if (!person) return;
    this.#removeBubble(person);
    const y = person.label.position.y + person.label.scale.y;
    const bubble = createBubbleSprite(content, y);
    bubble.userData.content = content.replace(/\s+/g, ' ').trim().slice(0, 96);
    person.bubble = bubble;
    person.bubbleExpiresAt = Date.now() + durationMs;
    person.root.add(bubble);
    this.#markLabelsDirty(0.35);
  }

  #showBubbleSoon(person, content, delayMs) {
    if (!person) return;
    if (person.bubbleShowTimer !== null) clearTimeout(person.bubbleShowTimer);
    person.bubbleShowTimer = setTimeout(() => {
      person.bubbleShowTimer = null;
      if (this.people.get(person.key) !== person) return;
      this.#showBubble(person, content);
    }, Math.max(0, delayMs));
  }

  #removeBubble(person) {
    if (person.bubbleShowTimer !== null) {
      clearTimeout(person.bubbleShowTimer);
      person.bubbleShowTimer = null;
    }
    if (!person.bubble) return;
    person.root.remove(person.bubble);
    person.bubble.material.map?.dispose();
    person.bubble.material.dispose();
    person.bubble = null;
    person.bubbleExpiresAt = 0;
  }

  #flushPendingBubbles() {
    const now = Date.now();
    for (const [key, pending] of [...this.pendingBubbles]) {
      if (pending.expiresAt <= now) {
        this.pendingBubbles.delete(key);
        continue;
      }
      const personKey = this.#findPersonKey(pending.viewer);
      if (!personKey) continue;
      this.#showBubbleSoon(this.people.get(personKey), pending.content, 320);
      this.pendingBubbles.delete(key);
    }
  }

  #sweepBubbles(now) {
    for (const [key, person] of [...this.people]) {
      if (person.transient && person.removeAt <= now) {
        this.#remove(key, true);
        continue;
      }
      if (person.bubble && person.bubbleExpiresAt <= now) this.#removeBubble(person);
    }
    for (const [key, pending] of this.pendingBubbles) {
      if (pending.expiresAt <= now) this.pendingBubbles.delete(key);
    }
  }

  #markLabelsDirty(holdSeconds = 0.35) {
    this.labelsDirty = true;
    this.labelUpdateHold = Math.max(this.labelUpdateHold, holdSeconds);
  }

  #cameraViewChanged(camera) {
    const view = this.cameraView;
    const p = camera.position;
    const q = camera.quaternion;
    const width = window.innerWidth;
    const height = window.innerHeight;
    const changed = !view.valid
      || Math.abs(view.x - p.x) > 0.00001
      || Math.abs(view.y - p.y) > 0.00001
      || Math.abs(view.z - p.z) > 0.00001
      || Math.abs(view.qx - q.x) > 0.00001
      || Math.abs(view.qy - q.y) > 0.00001
      || Math.abs(view.qz - q.z) > 0.00001
      || Math.abs(view.qw - q.w) > 0.00001
      || Math.abs(view.fov - camera.fov) > 0.00001
      || view.width !== width
      || view.height !== height;
    if (!changed) return false;
    view.valid = true;
    view.x = p.x;
    view.y = p.y;
    view.z = p.z;
    view.qx = q.x;
    view.qy = q.y;
    view.qz = q.z;
    view.qw = q.w;
    view.fov = camera.fov;
    view.width = width;
    view.height = height;
    return true;
  }

  #updateLabels(camera, dt) {
    const viewerSeat = this.getViewerSeat?.();
    const previousRow = viewerSeat ? viewerSeat.row - 1 : null;
    const pixelsPerRadian = window.innerHeight
      / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) * 0.5));
    for (const person of this.people.values()) {
      person.label.getWorldPosition(this.labelWorldPosition);
      const distance = Math.max(0.8, camera.position.distanceTo(this.labelWorldPosition));
      const far = THREE.MathUtils.clamp((distance - 4) / 24, 0, 1);
      const currentScreenFontPx = labelScreenFontPx(person.seat.row);
      const spritePixels = currentScreenFontPx * LABEL_CANVAS_HEIGHT / LABEL_FONT_PX;
      const angularHeight = spritePixels / pixelsPerRadian;
      const worldHeight = distance * angularHeight;
      const occludeBehindHead = person.seat.row === previousRow;
      const rowAhead = viewerSeat ? Math.max(0, viewerSeat.row - person.seat.row) : null;
      const normalY = person.label.userData.headY
        + LABEL_HEAD_GAP
        + (rowAhead ?? person.seat.row) * LABEL_ROW_LIFT;
      person.label.position.y = occludeBehindHead
        ? person.label.userData.headCenterY - worldHeight * 0.5
        : normalY;
      person.label.position.x = 0;
      person.label.position.z = occludeBehindHead ? -0.13 : -0.02;
      if (occludeBehindHead) {
        person.head.getWorldPosition(this.headWorldPosition);
        person.label.getWorldPosition(this.labelWorldPosition);
        this.headCameraPosition.copy(this.headWorldPosition).applyMatrix4(camera.matrixWorldInverse);
        this.labelCameraPosition.copy(this.labelWorldPosition).applyMatrix4(camera.matrixWorldInverse);
        const headDepth = Math.max(0.001, -this.headCameraPosition.z);
        const labelDepth = Math.max(0.001, -this.labelCameraPosition.z);
        const targetCameraX = this.headCameraPosition.x * labelDepth / headDepth;
        const correction = targetCameraX - this.labelCameraPosition.x;
        this.cameraRightVector.set(1, 0, 0).applyQuaternion(camera.quaternion);
        this.labelWorldPosition.addScaledVector(this.cameraRightVector, correction);
        person.root.worldToLocal(this.labelWorldPosition);
        person.label.position.copy(this.labelWorldPosition);
        person.label.getWorldPosition(this.labelWorldPosition);
        this.headCameraPosition.copy(this.headWorldPosition).project(camera);
        this.labelCameraPosition.copy(this.labelWorldPosition).project(camera);
        person.label.userData.horizontalErrorPx = Math.abs(
          this.headCameraPosition.x - this.labelCameraPosition.x,
        ) * window.innerWidth * 0.5;
      } else {
        person.label.userData.horizontalErrorPx = 0;
      }
      if (person.label.material.depthTest) {
        person.label.material.depthTest = false;
        person.label.material.needsUpdate = true;
      }
      const targetOpacity = occludeBehindHead
        ? 0.9
        : THREE.MathUtils.lerp(0.96, 0.74, far);
      const previousOpacity = Number(person.label.material.opacity);
      person.label.material.opacity = Number.isFinite(previousOpacity)
        ? THREE.MathUtils.lerp(
          previousOpacity,
          targetOpacity,
          1 - Math.exp(-Math.max(0, dt) * LABEL_CHANGE_RATE),
        )
        : targetOpacity;
      person.label.userData.screenFontPx = currentScreenFontPx;
      person.label.scale.set(
        worldHeight * person.label.userData.aspect,
        worldHeight,
        1,
      );
      if (person.bubble) {
        const bubblePixels = BUBBLE_SCREEN_FONT_PX
          * person.bubble.userData.canvasHeight / BUBBLE_FONT_PX;
        const bubbleWorldHeight = distance * bubblePixels / pixelsPerRadian;
        const tailGap = distance * BUBBLE_TAIL_GAP_PX / pixelsPerRadian;
        person.bubble.scale.set(
          bubbleWorldHeight * person.bubble.userData.aspect,
          bubbleWorldHeight,
          1,
        );
        person.bubble.position.y = Math.min(
          person.label.position.y + person.label.scale.y + tailGap,
          SCREEN.bottom - bubbleWorldHeight - 0.04,
        );
        person.bubble.userData.topY = person.bubble.position.y + bubbleWorldHeight;
        person.bubble.userData.screenFontPx = BUBBLE_SCREEN_FONT_PX;
        person.bubble.userData.tailGapPx = BUBBLE_TAIL_GAP_PX;
      }
    }
  }

  #remove(key, fillWaiting) {
    const person = this.people.get(key);
    if (!person) return null;
    this.people.delete(key);
    TAKEN.delete(person.seat.index);
    this.group.remove(person.root);
    this.#removeBubble(person);
    person.label.material.map?.dispose();
    person.label.material.dispose();
    this.onSeatChange({ seat: person.seat, occupied: false, viewer: person.viewer });
    if (fillWaiting) this.#fillWaiting();
    return person;
  }

  #fillWaiting(excluded = this.getExcludedSeatIndices()) {
    for (const [key, viewer] of [...this.waiting]) {
      const seat = this.#assign(key, viewer, excluded);
      if (!seat) break;
    }
  }

  update(dt, camera = null) {
    this.nextBubbleSweep -= dt;
    if (this.nextBubbleSweep <= 0) {
      this.nextBubbleSweep = 0.35;
      this.#sweepBubbles(Date.now());
    }
    if (camera) {
      if (this.#cameraViewChanged(camera)) this.#markLabelsDirty(0.35);
      this.labelUpdateHold = Math.max(0, this.labelUpdateHold - dt);
      if (this.people.size && (this.labelsDirty || this.labelUpdateHold > 0)) {
        this.#updateLabels(camera, dt);
        this.labelsDirty = false;
        this.labelUpdateCount += 1;
      }
    }
    if (reducedMotion.matches || !this.people.size) return;
    this.nextShift -= dt;
    if (this.nextShift > 0) return;
    this.nextShift = 1.5 + Math.random() * 3;
    const people = [...this.people.values()];
    const person = people[Math.floor(Math.random() * people.length)];
    gsap.to(person, {
      turn: (Math.random() - 0.5) * 0.6,
      tilt: (Math.random() - 0.5) * 0.14,
      duration: 0.9 + Math.random() * 0.6,
      ease: 'power2.inOut',
      onUpdate: () => {
        person.head.rotation.x = person.tilt;
        person.head.rotation.y = person.turn;
      },
    });
  }
}
