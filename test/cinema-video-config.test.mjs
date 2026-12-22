import assert from 'node:assert/strict';
import test from 'node:test';
import { expandBilibiliVideoPages } from '../electron/bilibili-video-config.mjs';
import { expandSources } from '../js/player.js';

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    async json() {
      return payload;
    },
  };
}

test('allPages expands one Bilibili BV into sorted playlist items and reuses its cache', async () => {
  const calls = [];
  const cache = new Map();
  const request = async (url) => {
    calls.push(String(url));
    return jsonResponse({
      code: 0,
      data: {
        title: '示例剧 第一季 全3集',
        pages: [
          { page: 1, part: '第一集' },
          { page: 2, part: '第二集' },
          { page: 3, part: '第三集' },
        ],
      },
    });
  };
  const config = {
    sources: [
      {
        title: '示例剧 第一季',
        url: 'https://www.bilibili.com/video/BV1TESTPAGES',
        allPages: true,
        sort: 21000,
        keywords: ['测试剧'],
        items: [{
          page: 2,
          title: '自定义第二集',
          start: '0:01:23',
          curtain: { top: 6 },
        }],
      },
      {
        title: '普通单集',
        url: 'https://www.bilibili.com/video/BV1SINGLEVID',
      },
    ],
  };

  const expanded = await expandBilibiliVideoPages(config, { request, cache });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /bvid=BV1TESTPAGES/);
  assert.equal(expanded.sources[1], config.sources[1]);
  assert.equal(expanded.sources[0].allPages, true);
  assert.deepEqual(expanded.sources[0].items, [
    { page: 1, title: '第一集', sort: 21000 },
    {
      page: 2,
      title: '自定义第二集',
      start: '0:01:23',
      curtain: { top: 6 },
      sort: 21001,
    },
    { page: 3, title: '第三集', sort: 21002 },
  ]);

  const again = await expandBilibiliVideoPages(config, { request, cache });
  assert.equal(calls.length, 1);
  assert.deepEqual(again.sources[0].items, expanded.sources[0].items);
});

test('expanded Bilibili pages use distinct playback keys and inherit season settings', async () => {
  const expanded = await expandBilibiliVideoPages({
    sources: [
      {
        title: '示例剧 第一季',
        url: 'https://www.bilibili.com/video/BV1TESTPAGES',
        allPages: true,
        sort: 30000,
        englishLearning: true,
      },
    ],
  }, {
    request: async () => jsonResponse({
      code: 0,
      data: {
        title: '示例剧 第一季',
        pages: [
          { page: 1, part: '第一集' },
          { page: 2, part: '第二集' },
        ],
      },
    }),
  });
  const sources = expandSources(expanded);
  assert.deepEqual(sources.map((source) => source.title), [
    '示例剧 第一季 · 第一集',
    '示例剧 第一季 · 第二集',
  ]);
  assert.deepEqual(sources.map((source) => source.playKey), [
    'video:BV1TESTPAGES:p1',
    'video:BV1TESTPAGES:p2',
  ]);
  assert.deepEqual(sources.map((source) => source.page), [1, 2]);
  assert.deepEqual(sources.map((source) => source.sort), [30000, 30001]);
  assert.ok(sources.every((source) => source.englishLearning));
});

test('a failed allPages lookup can be reported without discarding other sources', async () => {
  const errors = [];
  const expanded = await expandBilibiliVideoPages({
    sources: [
      {
        title: '暂时不可用',
        url: 'https://www.bilibili.com/video/BV1FAILPAGE',
        allPages: true,
      },
      {
        platform: 'local',
        title: '本地影片',
        path: 'movie.mp4',
      },
    ],
  }, {
    request: async () => ({ ok: false, status: 503 }),
    onError: (error) => errors.push(error.message),
  });
  assert.equal(expanded.sources.length, 1);
  assert.equal(expanded.sources[0].title, '本地影片');
  assert.match(errors[0], /HTTP 503/);
});
