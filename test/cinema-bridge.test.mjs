import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CinemaLiveAudienceClient } from '../electron/cinema-live-client.mjs';
import { CinemaSeatSnapshotServer } from '../electron/cinema-snapshot-server.mjs';
import {
  startCinemaSeatSnapshotRuntime,
  stopCinemaSeatSnapshotRuntime,
} from '../electron/cinema-snapshot-runtime.mjs';
import {
  audienceDisplayName,
  audienceNpcName,
  audienceViewerKey,
  pickRandomFreeSeat,
} from '../js/audience-directory.js';
import {
  curtainHasMasks,
  curtainClipPath,
  cyclicPlaylistTail,
  expandSources,
  hasReachedLightsOnTime,
} from '../js/player.js';

test('video config expands local collections without changing Bilibili entries', () => {
  const sources = expandSources({
    sources: [
      {
        title: '本地剧集',
        platform: 'local',
        keywords: ['古装', '单元剧'],
        items: [
          {
            title: '第1集',
            path: 'D:\\Videos\\第1集.mp4',
            sort: 10000,
            start: '0:02:00',
            end: '0:45:20',
          },
          {
            title: '第2集',
            path: 'D:\\Videos\\第2集.mp4',
            sort: 10001,
            start: '0:02:00',
            end: '0:45:20',
            keywords: ['续集'],
          },
        ],
      },
      {
        title: 'B站视频',
        url: 'https://www.bilibili.com/video/BV1TEST123',
        sort: 10,
        keywords: '同名电影, 1992，修复版',
      },
    ],
  });

  assert.equal(sources[0].platform, 'bilibili');
  assert.equal(sources[0].bvid, 'BV1TEST123');
  assert.deepEqual(sources[0].keywords, ['同名电影', '1992', '修复版']);
  assert.equal(sources[1].platform, 'local');
  assert.equal(sources[1].collectionTitle, '本地剧集');
  assert.equal(sources[1].title, '本地剧集 · 第1集');
  assert.deepEqual(sources[1].keywords, ['古装', '单元剧']);
  assert.deepEqual(sources[2].keywords, ['续集']);
  assert.equal(sources[1].localPath, 'D:\\Videos\\第1集.mp4');
  assert.equal(sources[1].startSeconds, 120);
  assert.equal(sources[1].endSeconds, 2720);
  assert.deepEqual(sources.slice(1).map((source) => source.sort), [10000, 10001]);
});

test('video config applies inherited curtains and keeps unconfigured videos closed', () => {
  const sources = expandSources({
    sources: [
      {
        title: '继承黑幕',
        url: 'https://www.bilibili.com/video/BV1CURTAIN1',
        sort: 10,
        curtain: {
          top: 12.25,
          bottom: 3.5,
          bottomLeft: { width: 4.5, height: 2.25 },
        },
        items: [
          { page: 1, sort: 11 },
          {
            page: 2,
            sort: 12,
            curtain: {
              top: 0,
              bottom: 1.75,
              bottomRight: { width: 6.25, height: 2.5 },
            },
          },
        ],
      },
      {
        title: '默认顶部',
        url: 'https://www.bilibili.com/video/BV1CURTAIN2',
        sort: 20,
      },
      {
        title: '旧字段兼容',
        url: 'https://www.bilibili.com/video/BV1CURTAIN3',
        sort: 30,
        topCurtain: 7.5,
      },
      {
        title: '空对象关闭',
        url: 'https://www.bilibili.com/video/BV1CURTAIN4',
        sort: 40,
        curtain: {},
      },
    ],
  });

  assert.deepEqual(
    sources.map((source) => source.curtain.top),
    [12.25, 0, 0, 7.5, 0],
  );
  assert.deepEqual(
    sources.map((source) => source.curtain.bottom),
    [3.5, 1.75, 0, 0, 0],
  );
  assert.deepEqual(sources[0].curtain.bottomLeft, { width: 4.5, height: 2.25 });
  assert.deepEqual(sources[1].curtain.bottomRight, { width: 6.25, height: 2.5 });
  assert.equal(curtainHasMasks(sources[0].curtain), true);
  assert.equal(curtainHasMasks(sources[2].curtain), false);
});

