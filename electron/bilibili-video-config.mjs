const BILIBILI_VIDEO_VIEW_URL = 'https://api.bilibili.com/x/web-interface/view';
const BVID_PATTERN = /BV[0-9A-Za-z]+/;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15 * 1000;

function configuredBvid(source) {
  const candidates = [
    source?.bvid,
    source?.url,
    ...(Array.isArray(source?.items)
      ? source.items.flatMap((item) => [item?.bvid, item?.url])
      : []),
  ];
  for (const candidate of candidates) {
    const match = String(candidate || '').match(BVID_PATTERN);
    if (match) return match[0];
  }
  return '';
}

function normalizedPages(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((page, index) => {
    const number = Number(page?.page);
    const resolvedPage = Number.isSafeInteger(number) && number > 0 ? number : index + 1;
    return [{
      page: resolvedPage,
      title: String(page?.part || '').trim(),
    }];
  });
}

async function fetchBilibiliVideoInfo(bvid, options) {
  const {
    request = globalThis.fetch,
    cache = new Map(),
    now = Date.now,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  } = options;
  const cached = cache.get(bvid);
  if (cached && now() - cached.fetchedAt < cacheTtlMs) return cached.info;

  const url = new URL(BILIBILI_VIDEO_VIEW_URL);
  url.searchParams.set('bvid', bvid);
  const requestOptions = {
    headers: {
      Accept: 'application/json',
      Referer: 'https://www.bilibili.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
        + '(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
    },
  };
  if (Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
    && typeof AbortSignal?.timeout === 'function') {
    requestOptions.signal = AbortSignal.timeout(requestTimeoutMs);
  }

  try {
    const response = await request(url, requestOptions);
    if (!response?.ok) {
      throw new Error(`B站视频信息请求失败：${bvid} HTTP ${response?.status || 'unknown'}`);
    }
    const payload = await response.json();
    if (Number(payload?.code) !== 0 || !payload?.data) {
      throw new Error(`B站视频信息无效：${bvid} ${payload?.message || payload?.code || ''}`.trim());
    }
    const title = String(payload.data.title || '').trim();
    const pages = normalizedPages(payload.data.pages);
    if (!pages.length) pages.push({ page: 1, title });
    const info = { title, pages };
    cache.set(bvid, { fetchedAt: now(), info });
    return info;
  } catch (error) {
    if (cached) return cached.info;
    throw error;
  }
}

function expandedItems(source, pages) {
  const overrides = new Map();
  for (const item of Array.isArray(source.items) ? source.items : []) {
    const page = Number(item?.page);
    if (Number.isSafeInteger(page) && page > 0 && !overrides.has(page)) {
      overrides.set(page, item);
    }
  }
  const configuredSort = Number(source.sort);
  const baseSort = Number.isFinite(configuredSort) && source.sort !== ''
    && source.sort !== null && source.sort !== undefined ? configuredSort : 0;
  return pages.map((page, index) => {
    const override = overrides.get(page.page) || {};
    const overrideSort = override.sort;
    const hasOverrideSort = overrideSort !== ''
      && overrideSort !== null
      && overrideSort !== undefined
      && Number.isFinite(Number(overrideSort));
    return {
      ...override,
      page: page.page,
      title: String(override.title || page.title || `第${page.page}集`).trim(),
      sort: hasOverrideSort ? Number(overrideSort) : baseSort + index,
    };
  });
}

async function expandSource(source, options) {
  if (source?.allPages !== true
    || String(source?.platform || 'bilibili').toLowerCase() !== 'bilibili') {
    return source;
  }
  const bvid = configuredBvid(source);
  if (!bvid) throw new Error(`allPages 条目缺少 BV 号：${source?.title || ''}`.trim());
  const info = await fetchBilibiliVideoInfo(bvid, options);
  return {
    ...source,
    title: String(source.title || '').trim() || info.title,
    items: expandedItems(source, info.pages),
  };
}

export async function expandBilibiliVideoPages(config, options = {}) {
  if (!config || !Array.isArray(config.sources)) return config;
  const expanded = await Promise.all(config.sources.map(async (source) => {
    try {
      return await expandSource(source, options);
    } catch (error) {
      if (typeof options.onError === 'function') {
        options.onError(error, source);
        return null;
      }
      throw error;
    }
  }));
  return {
    ...config,
    sources: expanded.filter(Boolean),
  };
}

export const bilibiliVideoConfigInternals = {
  configuredBvid,
  expandedItems,
  normalizedPages,
};
