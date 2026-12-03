/* AI 办公室 Service Worker
 * - 离线外壳：预缓存 html/js/css/配置/底图/头像/人物图
 * - 状态数据（../status/*.json、sample-*.json）网络优先，断网才用上次结果
 * - 跨域请求（云端 Worker API）与任何带 Authorization 的请求一律直通，绝不缓存
 * - 处理 push / notificationclick
 * 改动外壳文件后把 CACHE_VERSION 加一，旧缓存在 activate 时自动清理。
 */
'use strict';

const CACHE_VERSION = 'v12';
const CACHE_PREFIX = 'ai-office-';
const SHELL_CACHE = `${CACHE_PREFIX}shell-${CACHE_VERSION}`;
const RUNTIME_CACHE = `${CACHE_PREFIX}runtime-${CACHE_VERSION}`;
const DATA_CACHE = `${CACHE_PREFIX}data-${CACHE_VERSION}`;
const RUNTIME_MAX_ENTRIES = 80;

const IDS = ['grokbot', 'openai', 'deepseek', 'gemini', 'workbuddy', 'codex', 'volcano', 'eggbot', 'instabox', 'github', 'claude'];

const CORE_SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './quota.js',
  './stale.js',
  './walkgrid.js',
  './workbench.css',
  './workbench-core.js',
  './workbench.js',
  './manifest.webmanifest',
  './config/characters.json',
  './config/walk-grid.json',
  './config/walk-cycles.json',
  './assets/manifest.json',
  './assets/office-bg.webp',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
  './icons/badge-96.png',
];

// runtime.json 是本地/部署时才有的配置（不入库，仓库只提交 runtime.example.json），缺失不应让安装失败
const OPTIONAL_SHELL = ['./config/runtime.json'];
for (const id of IDS) {
  OPTIONAL_SHELL.push(`./assets/avatars/${id}.webp`);
  for (const pose of ['seated', 'walk', 'rest']) {
    OPTIONAL_SHELL.push(`./assets/sprites/${id}-${pose}.webp`);
  }
}
const WALK_SHEETS = [
  'grokbot',
  'openai',
  'workbuddy',
  'codex',
  'deepseek',
  'gemini',
  'claude',
  'eggbot',
  'instabox',
  'github',
  'volcano',
];
for (const id of WALK_SHEETS) {
  OPTIONAL_SHELL.push(`./assets/sprites/${id}-walk-sheet.png`);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await cache.addAll(CORE_SHELL.map((u) => new Request(u, { cache: 'reload' })));
      // 单个人物图缺失不应让安装失败
      await Promise.allSettled(OPTIONAL_SHELL.map((u) => cache.add(new Request(u, { cache: 'reload' }))));
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, RUNTIME_CACHE, DATA_CACHE]);
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n.startsWith(CACHE_PREFIX) && !keep.has(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
    })()
  );
});

function isStatusData(url) {
  return (
    /\/status\/[^/]+\.json$/.test(url.pathname) ||
    /\/sample-[^/]+\.json$/.test(url.pathname) ||
    /\/pipelines-local\.json$/.test(url.pathname)
  );
}

function isImage(url) {
  return /\.(png|webp|jpe?g|gif|svg)$/i.test(url.pathname);
}

function cacheable(response) {
  // 只缓存同源（type=basic）的完整 200；206 部分内容、跨域 cors/opaque 都不进缓存。
  return Boolean(response && response.status === 200 && response.type === 'basic');
}

/** 去掉 ?t= 等查询串作缓存键，避免每次轮询都新增条目。 */
function keyWithoutSearch(url) {
  const u = new URL(url.href);
  u.search = '';
  return u.href;
}

async function networkFirst(request, cacheName, cacheKey) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (cacheable(response)) {
      cache.put(cacheKey, response.clone()).catch(() => {});
    }
    return response;
  } catch (err) {
    const hit = (await cache.match(cacheKey)) || (await caches.match(cacheKey, { ignoreSearch: true }));
    if (hit) return hit;
    throw err;
  }
}

async function trimCache(cacheName, max) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - max; i++) {
    await cache.delete(keys[i]);
  }
}

async function staleWhileRevalidate(event, request) {
  const cached = await caches.match(request, { ignoreSearch: false });
  const refresh = fetch(request)
    .then(async (response) => {
      if (cacheable(response)) {
        const shell = await caches.open(SHELL_CACHE);
        const inShell = await shell.match(request);
        const target = inShell ? shell : await caches.open(RUNTIME_CACHE);
        await target.put(request, response.clone());
        if (!inShell) await trimCache(RUNTIME_CACHE, RUNTIME_MAX_ENTRIES);
      }
      return response;
    })
    .catch(() => null);
  if (cached) {
    event.waitUntil(refresh);
    return cached;
  }
  const fresh = await refresh;
  return fresh || Response.error();
}

async function handleNavigate(request) {
  try {
    const response = await fetch(request);
    const path = new URL(request.url).pathname;
    if (cacheable(response) && (path.endsWith('/') || path.endsWith('/index.html'))) {
      const cache = await caches.open(SHELL_CACHE);
      cache.put('./index.html', response.clone()).catch(() => {});
    }
    return response;
  } catch (_err) {
    const cache = await caches.open(SHELL_CACHE);
    return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  // 带口令的请求（云端 GET /status 等）绝不经过缓存
  if (request.headers.has('Authorization')) return;
  const url = new URL(request.url);
  // 跨域（云端 Worker API、推送服务等）直通浏览器默认网络栈
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigate(request));
    return;
  }
  if (isStatusData(url)) {
    event.respondWith(networkFirst(request, DATA_CACHE, keyWithoutSearch(url)));
    return;
  }
  if (isImage(url)) {
    event.respondWith(staleWhileRevalidate(event, request));
    return;
  }
  // html/js/css/json 配置：网络优先（保证更新即时生效），断网回退外壳缓存
  event.respondWith(networkFirst(request, SHELL_CACHE, keyWithoutSearch(url)));
});

/* ---------------- 推送通知 ---------------- */

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (_err) {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = typeof data.title === 'string' && data.title ? data.title : 'AI 办公室状态更新';
  const options = {
    body: typeof data.body === 'string' ? data.body : '',
    tag: typeof data.tag === 'string' && data.tag ? data.tag : 'ai-office',
    renotify: true,
    icon: './icons/icon-192.png',
    badge: './icons/badge-96.png',
    lang: 'zh-CN',
    data: { url: typeof data.url === 'string' ? data.url : './', id: data.id || null, status: data.status || null },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const scope = self.registration.scope;
  let target;
  try {
    target = new URL((event.notification.data && event.notification.data.url) || './', scope);
    if (target.origin !== self.location.origin) target = new URL('./', scope);
  } catch (_err) {
    target = new URL('./', scope);
  }
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = all.find((c) => c.url.startsWith(scope));
      if (existing) {
        await existing.focus();
        return;
      }
      await self.clients.openWindow(target.href);
    })()
  );
});