test('curtain clip path supports bottom corner rectangles', () => {
  assert.equal(curtainClipPath({
    top: 0,
    bottom: 0,
    topLeft: { width: 0, height: 0 },
    topRight: { width: 0, height: 0 },
    bottomLeft: { width: 18, height: 12 },
    bottomRight: { width: 18, height: 12 },
  }), 'polygon(0% 0%, 100% 0%, 100% 88%, 82% 88%, 82% 100%, 18% 100%, 18% 88%, 0% 88%)');
});

test('video config applies a source-scoped lights-on time', () => {
  const sources = expandSources({
    sources: [
      {
        title: '带开灯时间',
        url: 'https://www.bilibili.com/video/BV1LIGHT001',
        sort: 10,
        lightsOnTime: '1:45:30',
      },
      {
        title: '无开灯时间',
        url: 'https://www.bilibili.com/video/BV1LIGHT002',
        sort: 20,
      },
    ],
  });

  assert.equal(sources[0].lightsOnSeconds, 6330);
  assert.equal(sources[1].lightsOnSeconds, null);
  assert.equal(hasReachedLightsOnTime(sources[0], 6329), false);
  assert.equal(hasReachedLightsOnTime(sources[0], 6330), true);
  assert.equal(hasReachedLightsOnTime(sources[1], 7200), false);
});

test('upcoming playlist wraps from the final entry to the lowest sort', () => {
  const sources = [{ sort: 10 }, { sort: 20 }, { sort: 30 }];

  assert.deepEqual(cyclicPlaylistTail(sources, 0), [sources[1], sources[2]]);
  assert.deepEqual(cyclicPlaylistTail(sources, 1), [sources[2], sources[0]]);
  assert.deepEqual(cyclicPlaylistTail(sources, 2), [sources[0], sources[1]]);
});

test('audience labels use usernames and stable platform identities', () => {
  assert.equal(audienceDisplayName({ platform: 'douyin', username: '小夏' }), '小夏');
  assert.equal(audienceDisplayName({ platform: 'bilibili', username: '阿岚' }), '阿岚');
  assert.equal(audienceDisplayName({ platform: 'mock', username: '测试观众' }), '测试观众');
  assert.notEqual(
    audienceViewerKey({ platform: 'douyin', username: '同名' }),
    audienceViewerKey({ platform: 'bilibili', username: '同名' }),
  );
  assert.equal(
    audienceViewerKey({ platform: 'douyin', username: '改名', platformUserId: '42' }),
    audienceViewerKey({ platform: 'douyin', username: '新名字', platformUserId: '42' }),
  );
  assert.notEqual(
    audienceViewerKey({ platform: 'douyin', username: '小夏', platformUserId: '42', presenceId: 'lease-1' }),
    audienceViewerKey({ platform: 'douyin', username: '小夏', platformUserId: '42', presenceId: 'lease-2' }),
  );
});

test('NPC names contain between two and eight test characters', () => {
  for (let length = 2; length <= 8; length++) {
    const sample = (length - 2 + 0.5) / 7;
    const name = audienceNpcName(() => sample);
    assert.equal(name, '测'.repeat(length));
  }
});

test('random seat assignment only returns a free non-excluded seat', () => {
  const seats = [0, 1, 2, 3].map((index) => ({ index }));
  assert.equal(pickRandomFreeSeat(seats, new Set([0, 2]), {
    random: () => 0.9,
    excluded: [3],
  })?.index, 1);
  assert.equal(pickRandomFreeSeat(seats, new Set([0, 1, 2, 3]), { random: () => 0.5 }), null);
});

test('audience seating exhausts middle-front and central seats before rear sides', () => {
  const frontCenter = { index: 0, row: 3, number: 10 };
  const frontSide = { index: 1, row: 3, number: 1 };
  const rearCenter = { index: 2, row: 10, number: 10 };
  const rearSide = { index: 3, row: 11, number: 1 };
  const seats = [rearSide, rearCenter, frontSide, frontCenter];

  assert.equal(pickRandomFreeSeat(seats, new Set(), { random: () => 0.99 }), frontCenter);
  assert.equal(pickRandomFreeSeat(seats, new Set([0]), { random: () => 0 }), frontSide);
  assert.equal(pickRandomFreeSeat(seats, new Set([0, 1]), { random: () => 0 }), rearCenter);
  assert.equal(pickRandomFreeSeat(seats, new Set([0, 1, 2]), { random: () => 0 }), rearSide);
});

