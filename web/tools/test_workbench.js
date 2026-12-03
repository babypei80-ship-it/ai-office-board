#!/usr/bin/env node
/** 业务工作台：摘要过滤、阶段归类、高亮、HTML 转义、样例数据与外壳文件引用。不访问网络。 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const WEB = path.resolve(__dirname, '..');
const core = require(path.join(WEB, 'workbench-core.js'));
const sample = JSON.parse(fs.readFileSync(path.join(WEB, 'sample-pipelines.json'), 'utf8'));
const NOW = Date.parse('2026-11-27T11:05:00+08:00');
const bots = {
  openai: { name: 'OpenAI工具人', status: 'running' },
  gemini: { name: 'Gemini工具人', status: 'blocked' },
};

const mk = (over) => ({
  id: 'quant/t1', project: 'quant', stage: 'backtest', state: 'running', owner: 'openai', next: 'deepseek',
  gate: 'none', updated_at: '2026-11-27T11:00:00+08:00', ...over,
});

test('样例数据只含 8 个摘要字段，并覆盖 6 种 state、需高亮的三类情形', () => {
  const states = new Set();
  for (const c of Object.values(sample.items)) {
    assert.deepEqual(Object.keys(c), core.SUMMARY_FIELDS, c.id);
    states.add(c.state);
  }
  assert.deepEqual([...states].sort(), ['blocked', 'done', 'ready', 'review', 'running', 'waiting_user']);
  const cards = core.normalizePayload(sample);
  assert.ok(cards.some((c) => c.state === 'waiting_user'));
  assert.ok(cards.some((c) => c.state === 'blocked'));
  assert.ok(cards.some(core.isOverBudget));
});

test('sanitizeCard：丢弃额外字段与非法枚举，不保留自由文本', () => {
  const dirty = { ...mk({ state: 'weird', gate: 'hacker' }), history: [{ note: 'x' }], budget: { spent_usd: 1 }, goal: 'secret goal', token: 'sk-1' };
  const c = core.sanitizeCard(dirty);
  assert.deepEqual(Object.keys(c), core.SUMMARY_FIELDS);
  assert.equal(c.state, null);
  assert.equal(c.gate, null);
  assert.ok(!JSON.stringify(c).includes('secret goal'));
  assert.ok(!JSON.stringify(c).includes('sk-1'));
  assert.equal(core.sanitizeCard({ state: 'ready' }), null);
  assert.equal(core.sanitizeCard(null), null);
  assert.equal(core.sanitizeCard(mk({ project: null, id: 'foreign-trade/x' })).project, 'foreign-trade');
});

test('normalizePayload：兼容 {items:{}}、数组与裸对象', () => {
  assert.equal(core.normalizePayload({ items: { a: mk({ id: 'quant/a' }) } }).length, 1);
  assert.equal(core.normalizePayload([mk(), { nope: 1 }]).length, 1);
  assert.equal(core.normalizePayload({ x: mk({ id: 'quant/x' }) }).length, 1);
  assert.equal(core.normalizePayload(null).length, 0);
  assert.equal(core.normalizePayload('oops').length, 0);
});

test('泳道定义：量化 5 环节、外贸 7 环节、抖店预留', () => {
  const by = Object.fromEntries(core.LANES.map((l) => [l.id, l]));
  assert.deepEqual(by.quant.stages.map((s) => s.label), ['数据', '研究', '回测', '复核', '报告']);
  assert.deepEqual(by['foreign-trade'].stages.map((s) => s.label), ['调研', '选品分析', '推广', '文案单证', '跟进', '物流', '财务']);
  assert.equal(by['douyin-shop'].reserved, true);
  assert.equal(by['douyin-shop'].stages.length, 0);
});

test('matchStage：id、别名、中文、包含匹配；未知返回 null', () => {
  const q = core.LANES[0];
  const t = core.LANES[1];
  assert.equal(core.matchStage(q, 'backtest'), 'backtest');
  assert.equal(core.matchStage(q, '回测'), 'backtest');
  assert.equal(core.matchStage(q, 'Backtest-2'), 'backtest');
  assert.equal(core.matchStage(t, 'copy'), 'docs');
  assert.equal(core.matchStage(t, '选品'), 'selection');
  assert.equal(core.matchStage(q, 'coverage'), null);
  assert.equal(core.matchStage(q, null), null);
});

test('buildModel：归类、未归类、其它项目、待关注与统计', () => {
  const model = core.buildModel(core.normalizePayload(sample));
  const quant = model.lanes.find((l) => l.id === 'quant');
  const trade = model.lanes.find((l) => l.id === 'foreign-trade');
  assert.equal(quant.stages.find((s) => s.id === 'review').cards[0].id, 'quant/ma-cross-review');
  assert.deepEqual(quant.extra.map((c) => c.id), ['quant/data-cleanup']);
  assert.equal(trade.stages.find((s) => s.id === 'followup').cards.length, 2);
  assert.equal(trade.stages.find((s) => s.id === 'followup').cards[0].state, 'waiting_user', '严重度高的排前');
  assert.deepEqual(model.other.map((c) => c.id), ['ai-office/workflow-board']);
  assert.equal(model.counts.total, 15);
  assert.equal(model.counts.waiting_user, 3);
  assert.equal(model.counts.blocked, 2);
  assert.equal(model.counts.over_budget, 3); // data-cleanup(error)、led-lamp-quote(error)、fx-profit-sheet(spend)
  assert.ok(model.attention.length >= 5);
  assert.equal(model.attention[0].gate === 'error' || model.attention[0].state === 'blocked', true);
});

test('超预算判定：gate=error 或 spend；其余 gate 不算', () => {
  assert.equal(core.isOverBudget(mk({ gate: 'error' })), true);
  assert.equal(core.isOverBudget(mk({ gate: 'spend' })), true);
  assert.equal(core.isOverBudget(mk({ gate: 'user_confirm' })), false);
  assert.equal(core.isOverBudget(mk({ gate: 'none' })), false);
  assert.equal(core.needsAttention(mk({ state: 'waiting_user' })), true);
  assert.equal(core.needsAttention(mk({ state: 'done' })), false);
});

test('卡片 HTML：显示 Bot 名、状态图标、卡 id、更新时间；waiting/blocked/超预算有高亮类', () => {
  const ctx = { bots, nowMs: NOW };
  const run = core.cardHtml(mk(), ctx);
  assert.match(run, /OpenAI工具人/);
  assert.match(run, /⚙️/);
  assert.match(run, /quant\/t1/);
  assert.match(run, /11-27 11:00 · 5分钟前/);
  assert.ok(!/is-waiting|is-blocked|is-over/.test(run));

  const wait = core.cardHtml(mk({ state: 'waiting_user', gate: 'user_confirm' }), ctx);
  assert.match(wait, /class="wb-card [^"]*is-waiting/);
  assert.match(wait, /等用户/);
  assert.match(wait, /待用户确认/);

  const block = core.cardHtml(mk({ state: 'blocked', owner: 'gemini' }), ctx);
  assert.match(block, /is-blocked/);
  assert.match(block, /⛔/);
  assert.match(block, /face-dead/);

  const over = core.cardHtml(mk({ state: 'blocked', gate: 'error' }), ctx);
  assert.match(over, /is-over/);
  assert.match(over, /超预算/);

  const unknownBot = core.cardHtml(mk({ owner: 'someone' }), ctx);
  assert.match(unknownBot, /someone/);
  assert.match(core.cardHtml(mk({ owner: null }), ctx), /未指定/);
});

test('HTML 转义：id/owner 里的标签不会被注入', () => {
  const evil = core.sanitizeCard(mk({ id: 'quant/<img src=x onerror=alert(1)>', owner: '"><script>1</script>' }));
  const html = core.cardHtml(evil, { bots: {}, nowMs: NOW });
  assert.ok(!html.includes('<img src=x'));
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;img/);
});

test('renderBoard：泳道/环节顺序、抖店预留、粒子连线、统计块', () => {
  const model = core.buildModel(core.normalizePayload(sample));
  const out = core.renderBoard(model, { bots, nowMs: NOW });
  const order = ['数据', '研究', '回测', '复核', '报告'];
  let pos = out.lanes.indexOf('量化流水线');
  assert.ok(pos >= 0);
  for (const label of order) {
    const i = out.lanes.indexOf(`<h4>${label}</h4>`, pos);
    assert.ok(i > pos, label);
    pos = i;
  }
  for (const label of ['调研', '选品分析', '推广', '文案单证', '跟进', '物流', '财务']) {
    assert.ok(out.lanes.includes(`<h4>${label}</h4>`), label);
  }
  assert.match(out.lanes, /抖店流水线/);
  assert.match(out.lanes, /is-reserved/);
  assert.match(out.lanes, /预留/);
  assert.ok((out.lanes.match(/class="wb-particle p1"/g) || []).length >= 8, '连线粒子');
  assert.match(out.lanes, /wb-orb/);
  assert.match(out.lanes, /待关注/);
  assert.match(out.lanes, /其它项目/);
  assert.match(out.lanes, /未归类阶段/);
  assert.match(out.stats, /交接单/);
  assert.match(out.stats, /超预算/);
  assert.ok(!/history|budget|goal/.test(out.lanes), '不渲染摘要之外的字段');
});

test('空数据：不报错，泳道节点显示暂无交接单，待关注显示一切正常', () => {
  const out = core.renderBoard(core.buildModel([]), { bots: {}, nowMs: NOW });
  assert.match(out.lanes, /暂无交接单/);
  assert.match(out.lanes, /一切正常/);
});

test('formatUpdated：北京时间固定 UTC+8；非法时间不抛错', () => {
  assert.equal(core.formatUpdated('2026-11-27T00:30:00Z', Date.parse('2026-11-27T02:30:00Z')), '11-27 08:30 · 2小时前');
  assert.equal(core.formatUpdated(null, NOW), '时间未知');
  assert.equal(core.formatUpdated('昨天', NOW), '时间未知');
});

test('外壳：index.html 有切换标签与工作台脚本；sw.js 预缓存新文件且 CACHE_VERSION=v12', () => {
  const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
  for (const needle of ['id="view-tab-office"', 'id="view-tab-flow"', 'id="view-flow"', 'workbench.css', 'workbench-core.js', 'workbench.js']) {
    assert.ok(html.includes(needle), needle);
  }
  const sw = fs.readFileSync(path.join(WEB, 'sw.js'), 'utf8');
  assert.match(sw, /const CACHE_VERSION = 'v12';/);
  for (const f of ['workbench.css', 'workbench-core.js', 'workbench.js']) {
    assert.ok(sw.includes(`'./${f}'`), f);
    assert.ok(fs.existsSync(path.join(WEB, f)), f);
  }
  assert.match(sw, /pipelines-local/);
});

test('sanitizeCard：state/gate 用 hasOwnProperty，不把 constructor 等当成合法枚举', () => {
  assert.equal(core.sanitizeCard(mk({ state: 'constructor' })).state, null);
  assert.equal(core.sanitizeCard(mk({ state: 'toString' })).state, null);
  assert.equal(core.sanitizeCard(mk({ state: '__proto__' })).state, null);
  assert.equal(core.sanitizeCard(mk({ state: 'running' })).state, 'running');
  assert.equal(core.sanitizeCard(mk({ gate: 'constructor' })).gate, null);
  assert.equal(core.sanitizeCard(mk({ gate: 'spend' })).gate, 'spend');
});

test('云模式冷启动：runtime 就绪前不拉本地文件；云错误不含本机路径', () => {
  const pending = core.resolveDataSource({ sampleParam: '', runtimeReady: false, mode: 'local' });
  assert.equal(pending.ready, false);
  assert.equal(pending.fetchLocal, false);
  assert.equal(pending.fetchCloud, false);
  assert.equal(pending.fetchSample, false);
  assert.equal(pending.loading, true);
  assert.equal(pending.mode, null);

  const cloud = core.resolveDataSource({ sampleParam: '', runtimeReady: true, mode: 'cloud' });
  assert.equal(cloud.mode, 'cloud');
  assert.equal(cloud.fetchLocal, false);
  assert.equal(cloud.fetchCloud, true);
  assert.equal(cloud.fetchSample, false);

  const local = core.resolveDataSource({ sampleParam: '', runtimeReady: true, mode: 'local' });
  assert.equal(local.mode, 'local');
  assert.equal(local.fetchLocal, true);

  const sampleEarly = core.resolveDataSource({ sampleParam: '1', runtimeReady: false, mode: 'local' });
  assert.equal(sampleEarly.mode, 'sample');
  assert.equal(sampleEarly.fetchSample, true);
  assert.equal(sampleEarly.fetchLocal, false);

  const cloudErr = core.dataSourceError('cloud');
  assert.equal(cloudErr, core.CLOUD_LOAD_ERROR);
  assert.ok(!cloudErr.includes('/home'));
  assert.ok(!cloudErr.includes('pipelines-local'));
  assert.ok(!cloudErr.includes('sync.py'));
  assert.ok(!core.CLOUD_AUTH_ERROR.includes('/home'));
  assert.ok(!core.CLOUD_AUTH_INVALID.includes('/home'));
  assert.ok(!core.LOADING_TEXT.includes('/home'));
  assert.match(core.dataSourceError('local'), /pipelines-local\.json/);
  assert.equal(core.dataSourceError('sample'), core.SAMPLE_LOAD_ERROR);
});

test('workbench.js 先等 OfficeBridge.whenReady，云分支不请求本地文件', () => {
  const src = fs.readFileSync(path.join(WEB, 'workbench.js'), 'utf8');
  const app = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
  assert.match(app, /whenReady:\s*\(\)\s*=>\s*runtimeReadyPromise/);
  assert.match(app, /function markRuntimeReady/);
  assert.match(src, /await whenRuntimeReady\(\)/);
  const readyIdx = src.indexOf('await whenRuntimeReady()');
  const localFetchIdx = src.indexOf('fetchJson(`${LOCAL_URL}');
  assert.ok(readyIdx > 0 && localFetchIdx > readyIdx, '本地文件请求必须在 whenReady 之后');
  const cloudBlock = src.slice(src.indexOf('if (src.fetchCloud)'), localFetchIdx);
  assert.ok(!cloudBlock.includes('LOCAL_URL'), '云分支不得引用 pipelines-local');
  assert.ok(!/\/home\/[a-z]/.test(cloudBlock), '云分支不得出现本机路径');
});
