import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import {
  CinemaLearningService,
  defaultLearningConfig,
} from '../electron/cinema-asr-service.mjs';

function readWave(buffer) {
  if (buffer.subarray(0, 4).toString('ascii') !== 'RIFF'
    || buffer.subarray(8, 12).toString('ascii') !== 'WAVE') {
    throw new Error('Input must be a WAV file');
  }
  let sampleRate = 0;
  let channels = 0;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const id = buffer.subarray(offset, offset + 4).toString('ascii');
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      channels = buffer.readUInt16LE(body + 2);
      sampleRate = buffer.readUInt32LE(body + 4);
    }
    if (id === 'data') {
      return {
        sampleRate,
        channels,
        pcm: buffer.subarray(body, Math.min(buffer.length, body + size)),
      };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV file has no data chunk');
}

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const wavPath = resolve(
  process.argv[2]
    || join(projectRoot, '.local', 'sources', 'whisper.cpp-1.9.6', 'samples', 'jfk.wav'),
);
const audio = readWave(await readFile(wavPath));
const config = defaultLearningConfig();
let finish;
const cueReceived = new Promise((resolveCue) => {
  finish = resolveCue;
});
const service = new CinemaLearningService({
  ...config,
  vocabularyPath: join(projectRoot, 'data', 'exam-vocabulary.json'),
  onStatus: (status) => console.log('status', status.state, status.message),
  onCue: (cue) => {
    console.log(JSON.stringify(cue, null, 2));
    finish();
  },
});
await service.init();
service.setPlaybackAllowed(true);
service.setActive(true);
const accepted = service.acceptAudio({
  playbackId: 1,
  sequence: 1,
  startSeconds: 0,
  sampleRate: audio.sampleRate,
  channels: audio.channels,
  pcm: audio.pcm,
  observedAtMs: Date.now(),
});
if (!accepted) {
  await service.stop();
  throw new Error('The test audio did not reach the recognizer');
}
let timeout = 0;
try {
  await Promise.race([
    cueReceived,
    new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error('Timed out waiting for a vocabulary cue')),
        45_000,
      );
    }),
  ]);
} finally {
  clearTimeout(timeout);
  await service.stop();
}
