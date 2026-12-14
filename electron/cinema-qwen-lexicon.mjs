import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const QWEN_MODEL_MIN_BYTES = 2.5 * 1024 * 1024 * 1024;
const QWEN_SERVER_TIMEOUT_MS = 45_000;
const QWEN_REQUEST_TIMEOUT_MS = 180_000;
const FIRST_BATCH_SECONDS = 120;
const LATER_BATCH_SECONDS = 180;
const MIN_BATCH_WORDS = 60;
const MAX_TRANSCRIPT_SECONDS = 600;
const LEVELS = new Set(['CET-4', 'CET-6', 'IELTS', 'TOEFL']);
const LEVEL_ORDER = ['CET-4', 'CET-6', 'IELTS', 'TOEFL'];
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SENTENCE_SPECIFIC_WORDS = new Set([
  'all', 'any', 'each', 'every', 'her', 'him', 'his', 'it', 'my', 'our',
  'some', 'that', 'their', 'them', 'these', 'this', 'those', 'what', 'which',
  'who', 'your',
]);

const VOCABULARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['term', 'kind', 'definition_zh', 'phonetic', 'levels', 'importance'],
        properties: {
          term: { type: 'string' },
          kind: { type: 'string', enum: ['word', 'phrase'] },
          definition_zh: { type: 'string' },
          phonetic: { type: 'string', minLength: 2, maxLength: 120 },
          levels: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            uniqueItems: true,
            items: {
              type: 'string',
              enum: ['CET-4', 'CET-6', 'IELTS', 'TOEFL'],
            },
          },
          importance: { type: 'number', minimum: 0, maximum: 1 },
        },
      },
    },
  },
};

