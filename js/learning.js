const CUE_TTL_MS = 11_000;
const WORD_COOLDOWN_MS = 10 * 60 * 1000;
const SLOT_COUNT = 5;
const SLOT_TICK_MS = 200;

function normalizedWord(value) {
  return String(value || '').trim().toLowerCase();
}

function tagLabels(value) {
  return Array.isArray(value)
    ? value.map((tag) => String(tag || '').trim()).filter(Boolean)
    : [];
}

export class LearningPanel {
  constructor({
    panel,
    statusHint,
    status,
    statusText,
    list,
    getStatus,
    onStatus,
    onCue,
    onStatusApplied = null,
  }) {
    this.panel = panel;
    this.statusHint = statusHint;
    this.status = status;
    this.statusText = statusText;
    this.list = list;
    this.getStatus = getStatus;
    this.onStatus = onStatus;
    this.onCue = onCue;
    this.onStatusApplied = onStatusApplied;
    this.unsubscribeStatus = null;
    this.unsubscribeCue = null;
    this.tickTimer = 0;
    this.active = false;
    this.recentWords = new Map();
    this.slots = Array.from({ length: SLOT_COUNT }, (_value, index) => ({
      index,
      node: null,
      key: '',
      expiresAt: 0,
      card: null,
    }));
    this.stats = {
      statusUpdates: 0,
      cues: 0,
      visibleMatches: 0,
      skippedForFullSlots: 0,
      skippedByCooldown: 0,
      cooldownMinutes: WORD_COOLDOWN_MS / 60_000,
      lastState: 'starting',
    };
    window.cinemaLearningStats = this.stats;
  }

  async init() {
    for (const slot of this.slots) {
      const node = document.createElement('div');
      node.className = 'learning-slot';
      node.dataset.slot = String(slot.index + 1);
      slot.node = node;
    }
    this.list.replaceChildren(...this.slots.map((slot) => slot.node));
    this.unsubscribeStatus = this.onStatus?.((payload) => this.applyStatus(payload)) || null;
    this.unsubscribeCue = this.onCue?.((payload) => this.showCue(payload)) || null;
    try {
      const status = await this.getStatus?.();
      if (status) this.applyStatus(status);
    } catch {}
  }

  applyStatus(payload) {
    if (!payload || typeof payload !== 'object') return;
    const state = String(payload.state || 'idle');
    const message = String(payload.message || '本地生词识别');
    this.active = Boolean(payload.active);
    this.stats.statusUpdates += 1;
    this.stats.lastState = state;
    this.statusHint.hidden = false;
    this.statusHint.dataset.state = state;
    this.statusHint.title = message;
    this.statusHint.classList.toggle('is-persistent', this.active);
    this.panel.classList.toggle('is-persistent', this.active);
    this.status.textContent = '生词';
    this.statusText.textContent = {
      idle: '已启用',
      ready: '已就绪',
      off: payload.playbackAllowed ? 'Ctrl+Shift+L 开启' : '当前影片未启用',
      starting: '模型加载中',
      transcribing: '识别中',
      unavailable: '不可用',
      error: '识别异常',
      disabled: '已关闭',
    }[state] || message;
    this.onStatusApplied?.(payload);
    if (!this.active) this.clearSlots();
  }

  showCue(payload) {
    if (!this.active) return;
    const words = Array.isArray(payload?.words) ? payload.words : [];
    const now = Date.now();
    for (const [key, expiresAt] of this.recentWords) {
      if (expiresAt <= now) this.recentWords.delete(key);
    }
    let generated = 0;
    for (const word of words) {
      const key = normalizedWord(word?.word);
      if (!key) continue;
      if ((this.recentWords.get(key) || 0) > now) {
        this.stats.skippedByCooldown += 1;
        continue;
      }
      if (this.slots.some((slot) => slot.key === key)) continue;
      const slot = this.slots.find((candidate) => !candidate.key);
      if (!slot) {
        this.stats.skippedForFullSlots += 1;
        continue;
      }
      this.fillSlot(slot, {
        key,
        word: String(word.word || '').trim(),
        phonetic: String(word.phonetic || '').trim(),
        translation: String(word.translation || '').trim(),
        labels: tagLabels(word.labels),
      });
      this.recentWords.set(key, now + WORD_COOLDOWN_MS);
      generated += 1;
    }
    if (!generated) return;
    this.stats.cues += 1;
    this.updateVisibleSlots();
    this.ensureTicker();
  }

  fillSlot(slot, item) {
    const card = document.createElement('article');
    card.className = 'learning-card';

    const head = document.createElement('div');
    head.className = 'learning-card__head';
    const word = document.createElement('strong');
    word.className = 'learning-card__word';
    word.textContent = item.word;
    head.append(word);
    card.append(head);

    if (item.phonetic || item.labels.length) {
      const meta = document.createElement('div');
      meta.className = 'learning-card__meta';
      if (item.phonetic) {
        const phonetic = document.createElement('span');
        phonetic.className = 'learning-card__phonetic';
        phonetic.textContent = `/${item.phonetic.replace(/^\/|\/$/g, '')}/`;
        meta.append(phonetic);
      }
      for (const label of item.labels) {
        const badge = document.createElement('span');
        badge.className = 'learning-card__tag';
        badge.textContent = label;
        meta.append(badge);
      }
      card.append(meta);
    }

    if (item.translation) {
      const translation = document.createElement('p');
      translation.className = 'learning-card__translation';
      translation.textContent = item.translation;
      card.append(translation);
    }

    slot.key = item.key;
    slot.expiresAt = Date.now() + CUE_TTL_MS;
    slot.card = card;
    slot.node.replaceChildren(card);
    slot.node.classList.add('is-filled');
  }

  ensureTicker() {
    if (this.tickTimer) return;
    this.tickTimer = window.setInterval(() => this.tickSlots(), SLOT_TICK_MS);
  }

  tickSlots() {
    const now = Date.now();
    for (const slot of this.slots) {
      if (!slot.key) continue;
      const remaining = slot.expiresAt - now;
      if (remaining <= 0) {
        this.clearSlot(slot);
        continue;
      }
    }
    this.updateVisibleSlots();
    if (!this.slots.some((slot) => slot.key)) {
      clearInterval(this.tickTimer);
      this.tickTimer = 0;
    }
  }

  clearSlot(slot) {
    slot.node.replaceChildren();
    slot.node.classList.remove('is-filled');
    slot.key = '';
    slot.expiresAt = 0;
    slot.card = null;
  }

  clearSlots() {
    for (const slot of this.slots) this.clearSlot(slot);
    clearInterval(this.tickTimer);
    this.tickTimer = 0;
    this.updateVisibleSlots();
  }

  updateVisibleSlots() {
    const visible = this.slots.filter((slot) => slot.key).length;
    this.stats.visibleMatches = visible;
    this.panel.hidden = visible === 0;
    this.panel.classList.toggle('has-words', visible > 0);
  }
}
