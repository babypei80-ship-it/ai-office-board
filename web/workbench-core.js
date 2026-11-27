/* 业务工作台：纯逻辑 + HTML 字符串渲染（浏览器与 node 测试共用，不碰 DOM）。
 * 输入是 sync 上传的 8 个摘要字段（id/project/stage/state/owner/next/gate/updated_at）。 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.WorkbenchCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 过期判断集中在 stale.js（阈值常量也在那里）；浏览器里由 index.html 先加载
  const Stale =
    typeof module === 'object' && module.exports && typeof require === 'function'
      ? require('./stale.js')
      : typeof self !== 'undefined'
        ? self.StaleCheck
        : null;

  const SUMMARY_FIELDS = ['id', 'project', 'stage', 'state', 'owner', 'next', 'gate', 'updated_at'];

  // 交接单 state（pipelines/README.md）
  const CARD_STATES = {
    ready: { label: '待开工', tone: 'ready', face: 'smile' },
    running: { label: '进行中', tone: 'run', face: 'smile' },
    review: { label: '复核中', tone: 'review', face: 'smile' },
    waiting_user: { label: '等用户', tone: 'wait', face: 'flat' },
    blocked: { label: '阻塞', tone: 'block', face: 'dead' },
    done: { label: '已完成', tone: 'done', face: 'smile' },
  };
  // 严重度：数字越大越要先看
  const STATE_SEVERITY = { blocked: 5, waiting_user: 4, review: 3, running: 2, ready: 1, done: 0 };

  const GATE_LABELS = {
    none: '',
    user_confirm: '待用户确认',
    spend: '花费闸门',
    publish: '发布闸门',
    external_send: '对外发送闸门',
    error: '出错/超预算',
  };
  // README 第 6 节：超预算 / 超 hops / 重试超限都会写成 state=blocked + gate=error；spend 闸门同样是预算问题
  const OVER_BUDGET_GATES = new Set(['error', 'spend']);

  // Bot 状态图标沿用 STATUS-SPEC
  const BOT_STATUS = {
    idle: { icon: '💤', label: '空闲' },
    running: { icon: '⚙️', label: '进行中' },
    waiting: { icon: '⏳', label: '等待确认' },
    blocked: { icon: '⛔', label: '卡住' },
    billing: { icon: '🪙', label: '欠费' },
    done: { icon: '✅', label: '已完成' },
    offline: { icon: '🔌', label: '未接入' },
  };

  const LANES = [
    {
      id: 'quant',
      no: '01',
      title: '量化流水线',
      project: 'quant',
      icon: '📈',
      stages: [
        { id: 'data', label: '数据', alias: ['data', 'dataset', '数据'] },
        { id: 'research', label: '研究', alias: ['research', 'study', '研究'] },
        { id: 'backtest', label: '回测', alias: ['backtest', 'bt', '回测'] },
        { id: 'review', label: '复核', alias: ['review', 'verify', 'audit', '复核'] },
        { id: 'report', label: '报告', alias: ['report', 'summary', '报告'] },
      ],
    },
    {
      id: 'foreign-trade',
      no: '02',
      title: '外贸流水线',
      project: 'foreign-trade',
      icon: '🌍',
      stages: [
        { id: 'survey', label: '调研', alias: ['survey', 'research', 'market', '调研'] },
        { id: 'selection', label: '选品分析', alias: ['selection', 'select', 'sourcing', 'product', '选品'] },
        { id: 'promo', label: '推广', alias: ['promo', 'promotion', 'marketing', 'ads', '推广'] },
        { id: 'docs', label: '文案单证', alias: ['docs', 'copy', 'document', 'listing', 'quote', '文案', '单证'] },
        { id: 'followup', label: '跟进', alias: ['followup', 'follow', 'crm', 'inquiry', '跟进'] },
        { id: 'logistics', label: '物流', alias: ['logistics', 'shipping', 'freight', '物流'] },
        { id: 'finance', label: '财务', alias: ['finance', 'payment', 'invoice', '财务'] },
      ],
    },
    {
      id: 'douyin-shop',
      no: '03',
      title: '抖店流水线',
      project: 'douyin-shop',
      icon: '🛍️',
      reserved: true,
      stages: [],
    },
  ];

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function hasOwn(map, key) {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key);
  }

  const LOCAL_EMPTY_ERROR =
    '本地模式没有流程数据：运行 python3 ai-office-cloud/sync.py --export-pipelines web/pipelines-local.json 导出摘要，或加 ?sample=1 看演示。';
  const SAMPLE_LOAD_ERROR = '样例数据加载失败';
  const CLOUD_LOAD_ERROR = '流程数据连接失败，稍后重试';
  const CLOUD_AUTH_ERROR = '请输入看板访问口令';
  const CLOUD_AUTH_INVALID = '口令无效';
  const LOADING_TEXT = '加载中';

  /** 在 runtime 就绪前不得按默认 local 去拉本地文件（云模式冷启动会误伤）。 */
  function resolveDataSource({ sampleParam, runtimeReady, mode }) {
    if (sampleParam === '1') {
      return { mode: 'sample', ready: true, fetchSample: true, fetchCloud: false, fetchLocal: false };
    }
    if (!runtimeReady) {
      return { mode: null, ready: false, fetchSample: false, fetchCloud: false, fetchLocal: false, loading: true };
    }
    if (mode === 'cloud') {
      return { mode: 'cloud', ready: true, fetchSample: false, fetchCloud: true, fetchLocal: false };
    }
    if (mode === 'sample') {
      return { mode: 'sample', ready: true, fetchSample: true, fetchCloud: false, fetchLocal: false };
    }
    return { mode: 'local', ready: true, fetchSample: false, fetchCloud: false, fetchLocal: true };
  }

  function dataSourceError(mode) {
    if (mode === 'cloud') return CLOUD_LOAD_ERROR;
    if (mode === 'sample') return SAMPLE_LOAD_ERROR;
    if (mode === 'local') return LOCAL_EMPTY_ERROR;
    return LOADING_TEXT;
  }

  /** 前端也只认 8 个摘要字段；其它一律丢弃，不渲染任何自由文本。 */
  function sanitizeCard(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
    const out = {};
    for (const key of SUMMARY_FIELDS) {
      const v = raw[key];
      out[key] = typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null;
    }
    if (!hasOwn(CARD_STATES, out.state)) out.state = null;
    if (out.gate !== null && !hasOwn(GATE_LABELS, out.gate)) out.gate = null;
    if (!out.project) {
      const slash = out.id.indexOf('/');
      out.project = slash > 0 ? out.id.slice(0, slash) : null;
    }
    return out;
  }

  function normalizePayload(payload) {
    let list = [];
    if (Array.isArray(payload)) list = payload;
    else if (payload && typeof payload === 'object') {
      const items = payload.items && typeof payload.items === 'object' ? payload.items : payload;
      list = Array.isArray(items) ? items : Object.values(items);
    }
    const cards = [];
    for (const raw of list) {
      const c = sanitizeCard(raw);
      if (c) cards.push(c);
    }
    return cards;
  }

  function isOverBudget(card) {
    return Boolean(card && card.gate && OVER_BUDGET_GATES.has(card.gate));
  }

  /** 卡片自己的实际状态名（running / waiting_user / blocked）超过阈值没更新 → 只提示，不改 state。 */
  function isCardStale(card, nowMs) {
    return Boolean(Stale && card && Stale.isStale(card.state, card.updated_at, nowMs));
  }

  function needsAttention(card) {
    return Boolean(card) && (card.state === 'waiting_user' || card.state === 'blocked' || isOverBudget(card));
  }

  function tsValue(card) {
    const t = card && card.updated_at ? Date.parse(card.updated_at) : NaN;
    return Number.isFinite(t) ? t : 0;
  }

  /** 严重度高的在前，同级按更新时间新的在前。 */
  function compareCards(a, b) {
    const sa = (isOverBudget(a) ? 6 : 0) + (STATE_SEVERITY[a.state] || 0);
    const sb = (isOverBudget(b) ? 6 : 0) + (STATE_SEVERITY[b.state] || 0);
    if (sa !== sb) return sb - sa;
    return tsValue(b) - tsValue(a);
  }

  function matchStage(lane, stageText) {
    if (!lane || !stageText) return null;
    const s = String(stageText).trim().toLowerCase();
    if (!s) return null;
    for (const st of lane.stages) if (st.id === s) return st.id;
    for (const st of lane.stages) {
      for (const a of st.alias) {
        if (s === a.toLowerCase()) return st.id;
      }
    }
    for (const st of lane.stages) {
      for (const a of st.alias) {
        if (s.indexOf(a.toLowerCase()) >= 0) return st.id;
      }
    }
    return null;
  }

  function buildModel(cards) {
    const lanes = LANES.map((lane) => ({
      id: lane.id,
      no: lane.no,
      title: lane.title,
      icon: lane.icon,
      reserved: Boolean(lane.reserved),
      stages: lane.stages.map((st) => ({ id: st.id, label: st.label, cards: [] })),
      extra: [],
    }));
    const other = [];
    const laneById = new Map(lanes.map((l, i) => [l.id, { model: l, def: LANES[i] }]));

    for (const card of cards) {
      const hit = card.project ? laneById.get(card.project) : null;
      if (!hit) {
        other.push(card);
        continue;
      }
      const stageId = matchStage(hit.def, card.stage);
      const stage = stageId ? hit.model.stages.find((s) => s.id === stageId) : null;
      if (stage) stage.cards.push(card);
      else hit.model.extra.push(card);
    }

    const counts = { total: cards.length, running: 0, waiting_user: 0, blocked: 0, over_budget: 0, done: 0 };
    for (const c of cards) {
      if (c.state === 'running' || c.state === 'review') counts.running += 1;
      if (c.state === 'waiting_user') counts.waiting_user += 1;
      if (c.state === 'blocked') counts.blocked += 1;
      if (isOverBudget(c)) counts.over_budget += 1;
      if (c.state === 'done') counts.done += 1;
    }

    for (const lane of lanes) {
      for (const st of lane.stages) st.cards.sort(compareCards);
      lane.extra.sort(compareCards);
      const all = lane.stages.flatMap((s) => s.cards).concat(lane.extra);
      lane.total = all.length;
      lane.done = all.filter((c) => c.state === 'done').length;
      lane.attention = all.filter(needsAttention).length;
    }
    other.sort(compareCards);
    const attention = cards.filter(needsAttention).sort(compareCards);
    return { lanes, other, attention, counts };
  }

  function beijingParts(ts) {
    const t = Date.parse(ts || '');
    if (!Number.isFinite(t)) return null;
    // 北京时间固定 UTC+8，不依赖运行环境时区
    const d = new Date(t + 8 * 3600 * 1000);
    const p = (n) => String(n).padStart(2, '0');
    return {
      md: `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`,
      hm: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`,
      ms: t,
    };
  }

  function formatUpdated(ts, nowMs) {
    const parts = beijingParts(ts);
    if (!parts) return '时间未知';
    const base = Number.isFinite(nowMs) ? nowMs : Date.now();
    const diff = Math.max(0, Math.round((base - parts.ms) / 60000));
    let rel = '';
    if (diff < 1) rel = '刚刚';
    else if (diff < 60) rel = `${diff}分钟前`;
    else if (diff < 1440) rel = `${Math.floor(diff / 60)}小时前`;
    return `${parts.md} ${parts.hm}${rel ? ` · ${rel}` : ''}`;
  }

  function cardClass(card, ctx) {
    const meta = hasOwn(CARD_STATES, card.state) ? CARD_STATES[card.state] : null;
    const cls = ['wb-card'];
    cls.push(`tone-${meta ? meta.tone : 'idle'}`);
    if (card.state === 'waiting_user') cls.push('is-waiting');
    if (card.state === 'blocked') cls.push('is-blocked');
    if (isOverBudget(card)) cls.push('is-over');
    if (ctx && isCardStale(card, ctx.nowMs)) cls.push('is-stale');
    return cls.join(' ');
  }

  function orbHtml(card) {
    const meta = hasOwn(CARD_STATES, card.state) ? CARD_STATES[card.state] : { tone: 'idle', face: 'flat' };
    return (
      `<span class="wb-orb tone-${meta.tone} face-${meta.face}" aria-hidden="true">` +
      '<i class="eye l"></i><i class="eye r"></i><i class="mouth"></i></span>'
    );
  }

  function botHtml(botId, ctx, cls) {
    if (!botId) return `<span class="wb-bot ${cls || ''} is-none"><span class="wb-bot-name">未指定</span></span>`;
    const bot = (ctx.bots && ctx.bots[botId]) || null;
    const name = bot && bot.name ? bot.name : botId;
    const status = bot && hasOwn(BOT_STATUS, bot.status) ? BOT_STATUS[bot.status] : null;
    return (
      `<span class="wb-bot ${cls || ''}" data-bot="${esc(botId)}">` +
      `<span class="wb-bot-slot" data-bot-slot="${esc(botId)}"></span>` +
      `<span class="wb-bot-name">${esc(name)}</span>` +
      (status ? `<span class="wb-bot-status" title="${esc(status.label)}">${status.icon}</span>` : '') +
      '</span>'
    );
  }

  function cardHtml(card, ctx, opts) {
    const meta = hasOwn(CARD_STATES, card.state) ? CARD_STATES[card.state] : null;
    const chips = [];
    if (meta) chips.push(`<span class="wb-chip tone-${meta.tone}">${esc(meta.label)}</span>`);
    if (card.gate && hasOwn(GATE_LABELS, card.gate)) {
      chips.push(`<span class="wb-chip gate${isOverBudget(card) ? ' is-over' : ''}">${esc(GATE_LABELS[card.gate])}</span>`);
    }
    const alert = isOverBudget(card)
      ? '<span class="wb-alert" title="超预算 / 出错">超预算</span>'
      : card.state === 'blocked'
        ? '<span class="wb-alert" title="阻塞">阻塞</span>'
        : card.state === 'waiting_user'
          ? '<span class="wb-alert wait" title="等用户">等用户</span>'
          : '';
    const stale = isCardStale(card, ctx.nowMs);
    if (stale) chips.push(`<span class="wb-chip wb-stale" title="${esc(Stale.staleTitle())}">${esc(Stale.STALE_LABEL)}</span>`);
    return (
      `<article class="${cardClass(card, ctx)}${opts && opts.compact ? ' is-compact' : ''}" data-card-id="${esc(card.id)}">` +
      (opts && opts.orb === false ? '' : orbHtml(card)) +
      alert +
      `<div class="wb-card-top">${botHtml(card.owner, ctx)}</div>` +
      `<div class="wb-card-id" title="${esc(card.id)}">${esc(card.id)}</div>` +
      `<div class="wb-card-chips">${chips.join('')}</div>` +
      `<div class="wb-card-foot"><span class="wb-next">下一棒 ${esc(card.next || '—')}</span>` +
      `<time${stale ? ' class="is-stale"' : ''} datetime="${esc(card.updated_at || '')}">${esc(formatUpdated(card.updated_at, ctx.nowMs))}</time></div>` +
      '</article>'
    );
  }

  function linkHtml(fromActive) {
    // 横排（桌面）与竖排（手机竖屏）各一套，CSS 决定显示哪一个；粒子沿 offset-path 流动
    return (
      `<div class="wb-link${fromActive ? ' is-live' : ''}" aria-hidden="true">` +
      '<svg class="h" viewBox="0 0 48 40" width="48" height="40"><path d="M0 20 C 16 4, 32 36, 48 20"/></svg>' +
      '<svg class="v" viewBox="0 0 40 48" width="40" height="48"><path d="M20 0 C 4 16, 36 32, 20 48"/></svg>' +
      '<i class="wb-particle p1"></i><i class="wb-particle p2"></i>' +
      '</div>'
    );
  }

  function nodeHtml(stage, index, ctx) {
    const top = stage.cards[0] || null;
    const rest = stage.cards.slice(1);
    const emptyCls = top ? '' : ' is-empty';
    const attn = stage.cards.some(needsAttention) ? ' has-attention' : '';
    const body = top
      ? cardHtml(top, ctx) +
        (rest.length
          ? '<ul class="wb-more">' +
            rest
              .slice(0, 3)
              .map(
                (c) =>
                  `<li class="${cardClass(c, ctx)}" title="${esc(c.id)}">${esc(c.id)}<em>${esc((hasOwn(CARD_STATES, c.state) ? CARD_STATES[c.state] : {}).label || '')}</em></li>`
              )
              .join('') +
            (rest.length > 3 ? `<li class="wb-more-n">另有 ${rest.length - 3} 张</li>` : '') +
            '</ul>'
          : '')
      : '<div class="wb-empty-node">暂无交接单</div>';
    return (
      `<section class="wb-node${emptyCls}${attn}" data-stage="${esc(stage.id)}">` +
      `<header class="wb-node-head"><span class="wb-node-no">${String(index + 1).padStart(2, '0')}</span>` +
      `<h4>${esc(stage.label)}</h4></header>${body}</section>`
    );
  }

  function ringHtml(done, total) {
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    const r = 15.5;
    const c = 2 * Math.PI * r;
    const off = c * (1 - pct / 100);
    return (
      '<svg class="wb-ring" viewBox="0 0 40 40" width="44" height="44" role="img" ' +
      `aria-label="完成 ${done}/${total}"><circle class="bg" cx="20" cy="20" r="${r}"/>` +
      `<circle class="fg" cx="20" cy="20" r="${r}" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}"/>` +
      `<text x="20" y="24" text-anchor="middle">${pct}%</text></svg>`
    );
  }

  function laneHtml(lane, ctx) {
    const head =
      `<header class="wb-lane-head"><div class="wb-lane-title"><span class="wb-lane-no">${esc(lane.no)}</span>` +
      `<span class="wb-lane-icon" aria-hidden="true">${lane.icon}</span><h3>${esc(lane.title)}</h3></div>` +
      `<div class="wb-lane-meta">${ringHtml(lane.done, lane.total)}` +
      `<span class="wb-lane-count">${lane.total} 张` +
      (lane.attention ? `<b class="wb-attn-n">${lane.attention} 待关注</b>` : '') +
      '</span></div></header>';

    if (lane.reserved && lane.stages.length === 0) {
      const extra = lane.extra.length
        ? `<div class="wb-extra"><h5>已有交接单</h5>${lane.extra.map((c) => cardHtml(c, ctx, { compact: true, orb: false })).join('')}</div>`
        : '';
      return (
        `<section class="wb-lane is-reserved" id="wb-lane-${esc(lane.id)}" data-lane="${esc(lane.id)}">${head}` +
        '<div class="wb-reserved"><span class="wb-reserved-tag">预留</span><p>抖店流水线待接入，上线后这里会按“选品→上架→投放→履约”展开。</p></div>' +
        `${extra}</section>`
      );
    }

    let flow = '';
    lane.stages.forEach((st, i) => {
      if (i > 0) flow += linkHtml(lane.stages[i - 1].cards.length > 0);
      flow += nodeHtml(st, i, ctx);
    });
    const extra = lane.extra.length
      ? `<div class="wb-extra"><h5>未归类阶段（stage 不在本泳道环节里）</h5><div class="wb-extra-list">${lane.extra
          .map((c) => cardHtml(c, ctx, { compact: true, orb: false }))
          .join('')}</div></div>`
      : '';
    return (
      `<section class="wb-lane" id="wb-lane-${esc(lane.id)}" data-lane="${esc(lane.id)}">${head}` +
      `<div class="wb-flow">${flow}</div>${extra}</section>`
    );
  }

  function statHtml(label, value, tone) {
    return `<div class="wb-stat tone-${tone}"><b data-count="${value}">${value}</b><span>${esc(label)}</span></div>`;
  }

  function attentionHtml(model, ctx) {
    const body = model.attention.length
      ? model.attention.map((c) => cardHtml(c, ctx, { compact: true })).join('')
      : '<p class="wb-ok">一切正常：没有等用户、阻塞或超预算的交接单。</p>';
    return (
      '<section class="wb-lane wb-attention" id="wb-lane-attention"><header class="wb-lane-head"><div class="wb-lane-title">' +
      '<span class="wb-lane-no">04</span><span class="wb-lane-icon" aria-hidden="true">🚨</span><h3>待关注</h3></div></header>' +
      `<div class="wb-extra-list">${body}</div></section>`
    );
  }

  function otherHtml(model, ctx) {
    if (!model.other.length) return '';
    return (
      '<section class="wb-lane wb-other" id="wb-lane-other"><header class="wb-lane-head"><div class="wb-lane-title">' +
      '<span class="wb-lane-no">05</span><span class="wb-lane-icon" aria-hidden="true">🧩</span><h3>其它项目</h3></div></header>' +
      `<div class="wb-extra-list">${model.other.map((c) => cardHtml(c, ctx, { compact: true, orb: false })).join('')}</div></section>`
    );
  }

  /** 全部渲染成一段 HTML；ctx = { bots: {id:{name,status}}, nowMs } */
  function renderBoard(model, ctx) {
    const c = model.counts;
    const stats =
      statHtml('交接单', c.total, 'all') +
      statHtml('进行中', c.running, 'run') +
      statHtml('等用户', c.waiting_user, 'wait') +
      statHtml('阻塞', c.blocked, 'block') +
      statHtml('超预算', c.over_budget, 'over') +
      statHtml('已完成', c.done, 'done');
    return {
      stats,
      lanes: model.lanes.map((l) => laneHtml(l, ctx)).join('') + attentionHtml(model, ctx) + otherHtml(model, ctx),
    };
  }

  return {
    SUMMARY_FIELDS,
    CARD_STATES,
    GATE_LABELS,
    BOT_STATUS,
    LANES,
    LOCAL_EMPTY_ERROR,
    SAMPLE_LOAD_ERROR,
    CLOUD_LOAD_ERROR,
    CLOUD_AUTH_ERROR,
    CLOUD_AUTH_INVALID,
    LOADING_TEXT,
    esc,
    hasOwn,
    resolveDataSource,
    dataSourceError,
    sanitizeCard,
    normalizePayload,
    isOverBudget,
    isCardStale,
    needsAttention,
    compareCards,
    matchStage,
    buildModel,
    formatUpdated,
    cardHtml,
    laneHtml,
    renderBoard,
  };
});
