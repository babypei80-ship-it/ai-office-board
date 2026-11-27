/* 业务工作台（流程视图）：DOM 部分。数据与 HTML 生成见 workbench-core.js。
 * 与 app.js 的耦合只有 window.OfficeBridge（只读：模式、api_base、口令、Bot 头像/状态）。 */
(function () {
  'use strict';

  const core = window.WorkbenchCore;
  if (!core) return;

  const SAMPLE_URL = './sample-pipelines.json';
  const LOCAL_URL = './pipelines-local.json';
  const REFRESH_MS = 10000;

  const params = new URLSearchParams(window.location.search);
  const dom = {
    tabOffice: document.getElementById('view-tab-office'),
    tabFlow: document.getElementById('view-tab-flow'),
    office: document.getElementById('view-office'),
    flow: document.getElementById('view-flow'),
    lanes: document.getElementById('wb-lanes'),
    stats: document.getElementById('wb-stats'),
    clock: document.getElementById('wb-clock'),
    source: document.getElementById('wb-source'),
    notice: document.getElementById('wb-notice'),
    widgets: document.getElementById('wb-widgets'),
    side: document.getElementById('wb-side'),
    refreshBtn: document.getElementById('refresh-btn'),
  };
  if (!dom.flow || !dom.lanes) return;

  let active = false;
  let timer = null;
  let loading = false;
  let lastModelKey = '';
  let lastCards = [];
  let lastMeta = { mode: null };
  let hasResolvedSource = false;
  let prevCounts = {};
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function bridge() {
    return window.OfficeBridge || null;
  }

  function whenRuntimeReady() {
    const b = bridge();
    if (b && typeof b.whenReady === 'function') return b.whenReady();
    return Promise.resolve();
  }

  function showNotice(text, kind) {
    if (!dom.notice) return;
    if (!text) {
      dom.notice.hidden = true;
      dom.notice.textContent = '';
      dom.notice.classList.remove('is-loading');
      return;
    }
    dom.notice.hidden = false;
    dom.notice.textContent = text;
    dom.notice.classList.toggle('is-loading', kind === 'loading');
  }

  function showLoading() {
    showNotice(core.LOADING_TEXT, 'loading');
    if (dom.source && !hasResolvedSource) {
      const sample = params.get('sample') === '1';
      dom.source.textContent = sample ? '样例数据' : core.LOADING_TEXT;
      dom.source.className = sample ? 'wb-source mode-sample' : 'wb-source';
    }
  }

  /* ---------- 视图切换 ---------- */

  function currentViewFromUrl() {
    const hash = (window.location.hash || '').replace(/^#/, '');
    if (hash === 'flow') return 'flow';
    if (hash === 'office') return 'office';
    return params.get('view') === 'flow' ? 'flow' : null;
  }

  function setView(view, opts) {
    const flow = view === 'flow';
    active = flow;
    dom.flow.hidden = !flow;
    dom.office.hidden = flow;
    document.body.classList.toggle('is-flow-view', flow);
    dom.tabFlow.setAttribute('aria-selected', flow ? 'true' : 'false');
    dom.tabOffice.setAttribute('aria-selected', flow ? 'false' : 'true');
    dom.tabFlow.classList.toggle('is-active', flow);
    dom.tabOffice.classList.toggle('is-active', !flow);
    if (!(opts && opts.keepHash)) {
      const target = flow ? '#flow' : '#office';
      if (window.location.hash !== target) {
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${target}`);
      }
    }
    if (flow) {
      refresh();
      startTimer();
      window.scrollTo(0, 0);
    } else {
      stopTimer();
      window.dispatchEvent(new Event('resize'));
    }
  }

  function bindTabs() {
    dom.tabOffice.addEventListener('click', () => setView('office'));
    dom.tabFlow.addEventListener('click', () => setView('flow'));
    // 键盘：左右键在两个 tab 间移动
    [dom.tabOffice, dom.tabFlow].forEach((tab) => {
      tab.addEventListener('keydown', (ev) => {
        if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
          ev.preventDefault();
          const goFlow = tab === dom.tabOffice;
          setView(goFlow ? 'flow' : 'office');
          (goFlow ? dom.tabFlow : dom.tabOffice).focus();
        }
      });
    });
    window.addEventListener('hashchange', () => {
      const v = currentViewFromUrl();
      if (v === 'flow' && !active) setView('flow', { keepHash: true });
      else if (v === 'office' && active) setView('office', { keepHash: true });
    });
    if (dom.refreshBtn) {
      dom.refreshBtn.addEventListener('click', () => {
        if (active) refresh();
      });
    }
    if (dom.side) {
      dom.side.addEventListener('click', (ev) => {
        const btn = ev.target.closest('[data-jump]');
        if (!btn) return;
        const el = document.getElementById(`wb-lane-${btn.getAttribute('data-jump')}`);
        if (el) el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
      });
    }
  }

  function startTimer() {
    stopTimer();
    timer = window.setInterval(() => {
      if (active && !document.hidden) refresh();
    }, REFRESH_MS);
  }

  function stopTimer() {
    if (timer) window.clearInterval(timer);
    timer = null;
  }

  /* ---------- 取数 ---------- */

  async function fetchJson(url, headers) {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const t = ctl ? window.setTimeout(() => ctl.abort(), 9000) : null;
    try {
      const res = await fetch(url, { cache: 'no-store', headers: headers || {}, signal: ctl ? ctl.signal : undefined });
      let data = null;
      try {
        data = await res.json();
      } catch (_e) {
        data = null;
      }
      return { ok: res.ok, status: res.status, data };
    } catch (_e) {
      return { ok: false, status: 0, data: null };
    } finally {
      if (t) window.clearTimeout(t);
    }
  }

  async function loadSampleCards() {
    const res = await fetchJson(SAMPLE_URL);
    if (!res.ok) return { error: core.SAMPLE_LOAD_ERROR, mode: 'sample' };
    return { cards: core.normalizePayload(res.data), mode: 'sample', updated: res.data && res.data.updated_at };
  }

  async function loadCards() {
    // ?sample=1 不依赖 runtime.json，行为与原先一致。
    const sampleParam = params.get('sample') === '1' ? '1' : '';
    if (core.resolveDataSource({ sampleParam, runtimeReady: false, mode: null }).fetchSample) {
      return loadSampleCards();
    }
    // 云模式冷启动：必须等 OfficeBridge 应用完 runtime.json，再决定取数路径。
    // 就绪前即使 mode() 仍是默认 local，也不得请求 pipelines-local.json。
    await whenRuntimeReady();
    const b = bridge();
    const mode = b ? b.mode() : 'local';
    const src = core.resolveDataSource({ sampleParam, runtimeReady: true, mode });
    if (src.fetchSample) return loadSampleCards();
    if (src.fetchCloud) {
      const token = b && b.token();
      if (!token) {
        if (b && typeof b.needAuth === 'function') b.needAuth();
        return { error: core.CLOUD_AUTH_ERROR, mode: 'cloud', auth: true };
      }
      const res = await fetchJson(`${b.apiBase()}/pipelines`, { Authorization: `Bearer ${token}` });
      if (res.status === 401 || res.status === 403) {
        if (b && typeof b.authFailed === 'function') b.authFailed();
        return { error: core.CLOUD_AUTH_INVALID, mode: 'cloud', auth: true };
      }
      if (!res.ok || !res.data) return { error: core.CLOUD_LOAD_ERROR, mode: 'cloud' };
      return { cards: core.normalizePayload(res.data), mode: 'cloud', updated: res.data.updated_at };
    }
    const res = await fetchJson(`${LOCAL_URL}?t=${Date.now()}`);
    if (!res.ok || !res.data) {
      return { cards: [], mode: 'local', error: core.LOCAL_EMPTY_ERROR };
    }
    return { cards: core.normalizePayload(res.data), mode: 'local', updated: res.data.updated_at };
  }

  /* ---------- 渲染 ---------- */

  function fillAvatars(scope) {
    const b = bridge();
    if (!b) return;
    scope.querySelectorAll('.wb-bot-slot[data-bot-slot]').forEach((slot) => {
      const id = slot.getAttribute('data-bot-slot');
      if (slot.firstChild) return;
      const el = b.avatarEl(id);
      if (el) slot.appendChild(el);
    });
  }

  function rollNumber(el, to) {
    const from = Number(el.getAttribute('data-from'));
    el.setAttribute('data-from', String(to));
    if (reduced || !Number.isFinite(from) || from === to) {
      el.textContent = String(to);
      return;
    }
    const start = performance.now();
    const dur = 600;
    const step = (now) => {
      const k = Math.min(1, (now - start) / dur);
      el.textContent = String(Math.round(from + (to - from) * k));
      if (k < 1) window.requestAnimationFrame(step);
    };
    window.requestAnimationFrame(step);
  }

  function render(cards, meta) {
    lastCards = cards;
    lastMeta = meta;
    const b = bridge();
    const ctx = { bots: b ? b.bots() : {}, nowMs: b && typeof b.nowMs === 'function' ? b.nowMs() : Date.now() };
    const model = core.buildModel(cards);
    const html = core.renderBoard(model, ctx);

    // 数据没变就不重绘，避免粒子/脉冲动画被重置；“可能过期”随时间翻转，所以把它也算进 key
    const staleIds = cards.filter((c) => core.isCardStale(c, ctx.nowMs)).map((c) => c.id);
    const key = JSON.stringify([cards, staleIds, Object.keys(ctx.bots).map((k) => [k, ctx.bots[k].status])]);
    if (key !== lastModelKey) {
      lastModelKey = key;
      dom.lanes.innerHTML = html.lanes;
      fillAvatars(dom.lanes);
      dom.stats.innerHTML = html.stats;
      dom.stats.querySelectorAll('b[data-count]').forEach((el) => {
        const id = el.parentElement.className;
        const to = Number(el.getAttribute('data-count'));
        const prev = prevCounts[id];
        el.setAttribute('data-from', String(Number.isFinite(prev) ? prev : to));
        rollNumber(el, to);
        prevCounts[id] = to;
      });
      renderWidgets(model, meta);
    }
    const modeLabel = meta.mode === 'sample' ? '样例数据' : meta.mode === 'cloud' ? '云端' : '本地';
    dom.source.textContent = modeLabel;
    dom.source.className = `wb-source mode-${meta.mode}`;
    showNotice(meta.error || '', meta.error ? 'error' : '');
  }

  function tickClock() {
    const d = new Date(Date.now() + 8 * 3600 * 1000);
    const p = (n) => String(n).padStart(2, '0');
    dom.clock.textContent = `北京时间 ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  }

  /* ---------- 装饰数据模块（样例） ---------- */

  function renderWidgets(model, meta) {
    if (!dom.widgets) return;
    const tag = '<span class="wb-sample-tag">样例</span>';
    const pts = [38, 42, 40, 47, 45, 52, 50, 58, 55, 61, 66, 63, 70];
    const w = 220;
    const h = 70;
    const max = Math.max.apply(null, pts);
    const min = Math.min.apply(null, pts);
    const path = pts
      .map((v, i) => `${i === 0 ? 'M' : 'L'}${((i / (pts.length - 1)) * w).toFixed(1)} ${(h - ((v - min) / (max - min)) * (h - 8) - 4).toFixed(1)}`)
      .join(' ');
    const candles = pts
      .map((v, i) => {
        const x = (i / (pts.length - 1)) * (w - 10) + 4;
        const y = h - ((v - min) / (max - min)) * (h - 14) - 7;
        const up = i === 0 || v >= pts[i - 1];
        return `<rect x="${x.toFixed(1)}" y="${(y - 4).toFixed(1)}" width="4" height="${(8 + (i % 3) * 2).toFixed(1)}" class="${up ? 'up' : 'down'}"/>`;
      })
      .join('');
    const arcs = [
      { x: 232, y: 40, c: '#00e5ff', label: '孟加拉' },
      { x: 150, y: 14, c: '#ff00ff', label: '俄罗斯' },
      { x: 150, y: 96, c: '#39ff14', label: '非洲' },
    ];
    const cn = { x: 205, y: 52 };
    const arcSvg = arcs
      .map((a, i) => {
        const mx = (cn.x + a.x) / 2;
        const my = Math.min(cn.y, a.y) - 18;
        return (
          `<path class="arc" d="M${cn.x} ${cn.y} Q ${mx} ${my} ${a.x} ${a.y}" stroke="${a.c}"/>` +
          `<circle class="city" cx="${a.x}" cy="${a.y}" r="2.6" fill="${a.c}"/>` +
          `<circle class="plane" r="2" fill="${a.c}"><animateMotion dur="${3 + i}s" repeatCount="indefinite" path="M${cn.x} ${cn.y} Q ${mx} ${my} ${a.x} ${a.y}"/></circle>` +
          `<text x="${a.x + 4}" y="${a.y + 3}" class="lbl">${a.label}</text>`
        );
      })
      .join('');
    dom.widgets.innerHTML =
      `<section class="wb-widget"><header><span class="wb-lane-no">06</span><h4>量化 · 净值曲线</h4>${tag}</header>` +
      `<svg viewBox="0 0 ${w} ${h}" class="wb-spark" role="img" aria-label="样例净值曲线">` +
      `<defs><linearGradient id="wbSparkFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#00e5ff" stop-opacity=".35"/><stop offset="1" stop-color="#00e5ff" stop-opacity="0"/></linearGradient></defs>` +
      `${candles}<path class="fill" d="${path} L${w} ${h} L0 ${h} Z"/><path class="line" d="${path}"/></svg></section>` +
      `<section class="wb-widget"><header><span class="wb-lane-no">07</span><h4>外贸 · 出口航线</h4>${tag}</header>` +
      `<svg viewBox="0 0 300 120" class="wb-flights" role="img" aria-label="样例出口航线：中国到孟加拉、俄罗斯、非洲">` +
      `<circle class="city home" cx="${cn.x}" cy="${cn.y}" r="3.4"/><text x="${cn.x - 12}" y="${cn.y + 14}" class="lbl">中国</text>${arcSvg}</svg></section>` +
      `<section class="wb-widget wb-widget-flow"><header><span class="wb-lane-no">08</span><h4>交接流向 · 当前负责人</h4>${tag}</header>` +
      `<div class="wb-owners">${ownersHtml(model)}</div></section>`;
  }

  function ownersHtml(model) {
    const count = new Map();
    const all = [];
    model.lanes.forEach((l) => l.stages.forEach((s) => s.cards.forEach((c) => all.push(c))));
    model.lanes.forEach((l) => l.extra.forEach((c) => all.push(c)));
    model.other.forEach((c) => all.push(c));
    all.forEach((c) => {
      if (c.owner && c.state !== 'done') count.set(c.owner, (count.get(c.owner) || 0) + 1);
    });
    const rows = Array.from(count.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6);
    if (!rows.length) return '<p class="wb-ok">暂无进行中的交接单</p>';
    const maxN = rows[0][1];
    return rows
      .map(
        ([id, n]) =>
          `<div class="wb-owner-row"><span>${core.esc(id)}</span><i style="--w:${Math.round((n / maxN) * 100)}%"></i><b>${n}</b></div>`
      )
      .join('');
  }

  /* ---------- 刷新 ---------- */

  async function refresh() {
    if (loading) return;
    loading = true;
    if (!hasResolvedSource) showLoading();
    try {
      const res = await loadCards();
      hasResolvedSource = true;
      if (res.auth) {
        render([], { mode: res.mode, error: res.error });
        return;
      }
      render(res.cards || [], res);
    } finally {
      loading = false;
    }
  }

  function init() {
    bindTabs();
    tickClock();
    window.setInterval(tickClock, 1000);
    // 每分钟按“现在”重算一次过期标记（数据没变时 render 不会重绘 DOM，除非有卡片刚好翻成过期）
    window.setInterval(() => {
      if (active) render(lastCards, lastMeta);
    }, 60000);
    // 办公室 Bot 状态刷新后，把新的 Bot 状态图标带进来
    document.addEventListener('office:states', () => {
      if (active) render(lastCards, lastMeta);
    });
    const initial = currentViewFromUrl();
    setView(initial === 'flow' ? 'flow' : 'office', { keepHash: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
