#!/usr/bin/env node
/** “可能过期”提示：阈值边界、时间戳缺失/非法、done/idle 不提示、办公室与工作台共用同一规则、样例里有过期样例。
 * 全程用注入的 now，不读真实时钟。 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const WEB = path.resolve(__dirname, '..');
const Stale = require(path.join(WEB, 'stale.js'));
const core = require(path.join(WEB, 'workbench-core.js'));

const T0 = Date.parse('2026-11-27T05:00:00+08:00');
const HOUR = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();

test('阈值是常量：6 小时', () => {
  assert.equal(Stale.STALE_AFTER_HOURS, 6);
  assert.equal(Stale.STALE_AFTER_MS, 6 * HOUR);
});

test('边界：刚好 6 小时不提示；多 1 毫秒才提示；少 1 毫秒不提示', () => {
  for (const status of ['running', 'waiting', 'waiting_user', 'blocked']) {
    assert.equal(Stale.isStale(status, iso(T0), T0 + 6 * HOUR - 1), false, `${status} -1ms`);
    assert.equal(Stale.isStale(status, iso(T0), T0 + 6 * HOUR), false, `${status} 刚好 6h`);
    assert.equal(Stale.isStale(status, iso(T0), T0 + 6 * HOUR + 1), true, `${status} +1ms`);
    assert.equal(Stale.isStale(status, iso(T0), T0 + 30 * HOUR), true, `${status} 30h`);
  }
});

test('只看这四种状态：done / idle / offline / billing / ready / review 再久也不提示', () => {
  const longAgo = T0 + 100 * HOUR;
  for (const status of ['done', 'idle', 'offline', 'billing', 'ready', 'review', '', null, undefined, 'constructor']) {
    assert.equal(Stale.isStale(status, iso(T0), longAgo), false, String(status));
  }
});

test('时间戳缺失或非法：不提示（无法判断）', () => {
  const now = T0 + 100 * HOUR;
  for (const bad of ['', '   ', null, undefined, 0, 123, {}, [], 'not-a-date', '1', '2026', '11/27/2026', 'NaN']) {
    assert.equal(Stale.isStale('running', bad, now), false, JSON.stringify(bad));
  }
  assert.ok(Number.isNaN(Stale.parseTimestamp('1')), '宽松的 Date.parse 会把 "1" 当成 2001 年，这里必须拒绝');
});

test('now 不是有限数字：不提示，不回退到真实时钟', () => {
  for (const bad of [undefined, null, NaN, Infinity, '2026-11-27', {}]) {
    assert.equal(Stale.isStale('running', iso(T0), bad), false, String(bad));
  }
});

test('时间戳晚于 now（时钟漂移）：不提示', () => {
  assert.equal(Stale.isStale('blocked', iso(T0 + 10 * HOUR), T0), false);
});

test('带时区与不带时区的 ISO 都能解析，+08:00 与 Z 等价', () => {
  assert.equal(
    Stale.isStale('running', '2026-11-27T05:00:00+08:00', Date.parse('2026-11-26T21:00:00Z') + 6 * HOUR + 1),
    true
  );
  assert.equal(Stale.isStale('running', '2026-11-26T21:00:00Z', Date.parse('2026-11-26T21:00:00Z') + 6 * HOUR), false);
  assert.equal(Stale.isStale('running', ' 2026-11-26T21:00:00Z ', Date.parse('2026-11-26T21:00:00Z') + 7 * HOUR), true);
});

test('isStale 不改入参：只返回布尔，不触碰状态值', () => {
  const st = Object.freeze({ status: 'running', updated_at: iso(T0) });
  assert.equal(Stale.isStale(st.status, st.updated_at, T0 + 9 * HOUR), true);
  assert.equal(st.status, 'running');
});

test('样例时钟：固定起点 + 页面已打开时长', () => {
  const base = Date.parse(Stale.SAMPLE_NOW_ISO);
  assert.equal(Stale.sampleNowMs(0), base);
  assert.equal(Stale.sampleNowMs(5 * HOUR), base + 5 * HOUR);
  assert.equal(Stale.sampleNowMs(-1), base);
  assert.equal(Stale.sampleNowMs(NaN), base);
});

/* ---------- 工作台：用卡片自己的实际状态名 ---------- */

const mk = (over) => ({
  id: 'quant/t1', project: 'quant', stage: 'backtest', state: 'running', owner: 'openai', next: 'deepseek',
  gate: 'none', updated_at: iso(T0), ...over,
});
const ctxAt = (nowMs) => ({ bots: {}, nowMs });

