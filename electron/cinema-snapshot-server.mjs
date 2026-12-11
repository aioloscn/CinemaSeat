import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

const SOURCE_ID = 'cinema-seat';
const FRESH_MS = 15_000;
const MAX_KEYWORDS = 12;
const MAX_KEYWORD_LENGTH = 40;
const CONTROL_PATH = '/api/cinema/control';
const MAX_CONTROL_BODY_BYTES = 16_384;

function text(value, max) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';
}

function finiteInteger(value, max = 7 * 24 * 3600) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 && number <= max ? number : null;
}

function keywords(value) {
  const parts = Array.isArray(value)
    ? value
    : typeof value === 'string' ? value.split(/[,，;；\n]/) : [];
  const seen = new Set();
  const normalized = [];
  for (const part of parts) {
    const keyword = text(part, MAX_KEYWORD_LENGTH);
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    normalized.push(keyword);
    if (normalized.length >= MAX_KEYWORDS) break;
  }
  return normalized;
}

function normalizePlayback(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const title = text(value.title, 120);
  const progressSeconds = finiteInteger(value.progressSeconds);
  if (!title || progressSeconds === null) return null;
  const durationValue = value.durationSeconds;
  const durationSeconds = durationValue === null || durationValue === undefined
    ? null : finiteInteger(durationValue);
  return {
    title,
    keywords: keywords(value.keywords),
    progressSeconds,
    durationSeconds,
    playing: value.playing === true,
  };
}

function normalizeAudience(value) {
  const source = Array.isArray(value?.seated) ? value.seated : [];
  const seated = [];
  const seen = new Set();
  for (const candidate of source) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const platform = text(candidate.platform, 16).toLowerCase();
    if (platform !== 'douyin' && platform !== 'bilibili') continue;
    const username = text(candidate.username, 100);
    const seatLabel = text(candidate.seatLabel, 32);
    if (!username || !seatLabel) continue;
    const key = `${platform}:${seatLabel}:${username}`;
    if (seen.has(key)) continue;
    seen.add(key);
    seated.push({
      platform,
      username,
      seatLabel,
      seatIndex: finiteInteger(candidate.seatIndex, 100_000),
    });
  }
  const waitingCount = finiteInteger(value?.waitingCount, 10_000) || 0;
  return {
    count: seated.length,
    waitingCount,
    seated,
  };
}

function authorized(expected, actual) {
  if (!expected || typeof actual !== 'string') return false;
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(actual, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

async function readJsonBody(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > MAX_CONTROL_BODY_BYTES) throw new Error('request-too-large');
    chunks.push(chunk);
  }
  if (!chunks.length) throw new Error('empty-body');
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid-body');
  }
  return parsed;
}

export class CinemaSeatSnapshotServer {
  constructor({
    host = '127.0.0.1',
    port = 5195,
    sessionId,
    controlToken = '',
    onCommand = null,
    now = () => Date.now(),
    log = console,
  } = {}) {
    this.host = host;
    this.port = Number(port) || 0;
    this.sessionId = String(sessionId || '');
    this.controlToken = String(controlToken || '');
    this.onCommand = typeof onCommand === 'function' ? onCommand : null;
    this.now = now;
    this.log = log;
    this.server = null;
    this.revision = 0;
    this.snapshot = null;
  }

  async start() {
    if (this.server) return this.url;
    this.server = createServer((request, response) => {
      void this.#handle(request, response);
    });
    try {
      await new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(this.port, this.host, resolve);
      });
    } catch (error) {
      try {
        this.server.close();
      } catch {}
      this.server = null;
      throw error;
    }
    this.port = this.server.address().port;
    return this.url;
  }

  get url() {
    return `http://${this.host}:${this.port}`;
  }

  update(payload) {
    const now = this.now();
    this.revision += 1;
    this.snapshot = {
      schemaVersion: 1,
      sourceId: SOURCE_ID,
      sessionId: this.sessionId,
      revision: this.revision,
      observedAtMs: now,
      freshUntilMs: now + FRESH_MS,
      playback: normalizePlayback(payload?.playback),
      audience: normalizeAudience(payload?.audience),
    };
    return this.snapshot;
  }

  current() {
    if (this.snapshot) return this.snapshot;
    const now = this.now();
    return {
      schemaVersion: 1,
      sourceId: SOURCE_ID,
      sessionId: this.sessionId,
      revision: 0,
      observedAtMs: now,
      freshUntilMs: now + FRESH_MS,
      playback: null,
      audience: { count: 0, waitingCount: 0, seated: [] },
    };
  }

  async close() {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  async #handle(request, response) {
    let url;
    try {
      url = new URL(request.url || '/', this.url);
    } catch {
      this.#reply(response, 400, { error: 'invalid-url' });
      return;
    }
    if (request.method === 'POST' && url.pathname === CONTROL_PATH) {
      if (!authorized(this.controlToken,
        request.headers['x-anchor-control-token'])) {
        this.#reply(response, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      if (!this.onCommand) {
        this.#reply(response, 503, { ok: false, error: 'control-unavailable' });
        return;
      }
      try {
        const command = await readJsonBody(request);
        const result = await this.onCommand(command);
        this.#reply(response, result?.ok === false ? 409 : 200,
          result && typeof result === 'object' ? result : {
            ok: false,
            error: 'invalid-control-result',
          });
      } catch (error) {
        this.#reply(response, 400, {
          ok: false,
          error: error?.message || 'invalid-command',
        });
      }
      return;
    }
    if (request.method !== 'GET') {
      this.#reply(response, 405, { error: 'method-not-allowed' });
      return;
    }
    if (url.pathname === '/api/cinema/health') {
      const snapshot = this.current();
      this.#reply(response, 200, {
        ok: true,
        sourceId: SOURCE_ID,
        sessionId: this.sessionId,
        revision: snapshot.revision,
        hasPlayback: Boolean(snapshot.playback),
        audienceCount: snapshot.audience.count,
      });
      return;
    }
    if (url.pathname === '/api/cinema/snapshot') {
      this.#reply(response, 200, this.current());
      return;
    }
    this.#reply(response, 404, { error: 'not-found' });
  }

  #reply(response, status, body) {
    response.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(JSON.stringify(body));
  }
}
