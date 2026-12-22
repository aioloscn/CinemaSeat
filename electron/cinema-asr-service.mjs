import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ExamVocabulary, vocabularyStatus } from './cinema-exam-vocabulary.mjs';
import {
  CinemaQwenLexicon,
  defaultQwenConfig,
} from './cinema-qwen-lexicon.mjs';

const TARGET_SAMPLE_RATE = 16_000;
const MIN_PCM_DURATION_SECONDS = 2.4;
const MAX_PCM_DURATION_SECONDS = 12;
const MIN_AUDIO_RMS = 0.0012;
const MAX_QUEUED_CHUNKS = 3;
const SERVER_START_TIMEOUT_MS = 30_000;
const INFERENCE_TIMEOUT_MS = 45_000;
const MODEL_MIN_BYTES = 250 * 1024 * 1024;
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function finiteSeconds(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function payloadBytes(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function alignedInt16(bytes) {
  if (!bytes || bytes.byteLength < 2) return new Int16Array(0);
  const length = Math.floor(bytes.byteLength / 2);
  if (bytes.byteOffset % Int16Array.BYTES_PER_ELEMENT === 0) {
    return new Int16Array(bytes.buffer, bytes.byteOffset, length);
  }
  const copy = bytes.slice(0, length * 2);
  return new Int16Array(copy.buffer, copy.byteOffset, length);
}

function pcmRms(samples) {
  if (!samples.length) return 0;
  let sum = 0;
  for (const sample of samples) {
    const normalized = sample / 32768;
    sum += normalized * normalized;
  }
  return Math.sqrt(sum / samples.length);
}

export function monoPcm16(samples, channels = 1) {
  const channelCount = Math.max(1, Math.trunc(Number(channels)) || 1);
  if (channelCount === 1) return samples;
  const frames = Math.floor(samples.length / channelCount);
  const mono = new Int16Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0;
    const offset = frame * channelCount;
    for (let channel = 0; channel < channelCount; channel++) {
      sum += samples[offset + channel];
    }
    mono[frame] = Math.round(sum / channelCount);
  }
  return mono;
}

export function resamplePcm16(samples, sourceRate, targetRate = TARGET_SAMPLE_RATE) {
  const source = Math.max(1, Math.trunc(Number(sourceRate)) || 1);
  const target = Math.max(1, Math.trunc(Number(targetRate)) || 1);
  if (source === target || !samples.length) return samples;
  const targetLength = Math.max(1, Math.floor(samples.length * target / source));
  const output = new Int16Array(targetLength);
  const ratio = source / target;
  for (let index = 0; index < targetLength; index++) {
    const start = Math.min(samples.length - 1, Math.floor(index * ratio));
    const end = Math.min(
      samples.length,
      Math.max(start + 1, Math.floor((index + 1) * ratio)),
    );
    let sum = 0;
    for (let sampleIndex = start; sampleIndex < end; sampleIndex++) {
      sum += samples[sampleIndex];
    }
    output[index] = Math.round(sum / (end - start));
  }
  return output;
}

export function pcm16ToWave(samples, sampleRate = TARGET_SAMPLE_RATE) {
  const rate = Math.max(8000, Math.min(192_000, Math.trunc(Number(sampleRate)) || TARGET_SAMPLE_RATE));
  const dataLength = samples.length * 2;
  const wave = Buffer.allocUnsafe(44 + dataLength);
  wave.write('RIFF', 0, 'ascii');
  wave.writeUInt32LE(36 + dataLength, 4);
  wave.write('WAVE', 8, 'ascii');
  wave.write('fmt ', 12, 'ascii');
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(rate, 24);
  wave.writeUInt32LE(rate * 2, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36, 'ascii');
  wave.writeUInt32LE(dataLength, 40);
  Buffer.from(samples.buffer, samples.byteOffset, dataLength).copy(wave, 44);
  return wave;
}

export function waveChunkFromPayload(payload) {
  const sampleRate = Math.trunc(Number(payload?.sampleRate));
  const channels = Math.trunc(Number(payload?.channels)) || 1;
  const bytes = payloadBytes(payload?.pcm);
  if (!bytes || !Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192_000) {
    return {
      ok: false,
      error: '音频格式无效',
    };
  }
  if (channels < 1 || channels > 2) {
    return {
      ok: false,
      error: '音频声道数无效',
    };
  }
  const interleaved = alignedInt16(bytes);
  const mono = monoPcm16(interleaved, channels);
  const durationSeconds = mono.length / sampleRate;
  if (durationSeconds < MIN_PCM_DURATION_SECONDS
    || durationSeconds > MAX_PCM_DURATION_SECONDS) {
    return {
      ok: false,
      error: '音频片段长度无效',
      durationSeconds,
    };
  }
  const rms = pcmRms(mono);
  if (rms < MIN_AUDIO_RMS) {
    return {
      ok: false,
      silent: true,
      durationSeconds,
      rms,
    };
  }
  const resampled = resamplePcm16(mono, sampleRate, TARGET_SAMPLE_RATE);
  return {
    ok: true,
    wav: pcm16ToWave(resampled, TARGET_SAMPLE_RATE),
    durationSeconds,
    rms,
  };
}

export function acceptableWhisperSegments(result) {
  if (!result || !Array.isArray(result.segments)) return [];
  return result.segments.filter((segment) => {
    const noSpeech = Number(segment?.no_speech_prob);
    const logProbability = Number(segment?.avg_logprob);
    if (Number.isFinite(noSpeech) && noSpeech >= 0.55) return false;
    if (Number.isFinite(logProbability) && logProbability < -0.75) return false;
    const text = String(segment?.text || '').trim();
    const spokenWords = text.match(/[A-Za-z]+(?:['’][A-Za-z]+)?/g) || [];
    return spokenWords.length >= 2;
  });
}

export function whisperWords(result) {
  const words = [];
  for (const segment of acceptableWhisperSegments(result)) {
    const segmentStart = finiteSeconds(segment.start);
    if (Array.isArray(segment.words) && segment.words.length) {
      for (const word of segment.words) {
        const text = String(word?.word || '').trim();
        if (!text) continue;
        words.push({
          word: text,
          start: segmentStart + finiteSeconds(word.start),
          end: segmentStart + finiteSeconds(word.end),
          probability: Number(word.probability),
        });
      }
      continue;
    }
    const text = String(segment.text || '').trim();
    for (const match of text.matchAll(/[A-Za-z]+(?:['’][A-Za-z]+)?/g)) {
      words.push({
        word: match[0],
        start: segmentStart,
        end: segmentStart + finiteSeconds(segment.end) - segmentStart,
        probability: 1,
      });
    }
  }
  return words;
}

export function whisperTranscript(result) {
  return acceptableWhisperSegments(result)
    .map((segment) => String(segment.text || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim()
    .slice(0, 240);
}

export function defaultLearningConfig({
  env = process.env,
  localAppData = process.env.LOCALAPPDATA || '',
  projectRoot = PROJECT_ROOT,
} = {}) {
  const appDataRoot = join(localAppData || '.', 'CinemaSeat');
  const localModelPath = join(
    projectRoot,
    '.local',
    'models',
    'whisper',
    'ggml-distil-small.en.bin',
  );
  const legacyModelPath = join(appDataRoot, 'models', 'ggml-distil-small.en.bin');
  const localServerPath = join(
    projectRoot,
    '.local',
    'bin',
    'whisper',
    'Release',
    'whisper-server.exe',
  );
  const legacyServerPath = join(appDataRoot, 'whisper', 'Release', 'whisper-server.exe');
  const modelPath = resolve(
    env.CINEMA_SEAT_WHISPER_MODEL
      || (existsSync(localModelPath) ? localModelPath : legacyModelPath),
  );
  const serverPath = resolve(
    env.CINEMA_SEAT_WHISPER_SERVER
      || (existsSync(localServerPath) ? localServerPath : legacyServerPath),
  );
  const localVadModelPath = join(
    projectRoot,
    '.local',
    'models',
    'whisper',
    'ggml-silero-v5.1.2.bin',
  );
  const legacyVadModelPath = join(appDataRoot, 'models', 'ggml-silero-v5.1.2.bin');
  const vadModelPath = resolve(
    env.CINEMA_SEAT_WHISPER_VAD_MODEL
      || (existsSync(localVadModelPath) ? localVadModelPath : legacyVadModelPath),
  );
  return {
    modelPath,
    serverPath,
    vadModelPath,
    enabled: env.CINEMA_SEAT_LEARNING_ENABLED !== '0',
  };
}

async function freeLoopbackPort() {
  const server = createServer();
  await new Promise((resolveListening, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListening);
  });
  const port = server.address().port;
  await new Promise((resolveClosed) => server.close(resolveClosed));
  return port;
}

export class CinemaLearningService {
  constructor({
    modelPath,
    serverPath,
    vadModelPath = '',
    vocabularyPath,
    enabled = true,
    fetchImpl = globalThis.fetch,
    onStatus = null,
    onCue = null,
    threads = 8,
    qwen = null,
    qwenConfig = defaultQwenConfig(),
  }) {
    this.modelPath = modelPath;
    this.serverPath = serverPath;
    this.vadModelPath = vadModelPath;
    this.vocabularyPath = vocabularyPath;
    this.enabled = Boolean(enabled);
    this.fetchImpl = fetchImpl;
    this.onStatus = onStatus;
    this.onCue = onCue;
    this.qwenStatus = null;
    this.dynamicVocabulary = null;
    this.dynamicEntries = new Map();
    this.playbackContext = null;
    this.qwen = qwen || new CinemaQwenLexicon({
      ...qwenConfig,
      fetchImpl: this.fetchImpl,
      onStatus: (status) => this.handleQwenStatus(status),
      onEntries: (payload) => this.handleQwenEntries(payload),
    });
    this.threads = Math.max(1, Math.min(32, Math.trunc(Number(threads)) || 8));
    this.available = false;
    this.active = false;
    this.playbackAllowed = false;
    this.state = 'starting';
    this.message = '本地生词识别准备中';
    this.vocabulary = null;
    this.queue = [];
    this.pumping = false;
    this.generation = 0;
    this.activePlaybackId = null;
    this.activeSequence = -1;
    this.coveredUntilSeconds = new Map();
    this.serverProcess = null;
    this.serverPort = 0;
    this.serverStartPromise = null;
    this.stopping = false;
    this.serverLog = '';
    this.acceptedChunks = 0;
    this.inferenceCount = 0;
    this.cueCount = 0;
  }

  snapshot() {
    return {
      available: this.available,
      enabled: this.enabled,
      active: this.active,
      playbackAllowed: this.playbackAllowed,
      state: this.state,
      message: this.message,
      vocabularyEntries: vocabularyStatus(this.vocabulary),
      queuedChunks: this.queue.length,
      acceptedChunks: this.acceptedChunks,
      inferenceCount: this.inferenceCount,
      cueCount: this.cueCount,
      dynamicEntries: this.dynamicEntries.size,
      qwen: this.qwen?.snapshot() || this.qwenStatus,
      modelName: this.modelPath ? this.modelPath.split(/[\\/]/).at(-1) : '',
      serverName: this.serverPath ? this.serverPath.split(/[\\/]/).at(-1) : '',
      vadEnabled: Boolean(this.vadModelPath && existsSync(this.vadModelPath)),
      updatedAtMs: Date.now(),
    };
  }

  publishStatus(state = this.state, message = this.message) {
    this.state = state;
    this.message = String(message || '');
    const status = this.snapshot();
    try {
      this.onStatus?.(status);
    } catch {}
    return status;
  }

  handleQwenStatus(status) {
    this.qwenStatus = status;
    try {
      this.onStatus?.(this.snapshot());
    } catch {}
  }

  handleQwenEntries({ context = null, entries = [], announce = false } = {}) {
    for (const entry of entries) {
      const key = String(entry?.word || '')
        .toLowerCase()
        .replace(/[’']/g, "'")
        .match(/[a-z]+(?:'[a-z]+)?/g)
        ?.join(' ') || '';
      if (!key) continue;
      const dictionaryEntry = this.vocabulary?.lookup(key);
      const tags = dictionaryEntry?.tags?.length ? dictionaryEntry.tags : entry.tags;
      if (!Array.isArray(tags) || !tags.length) continue;
      this.dynamicEntries.set(key, {
        ...entry,
        word: dictionaryEntry?.word || entry.word,
        phonetic: entry.phonetic || dictionaryEntry?.phonetic || '',
        tags,
        forms: dictionaryEntry?.forms?.length ? dictionaryEntry.forms : entry.forms,
      });
    }
    this.dynamicVocabulary = new ExamVocabulary([...this.dynamicEntries.values()]);
    if (!announce || !entries.length) return;
    const labels = {
      cet4: 'CET-4',
      cet6: 'CET-6',
      ielts: 'IELTS',
      toefl: 'TOEFL',
    };
    const words = entries.slice(0, 3).map((entry) => {
      const key = String(entry?.word || '')
        .toLowerCase()
        .replace(/[’']/g, "'")
        .match(/[a-z]+(?:'[a-z]+)?/g)
        ?.join(' ') || '';
      const enriched = this.dynamicEntries.get(key) || entry;
      return {
        word: enriched.word,
        seen: enriched.word,
        phonetic: enriched.phonetic || '',
        translation: enriched.translation,
        tags: enriched.tags,
        labels: enriched.tags.map((tag) => labels[tag] || tag.toUpperCase()),
        phrase: String(enriched.word || '').includes(' '),
        context: '',
      };
    }).filter((entry) => entry.tags?.length);
    if (!words.length) return;
    this.cueCount += 1;
    try {
      this.onCue?.({
        id: `qwen:${context?.playbackId || this.activePlaybackId}:${Date.now()}`,
        playbackId: this.activePlaybackId || Number(context?.playbackId) || 0,
        sequence: -1,
        startSeconds: 0,
        endSeconds: 0,
        transcript: '',
        words,
        observedAtMs: Date.now(),
      });
    } catch {}
  }

  setPlaybackContext(context) {
    if (!context || typeof context !== 'object') return false;
    const normalized = {
      ...context,
      playbackId: this.activePlaybackId || Math.trunc(Number(context.playbackId)) || 0,
    };
    this.playbackContext = normalized;
    void this.qwen?.setPlaybackContext(normalized);
    return true;
  }

  async init() {
    if (!this.enabled) {
      this.available = false;
      return this.publishStatus('disabled', '本地生词识别已关闭');
    }
    if (!this.modelPath || !existsSync(this.modelPath)) {
      this.available = false;
      return this.publishStatus('unavailable', '未找到本地 Whisper 模型');
    }
    if (!this.serverPath || !existsSync(this.serverPath)) {
      this.available = false;
      return this.publishStatus('unavailable', '未找到 whisper-server.exe');
    }
    const modelInfo = await stat(this.modelPath).then(
      (info) => ({ size: info.size }),
      () => ({ size: 0 }),
    );
    if (modelInfo.size < MODEL_MIN_BYTES) {
      this.available = false;
      return this.publishStatus('unavailable', 'Whisper 模型文件不完整');
    }
    try {
      const entries = JSON.parse(await readFile(this.vocabularyPath, 'utf8'));
      this.vocabulary = new ExamVocabulary(entries);
      if (!this.vocabulary.size) throw new Error('词表为空');
    } catch (error) {
      this.available = false;
      return this.publishStatus(
        'unavailable',
        `考试词表加载失败：${error?.message || error}`,
      );
    }
    await this.qwen?.init();
    this.available = true;
    return this.publishStatus(
      'off',
      this.playbackAllowed
        ? '按 Ctrl+Shift+L 开启生词识别'
        : '当前影片未启用英语学习',
    );
  }

  setActive(active) {
    if (!this.available) return this.snapshot();
    const next = Boolean(active);
    if (next && !this.playbackAllowed) {
      return this.publishStatus('off', '当前影片未启用英语学习');
    }
    if (next === this.active) return this.snapshot();
    this.active = next;
    this.generation += 1;
    this.queue.length = 0;
    if (!next) {
      void this.qwen?.suspend();
      return this.publishStatus('off', '按 Ctrl+Shift+L 开启生词识别');
    }
    if (this.playbackContext) {
      void this.qwen?.setPlaybackContext({
        ...this.playbackContext,
        playbackId: this.activePlaybackId || this.playbackContext.playbackId,
      });
    }
    return this.publishStatus(
      'idle',
      this.serverProcess ? '本地生词识别已就绪' : '本地生词识别已开启',
    );
  }

  toggleActive() {
    return this.setActive(!this.active);
  }

  setPlaybackAllowed(allowed) {
    const next = Boolean(allowed);
    if (next === this.playbackAllowed) return this.snapshot();
    this.playbackAllowed = next;
    if (!next) {
      if (this.active) {
        this.active = false;
        this.generation += 1;
        this.queue.length = 0;
        this.qwen?.resetTranscriptWindow();
        void this.qwen?.suspend();
      }
      return this.publishStatus('off', '当前影片未启用英语学习');
    }
    if (this.state === 'off') {
      return this.publishStatus('off', '按 Ctrl+Shift+L 开启生词识别');
    }
    try {
      this.onStatus?.(this.snapshot());
    } catch {}
    return this.snapshot();
  }

  async ensureServer() {
    if (!this.available) throw new Error(this.message || '本地生词识别不可用');
    if (this.serverProcess && this.serverPort) return;
    if (this.serverStartPromise) return this.serverStartPromise;
    this.serverStartPromise = this.startServer().finally(() => {
      this.serverStartPromise = null;
    });
    return this.serverStartPromise;
  }

  async startServer() {
    this.publishStatus('starting', '正在加载本地 Whisper 模型');
    const port = await freeLoopbackPort();
    const args = [
      '-m', this.modelPath,
      '--host', '127.0.0.1',
      '--port', String(port),
      '-t', String(this.threads),
      '-l', 'en',
      '-nfa',
    ];
    if (this.vadModelPath && existsSync(this.vadModelPath)) {
      args.push(
        '--vad',
        '--vad-model', this.vadModelPath,
        '--vad-threshold', '0.5',
        '--vad-min-speech-duration-ms', '250',
        '--vad-min-silence-duration-ms', '300',
        '--vad-max-speech-duration-s', '8',
        '--vad-speech-pad-ms', '150',
        '--vad-samples-overlap', '0.2',
      );
    }
    const child = spawn(this.serverPath, args, {
      cwd: dirname(this.serverPath),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.serverProcess = child;
    this.serverPort = port;
    this.serverLog = '';
    const collect = (chunk) => {
      this.serverLog = `${this.serverLog}${chunk.toString('utf8')}`.slice(-5000);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.once('error', (error) => {
      collect(Buffer.from(`\nserver process error: ${error?.message || error}`));
    });
    child.once('exit', () => {
      if (this.serverProcess === child) {
        this.serverProcess = null;
        this.serverPort = 0;
        if (!this.stopping) {
          const detail = this.serverLog.trim().split(/\r?\n/).at(-1) || '进程已退出';
          this.publishStatus('error', `本地 Whisper 服务停止：${detail}`);
        }
      }
    });

    const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const response = await this.fetchImpl(`http://127.0.0.1:${port}/`, {
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          this.publishStatus(
            this.active ? 'idle' : 'off',
            this.active ? '本地 Whisper 模型已就绪' : '按 Ctrl+Shift+L 开启生词识别',
          );
          return;
        }
      } catch {}
      await delay(250);
    }
    try {
      child.kill();
    } catch {}
    if (this.serverProcess === child) this.serverProcess = null;
    this.serverPort = 0;
    const detail = this.serverLog.trim().split(/\r?\n/).at(-1) || '启动超时';
    throw new Error(detail);
  }

  acceptAudio(payload) {
    if (!this.available || !this.active || this.stopping) return false;
    const playbackId = Math.trunc(Number(payload?.playbackId));
    const sequence = Math.trunc(Number(payload?.sequence));
    if (!Number.isFinite(playbackId) || !Number.isFinite(sequence)) return false;
    if (this.activePlaybackId !== playbackId) {
      this.activePlaybackId = playbackId;
      this.activeSequence = -1;
      this.generation += 1;
      this.queue.length = 0;
      this.coveredUntilSeconds.delete(playbackId);
      if (this.playbackContext) {
        void this.qwen?.setPlaybackContext({
          ...this.playbackContext,
          playbackId,
        });
      }
    }
    if (sequence <= this.activeSequence) return false;
    this.activeSequence = sequence;
    const chunk = waveChunkFromPayload(payload);
    if (!chunk.ok) return false;
    const durationFromPcm = chunk.wav.length > 44
      ? (chunk.wav.length - 44) / 2 / TARGET_SAMPLE_RATE
      : 0;
    this.queue.push({
      playbackId,
      sequence,
      generation: this.generation,
      startSeconds: finiteSeconds(payload?.startSeconds),
      capturedAtMs: Number(payload?.observedAtMs) || Date.now(),
      wav: chunk.wav,
      durationSeconds: durationFromPcm,
    });
    this.acceptedChunks += 1;
    if (this.queue.length > MAX_QUEUED_CHUNKS) {
      this.queue.splice(0, this.queue.length - MAX_QUEUED_CHUNKS);
    }
    void this.pump();
    return true;
  }

  reset(payload = {}) {
    if (!this.active) return false;
    const playbackId = payload?.playbackId;
    if (playbackId !== undefined && playbackId !== null) {
      const numericPlaybackId = Math.trunc(Number(playbackId));
      if (Number.isFinite(numericPlaybackId)) this.activePlaybackId = numericPlaybackId;
    }
    this.generation += 1;
    this.queue.length = 0;
    this.qwen?.resetTranscriptWindow();
    const currentPlaybackId = this.activePlaybackId;
    if (currentPlaybackId !== null) {
      this.coveredUntilSeconds.set(
        currentPlaybackId,
        finiteSeconds(payload?.currentTime),
      );
    }
    if (this.serverProcess) {
      this.publishStatus('idle', '本地生词识别已就绪');
    } else if (this.state === 'transcribing') {
      this.publishStatus('starting', '本地生词识别已重置');
    }
    return true;
  }

  async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && !this.stopping) {
        const job = this.queue.shift();
        if (job.generation !== this.generation) continue;
        await this.ensureServer();
        if (job.generation !== this.generation) continue;
        this.publishStatus('transcribing', '正在识别电影对白');
        const result = await this.transcribe(job);
        this.inferenceCount += 1;
        if (job.generation !== this.generation || this.activePlaybackId !== job.playbackId) {
          continue;
        }
        const coveredUntil = this.coveredUntilSeconds.get(job.playbackId) ?? -1;
        const segments = acceptableWhisperSegments(result)
          .map((segment) => ({
            start: job.startSeconds + finiteSeconds(segment.start),
            end: job.startSeconds + finiteSeconds(segment.end),
            text: String(segment.text || '').replace(/\s+/g, ' ').trim(),
          }))
          .filter((segment) => segment.text && segment.end > coveredUntil + 0.15);
        const words = whisperWords(result).filter(
          (word) => job.startSeconds + word.start >= coveredUntil - 0.12,
        );
        const transcript = segments.map((segment) => segment.text).join(' ').slice(0, 1200);
        const fixedMatches = this.vocabulary?.matchAsrWords(words, {
          maxItems: 3,
          transcript,
        }) || [];
        const dynamicMatches = this.dynamicVocabulary?.matchAsrWords(words, {
          maxItems: 3,
          transcript,
        }) || [];
        const seenMatches = new Set();
        const matches = [...dynamicMatches, ...fixedMatches]
          .sort((left, right) => Number(right.phrase) - Number(left.phrase))
          .filter((entry) => {
            const key = String(entry?.word || '').toLowerCase();
            if (!key || seenMatches.has(key)) return false;
            seenMatches.add(key);
            return true;
          })
          .slice(0, 3);
        this.qwen?.addTranscript(segments);
        if (matches.length) {
          this.cueCount += 1;
          try {
            this.onCue?.({
              id: `${job.playbackId}:${job.sequence}`,
              playbackId: job.playbackId,
              sequence: job.sequence,
              startSeconds: job.startSeconds,
              endSeconds: job.startSeconds + job.durationSeconds,
              transcript,
              words: matches,
              observedAtMs: Date.now(),
            });
          } catch {}
        }
        this.coveredUntilSeconds.set(
          job.playbackId,
          Math.max(
            this.coveredUntilSeconds.get(job.playbackId) ?? 0,
            job.startSeconds + job.durationSeconds,
          ),
        );
        this.publishStatus('idle', '本地生词识别已就绪');
      }
    } catch (error) {
      const detail = String(error?.message || error || '识别失败').slice(0, 240);
      this.publishStatus('error', `本地识别失败：${detail}`);
    } finally {
      this.pumping = false;
      if (this.queue.length && !this.stopping) void this.pump();
    }
  }

  async transcribe(job) {
    const form = new FormData();
    form.append('file', new Blob([job.wav], { type: 'audio/wav' }), `chunk-${job.sequence}.wav`);
    form.append('response_format', 'verbose_json');
    form.append('temperature', '0.0');
    const response = await this.fetchImpl(
      `http://127.0.0.1:${this.serverPort}/inference`,
      {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(INFERENCE_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      throw new Error(`Whisper HTTP ${response.status}`);
    }
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Whisper 返回了无效 JSON');
    }
  }

  async stop() {
    this.stopping = true;
    this.generation += 1;
    this.queue.length = 0;
    await this.qwen?.stop();
    const child = this.serverProcess;
    this.serverProcess = null;
    this.serverPort = 0;
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {}
      if (process.platform === 'win32' && child.pid) {
        spawnSync('taskkill', [
          '/pid', String(child.pid),
          '/t', '/f',
        ], {
          windowsHide: true,
          stdio: 'ignore',
        });
      }
    }
  }
}