test('工作台：running / waiting_user / blocked 过期时有标签、置灰 class、更新时间，state 值不变', () => {
  for (const state of ['running', 'waiting_user', 'blocked']) {
    const card = mk({ state, gate: state === 'blocked' ? 'error' : 'none' });
    const html = core.cardHtml(card, ctxAt(T0 + 6 * HOUR + 1));
    assert.match(html, /可能过期/, state);
    assert.match(html, /wb-card[^"]* is-stale/, state);
    assert.match(html, /<time class="is-stale" datetime="[^"]+">11-27 05:00/, state);
    assert.equal(card.state, state);
    // 仍保留原有高亮语义
    if (state === 'waiting_user') assert.match(html, /is-waiting/);
    if (state === 'blocked') assert.match(html, /is-blocked/);
  }
});

test('工作台：刚好 6 小时、done、ready、review、时间缺失/非法都不显示“可能过期”', () => {
  const now = T0 + 6 * HOUR;
  assert.doesNotMatch(core.cardHtml(mk({}), ctxAt(now)), /可能过期|is-stale/);
  const later = T0 + 50 * HOUR;
  for (const state of ['done', 'ready', 'review']) {
    assert.doesNotMatch(core.cardHtml(mk({ state }), ctxAt(later)), /可能过期|is-stale/, state);
  }
  for (const bad of ['', 'garbage', null]) {
    const html = core.cardHtml(mk({ updated_at: bad }), ctxAt(later));
    assert.doesNotMatch(html, /可能过期|is-stale/, String(bad));
  }
});

test('工作台：isCardStale 与 stale.js 同一规则', () => {
  assert.equal(core.isCardStale(mk({}), T0 + 6 * HOUR), false);
  assert.equal(core.isCardStale(mk({}), T0 + 6 * HOUR + 1), true);
  assert.equal(core.isCardStale(null, T0), false);
});

test('工作台：整板渲染里过期卡片不改变统计数字（只改显示）', () => {
  const cards = [mk({ id: 'quant/a' }), mk({ id: 'quant/b', state: 'blocked', gate: 'error' })];
  const model = core.buildModel(cards);
  const fresh = core.renderBoard(model, ctxAt(T0 + HOUR));
  const stale = core.renderBoard(model, ctxAt(T0 + 9 * HOUR));
  assert.equal(fresh.stats, stale.stats);
  assert.doesNotMatch(fresh.lanes, /可能过期/);
  assert.match(stale.lanes, /可能过期/);
});

/* ---------- 样例数据：?sample=1 里恰好有刻意放的过期样例 ---------- */

test('样例：在样例时钟下，办公室有 1 个、工作台有 1 张过期，其余都不过期', () => {
  const now = Stale.sampleNowMs(0);
  const botStale = [];
  for (const f of fs.readdirSync(WEB).filter((n) => /^sample-.+\.json$/.test(n) && n !== 'sample-pipelines.json')) {
    const d = JSON.parse(fs.readFileSync(path.join(WEB, f), 'utf8'));
    if (Stale.isStale(d.status, d.updated_at, now)) botStale.push(`${d.id}:${d.status}`);
  }
  assert.deepEqual(botStale, ['deepseek:waiting']);
  const sample = JSON.parse(fs.readFileSync(path.join(WEB, 'sample-pipelines.json'), 'utf8'));
  const cardStale = Object.values(sample.items).filter((c) => core.isCardStale(c, now)).map((c) => c.id);
  assert.deepEqual(cardStale, ['foreign-trade/shipment-0003']);
});

/* ---------- 接线：页面加载、预缓存、桥 ---------- */

test('接线：index.html 在 app.js 之前加载 stale.js；sw.js 预缓存它；app.js 用 StaleCheck 且桥里有 nowMs', () => {
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  const iStale = html.indexOf('./stale.js');
  assert.ok(iStale > 0 && iStale < html.indexOf('./app.js'), 'stale.js 必须先于 app.js');
  assert.ok(iStale < html.indexOf('./workbench-core.js'));
  const sw = fs.readFileSync(path.join(WEB, 'sw.js'), 'utf8');
  assert.ok(sw.includes("'./stale.js'"));
  const app = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
  assert.match(app, /window\.StaleCheck/);
  assert.match(app, /mode: \(\) => effectiveMode,\s*nowMs,/);
  // 阈值不得在别处另写一份
  for (const f of ['app.js', 'workbench-core.js', 'workbench.js']) {
    const src = fs.readFileSync(path.join(WEB, f), 'utf8');
    assert.doesNotMatch(src, /6\s*\*\s*(60|3600)/, `${f} 不应自己写 6 小时阈值`);
  }
});
