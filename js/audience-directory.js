const PLATFORM_LABELS = Object.freeze({
  douyin: '抖',
  bilibili: 'B',
  mock: '模拟',
});

function normalizedText(value, max) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

export function normalizeAudienceViewer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const platform = normalizedText(value.platform, 16).toLowerCase();
  if (!PLATFORM_LABELS[platform]) return null;
  const username = normalizedText(value.username, 100);
  if (!username) return null;
  return {
    platform,
    username,
    platformUserId: normalizedText(value.platformUserId, 128),
    presenceId: normalizedText(value.presenceId, 64),
    eventId: normalizedText(value.eventId, 128),
  };
}

export function audienceViewerKey(viewer) {
  const normalized = normalizeAudienceViewer(viewer);
  if (!normalized) return '';
  if (normalized.presenceId) return `${normalized.platform}:presence:${normalized.presenceId}`;
  return normalized.platformUserId
    ? `${normalized.platform}:id:${normalized.platformUserId}`
    : `${normalized.platform}:name:${normalized.username.toLocaleLowerCase()}`;
}

export function audiencePlatformPrefix(platform) {
  return PLATFORM_LABELS[String(platform || '').toLowerCase()] || '?';
}

export function audienceDisplayName(viewer, maxCharacters = 20) {
  const normalized = normalizeAudienceViewer(viewer);
  if (!normalized) return '';
  const characters = [...normalized.username];
  const name = characters.length > maxCharacters
    ? `${characters.slice(0, maxCharacters).join('')}…`
    : normalized.username;
  return `[${audiencePlatformPrefix(normalized.platform)}]${name}`;
}

export function audienceSeatPriority(seat) {
  const row = Number(seat?.row);
  const number = Number(seat?.number);
  if (!Number.isFinite(row) || !Number.isFinite(number)) return 0;
  const center = number >= 5 && number <= 18;
  if (row <= 7) return center ? 0 : 1;
  if (row <= 9) return center ? 2 : 3;
  return center ? 4 : 5;
}

export function pickRandomFreeSeat(seats, occupied, {
  random = Math.random,
  excluded = [],
} = {}) {
  const blocked = occupied instanceof Set ? occupied : new Set(occupied || []);
  const excludedIndices = new Set(excluded || []);
  const free = seats.filter((seat) => !blocked.has(seat.index) && !excludedIndices.has(seat.index));
  if (!free.length) return null;
  let priority = Number.POSITIVE_INFINITY;
  let preferred = [];
  for (const seat of free) {
    const next = audienceSeatPriority(seat);
    if (next < priority) {
      priority = next;
      preferred = [seat];
    } else if (next === priority) {
      preferred.push(seat);
    }
  }
  const sample = Math.max(0, Math.min(0.999999999, Number(random()) || 0));
  return preferred[Math.floor(sample * preferred.length)];
}