function normalizedTokens(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[’']/g, "'")
    .match(/[a-z]+(?:'[a-z]+)?/g) || [];
}

function normalizedKey(value) {
  return normalizedTokens(value).join(' ');
}

function safeContext(context = {}) {
  return {
    playbackId: Math.trunc(Number(context.playbackId)) || 0,
    title: String(context.title || 'Untitled film').slice(0, 200),
    keywords: (Array.isArray(context.keywords) ? context.keywords : [])
      .map((keyword) => String(keyword || '').trim())
      .filter(Boolean)
      .slice(0, 12),
    platform: String(context.platform || '').slice(0, 40),
    bvid: String(context.bvid || '').slice(0, 40),
    bangumiId: String(context.bangumiId || '').slice(0, 40),
    playKey: String(context.playKey || '').slice(0, 120),
    localPath: String(context.localPath || '').slice(0, 500),
  };
}

export function qwenContextKey(context) {
  const safe = safeContext(context);
  return createHash('sha256')
    .update(JSON.stringify({
      title: safe.title,
      keywords: safe.keywords,
      platform: safe.platform,
      bvid: safe.bvid,
      bangumiId: safe.bangumiId,
      playKey: safe.playKey,
      localPath: safe.localPath,
    }))
    .digest('hex')
    .slice(0, 20);
}

function transcriptTokens(segments) {
  return normalizedTokens(
    (Array.isArray(segments) ? segments : [])
      .map((segment) => segment?.text || '')
      .join(' '),
  );
}

function containsContiguousTerm(tokens, termTokens) {
  if (!termTokens.length || termTokens.length > tokens.length) return false;
  for (let start = 0; start <= tokens.length - termTokens.length; start++) {
    let matches = true;
    for (let offset = 0; offset < termTokens.length; offset++) {
      if (tokens[start + offset] !== termTokens[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

export function validatedQwenItems(result, segments, existingKeys = []) {
  const sourceTokens = transcriptTokens(segments);
  const existing = new Set(existingKeys.map(normalizedKey));
  const seen = new Set();
  const items = [];
  for (const item of Array.isArray(result?.items) ? result.items : []) {
    const term = String(item?.term || '').replace(/\s+/g, ' ').trim();
    const key = normalizedKey(term);
    const levels = [...new Set(
      (Array.isArray(item?.levels) ? item.levels : [item?.level])
        .filter((level) => LEVELS.has(level)),
    )];
    const phonetic = String(item?.phonetic || '').replace(/^\/|\/$/g, '').trim();
    const definition = String(item?.definition_zh || '').replace(/\s+/g, ' ').trim();
    const kind = item?.kind === 'phrase' ? 'phrase' : 'word';
    if (!key || key.length > 100 || definition.length < 2
      || phonetic.length < 2 || !levels.length
      || existing.has(key) || seen.has(key)) {
      continue;
    }
    if (/\.{2,}|…/.test(term)) continue;
    const termTokens = normalizedTokens(term);
    if (!termTokens.length || termTokens.length > 7) continue;
    if (!containsContiguousTerm(sourceTokens, termTokens)) continue;
    if (kind === 'word' && termTokens.length !== 1) continue;
    if (kind === 'phrase' && termTokens.length < 2) continue;
    if (kind === 'phrase'
      && termTokens.some((token) => SENTENCE_SPECIFIC_WORDS.has(token))) continue;
    seen.add(key);
    items.push({
      term,
      key,
      kind,
      definition_zh: definition.slice(0, 120),
      phonetic: phonetic.slice(0, 120),
      levels,
      importance: Math.max(0, Math.min(1, Number(item?.importance) || 0)),
    });
  }
  return items
    .sort((left, right) => right.importance - left.importance)
    .slice(0, 8);
}

export function qwenVocabularyEntry(item) {
  const suppliedLevels = Array.isArray(item.levels) ? item.levels : [item.level];
  const levels = LEVEL_ORDER.filter((level) => suppliedLevels.includes(level));
  const tags = levels
    .map((level) => ({
      'CET-4': 'cet4',
      'CET-6': 'cet6',
      IELTS: 'ielts',
      TOEFL: 'toefl',
    })[level])
    .filter(Boolean);
  return {
    word: item.term,
    phonetic: item.phonetic || '',
    translation: item.definition_zh,
    tags: [...new Set(tags)],
    frequency: 0,
    forms: [],
  };
}

function commandPath(command) {
  try {
    return execFileSync('where.exe', [command], {
      encoding: 'utf8',
      windowsHide: true,
    }).trim().split(/\r?\n/).find(Boolean) || '';
  } catch {
    return '';
  }
}

export function defaultQwenConfig({
  env = process.env,
  localAppData = process.env.LOCALAPPDATA || '',
  projectRoot = PROJECT_ROOT,
} = {}) {
  const appDataRoot = join(localAppData || '.', 'CinemaSeat');
  const localModelPath = join(
    projectRoot,
    '.local',
    'models',
    'qwen3.5-4b',
    'Qwen3.5-4B-Q4_K_M.gguf',
  );
  const legacyModelPath = join(
    appDataRoot,
    'models',
    'qwen3.5-4b',
    'Qwen3.5-4B-Q4_K_M.gguf',
  );
  const localServerPath = join(
    projectRoot,
    '.local',
    'bin',
    'llama.cpp',
    'llama-server.exe',
  );
  return {
    modelPath: resolve(
      env.CINEMA_SEAT_QWEN_MODEL
        || (existsSync(localModelPath) ? localModelPath : legacyModelPath),
    ),
    serverPath: resolve(
      env.CINEMA_SEAT_QWEN_SERVER
        || (existsSync(localServerPath) ? localServerPath : '')
        || commandPath('llama-server.exe')
        || 'llama-server.exe',
    ),
    dataRoot: resolve(
      env.CINEMA_SEAT_LEARNING_DATA
        || join(projectRoot, '.local', 'learning'),
    ),
    enabled: env.CINEMA_SEAT_QWEN_ENABLED !== '0',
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

export class CinemaQwenLexicon {
  constructor({
    modelPath,
    serverPath,
    dataRoot,
    enabled = true,
    fetchImpl = globalThis.fetch,
    onStatus = null,
    onEntries = null,
  }) {
    this.modelPath = modelPath;
    this.serverPath = serverPath;
    this.dataRoot = dataRoot;
    this.enabled = Boolean(enabled);
    this.fetchImpl = fetchImpl;
    this.onStatus = onStatus;
    this.onEntries = onEntries;
    this.available = false;
    this.state = 'starting';
    this.message = 'Qwen 动态词库准备中';
    this.context = null;
    this.contextKey = '';
    this.personalEntries = new Map();
    this.movieEntries = new Map();
    this.pendingSegments = [];
    this.pendingStart = null;
    this.pendingEnd = null;
    this.contextTail = '';
    this.generatedBatches = 0;
    this.generatedItems = 0;
    this.serverProcess = null;
    this.serverPort = 0;
    this.serverStartPromise = null;
    this.serverLog = '';
    this.generating = false;
    this.batchReadyDuringGeneration = false;
    this.requestController = null;
    this.nextAttemptAt = 0;
    this.stopping = false;
  }

  snapshot() {
    return {
      available: this.available,
      enabled: this.enabled,
      state: this.state,
      message: this.message,
      contextKey: this.contextKey,
      generatedBatches: this.generatedBatches,
      generatedItems: this.generatedItems,
      movieEntries: this.movieEntries.size,
      personalEntries: this.personalEntries.size,
      pendingSeconds: this.pendingStart === null || this.pendingEnd === null
        ? 0
        : Math.max(0, this.pendingEnd - this.pendingStart),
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

  movieFile(key = this.contextKey) {
    return join(this.dataRoot, 'movies', `${key}.json`);
  }

  personalFile() {
    return join(this.dataRoot, 'personal-vocabulary.json');
  }

  async init() {
    if (!this.enabled) {
      this.available = false;
      return this.publishStatus('disabled', 'Qwen 动态词库已关闭');
    }
    if (!this.modelPath || !existsSync(this.modelPath)) {
      this.available = false;
      return this.publishStatus('unavailable', '未找到 Qwen 模型');
    }
    if (!this.serverPath || !existsSync(this.serverPath)) {
      this.available = false;
      return this.publishStatus('unavailable', '未找到 llama-server.exe');
    }
    const info = await stat(this.modelPath).catch(() => ({ size: 0 }));
    if (info.size < QWEN_MODEL_MIN_BYTES) {
      this.available = false;
      return this.publishStatus('unavailable', 'Qwen 模型文件不完整');
    }
    await mkdir(join(this.dataRoot, 'movies'), { recursive: true });
    try {
      const personal = JSON.parse(await readFile(this.personalFile(), 'utf8'));
      for (const entry of Array.isArray(personal) ? personal : []) {
        const key = normalizedKey(entry?.term);
        if (key) this.personalEntries.set(key, entry);
      }
    } catch {}
    if (this.personalEntries.size) {
      this.onEntries?.({
        context: null,
        entries: [...this.personalEntries.values()].map(qwenVocabularyEntry),
        announce: false,
      });
    }
    this.available = true;
    return this.publishStatus('idle', 'Qwen 动态词库已就绪');
  }

  async setPlaybackContext(context) {
    if (!this.available) return false;
    const next = safeContext(context);
    const key = qwenContextKey(next);
    if (key === this.contextKey) {
      this.context.playbackId = next.playbackId;
      if (this.state !== 'starting' && this.state !== 'thinking') {
        this.publishStatus('idle', 'Qwen 动态词库已就绪');
      }
      return false;
    }
    this.context = next;
    this.contextKey = key;
    this.pendingSegments = [];
    this.pendingStart = null;
    this.pendingEnd = null;
    this.contextTail = '';
    this.movieEntries = new Map();
    try {
      const cached = JSON.parse(await readFile(this.movieFile(key), 'utf8'));
      for (const item of Array.isArray(cached?.items) ? cached.items : []) {
        const valid = validatedQwenItems({ items: [item] }, [{
          text: item.evidence || item.term,
        }]);
        const normalized = valid[0];
        if (normalized) this.movieEntries.set(normalized.key, normalized);
      }
      if (this.movieEntries.size) {
        this.onEntries?.({
          context: this.context,
          entries: [...this.movieEntries.values()].map(qwenVocabularyEntry),
          announce: false,
        });
      }
    } catch {}
    this.publishStatus('idle', 'Qwen 动态词库已就绪');
    return true;
  }

  addTranscript(segments) {
    if (!this.available || !this.context || Date.now() < this.nextAttemptAt) return false;
    const clean = (Array.isArray(segments) ? segments : [])
      .map((segment) => ({
        start: Math.max(0, Number(segment?.start) || 0),
        end: Math.max(0, Number(segment?.end) || 0),
        text: String(segment?.text || '').replace(/\s+/g, ' ').trim(),
      }))
      .filter((segment) => segment.text && segment.end > (this.pendingEnd ?? -1) + 0.2);
    if (!clean.length) return false;
    this.pendingSegments.push(...clean);
    if (this.pendingStart === null) this.pendingStart = clean[0].start;
    this.pendingEnd = clean.at(-1).end;
    while (this.pendingStart !== null
      && this.pendingEnd - this.pendingStart > MAX_TRANSCRIPT_SECONDS) {
      const removed = this.pendingSegments.shift();
      this.pendingStart = this.pendingSegments[0]?.start ?? this.pendingEnd;
      if (!removed) break;
    }
    const words = this.pendingSegments
      .map((segment) => normalizedTokens(segment.text).length)
      .reduce((total, count) => total + count, 0);
    const requiredSeconds = this.generatedBatches === 0
      ? FIRST_BATCH_SECONDS
      : LATER_BATCH_SECONDS;
    if (this.pendingEnd - this.pendingStart < requiredSeconds || words < MIN_BATCH_WORDS) {
      return false;
    }
    if (this.generating) {
      this.batchReadyDuringGeneration = true;
    } else {
      void this.generate();
    }
    return true;
  }

  resetTranscriptWindow() {
    this.pendingSegments = [];
    this.pendingStart = null;
    this.pendingEnd = null;
    this.contextTail = '';
    this.nextAttemptAt = 0;
  }

  async ensureServer() {
    if (!this.available) throw new Error(this.message || 'Qwen 动态词库不可用');
    if (this.serverProcess && this.serverPort) return;
    if (this.serverStartPromise) return this.serverStartPromise;
    this.serverStartPromise = this.startServer().finally(() => {
      this.serverStartPromise = null;
    });
    return this.serverStartPromise;
  }

  async startServer() {
    this.publishStatus('starting', '正在加载 Qwen 动态词库模型');
    const port = await freeLoopbackPort();
    const child = spawn(this.serverPath, [
      '-m', this.modelPath,
      '--offline',
      '--no-webui',
      '--no-mmproj',
      '--host', '127.0.0.1',
      '--port', String(port),
      '-c', '16384',
      '-ngl', 'all',
      '-np', '1',
      '-t', '8',
      '--reasoning', 'on',
      '--reasoning-budget', '512',
    ], {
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
    child.once('error', (error) => collect(`\n${error?.message || error}`));
    child.once('exit', () => {
      if (this.serverProcess === child) {
        this.serverProcess = null;
        this.serverPort = 0;
        if (!this.stopping) this.publishStatus('error', 'Qwen 服务进程已退出');
      }
    });
    const deadline = Date.now() + QWEN_SERVER_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const response = await this.fetchImpl(`http://127.0.0.1:${port}/health`, {
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          this.publishStatus('idle', 'Qwen 动态词库已就绪');
          return;
        }
      } catch {}
      await delay(250);
    }
    this.killServer(child);
    throw new Error(this.serverLog.trim().split(/\r?\n/).at(-1) || 'Qwen 服务启动超时');
  }

  async generate() {
    if (this.generating || !this.pendingSegments.length || !this.context) return;
    this.generating = true;
    this.batchReadyDuringGeneration = false;
    const batch = this.pendingSegments.slice();
    const requestContextKey = this.contextKey;
    try {
      await this.ensureServer();
      this.publishStatus('thinking', 'Qwen 正在整理电影词库');
      const existingKeys = [...this.movieEntries.keys()];
      const transcript = batch
        .map((segment) => segment.text)
        .join(' ')
        .slice(-16_000);
      this.requestController = new AbortController();
      const response = await this.fetchImpl(
        `http://127.0.0.1:${this.serverPort}/v1/chat/completions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: [
              {
                role: 'system',
                content: 'You build a movie-specific English vocabulary for Chinese CET-4, CET-6, IELTS and TOEFL learners. Choose 4 to 8 items. If the transcript contains a clear reusable idiom, phrasal verb or common fixed collocation, include up to 3 phrases; otherwise prefer useful advanced single words. A phrase must be learnable outside this sentence. Never choose arbitrary noun+adjective or verb+object fragments, sentence-specific phrases containing pronouns or quantifiers, names, common function words or ASR nonsense. Every term must be a contiguous verbatim sequence in the transcript, with no ellipsis. Preserve the exact transcript inflection. For every item provide IPA without slashes, and classify it into at least one of CET-4, CET-6, IELTS or TOEFL. The labels are difficulty estimates; choose every applicable exam standard and never return MOVIE. Return only the required JSON.',
              },
              {
                role: 'user',
                content: JSON.stringify({
                  title: this.context.title,
                  keywords: this.context.keywords,
                  contextBefore: this.contextTail,
                  transcript,
                  existingTerms: existingKeys.slice(-100),
                }),
              },
            ],
            temperature: 0.2,
            top_p: 0.9,
            max_tokens: 2048,
            response_format: {
              type: 'json_schema',
              json_schema: {
                name: 'movie_vocabulary',
                strict: true,
                schema: VOCABULARY_SCHEMA,
              },
            },
          }),
          signal: AbortSignal.any([
            this.requestController.signal,
            AbortSignal.timeout(QWEN_REQUEST_TIMEOUT_MS),
          ]),
        },
      );
      if (!response.ok) throw new Error(`Qwen HTTP ${response.status}`);
      const payload = await response.json();
      const content = payload?.choices?.[0]?.message?.content || '';
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        throw new Error('Qwen 返回了无效 JSON');
      }
      if (requestContextKey !== this.contextKey) return;
      const items = validatedQwenItems(parsed, batch, existingKeys);
      if (!items.length) throw new Error('Qwen 没有返回可验证的词条');
      for (const item of items) {
        this.movieEntries.set(item.key, item);
        const previous = this.personalEntries.get(item.key);
        this.personalEntries.set(item.key, {
          ...item,
          count: (Number(previous?.count) || 0) + 1,
          firstSeenAtMs: Number(previous?.firstSeenAtMs) || Date.now(),
          lastSeenAtMs: Date.now(),
          lastTitle: this.context.title,
        });
      }
      this.generatedBatches += 1;
      this.generatedItems += items.length;
      await this.persist(items);
      this.onEntries?.({
        context: this.context,
        entries: items.map(qwenVocabularyEntry),
        announce: true,
      });
      this.pendingSegments = this.pendingSegments.slice(batch.length);
      this.pendingStart = this.pendingSegments[0]?.start ?? null;
      this.pendingEnd = this.pendingSegments.at(-1)?.end ?? null;
      this.contextTail = batch
        .map((segment) => segment.text)
        .join(' ')
        .slice(-800);
      this.nextAttemptAt = 0;
      this.publishStatus('idle', `Qwen 已补充 ${items.length} 个电影词条`);
    } catch (error) {
      this.batchReadyDuringGeneration = false;
      this.nextAttemptAt = Date.now() + 60_000;
      this.publishStatus('error', `Qwen 词库生成失败：${error?.message || error}`);
    } finally {
      this.generating = false;
      this.requestController = null;
      if (this.batchReadyDuringGeneration && this.pendingSegments.length) {
        this.batchReadyDuringGeneration = false;
        setTimeout(() => void this.generate(), 0);
      }
    }
  }

  async persist(newItems) {
    const movieDocument = {
      version: 1,
      context: this.context,
      updatedAtMs: Date.now(),
      items: [...this.movieEntries.values()],
    };
    await writeFile(
      this.movieFile(),
      `${JSON.stringify(movieDocument, null, 2)}\n`,
      'utf8',
    );
    const personalDocument = [...this.personalEntries.values()]
      .filter((entry) => {
        const key = normalizedKey(entry?.term);
        return newItems.some((item) => item.key === key) || entry.count > 0;
      })
      .sort((left, right) => Number(right.lastSeenAtMs) - Number(left.lastSeenAtMs));
    await writeFile(
      this.personalFile(),
      `${JSON.stringify(personalDocument, null, 2)}\n`,
      'utf8',
    );
  }

  killServer(child = this.serverProcess) {
    if (!child || child.exitCode !== null) return;
    try {
      child.kill();
    } catch {}
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    }
  }

  async suspend() {
    this.requestController?.abort();
    this.requestController = null;
    const child = this.serverProcess;
    this.serverProcess = null;
    this.serverPort = 0;
    this.killServer(child);
    this.publishStatus('idle', 'Qwen 动态词库已暂停');
  }

  async stop() {
    this.stopping = true;
    this.requestController?.abort();
    this.requestController = null;
    const child = this.serverProcess;
    this.serverProcess = null;
    this.serverPort = 0;
    this.killServer(child);
  }
}
