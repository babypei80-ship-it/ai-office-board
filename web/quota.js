(function () {
  'use strict';

  const TIMEZONE = 'America/Ojinaga';
  const LOCAL_URL = '../status/quota.json';
  const DAY_MS = 86400000;
  const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
  const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const sources = { auto: '自动', manual: '手填', pending: '待接入' };
  const NUMBER_FIELDS = ['remaining', 'used', 'total'];
  const STRING_FIELDS = ['unit', 'plan', 'as_of', 'expires_at', 'reset_at', 'notes'];
  const EDIT_FIELDS = NUMBER_FIELDS.concat(STRING_FIELDS);

  function calendarDate(time) {
    const parts = Object.fromEntries(dateFormat.formatToParts(time).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  function formatDate(value, includeTime = false) {
    if (typeof value !== 'string') return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const day = new Date(`${value}T00:00:00Z`);
      return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value ? value : '';
    }
    if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return '';
    const time = Date.parse(value);
    if (!Number.isFinite(time)) return '';
    const day = calendarDate(time);
    return includeTime ? `${day} ${timeFormat.format(time)}` : day;
  }

  function grantsFor(item) {
    return Array.isArray(item.grants) ? item.grants.filter(Boolean) : [];
  }

  function quotaAlert(item, today) {
    const ratio = item.source !== 'pending' && Number.isFinite(item.remaining) &&
      Number.isFinite(item.total) && item.total > 0 ? item.remaining / item.total : Infinity;
    const expirationDays = [item.expires_at, ...grantsFor(item).map((grant) => grant.expires_at)]
      .map((date) => formatDate(date))
      .filter(Boolean)
      .map((date) => (Date.parse(date) - Date.parse(today)) / DAY_MS);
    const days = Math.min(...expirationDays);
    const expiryLabel = days < 0 ? '已到期' : '即将到期';

    if (days <= 3) return { status: 'blocked', label: expiryLabel };
    if (ratio < 0.2) return { status: 'blocked', label: '剩余额度低' };
    if (days <= 7) return { status: 'waiting', label: expiryLabel };
    if (ratio < 0.4) return { status: 'waiting', label: '剩余额度低' };
    return null;
  }

  function amount(value, unit) {
    return unit ? `${value} ${unit}` : String(value);
  }

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content) node.textContent = content;
    return node;
  }

  function viewToken() {
    return window.OfficeBridge && typeof window.OfficeBridge.token === 'function' ? window.OfficeBridge.token() : null;
  }

  function fieldValue(item, key) {
    const value = item[key];
    if (value == null) return '';
    return String(value);
  }

  function renderCard(item, today, onEdit) {
    const alert = quotaAlert(item, today);
    const card = element('article', alert ? `quota-card status-${alert.status}` : 'quota-card');
    const header = element('div', 'quota-card-header');
    header.append(element('h3', '', item.name));
    if (alert) header.append(element('span', `status-pill status-${alert.status}`, alert.label));
    if (typeof onEdit === 'function') {
      const editBtn = element('button', 'btn-subtle quota-edit-btn', '修改');
      editBtn.type = 'button';
      editBtn.addEventListener('click', (event) => {
        event.preventDefault();
        onEdit(item);
      });
      header.append(editBtn);
    }

    const balance = Number.isFinite(item.remaining) ? `剩余 ${amount(item.remaining, item.unit)}` : (item.source === 'pending' ? '待接入' : '未核实');
    card.append(header,
      element('p', 'quota-meta', item.plan ? `套餐 ${item.plan}` : '套餐未核实'),
      element('p', 'quota-balance', balance));
    if (Number.isFinite(item.used)) card.append(element('p', 'quota-meta', `已用 ${amount(item.used, item.unit)}`));

    const expires = formatDate(item.expires_at);
    const reset = formatDate(item.reset_at, true);
    if (expires) card.append(element('p', 'quota-meta', `到期 ${expires}`));
    if (reset) card.append(element('p', 'quota-meta', `重置 ${reset}`));

    const grants = grantsFor(item);
    if (grants.length) {
      const list = element('ul', 'quota-grants');
      for (const grant of grants) {
        const value = Number.isFinite(grant.amount) ? amount(grant.amount, grant.unit ?? item.unit) : '金额未核实';
        const date = formatDate(grant.expires_at);
        list.append(element('li', '', `赠金 ${value} · ${date ? `${date} 到期` : '到期日未核实'}`));
      }
      card.append(list);
    }
    if (!expires && !reset && !grants.length) card.append(element('p', 'quota-meta', '到期和重置时间未核实'));

    const next = item.next_grant;
    const nextDate = formatDate(next?.at, true);
    if (nextDate && Number.isFinite(next.amount)) {
      card.append(element('p', 'quota-meta', `${nextDate} 将增加 ${amount(next.amount, next.unit ?? item.unit)}`));
    }

    const asOf = formatDate(item.as_of, true);
    const updated = formatDate(item.updated_at, true);
    const meta = [`来源 ${Object.hasOwn(sources, item.source) ? sources[item.source] : '未核实'}`];
    if (asOf || updated) meta.push(`截至 ${asOf || updated}`);
    if (asOf && updated && asOf !== updated) meta.push(`更新 ${updated}`);
    card.append(element('p', 'quota-meta', meta.join(' · ')));
    if (typeof item.notes === 'string' && item.notes.trim()) {
      card.append(element('p', 'quota-notes', item.notes.trim()));
    }
    return card;
  }

  function spendSummary(estimate) {
    if (!Array.isArray(estimate?.by_tool)) return '';
    const parts = [];
    for (const [tool, name] of [['openai', 'OpenAI'], ['codex', 'Codex'], ['codebuddy', 'CodeBuddy']]) {
      const entry = estimate.by_tool.find((row) => row?.tool === tool);
      if (!entry) continue;
      const raw = entry.estimated_usd;
      const cost = typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : NaN;
      parts.push(Number.isFinite(cost) ? `${name} 约 $${cost.toFixed(2)}` : `${name} 费用未知`);
    }
    if (!parts.length) return '';
    const start = formatDate(estimate.period_start, true);
    const end = formatDate(estimate.period_end, true);
    const period = start && end ? `（${start} 至 ${end}）` : '';
    return `ai-tools 费用估算${period}，仅供参考，非官方账单。${parts.join(' · ')}。`;
  }

  function cloudQuotaUrl(runtime, params) {
    const override = params.get('mode');
    const mode = override === 'cloud' || override === 'local' ? override : runtime.mode;
    if (params.get('sample') === '1' || mode !== 'cloud' || typeof runtime.api_base !== 'string') return null;
    try {
      const base = new URL(runtime.api_base);
      if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) return null;
      return `${base.href.replace(/\/+$/, '')}/quota`;
    } catch {
      return null;
    }
  }

  async function fetchJson(url, token, options) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 9000);
    try {
      const headers = {};
      if (token) headers.Authorization = 'Bearer ' + token;
      if (options && options.contentType) headers['Content-Type'] = options.contentType;
      const response = await fetch(url, {
        method: options && options.method ? options.method : 'GET',
        cache: 'no-store',
        credentials: 'omit',
        signal: controller.signal,
        headers: Object.keys(headers).length ? headers : undefined,
        body: options && 'body' in options ? options.body : undefined,
      });
      let data = null;
      const text = await response.text();
      if (text) {
        try { data = JSON.parse(text); } catch { data = null; }
      }
      return { status: response.status, data, ok: response.ok };
    } catch {
      return { status: 0, data: null, ok: false };
    } finally {
      clearTimeout(timeout);
    }
  }

  function isQuota(data) {
    return Array.isArray(data?.items) && data.items.every((item) => typeof item?.name === 'string');
  }

  function parseOptionalNumber(raw, label) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return null;
    const number = Number(text);
    if (!Number.isFinite(number)) {
      throw new Error(`${label}必须是数字`);
    }
    return number;
  }

  function parseOptionalString(raw) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    return text ? text : null;
  }

  function saveErrorMessage(status, data) {
    if (status === 0) return '网络失败，没有保存';
    if (status === 401) return '口令无效或已过期，请重新登录看板后再保存';
    if (status === 403) return '当前页面来源不被允许，无法保存';
    if (status === 404) return '找不到这张额度卡片，无法保存';
    if (status === 413) return '内容过大，无法保存';
    if (status === 400) {
      const reason = data && data.reason;
      if (reason === 'looks_secret') return '内容无效：不要填写密钥或授权信息';
      if (typeof reason === 'string' && reason.endsWith('notes_too_long')) return '备注过长，无法保存';
      if (typeof reason === 'string' && reason.includes('must_be_finite_number')) return '剩余、已用或总量必须是数字';
      if (typeof reason === 'string' && reason.endsWith('_too_long')) return '文字过长，无法保存';
      return '内容无效，未能保存';
    }
    return '保存失败，请稍后重试';
  }

  const DISCARD_CONFIRM = '有未保存的修改，确定要关闭吗？';
  const CLEAR_TOKEN_CONFIRM = '确定退出并清除本机保存的看板口令吗？';

  function callConfirm(confirmFn, message) {
    const fn = confirmFn || (typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? window.confirm.bind(window)
      : () => false);
    return Boolean(fn(message));
  }

  function confirmDiscardEdits(confirmFn) {
    return callConfirm(confirmFn, DISCARD_CONFIRM);
  }

  function confirmClearToken(confirmFn) {
    return callConfirm(confirmFn, CLEAR_TOKEN_CONFIRM);
  }

  function isTouchLikeDevice(win) {
    const view = win || (typeof window !== 'undefined' ? window : null);
    if (!view) return false;
    const nav = view.navigator || {};
    try {
      if (view.matchMedia && view.matchMedia('(pointer: coarse)').matches) return true;
      if (view.matchMedia && view.matchMedia('(hover: none)').matches && Number(nav.maxTouchPoints) > 0) {
        return true;
      }
    } catch (_err) {
      // matchMedia 不可用时走下方保守判断
    }
    return false;
  }

  function snapshotForm(form) {
    const snap = {};
    if (!form || !form.elements) return snap;
    for (const field of EDIT_FIELDS) {
      const input = form.elements[field];
      snap[field] = input ? String(input.value) : '';
    }
    return snap;
  }

  function isFormDirty(form, snapshot) {
    if (!form || !snapshot) return false;
    for (const field of EDIT_FIELDS) {
      const input = form.elements[field];
      const current = input ? String(input.value) : '';
      if (current !== String(snapshot[field] ?? '')) return true;
    }
    return false;
  }

  function shouldDismissBackdrop({ touchLike, pointerDownOnBackdrop, pointerUpOnBackdrop }) {
    if (touchLike) return false;
    return Boolean(pointerDownOnBackdrop && pointerUpOnBackdrop);
  }

  function handleClearTokenClick({ disabled, editorOpen, confirm, onClear } = {}) {
    if (disabled || editorOpen) return false;
    if (!confirmClearToken(confirm)) return false;
    if (typeof onClear === 'function') onClear();
    return true;
  }

  function applyClearTokenLock(locked) {
    const btn = typeof document !== 'undefined' ? document.getElementById('clear-token-btn') : null;
    if (!btn) return;
    btn.disabled = Boolean(locked);
    if (locked) {
      btn.setAttribute('aria-disabled', 'true');
      btn.title = '请先关闭修改额度窗口';
    } else {
      btn.removeAttribute('aria-disabled');
      if (btn.title === '请先关闭修改额度窗口') btn.title = '';
    }
  }

  function setQuotaEditorOpen(open) {
    const locked = Boolean(open);
    if (typeof window !== 'undefined' && window.OfficeBridge && typeof window.OfficeBridge.setQuotaEditorOpen === 'function') {
      window.OfficeBridge.setQuotaEditorOpen(locked);
      return;
    }
    applyClearTokenLock(locked);
  }

  function bindEditor({ cloudUrl, refresh, confirm, isTouchLike } = {}) {
    const backdrop = document.getElementById('quota-edit-backdrop');
    const dialog = document.getElementById('quota-edit-dialog');
    const form = document.getElementById('quota-edit-form');
    const title = document.getElementById('quota-edit-title');
    const lead = document.getElementById('quota-edit-lead');
    const msg = document.getElementById('quota-edit-msg');
    const saveBtn = document.getElementById('quota-edit-save');
    if (!backdrop || !dialog || !form || !title || !lead || !msg || !saveBtn) return () => {};

    const confirmFn = confirm;
    const touchLikeFn = typeof isTouchLike === 'function' ? isTouchLike : isTouchLikeDevice;
    let currentItem = null;
    let lastFocus = null;
    let saving = false;
    let initialSnapshot = null;
    let backdropPointerDown = false;

    function setMessage(text, kind) {
      msg.textContent = text || '';
      msg.classList.toggle('is-error', kind === 'error');
      msg.classList.toggle('is-ok', kind === 'ok');
    }

    function closeEditor() {
      if (saving) return;
      backdrop.hidden = true;
      currentItem = null;
      initialSnapshot = null;
      backdropPointerDown = false;
      form.reset();
      setMessage('');
      setQuotaEditorOpen(false);
      if (lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
      lastFocus = null;
    }

    function requestClose() {
      if (saving) return false;
      if (isFormDirty(form, initialSnapshot) && !confirmDiscardEdits(confirmFn)) return false;
      closeEditor();
      return true;
    }

    function openEditor(item) {
      currentItem = item;
      lastFocus = document.activeElement;
      title.textContent = item.name ? `修改额度 · ${item.name}` : '修改额度';
      if (!cloudUrl) {
        lead.textContent = '当前是本地示例，只能查看表单，不能保存到云端。待接入或未核实的卡片可以直接补数字和备注。';
      } else if (!viewToken()) {
        lead.textContent = '请先输入看板访问口令后再修改额度。';
      } else if (item.source === 'pending' || !Number.isFinite(item.remaining)) {
        lead.textContent = '这张卡还没有自动数据，可以直接补数字、套餐和备注。保存后将来源记为「手填」。';
      } else {
        lead.textContent = '保存后这张卡会标记为「手填」。只改你填写的内容，不会新增或删除其他卡片。';
      }
      for (const field of EDIT_FIELDS) {
        const input = form.elements[field];
        if (input) input.value = fieldValue(item, field);
      }
      setMessage(!cloudUrl ? '本地示例不能保存。' : (!viewToken() ? '请先输入看板访问口令后再修改额度。' : ''), !cloudUrl || !viewToken() ? 'error' : '');
      saveBtn.disabled = false;
      initialSnapshot = snapshotForm(form);
      backdropPointerDown = false;
      backdrop.hidden = false;
      setQuotaEditorOpen(true);
      const first = form.elements.remaining;
      if (first && typeof first.focus === 'function') first.focus();
    }

    function readPayload(item) {
      const payload = { id: item.id };
      payload.remaining = parseOptionalNumber(form.elements.remaining.value, '剩余');
      payload.used = parseOptionalNumber(form.elements.used.value, '已用');
      payload.total = parseOptionalNumber(form.elements.total.value, '总量');
      payload.unit = parseOptionalString(form.elements.unit.value);
      payload.plan = parseOptionalString(form.elements.plan.value);
      payload.as_of = parseOptionalString(form.elements.as_of.value);
      payload.expires_at = parseOptionalString(form.elements.expires_at.value);
      payload.reset_at = parseOptionalString(form.elements.reset_at.value);
      payload.notes = parseOptionalString(form.elements.notes.value);
      return payload;
    }

    async function onSubmit(event) {
      event.preventDefault();
      if (saving) return;
      if (!currentItem) return;
      if (!cloudUrl) {
        setMessage('本地示例不能保存。', 'error');
        return;
      }
      const token = viewToken();
      if (!token) {
        setMessage('请先输入看板访问口令后再修改额度。', 'error');
        const tokenInput = document.getElementById('cloud-token-input');
        if (tokenInput && typeof tokenInput.focus === 'function') tokenInput.focus();
        return;
      }
      let payload;
      try {
        payload = readPayload(currentItem);
      } catch (err) {
        setMessage(err && err.message ? err.message : '内容无效，未能保存', 'error');
        return;
      }
      saving = true;
      saveBtn.disabled = true;
      setMessage('正在保存…', '');
      const resp = await fetchJson(cloudUrl, token, {
        method: 'PATCH',
        contentType: 'application/json',
        body: JSON.stringify(payload),
      });
      saving = false;
      saveBtn.disabled = false;
      if (!resp.ok) {
        setMessage(saveErrorMessage(resp.status, resp.data), 'error');
        return;
      }
      setMessage('已保存。', 'ok');
      initialSnapshot = snapshotForm(form);
      closeEditor();
      await refresh();
    }

    form.addEventListener('submit', onSubmit);
    document.getElementById('quota-edit-cancel')?.addEventListener('click', () => {
      requestClose();
    });
    document.getElementById('quota-edit-close-btn')?.addEventListener('click', () => {
      requestClose();
    });
    function onBackdropPointerStart(event) {
      backdropPointerDown = event.target === backdrop;
    }
    backdrop.addEventListener('pointerdown', onBackdropPointerStart);
    backdrop.addEventListener('mousedown', onBackdropPointerStart);
    backdrop.addEventListener('pointercancel', () => {
      backdropPointerDown = false;
    });
    backdrop.addEventListener('click', (event) => {
      const startedOnBackdrop = backdropPointerDown;
      backdropPointerDown = false;
      if (!shouldDismissBackdrop({
        touchLike: touchLikeFn(),
        pointerDownOnBackdrop: startedOnBackdrop,
        pointerUpOnBackdrop: event.target === backdrop,
      })) return;
      requestClose();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !backdrop.hidden) requestClose();
    });

    return openEditor;
  }

  async function boot() {
    const grid = document.getElementById('quota-grid');
    if (!grid) return;
    const status = document.getElementById('quota-status');
    const timezone = document.getElementById('quota-timezone');
    const spend = document.getElementById('quota-spend');

    if (window.OfficeBridge && typeof window.OfficeBridge.whenReady === 'function') {
      await window.OfficeBridge.whenReady();
    }

    const runtimeResp = await fetchJson('./config/runtime.json');
    const runtime = runtimeResp?.data ?? {};
    const cloudUrl = cloudQuotaUrl(runtime, new URLSearchParams(window.location.search));
    const interval = Number(runtime.poll_interval_ms);
    const baseDelay = Number.isFinite(interval) && interval >= 1000 ? Math.min(Math.round(interval), 60000) : 5000;
    // 云端读 KV：额度变化慢，固定 60 秒一次，省免费档读次数
    const delay = cloudUrl ? 60000 : baseDelay;
    let refreshTimer = null;

    async function refresh() {
      let data = null;
      let message = '额度数据暂不可用';
      let available = false;

      if (cloudUrl) {
        const token = viewToken();
        if (!token) {
          message = '输入看板口令后显示额度';
        } else {
          const resp = await fetchJson(cloudUrl, token);
          if (resp.status === 401) {
            message = '口令无效，额度暂不可用';
          } else if (resp.status === 0) {
            message = '额度数据暂不可用';
          } else {
            data = resp.data;
            available = isQuota(data);
            message = available ? (data.items.length ? '' : '暂无额度数据') : '额度数据暂不可用';
          }
        }
      } else {
        const resp = await fetchJson(LOCAL_URL);
        data = resp.data;
        available = isQuota(data);
        message = available ? (data.items.length ? '' : '暂无额度数据') : '额度数据暂不可用';
      }

      const today = calendarDate(Date.now());
      const openEditor = bindEditorRef.open;
      grid.replaceChildren(...(available ? data.items.map((item) => renderCard(item, today, openEditor)) : []));
      grid.hidden = !available || !data?.items?.length;
      timezone.textContent = `时间按 ${TIMEZONE} 显示`;
      timezone.hidden = !available;
      spend.textContent = available ? spendSummary(data.spend_estimate) : '';
      spend.hidden = !spend.textContent;

      if (status.textContent !== message) status.textContent = message;
      status.hidden = !message;
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(refresh, delay);
    }

    const bindEditorRef = { open: null };
    bindEditorRef.open = bindEditor({ cloudUrl, refresh });

    await refresh();
  }

  const QuotaEditUI = {
    DISCARD_CONFIRM,
    CLEAR_TOKEN_CONFIRM,
    EDIT_FIELDS,
    isTouchLikeDevice,
    snapshotForm,
    isFormDirty,
    shouldDismissBackdrop,
    confirmDiscardEdits,
    confirmClearToken,
    handleClearTokenClick,
    setQuotaEditorOpen,
    applyClearTokenLock,
    bindEditor,
  };

  if (typeof window !== 'undefined') {
    window.QuotaEditUI = QuotaEditUI;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Object.assign({ calendarDate, formatDate, quotaAlert, spendSummary }, QuotaEditUI);
  } else {
    void boot();
  }
})();
