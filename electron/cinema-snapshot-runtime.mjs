import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CinemaSeatSnapshotServer } from './cinema-snapshot-server.mjs';

export function defaultSnapshotDiscoveryFile() {
  return join(tmpdir(), 'cinema-seat', 'snapshot.json');
}

function finitePort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : null;
}

async function probeExistingServer(port, { fetchImpl, timeoutMs }) {
  if (!fetchImpl || !port) return null;
  try {
    const response = await fetchImpl(
      `http://127.0.0.1:${port}/api/cinema/health`,
      { signal: AbortSignal.timeout(timeoutMs) },
    );
    if (!response.ok) return null;
    const body = await response.json();
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

export async function startCinemaSeatSnapshotRuntime({
  preferredPort = 5195,
  sessionId,
  controlToken = '',
  onCommand = null,
  discoveryFile = defaultSnapshotDiscoveryFile(),
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  log = console,
} = {}) {
  const requestedPort = finitePort(preferredPort);
  const status = {
    schemaVersion: 1,
    state: 'starting',
    sessionId: String(sessionId || ''),
    preferredPort: requestedPort ?? 5195,
    port: null,
    snapshotUrl: '',
    controlUrl: '',
    discoveryFile: discoveryFile || '',
    fallback: false,
    reason: '',
    existingSourceId: '',
    discoveryError: '',
  };

  let server = new CinemaSeatSnapshotServer({
    port: status.preferredPort,
    sessionId,
    controlToken,
    onCommand,
  });
  try {
    await server.start();
  } catch (preferredFailure) {
    const existing = await probeExistingServer(status.preferredPort, {
      fetchImpl,
      timeoutMs: 700,
    });
    server = new CinemaSeatSnapshotServer({
      port: 0,
      sessionId,
      controlToken,
      onCommand,
    });
    try {
      await server.start();
    } catch (fallbackFailure) {
      status.state = 'unavailable';
      status.reason = fallbackFailure?.message || String(fallbackFailure);
      status.existingSourceId = typeof existing?.sourceId === 'string' ? existing.sourceId : '';
      log.error?.(`CinemaSeat snapshot unavailable: ${status.reason}`);
      return { server: null, status };
    }
    status.fallback = true;
    status.existingSourceId = typeof existing?.sourceId === 'string' ? existing.sourceId : '';
    status.reason = status.existingSourceId === 'cinema-seat'
      ? 'preferred-port-owned-by-another-cinema-seat'
      : 'preferred-port-in-use';
    log.warn?.(
      `CinemaSeat snapshot port ${status.preferredPort} unavailable `
      + `(${status.reason}); using ${server.port}`,
    );
  }

  status.state = status.fallback ? 'fallback' : 'ready';
  status.port = server.port;
  status.snapshotUrl = `${server.url}/api/cinema/snapshot`;
  status.controlUrl = `${server.url}/api/cinema/control`;
  const discovered = {
    schemaVersion: 1,
    sourceId: 'cinema-seat',
    sessionId: String(sessionId || ''),
    pid: process.pid,
    snapshotUrl: status.snapshotUrl,
    healthUrl: `${server.url}/api/cinema/health`,
    controlUrl: status.controlUrl,
    controlToken: String(controlToken || ''),
    preferredPort: status.preferredPort,
    port: status.port,
    fallback: status.fallback,
    startedAtMs: now(),
  };
  if (discoveryFile) {
    try {
      await mkdir(dirname(discoveryFile), { recursive: true });
      await writeFile(discoveryFile, `${JSON.stringify(discovered, null, 2)}\n`);
      status.discoveryFile = discoveryFile;
    } catch (error) {
      status.discoveryError = error?.message || String(error);
      log.warn?.(`CinemaSeat snapshot discovery file unavailable: ${status.discoveryError}`);
    }
  }
  log.info?.(`CinemaSeat snapshot: ${status.snapshotUrl}`);
  return { server, status };
}

export async function stopCinemaSeatSnapshotRuntime({ server, status } = {}) {
  await server?.close();
  const discoveryFile = status?.discoveryFile;
  if (!discoveryFile) return;
  try {
    const current = JSON.parse(await readFile(discoveryFile, 'utf8'));
    if (status?.sessionId && current?.sessionId
      && current.sessionId !== status.sessionId) return;
    if (current?.sourceId !== 'cinema-seat') return;
    await unlink(discoveryFile);
  } catch {
    // A missing or replaced discovery file is already harmless.
  }
}