test('snapshot server publishes fresh playback and normalized audience facts', async () => {
  const server = new CinemaSeatSnapshotServer({
    port: 0,
    sessionId: 'cinema-test',
    now: () => 1000,
  });
  await server.start();
  try {
    server.update({
      playback: {
        title: '跟踪',
        keywords: ['港片', '跟踪', ' 港片 ', '杜琪峰'],
        progressSeconds: 125,
        durationSeconds: 9000,
        playing: true,
      },
      audience: {
        waitingCount: 1,
        seated: [
          { platform: 'douyin', username: '小夏', seatLabel: '3排8座', seatIndex: 50 },
          { platform: 'bilibili', username: '阿岚', seatLabel: '6排12座', seatIndex: 120 },
          { platform: 'unknown', username: '忽略', seatLabel: '1排1座', seatIndex: 0 },
        ],
      },
    });

    const snapshot = await fetch(`${server.url}/api/cinema/snapshot`).then((response) => response.json());
    assert.equal(snapshot.sourceId, 'cinema-seat');
    assert.equal(snapshot.sessionId, 'cinema-test');
    assert.equal(snapshot.playback.title, '跟踪');
    assert.deepEqual(snapshot.playback.keywords, ['港片', '跟踪', '杜琪峰']);
    assert.equal(snapshot.audience.count, 2);
    assert.deepEqual(snapshot.audience.seated.map((seat) => seat.platform), ['douyin', 'bilibili']);
    assert.equal(snapshot.freshUntilMs, 16_000);

    const health = await fetch(`${server.url}/api/cinema/health`).then((response) => response.json());
    assert.deepEqual(health, {
      ok: true,
      sourceId: 'cinema-seat',
      sessionId: 'cinema-test',
      revision: 1,
      hasPlayback: true,
      audienceCount: 2,
    });
  } finally {
    await server.close();
  }
});

test('snapshot runtime falls back, announces the port, and removes its discovery file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cinema-seat-runtime-'));
  const discoveryFile = join(root, 'cinema-seat', 'snapshot.json');
  const blocker = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  let runtime = null;
  try {
    const blockedPort = blocker.address().port;
    runtime = await startCinemaSeatSnapshotRuntime({
      preferredPort: blockedPort,
      sessionId: 'cinema-fallback',
      discoveryFile,
      log: { info() {}, warn() {}, error() {} },
    });

    assert.equal(runtime.status.state, 'fallback');
    assert.equal(runtime.status.preferredPort, blockedPort);
    assert.notEqual(runtime.status.port, blockedPort);
    assert.equal(runtime.status.reason, 'preferred-port-in-use');
    const discovered = JSON.parse(await readFile(discoveryFile, 'utf8'));
    assert.equal(discovered.sessionId, 'cinema-fallback');
    assert.equal(discovered.snapshotUrl, runtime.status.snapshotUrl);
    const snapshot = await fetch(runtime.status.snapshotUrl).then((response) => response.json());
    assert.equal(snapshot.sourceId, 'cinema-seat');
    assert.equal(snapshot.sessionId, 'cinema-fallback');

    await stopCinemaSeatSnapshotRuntime(runtime);
    runtime = null;
    await assert.rejects(access(discoveryFile));
  } finally {
    if (runtime) await stopCinemaSeatSnapshotRuntime(runtime);
    await new Promise((resolve) => blocker.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('live client restores the current roster through the backend audience endpoint', async () => {
  const events = [];
  const client = new CinemaLiveAudienceClient({
    websocketUrl: 'ws://127.0.0.1:65535/ws/console?client=cinema-seat',
    WebSocketImpl: null,
    onEvent: (event) => events.push(event),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        data: {
          viewers: [{
            platform: 'douyin',
            username: '小夏',
            platformUserId: 'viewer-1',
            roomId: 'room-1',
          }],
        },
      }),
    }),
  });

  const viewers = await client.requestAudienceSync();

  assert.equal(viewers.length, 1);
  assert.deepEqual(events, [{
    type: 'sync',
    viewers: [{
      platform: 'douyin',
      username: '小夏',
      platformUserId: 'viewer-1',
      presenceId: '',
      roomId: 'room-1',
      eventId: '',
    }],
  }]);
});

