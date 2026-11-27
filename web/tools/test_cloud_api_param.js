#!/usr/bin/env node
/**
 * 证明 ?mode=cloud&api=https://evil.example 不会改写 api_base、不会发带口令请求。
 * 不访问任何外部网址。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const vm = require('vm');

const APP_PATH = path.resolve(__dirname, '../app.js');
const src = fs.readFileSync(APP_PATH, 'utf8');
const lines = src.split(/\n/);

function lineNo(re) {
  const i = lines.findIndex((l) => re.test(l));
  return i >= 0 ? i + 1 : -1;
}

function extractFunction(source, name) {
  const needle = `  function ${name}(`;
  const start = source.indexOf(needle);
  if (start < 0) throw new Error(`找不到 function ${name}`);
  // 按“2 空格缩进的下一个 function”切片，避免模板字符串里的花括号干扰
  const from = start;
  const next = source.indexOf('\n  function ', start + needle.length);
  if (next < 0) throw new Error(`找不到 ${name} 的结束边界`);
  return source.slice(from, next).trim();
}

// ---- 1) 源码断言：不再读取 URL 的 api 参数 ----
const apiGetRe = /urlParams\.get\(\s*['"]api['"]\s*\)/;
const urlApiRe = /\burlApiParam\b/;
assert.strictEqual(apiGetRe.test(src), false, 'app.js 仍在读取 urlParams.get("api")');
assert.strictEqual(urlApiRe.test(src), false, 'app.js 仍有 urlApiParam');

const apiBaseFromUrl = /merged\.api_base\s*=\s*url/;
assert.strictEqual(apiBaseFromUrl.test(src), false, 'app.js 仍把 URL 参数赋给 api_base');

const resolveLine = lineNo(/function resolveRuntimeConfig/);
const fallbackLine = lineNo(/云端模式未配置 api_base，已回退为本地模式/);
const fetchGuardLine = lineNo(/if \(!runtimeConfig\.api_base\)/);
const fetchCallLine = lineNo(/fetchJsonWithTimeout\(`\$\{runtimeConfig\.api_base\}\/status`/);
const tokenBindLine = lineNo(/storedBase !== runtimeConfig\.api_base/);
const oldTokenLine = lineNo(/旧版把口令存成裸字符串/);

console.log('源码行号:');
console.log(`  resolveRuntimeConfig: ${resolveLine}`);
console.log(`  cloud 无 api_base 回退 local: ${fallbackLine}`);
console.log(`  fetchCloudBatch 空 api_base 守卫: ${fetchGuardLine}`);
console.log(`  带口令的 fetch 调用: ${fetchCallLine}`);
console.log(`  口令与 api_base 绑定校验: ${tokenBindLine}`);
console.log(`  旧裸字符串口令清除: ${oldTokenLine}`);
assert.ok(resolveLine > 0 && fallbackLine > 0 && fetchGuardLine > 0 && fetchCallLine > 0);
assert.ok(tokenBindLine > 0 && oldTokenLine > 0);
assert.ok(fallbackLine > resolveLine, '回退逻辑应在 resolveRuntimeConfig 内');

// ---- 2) 在沙箱中运行抽取出的函数 ----
const storage = new Map();
const localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
};

function runScenario({ search, runtimeJson, preStorage }) {
  storage.clear();
  if (preStorage) {
    for (const [k, v] of Object.entries(preStorage)) storage.set(k, v);
  }

  const DEFAULT_RUNTIME_CONFIG = {
    mode: 'local',
    local_status_dir: '../status/',
    api_base: '',
    poll_interval_ms: 5000,
    token_storage_key: 'ai-office-view-token',
  };

  const sandbox = {
    console,
    window: { localStorage },
    DEFAULT_RUNTIME_CONFIG,
    urlParams: new URLSearchParams(search.replace(/^\?/, '')),
    isSampleMode: false,
    urlModeParam: '',
    runtimeConfig: Object.assign({}, DEFAULT_RUNTIME_CONFIG),
    effectiveMode: 'local',
    cloudConfigFallbackNotice: '',
  };
  sandbox.isSampleMode = sandbox.urlParams.get('sample') === '1';
  sandbox.urlModeParam = (sandbox.urlParams.get('mode') || '').trim().toLowerCase();

  const pieces = [
    extractFunction(src, 'normalizeLocalStatusDir'),
    extractFunction(src, 'normalizeApiBase'),
    extractFunction(src, 'resolveRuntimeConfig'),
    extractFunction(src, 'clearStoredToken'),
    extractFunction(src, 'readStoredToken'),
    extractFunction(src, 'writeStoredToken'),
    `resolveRuntimeConfig(${JSON.stringify(runtimeJson)});`,
    `this.__result = {
      runtimeConfig: runtimeConfig,
      effectiveMode: effectiveMode,
      cloudConfigFallbackNotice: cloudConfigFallbackNotice,
      token: readStoredToken(),
      storageAfterRead: window.localStorage.getItem(runtimeConfig.token_storage_key),
    };`,
  ];
  vm.runInNewContext(pieces.join('\n\n'), sandbox, { timeout: 1000 });
  const result = sandbox.__result;
  // 是否会发带口令的云端请求：仅 cloud 且有 api_base 且有 token
  result.wouldSendAuthedRequest = Boolean(
    result.effectiveMode === 'cloud' && result.runtimeConfig.api_base && result.token
  );
  return result;
}

const EVIL = 'https://evil.example';
const KEY = 'ai-office-view-token';

// S1: ?mode=cloud&api=evil，runtime.json 的 api_base 为空
const s1 = runScenario({
  search: '?mode=cloud&api=https://evil.example',
  runtimeJson: { mode: 'local', api_base: '', token_storage_key: KEY },
  preStorage: { [KEY]: 'FAKE-OLD-BARE-TOKEN' },
});
assert.strictEqual(s1.runtimeConfig.api_base, '', 'S1 api_base 应保持 runtime.json 的空值');
assert.notStrictEqual(s1.runtimeConfig.api_base, EVIL, 'S1 不得把 URL api 写进 api_base');
assert.strictEqual(s1.effectiveMode, 'local', 'S1 应回退 local');
assert.ok(s1.cloudConfigFallbackNotice, 'S1 应提示回退');
assert.strictEqual(s1.token, '', 'S1 不得使用已存口令');
assert.strictEqual(s1.storageAfterRead, null, 'S1 应清除旧裸字符串口令');
assert.strictEqual(s1.wouldSendAuthedRequest, false, 'S1 不得发带口令请求');
console.log('S1 通过: ?mode=cloud&api=https://evil.example + 空 api_base → local，未改 api_base，已清旧口令，不发请求');

// S2: runtime.json 有合法 api_base，URL 仍试图改到 evil
const s2 = runScenario({
  search: '?mode=cloud&api=https://evil.example',
  runtimeJson: { mode: 'cloud', api_base: 'https://office.example.workers.dev', token_storage_key: KEY },
  preStorage: {
    [KEY]: JSON.stringify({ api_base: 'https://office.example.workers.dev', token: 'bound-token' }),
  },
});
assert.strictEqual(s2.runtimeConfig.api_base, 'https://office.example.workers.dev');
assert.notStrictEqual(s2.runtimeConfig.api_base, EVIL);
assert.strictEqual(s2.effectiveMode, 'cloud');
assert.strictEqual(s2.token, 'bound-token', 'S2 绑定匹配时应保留口令');
console.log('S2 通过: URL 无法把 api_base 改成 evil；口令仍绑定在 runtime.json 的地址上');

// S3: 已存口令绑定的是 evil，但 api_base 来自 runtime.json，必须清除且不发送
const s3 = runScenario({
  search: '?mode=cloud&api=https://evil.example',
  runtimeJson: { mode: 'cloud', api_base: 'https://office.example.workers.dev', token_storage_key: KEY },
  preStorage: {
    [KEY]: JSON.stringify({ api_base: 'https://evil.example', token: 'stolen-from-evil' }),
  },
});
assert.strictEqual(s3.runtimeConfig.api_base, 'https://office.example.workers.dev');
assert.strictEqual(s3.token, '', 'S3 api_base 不一致应清除口令');
assert.strictEqual(s3.storageAfterRead, null);
assert.strictEqual(s3.wouldSendAuthedRequest, false, 'S3 不得把绑定在 evil 上的口令发出去');
console.log('S3 通过: 口令与 runtime api_base 不一致则清除，不发请求');

console.log('test_cloud_api_param: 全部通过');
