#!/usr/bin/env node
/** 从 sw.js 抽出 cacheable()，确认只缓存同源 200、不缓存 206。 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const swPath = path.resolve(__dirname, '..', 'sw.js');
const src = fs.readFileSync(swPath, 'utf8');

test('CACHE_VERSION 已升级，cacheable 只接受同源 200', () => {
  const ver = src.match(/const CACHE_VERSION = '([^']+)';/);
  assert.ok(ver, '找不到 CACHE_VERSION');
  assert.notEqual(ver[1], 'v1', '改了缓存规则后版本号应 +1，不能仍是 v1');

  const fn = src.match(/function cacheable\(response\) \{[\s\S]*?\n\}/);
  assert.ok(fn, '找不到 cacheable()');
  const cacheable = new Function(`${fn[0]}; return cacheable;`)();

  assert.equal(cacheable({ ok: true, status: 200, type: 'basic' }), true);
  assert.equal(cacheable({ ok: true, status: 206, type: 'basic' }), false, '不得缓存 206');
  assert.equal(cacheable({ ok: true, status: 200, type: 'cors' }), false, '不得缓存跨域 cors');
  assert.equal(cacheable({ ok: true, status: 200, type: 'opaque' }), false);
  assert.equal(cacheable({ ok: true, status: 201, type: 'basic' }), false);
  assert.equal(cacheable({ ok: false, status: 404, type: 'basic' }), false);
  assert.equal(cacheable(null), false);
});
