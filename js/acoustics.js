// Seat-aware acoustics shared by the browser demo and the Electron guest preload.
export const ACOUSTIC_PROFILE_VERSION = 1;

export const ACOUSTIC_SPEAKERS = Object.freeze([
  Object.freeze([-3.6, 4.91, 0.3]),
  Object.freeze([3.6, 4.91, 0.3]),
]);
const SPEAKER_HEIGHT = 4.91;
const SPEAKER_Z = 0.3;

export const AUDITORIUM_ACOUSTICS = Object.freeze({
  halfWidth: 9,
  ceiling: 10.4,
  back: 26.6,
  rowFront: 10.4,
  speedOfSound: 343,
});

const REFLECTION_KINDS = Object.freeze([
  Object.freeze({ id: 'left-wall', reflectivity: 0.26 }),
  Object.freeze({ id: 'right-wall', reflectivity: 0.26 }),
  Object.freeze({ id: 'ceiling', reflectivity: 0.2 }),
  Object.freeze({ id: 'back-wall', reflectivity: 0.15 }),
]);

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function point3(value, fallback) {
  if (!Array.isArray(value) || value.length < 3) return [...fallback];
  return value.slice(0, 3).map((part, index) => (
    Number.isFinite(Number(part)) ? Number(part) : fallback[index]
  ));
}

const distance = (left, right) => Math.hypot(
  left[0] - right[0],
  left[1] - right[1],
  left[2] - right[2],
);

function reflectedPoint(speaker, kind, room) {
  if (kind === 'left-wall') return [-2 * room.halfWidth - speaker[0], speaker[1], speaker[2]];
  if (kind === 'right-wall') return [2 * room.halfWidth - speaker[0], speaker[1], speaker[2]];
  if (kind === 'ceiling') return [speaker[0], 2 * room.ceiling - speaker[1], speaker[2]];
  return [speaker[0], speaker[1], 2 * room.back - speaker[2]];
}

function speakersAtSpread(spread) {
  const width = Math.max(0, Math.min(8, Number(spread) || 3.6));
  return [
    [-width, SPEAKER_HEIGHT, SPEAKER_Z],
    [width, SPEAKER_HEIGHT, SPEAKER_Z],
  ];
}

export function buildAcousticProfile(position, { speakerSpread = 3.6 } = {}) {
  const listener = point3(position, [0, 1.3, 20]);
  const speakers = speakersAtSpread(speakerSpread);
  const lateralRatio = clamp(Math.abs(listener[0]) / AUDITORIUM_ACOUSTICS.halfWidth, 0, 1);
  const sideZone = Math.round(
    clamp(listener[0] / AUDITORIUM_ACOUSTICS.halfWidth, -1, 1) * 4,
  );
  const rowRatio = clamp(
    (listener[2] - AUDITORIUM_ACOUSTICS.rowFront)
      / (AUDITORIUM_ACOUSTICS.back - AUDITORIUM_ACOUSTICS.rowFront),
    0,
    1,
  );
  const direct = speakers.map((speaker, channel) => {
    const speakerDistance = distance(listener, speaker);
    return {
      channel,
      position: [...speaker],
      distance: Math.round(speakerDistance * 1000) / 1000,
      cutoffHz: Math.round(clamp(20000 - speakerDistance * 160, 12000, 20000)),
    };
  });
  const reflections = [];
  for (let channel = 0; channel < speakers.length; channel++) {
    const speaker = speakers[channel];
    const directDistance = direct[channel].distance;
    for (const reflection of REFLECTION_KINDS) {
      const reflected = reflectedPoint(speaker, reflection.id, AUDITORIUM_ACOUSTICS);
      const reflectedDistance = distance(listener, reflected);
      const extraDistance = Math.max(0, reflectedDistance - directDistance);
      reflections.push({
        channel,
        kind: reflection.id,
        position: reflected.map((part) => Math.round(part * 1000) / 1000),
        delaySeconds: Math.round(clamp(
          extraDistance / AUDITORIUM_ACOUSTICS.speedOfSound,
          0.003,
          0.12,
        ) * 10000) / 10000,
        gain: Math.round(
          reflection.reflectivity / (1 + extraDistance * 0.28) * 1000,
        ) / 1000,
        cutoffHz: Math.round(clamp(19000 - extraDistance * 700, 3500, 14000)),
      });
    }
  }
  const rowZone = Math.round(rowRatio * 10);
  return {
    version: ACOUSTIC_PROFILE_VERSION,
    seat: {
      rowRatio: Math.round(rowRatio * 1000) / 1000,
      lateralRatio: Math.round(lateralRatio * 1000) / 1000,
      zoneKey: `r${rowZone}-s${sideZone}`,
    },
    direct,
    reflections,
    reverb: {
      key: `r${rowZone}-s${sideZone}`,
      predelaySeconds: Math.round((0.012 + rowRatio * 0.008 + lateralRatio * 0.004) * 10000) / 10000,
      decaySeconds: Math.round((1.15 + rowRatio * 0.25 + lateralRatio * 0.1) * 1000) / 1000,
      dampingHz: Math.round(clamp(9000 - rowRatio * 1000 - lateralRatio * 500, 7500, 9000)),
      wetGain: Math.round((0.12 + rowRatio * 0.035 + lateralRatio * 0.025) * 1000) / 1000,
      balance: Math.round(clamp(listener[0] / AUDITORIUM_ACOUSTICS.halfWidth, -1, 1) * 80) / 1000,
    },
  };
}