test('live client triggers roster sync for enter and forwards leave plus terminal status', async () => {
  class FakeWebSocket extends EventTarget {
    static latest = null;

    constructor(url) {
      super();
      this.url = url;
      FakeWebSocket.latest = this;
    }

    close() {}
  }

  const events = [];
  const client = new CinemaLiveAudienceClient({
    websocketUrl: 'ws://127.0.0.1:8088/ws/console?client=cinema-seat',
    WebSocketImpl: FakeWebSocket,
    fetchImpl: async () => ({ ok: true, json: async () => ({ data: { viewers: [] } }) }),
    onEvent: (event) => events.push(event),
  });
  client.start();
  FakeWebSocket.latest.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      type: 'VIEWER_ENTERED',
      payload: JSON.stringify({
        platform: 'douyin',
        username: '小夏',
        platformUserId: 'viewer-1',
        roomId: 'room-1',
        eventId: 'enter-1',
      }),
    }),
  }));
  for (let attempt = 0; attempt < 20 && !events.some((event) => event.type === 'sync'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  FakeWebSocket.latest.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      type: 'VIEWER_LEFT',
      payload: JSON.stringify({
        platform: 'bilibili',
        username: '阿岚',
        platformUserId: 'viewer-2',
        presenceId: '',
        roomId: 'room-2',
        eventId: 'leave-2',
      }),
    }),
  }));
  FakeWebSocket.latest.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      type: 'LIVE_STATUS_CHANGED',
      payload: JSON.stringify({ platform: 'douyin', status: 'OFF', roomId: 'room-1' }),
    }),
  }));
  client.stop();

  assert.deepEqual(events.filter((event) => ['leave', 'clear'].includes(event.type)), [
    {
      type: 'leave',
      viewer: {
        platform: 'bilibili',
        username: '阿岚',
        platformUserId: 'viewer-2',
        presenceId: '',
        roomId: 'room-2',
        eventId: 'leave-2',
      },
    },
    { type: 'clear', platform: 'douyin', status: 'OFF' },
  ]);
});

test('live activity immediately reconciles the leased audience roster', async () => {
  class FakeWebSocket extends EventTarget {
    static latest = null;

    constructor(url) {
      super();
      this.url = url;
      FakeWebSocket.latest = this;
    }

    close() {}
  }

  let fetches = 0;
  const events = [];
  const client = new CinemaLiveAudienceClient({
    websocketUrl: 'ws://127.0.0.1:8088/ws/console?client=cinema-seat',
    WebSocketImpl: FakeWebSocket,
    activitySyncDelayMs: 0,
    fetchImpl: async () => {
      fetches += 1;
      return {
        ok: true,
        json: async () => ({
          data: {
            viewers: [{
              platform: 'douyin',
              username: '小夏',
              platformUserId: 'viewer-1',
            }],
          },
        }),
      };
    },
    onEvent: (event) => events.push(event),
  });
  client.start();
  FakeWebSocket.latest.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      type: 'LIVECHAT_RECEIVED',
      payload: JSON.stringify({
        platform: 'douyin',
        username: '小夏',
        platformUserId: 'viewer-1',
        nickname: '小夏',
        content: '这个镜头好漂亮',
        eventId: 'chat-1',
      }),
    }),
  }));
  for (let attempt = 0; attempt < 20 && !events.some((event) => event.type === 'sync'); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  client.stop();

  assert.equal(fetches, 1);
  assert.deepEqual(events.find((event) => event.type === 'danmaku'), {
    type: 'danmaku',
    message: {
      platform: 'douyin',
      username: '小夏',
      platformUserId: 'viewer-1',
      eventId: 'chat-1',
      content: '这个镜头好漂亮',
    },
  });
  assert.deepEqual(events.find((event) => event.type === 'sync'), {
    type: 'sync',
    viewers: [{
      platform: 'douyin',
      username: '小夏',
      platformUserId: 'viewer-1',
      presenceId: '',
      roomId: '',
      eventId: '',
    }],
  });
});
