#!/usr/bin/env node
/** 额度编辑弹窗：未保存确认、触摸不点遮罩关闭、退出口令需确认。不访问网络。 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const WEB = path.resolve(__dirname, '..');
const quota = require(path.join(WEB, 'quota.js'));

function createElement(tag, id) {
  const classSet = new Set();
  const attrs = {};
  const node = {
    id: id || '',
    tagName: String(tag).toUpperCase(),
    hidden: false,
    disabled: false,
    value: '',
    defaultValue: '',
    textContent: '',
    title: '',
    parentNode: null,
    children: [],
    listeners: {},
    classList: {
      toggle(name, on) {
        if (on) classSet.add(name);
        else classSet.delete(name);
      },
      contains(name) {
        return classSet.has(name);
      },
    },
    setAttribute(key, value) {
      attrs[key] = String(value);
    },
    removeAttribute(key) {
      delete attrs[key];
    },
    getAttribute(key) {
      return Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key] : null;
    },
    addEventListener(type, fn) {
      (node.listeners[type] ||= []).push(fn);
    },
    focus() {
      if (global.document) global.document.activeElement = node;
    },
    append(...kids) {
      for (const kid of kids) {
        kid.parentNode = node;
        node.children.push(kid);
      }
    },
  };
  return node;
}

function bubble(target, type, event) {
  let current = target;
  while (current) {
    const fns = current.listeners && current.listeners[type];
    if (fns) {
      for (const fn of fns) fn(event);
    }
    current = current.parentNode;
  }
}

function setupEditorDom() {
  const fields = ['remaining', 'used', 'total', 'unit', 'plan', 'as_of', 'expires_at', 'reset_at', 'notes'];
  const backdrop = createElement('div', 'quota-edit-backdrop');
  backdrop.hidden = true;
  const dialog = createElement('div', 'quota-edit-dialog');
  const form = createElement('form', 'quota-edit-form');
  const title = createElement('h3', 'quota-edit-title');
  const lead = createElement('p', 'quota-edit-lead');
  const msg = createElement('p', 'quota-edit-msg');
  const saveBtn = createElement('button', 'quota-edit-save');
  const cancelBtn = createElement('button', 'quota-edit-cancel');
  const closeBtn = createElement('button', 'quota-edit-close-btn');
  const clearBtn = createElement('button', 'clear-token-btn');
  const elements = {};
  for (const field of fields) {
    const input = createElement(field === 'notes' ? 'textarea' : 'input', `quota-edit-${field}`);
    input.name = field;
    elements[field] = input;
    form.append(input);
  }
  form.elements = elements;
  form.reset = () => {
    for (const field of fields) {
      elements[field].value = elements[field].defaultValue;
    }
  };
  form.append(saveBtn, cancelBtn);
  dialog.append(title, closeBtn, form);
  backdrop.append(dialog);

  const byId = {
    'quota-edit-backdrop': backdrop,
    'quota-edit-dialog': dialog,
    'quota-edit-form': form,
    'quota-edit-title': title,
    'quota-edit-lead': lead,
    'quota-edit-msg': msg,
    'quota-edit-save': saveBtn,
    'quota-edit-cancel': cancelBtn,
    'quota-edit-close-btn': closeBtn,
    'clear-token-btn': clearBtn,
  };

  const documentListeners = {};
  const document = {
    body: createElement('body'),
    activeElement: null,
    getElementById(id) {
      return byId[id] || null;
    },
    addEventListener(type, fn) {
      (documentListeners[type] ||= []).push(fn);
    },
    dispatchKey(key) {
      const event = { key };
      for (const fn of documentListeners.keydown || []) fn(event);
    },
  };

  global.document = document;
  global.window = global.window || {};
  delete global.window.OfficeBridge;

  return { backdrop, dialog, form, title, lead, msg, saveBtn, cancelBtn, closeBtn, clearBtn, document, byId };
}

function sampleItem(over = {}) {
  return {
    id: 'openai',
    name: 'OpenAI',
    source: 'pending',
    remaining: 12,
    used: 3,
    total: 20,
    unit: 'USD',
    plan: 'basic',
    as_of: '2026-12-02',
    expires_at: '',
    reset_at: '',
    notes: '未核实',
    ...over,
  };
}

function openWith(opts = {}) {
  const dom = setupEditorDom();
  const confirms = [];
  const confirmImpl = opts.confirm || ((message) => {
    confirms.push(message);
    return opts.confirmResult === true;
  });
  const open = quota.bindEditor({
    cloudUrl: opts.cloudUrl || '',
    refresh: opts.refresh || (async () => {}),
    confirm: confirmImpl,
    isTouchLike: opts.isTouchLike || (() => false),
  });
  open(opts.item || sampleItem());
  return { ...dom, open, confirms, confirmImpl };
}

test('无改动时，遮罩（按下并松开都在遮罩）、Escape、取消、× 可直接关闭且不请求确认', () => {
  for (const action of ['backdrop', 'escape', 'cancel', 'close']) {
    const ctx = openWith({ confirmResult: false });
    assert.equal(ctx.backdrop.hidden, false);
    if (action === 'backdrop') {
      bubble(ctx.backdrop, 'pointerdown', { target: ctx.backdrop });
      bubble(ctx.backdrop, 'click', { target: ctx.backdrop });
    } else if (action === 'escape') {
      ctx.document.dispatchKey('Escape');
    } else if (action === 'cancel') {
      bubble(ctx.cancelBtn, 'click', { target: ctx.cancelBtn });
    } else {
      bubble(ctx.closeBtn, 'click', { target: ctx.closeBtn });
    }
    assert.equal(ctx.confirms.length, 0, `${action} 无改动不应确认`);
    assert.equal(ctx.backdrop.hidden, true, `${action} 无改动应关闭`);
  }
});

test('有未保存改动时，遮罩/Escape/取消/× 会请求确认，默认不关闭', () => {
  for (const action of ['backdrop', 'escape', 'cancel', 'close']) {
    const ctx = openWith({ confirmResult: false });
    ctx.form.elements.notes.value = '已改备注';
    if (action === 'backdrop') {
      bubble(ctx.backdrop, 'pointerdown', { target: ctx.backdrop });
      bubble(ctx.backdrop, 'click', { target: ctx.backdrop });
    } else if (action === 'escape') {
      ctx.document.dispatchKey('Escape');
    } else if (action === 'cancel') {
      bubble(ctx.cancelBtn, 'click', { target: ctx.cancelBtn });
    } else {
      bubble(ctx.closeBtn, 'click', { target: ctx.closeBtn });
    }
    assert.deepEqual(ctx.confirms, [quota.DISCARD_CONFIRM], `${action} 应请求确认`);
    assert.equal(ctx.backdrop.hidden, false, `${action} 取消确认后应保持打开`);
    assert.equal(ctx.form.elements.notes.value, '已改备注', `${action} 取消确认后不得丢掉已填内容`);
  }
});

test('有未保存改动时，确认关闭才关掉并清空表单', () => {
  const ctx = openWith({ confirmResult: true });
  ctx.form.elements.remaining.value = '99';
  bubble(ctx.cancelBtn, 'click', { target: ctx.cancelBtn });
  assert.deepEqual(ctx.confirms, [quota.DISCARD_CONFIRM]);
  assert.equal(ctx.backdrop.hidden, true);
  assert.equal(ctx.form.elements.remaining.value, '');
});

test('在弹窗内按下、松手落在遮罩上，不得当成关闭，也不请求确认', () => {
  const ctx = openWith({ confirmResult: true });
  ctx.form.elements.notes.value = '滚动后松手';
  bubble(ctx.dialog, 'pointerdown', { target: ctx.dialog });
  bubble(ctx.backdrop, 'click', { target: ctx.backdrop });
  assert.equal(ctx.confirms.length, 0);
  assert.equal(ctx.backdrop.hidden, false);
  assert.equal(ctx.form.elements.notes.value, '滚动后松手');
});

test('触摸设备默认不因点遮罩而关闭，即使无改动也不关', () => {
  const ctx = openWith({ isTouchLike: () => true, confirmResult: true });
  bubble(ctx.backdrop, 'pointerdown', { target: ctx.backdrop });
  bubble(ctx.backdrop, 'click', { target: ctx.backdrop });
  assert.equal(ctx.confirms.length, 0);
  assert.equal(ctx.backdrop.hidden, false);
});

test('触摸设备有未保存内容时，取消仍会先确认；确认取消则不关', () => {
  const ctx = openWith({ isTouchLike: () => true, confirmResult: false });
  ctx.form.elements.plan.value = '新套餐';
  bubble(ctx.cancelBtn, 'click', { target: ctx.cancelBtn });
  assert.deepEqual(ctx.confirms, [quota.DISCARD_CONFIRM]);
  assert.equal(ctx.backdrop.hidden, false);
});

test('弹窗打开时退出/清除口令按钮不可点；关闭后恢复', () => {
  const ctx = openWith();
  assert.equal(ctx.clearBtn.disabled, true);
  assert.equal(ctx.clearBtn.getAttribute('aria-disabled'), 'true');
  bubble(ctx.cancelBtn, 'click', { target: ctx.cancelBtn });
  assert.equal(ctx.backdrop.hidden, true);
  assert.equal(ctx.clearBtn.disabled, false);
  assert.equal(ctx.clearBtn.getAttribute('aria-disabled'), null);
});

test('点退出按钮会先确认再清口令；确认取消则不清口令', () => {
  const cleared = [];
  const ok = quota.handleClearTokenClick({
    disabled: false,
    editorOpen: false,
    confirm: (message) => {
      assert.equal(message, quota.CLEAR_TOKEN_CONFIRM);
      return true;
    },
    onClear: () => cleared.push('yes'),
  });
  assert.equal(ok, true);
  assert.deepEqual(cleared, ['yes']);

  const kept = [];
  const cancelled = quota.handleClearTokenClick({
    disabled: false,
    editorOpen: false,
    confirm: () => false,
    onClear: () => kept.push('cleared'),
  });
  assert.equal(cancelled, false);
  assert.deepEqual(kept, []);
});

test('弹窗打开或按钮禁用时，退出按钮处理直接拒绝且不弹确认、不清口令', () => {
  for (const opts of [{ disabled: true, editorOpen: false }, { disabled: false, editorOpen: true }]) {
    const confirms = [];
    const cleared = [];
    const ok = quota.handleClearTokenClick({
      ...opts,
      confirm: (message) => {
        confirms.push(message);
        return true;
      },
      onClear: () => cleared.push('yes'),
    });
    assert.equal(ok, false);
    assert.deepEqual(confirms, []);
    assert.deepEqual(cleared, []);
  }
});

test('isFormDirty 按打开时初值比较，只改空白/还原则不算脏', () => {
  const { form } = setupEditorDom();
  form.elements.remaining.value = '12';
  form.elements.notes.value = '未核实';
  const snap = quota.snapshotForm(form);
  assert.equal(quota.isFormDirty(form, snap), false);
  form.elements.remaining.value = '12 ';
  assert.equal(quota.isFormDirty(form, snap), true);
  form.elements.remaining.value = '12';
  form.elements.notes.value = '改了';
  assert.equal(quota.isFormDirty(form, snap), true);
  form.elements.notes.value = '未核实';
  assert.equal(quota.isFormDirty(form, snap), false);
});

test('触摸判断依据 coarse pointer / hover:none+触点，不靠屏幕宽度', () => {
  assert.equal(quota.isTouchLikeDevice({
    matchMedia: (query) => ({ matches: query === '(pointer: coarse)' }),
    navigator: { maxTouchPoints: 0 },
  }), true);
  assert.equal(quota.isTouchLikeDevice({
    matchMedia: (query) => ({ matches: query === '(hover: none)' }),
    navigator: { maxTouchPoints: 2 },
  }), true);
  assert.equal(quota.isTouchLikeDevice({
    matchMedia: (query) => ({ matches: false }),
    navigator: { maxTouchPoints: 1 },
    innerWidth: 375,
  }), false);
  assert.equal(quota.isTouchLikeDevice({
    matchMedia: (query) => ({ matches: false }),
    navigator: { maxTouchPoints: 0 },
    innerWidth: 320,
  }), false);
});

test('shouldDismissBackdrop：触摸一律不关；仅按下和松开都在遮罩时才允许关', () => {
  assert.equal(quota.shouldDismissBackdrop({
    touchLike: true,
    pointerDownOnBackdrop: true,
    pointerUpOnBackdrop: true,
  }), false);
  assert.equal(quota.shouldDismissBackdrop({
    touchLike: false,
    pointerDownOnBackdrop: false,
    pointerUpOnBackdrop: true,
  }), false);
  assert.equal(quota.shouldDismissBackdrop({
    touchLike: false,
    pointerDownOnBackdrop: true,
    pointerUpOnBackdrop: false,
  }), false);
  assert.equal(quota.shouldDismissBackdrop({
    touchLike: false,
    pointerDownOnBackdrop: true,
    pointerUpOnBackdrop: true,
  }), true);
});

test('样式：弹窗有最大高度、内部可滚动，操作按钮粘滞在底部', () => {
  const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
  assert.match(css, /\.quota-edit-dialog\s*\{[^}]*max-height:\s*calc\(100(?:d)?vh - 24px\)/s);
  assert.match(css, /\.quota-edit-form\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(css, /\.quota-edit-actions\s*\{[^}]*position:\s*sticky/s);
  assert.match(css, /\.quota-edit-actions\s*\{[^}]*bottom:\s*0/s);
});

test('app.js 退出按钮会先确认；未改 CACHE_VERSION', () => {
  const app = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
  const sw = fs.readFileSync(path.join(WEB, 'sw.js'), 'utf8');
  assert.match(app, /handleClearTokenClick/);
  assert.match(app, /确定退出并清除本机保存的看板口令吗？/);
  assert.match(app, /setQuotaEditorOpen/);
  assert.match(sw, /const CACHE_VERSION = 'v12';/);
});
