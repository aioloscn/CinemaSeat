import * as THREE from 'three/webgpu';
import { vec3, positionWorld, normalWorld } from 'three/tsl';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { SCREEN, SEATS, TAKEN } from './layout.js';
import { lit } from './light.js';
import {
  audienceDisplayName,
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

function materialFor(palette) {
  const material = new THREE.MeshBasicNodeMaterial();
  const color = pick(palette);
  material.colorNode = lit(vec3(color[0], color[1], color[2]), positionWorld, normalWorld);
  return material;
}

function createLabelTexture(label) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  const font = '600 38px Inter, "Segoe UI", sans-serif';
  context.font = font;
  const width = Math.max(160, Math.ceil(context.measureText(label).width + 54));
  canvas.width = width;
  canvas.height = 96;
  context.font = font;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillStyle = 'rgba(5, 4, 4, 0.78)';
  context.beginPath();
  context.roundRect(2, 8, canvas.width - 4, canvas.height - 16, 24);
  context.fill();
  context.strokeStyle = 'rgba(255, 240, 225, 0.18)';
  context.lineWidth = 2;
  context.stroke();
  context.fillStyle = '#f3ede6';
  context.fillText(label, canvas.width / 2, canvas.height / 2 + 1);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  return texture;
}

function createLabelSprite(viewer, y) {
  const texture = createLabelTexture(audienceDisplayName(viewer));
  const material = new THREE.SpriteNodeMaterial({
    map: texture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(material);
  const worldHeight = 0.18;
  sprite.position.set(0, y, -0.02);
  sprite.scale.set(worldHeight * texture.image.width / texture.image.height, worldHeight, 1);
  sprite.center.set(0.5, 0);
  sprite.renderOrder = 20;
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
  const font = '600 34px Inter, "Segoe UI", sans-serif';
  const lineHeight = 44;
  const paddingX = 26;
  const paddingY = 20;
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
  context.fillStyle = 'rgba(5, 4, 4, 0.32)';
  context.beginPath();
  context.roundRect(5, 6, canvas.width - 10, canvas.height - tailHeight - 8, 24);
  context.fill();
  context.fillStyle = 'rgba(248, 244, 238, 0.96)';
  context.beginPath();
  context.roundRect(2, 2, canvas.width - 4, canvas.height - tailHeight - 4, 24);
  context.fill();
  context.beginPath();
  context.moveTo(canvas.width / 2 - 12, canvas.height - tailHeight - 2);
  context.lineTo(canvas.width / 2, canvas.height);
  context.lineTo(canvas.width / 2 + 12, canvas.height - tailHeight - 2);
  context.closePath();
  context.fill();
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
  sprite.userData.topY = y + BUBBLE_WORLD_HEIGHT;
  return sprite;
}

export class Audience {
  constructor({
    onSeatChange = () => {},
    getExcludedSeatIndices = () => [],
    random = Math.random,
  } = {}) {
    this.group = new THREE.Group();
    this.people = new Map();
    this.waiting = new Map();
    this.pendingBubbles = new Map();
    this.ephemeralCounter = 0;
    this.onSeatChange = onSeatChange;
    this.getExcludedSeatIndices = getExcludedSeatIndices;
    this.random = random;
    this.nextShift = 2;
    this.nextBubbleSweep = 0;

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
      if (!this.people.get(key)?.transient && !desired.has(key)) this.#remove(key, false);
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
      if (person.viewer.platform === normalizedPlatform) this.#remove(key, false);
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
    for (const key of [...this.people.keys()]) this.#remove(key, false);
    this.waiting.clear();
    this.pendingBubbles.clear();
  }

  snapshot() {
    const seated = [...this.people.values()]
      .filter((person) => !person.transient)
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
    const headY = HEAD_TOP * height - 0.105;
    const turn = (Math.random() - 0.5) * 0.3;
    const tilt = (Math.random() - 0.5) * 0.12;
    head.position.set(0, headY, -0.02);
    head.rotation.set(tilt, turn, 0, 'YXZ');
    const label = createLabelSprite(viewer, HEAD_TOP * height + 0.2);
    root.add(body, head, label);
    this.group.add(root);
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
    const y = Math.min(
      HEAD_TOP * person.height + 0.46,
      SCREEN.bottom - BUBBLE_WORLD_HEIGHT - 0.18,
    );
    const bubble = createBubbleSprite(content, y);
    bubble.userData.content = content.replace(/\s+/g, ' ').trim().slice(0, 96);
    person.bubble = bubble;
    person.bubbleExpiresAt = Date.now() + durationMs;
    person.root.add(bubble);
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

  update(dt) {
    this.nextBubbleSweep -= dt;
    if (this.nextBubbleSweep <= 0) {
      this.nextBubbleSweep = 0.35;
      this.#sweepBubbles(Date.now());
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
