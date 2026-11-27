/**
 * AI 办公室看板状态 Worker。
 * PUT/GET /status，KV 单 key，常量时间比口令，CORS 白名单。
 * 业务流程看板：PUT/GET /pipelines（只存 8 个摘要字段；PUT 用 SYNC_TOKEN，GET 用 VIEW_TOKEN，与 /status 相同）。
 * Web Push：GET /push/public-key、POST /push/subscribe、POST /push/unsubscribe；
 * PUT /status 时对新变成 blocked / waiting / billing 的 Bot 推送通知（ctx.waitUntil 异步）。
 * 口令与 VAPID 私钥只来自 Worker secrets / 本地 .dev.vars，代码中不含真实值。
 */

import {
  MAX_SUBSCRIBE_BODY_BYTES,
  MAX_SUBSCRIPTIONS,
  NOTIFIED_KEY,
  diffAlerts,
  dispatchAlerts,
  publicKeyFromEnv,
  readNotified,
  readSubscriptions,
  subscriptionId,
  validateSubscription,
  writeSubscriptions,
} from "./push.js";

export const STATUS_KEY = "status";
export const MAX_BODY_BYTES = 256 * 1024;

const EMPTY_STATUS = { updated_at: null, hash: null, items: {} };

export const PIPELINES_KEY = "pipelines";
export const MAX_PIPELINE_ITEMS = 200;
export const PIPELINE_FIELDS = ["id", "project", "stage", "state", "owner", "next", "gate", "updated_at"];
const PIPELINE_STATES = new Set(["ready", "running", "review", "blocked", "waiting_user", "done"]);
const PIPELINE_GATES = new Set(["none", "user_confirm", "spend", "publish", "external_send", "error"]);
// 与 STATUS-SPEC / sw.js IDS 对齐；owner、next 只允许已知 Bot id。
export const PIPELINE_BOT_IDS = new Set([
  "grokbot",
  "openai",
  "deepseek",
  "gemini",
  "workbuddy",
  "codex",
  "volcano",
  "eggbot",
  "instabox",
  "github",
  "claude",
]);
const PIPELINE_ID_RE = /^[\p{L}\p{N}_./-]{1,120}$/u;
const PIPELINE_TOKEN_RE = /^[\p{L}\p{N}_./ -]{1,60}$/u;
const PIPELINE_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

/** 只留 8 个摘要字段并逐项校验；id 不合法返回 null。服务端再过滤一次，不信任上传方。 */
export function sanitizePipelineItem(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (typeof raw.id !== "string") return null;
  const id = raw.id.trim();
  if (!PIPELINE_ID_RE.test(id)) return null;
  const out = { id };
  for (const key of PIPELINE_FIELDS.slice(1)) {
    const value = typeof raw[key] === "string" ? raw[key].trim() : null;
    let cleaned = null;
    if (value !== null) {
      if (key === "state") cleaned = PIPELINE_STATES.has(value) ? value : null;
      else if (key === "gate") cleaned = PIPELINE_GATES.has(value) ? value : null;
      else if (key === "updated_at") cleaned = PIPELINE_TS_RE.test(value) ? value : null;
      else if (key === "owner" || key === "next") cleaned = PIPELINE_BOT_IDS.has(value) ? value : null;
      else cleaned = PIPELINE_TOKEN_RE.test(value) ? value : null;
    }
    out[key] = cleaned;
  }
  return out;
}

export function sanitizePipelinesPayload(payload) {
  if (!isPlainObject(payload) || !isPlainObject(payload.items)) return null;
  const items = {};
  let count = 0;
  for (const id of Object.keys(payload.items).sort()) {
    const item = sanitizePipelineItem(payload.items[id]);
    if (!item) continue;
    items[item.id] = item;
    count += 1;
    if (count >= MAX_PIPELINE_ITEMS) break;
  }
  let updated = null;
  for (const item of Object.values(items)) {
    if (item.updated_at && (updated === null || item.updated_at > updated)) updated = item.updated_at;
  }
  const hash = typeof payload.hash === "string" && /^[0-9a-f]{64}$/.test(payload.hash) ? payload.hash : null;
  return { updated_at: updated, hash, items };
}

export function parseAllowedOrigins(raw) {
  if (!raw || typeof raw !== "string") return [];
  const out = [];
  const seen = new Set();
  for (const part of raw.split(",")) {
    let origin = part.trim();
    if (!origin || origin === "*") continue;
    if (origin.endsWith("/") && /^https?:\/\/[^/]+\/$/.test(origin)) {
      origin = origin.slice(0, -1);
    }
    if (seen.has(origin)) continue;
    seen.add(origin);
    out.push(origin);
  }
  return out;
}

export function isOriginAllowed(origin, allowed) {
  return Boolean(origin && allowed.includes(origin));
}

export function corsHeaders(request, env) {
  const allowed = parseAllowedOrigins(env && env.ALLOWED_ORIGIN);
  const origin = request.headers.get("Origin");
  const headers = {
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (isOriginAllowed(origin, allowed)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function readBearer(request) {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S.*)$/i.exec(header);
  if (!match) return null;
  const token = match[1].trim();
  return token ? token : null;
}

async function sha256Bytes(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

/** 先对两边做 SHA-256，再比较等长摘要，避免直接按口令长度短路。 */
export async function timingSafeEqual(a, b) {
  const left = await sha256Bytes(typeof a === "string" ? a : "");
  const right = await sha256Bytes(typeof b === "string" ? b : "");
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) {
    diff |= left[i] ^ right[i];
  }
  return diff === 0;
}

function isTokenConfigured(value) {
  return typeof value === "string" && value.length > 0;
}

async function requireBearer(request, env, expected) {
  if (!isTokenConfigured(expected)) {
    return json(request, env, 500, { error: "server_misconfigured" });
  }
  const provided = readBearer(request);
  if (provided === null || !(await timingSafeEqual(provided, expected))) {
    return json(request, env, 401, { error: "unauthorized" });
  }
  return null;
}

function json(request, env, status, body, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request, env),
      ...(extraHeaders || {}),
    },
  });
}

function text(request, env, status, body) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...corsHeaders(request, env),
    },
  });
}

export function nowIsoShanghai(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}+08:00`;
}

function contentLengthTooLarge(request) {
  const raw = request.headers.get("Content-Length");
  if (raw === null || raw === "") return false;
  const n = Number(raw);
  return Number.isFinite(n) && n > MAX_BODY_BYTES;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stripSyncedAt(value) {
  if (!isPlainObject(value)) return value;
  const copy = { ...value };
  delete copy.synced_at;
  return copy;
}

async function handlePutStatus(request, env, ctx) {
  const denied = await requireBearer(request, env, env.SYNC_TOKEN);
  if (denied) return denied;

  if (contentLengthTooLarge(request)) {
    return json(request, env, 413, { error: "payload_too_large" });
  }

  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > MAX_BODY_BYTES) {
    return json(request, env, 413, { error: "payload_too_large" });
  }

  const textBody = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
  let payload;
  try {
    payload = JSON.parse(textBody);
  } catch {
    return json(request, env, 400, { error: "invalid_json" });
  }
  if (!isPlainObject(payload)) {
    return json(request, env, 400, { error: "invalid_json" });
  }

  const prevRaw = await env.STATUS_KV.get(STATUS_KEY);
  let kvUsed = 1; // 本次 PUT 已发生的 KV 次数，交给 dispatch 计入子请求预算
  let prev = null;
  if (prevRaw) {
    try {
      prev = JSON.parse(prevRaw);
    } catch {
      prev = null;
    }
  }
  const prevCanon = JSON.stringify(stripSyncedAt(prev));
  const nextCanon = JSON.stringify(stripSyncedAt(payload));
  if (prevCanon === nextCanon && prev !== null) {
    return json(request, env, 200, { ok: true, written: false });
  }

  const stored = { ...payload, synced_at: nowIsoShanghai() };
  await env.STATUS_KV.put(STATUS_KEY, JSON.stringify(stored));
  kvUsed += 1;

  let alerts = 0;
  try {
    const notified = await readNotified(env.STATUS_KV);
    kvUsed += 1;
    const diff = diffAlerts(notified, prev, payload);
    if (diff.changed) {
      await env.STATUS_KV.put(NOTIFIED_KEY, JSON.stringify(diff.nextNotified));
      kvUsed += 1;
    }
    alerts = diff.toNotify.length;
    if (alerts > 0) {
      runInBackground(
        ctx,
        dispatchAlerts(env, diff.toNotify, undefined, { alreadyUsed: kvUsed }).catch((err) => {
          console.warn(`push: dispatch error ${err && err.name ? err.name : "Error"}`);
        })
      );
    }
  } catch (err) {
    // 推送失败不影响状态写入；不输出错误详情，避免带出敏感信息
    console.warn(`push: diff error ${err && err.name ? err.name : "Error"}`);
  }
  return json(request, env, 200, { ok: true, written: true, alerts });
}

async function handlePutPipelines(request, env) {
  const denied = await requireBearer(request, env, env.SYNC_TOKEN);
  if (denied) return denied;

  if (contentLengthTooLarge(request)) {
    return json(request, env, 413, { error: "payload_too_large" });
  }
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > MAX_BODY_BYTES) {
    return json(request, env, 413, { error: "payload_too_large" });
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(buffer));
  } catch {
    return json(request, env, 400, { error: "invalid_json" });
  }
  if (!isPlainObject(parsed)) {
    return json(request, env, 400, { error: "invalid_json" });
  }
  const clean = sanitizePipelinesPayload(parsed);
  if (!clean) {
    return json(request, env, 400, { error: "invalid_payload" });
  }

  const prevRaw = await env.STATUS_KV.get(PIPELINES_KEY);
  let prev = null;
  if (prevRaw) {
    try {
      prev = JSON.parse(prevRaw);
    } catch {
      prev = null;
    }
  }
  if (prev !== null && JSON.stringify(prev.items) === JSON.stringify(clean.items)) {
    return json(request, env, 200, { ok: true, written: false });
  }
  await env.STATUS_KV.put(PIPELINES_KEY, JSON.stringify({ ...clean, synced_at: nowIsoShanghai() }));
  return json(request, env, 200, { ok: true, written: true, count: Object.keys(clean.items).length });
}

async function handleGetPipelines(request, env) {
  const denied = await requireBearer(request, env, env.VIEW_TOKEN);
  if (denied) return denied;
  const raw = await env.STATUS_KV.get(PIPELINES_KEY);
  if (!raw) {
    return json(request, env, 200, EMPTY_STATUS);
  }
  return new Response(raw, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request, env),
    },
  });
}

function runInBackground(ctx, promise) {
  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(promise);
  }
  // 无 ctx（本地包装调用）时 promise 照常在后台执行，不阻塞响应
}

async function readSmallJson(request, env, maxBytes) {
  const raw = request.headers.get("Content-Length");
  if (raw && Number(raw) > maxBytes) return { error: json(request, env, 413, { error: "payload_too_large" }) };
  const buffer = await request.arrayBuffer();
  if (buffer.byteLength > maxBytes) return { error: json(request, env, 413, { error: "payload_too_large" }) };
  try {
    return { value: JSON.parse(new TextDecoder().decode(buffer)) };
  } catch {
    return { error: json(request, env, 400, { error: "invalid_json" }) };
  }
}

function handlePublicKey(request, env) {
  const publicKey = publicKeyFromEnv(env);
  if (!publicKey) return json(request, env, 503, { error: "push_not_configured" });
  return json(request, env, 200, { publicKey });
}

/** 浏览器带来的 Origin 不在白名单时直接拒绝（无 Origin 的命令行调用仍需口令）。 */
function rejectForeignOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (origin && !isOriginAllowed(origin, parseAllowedOrigins(env && env.ALLOWED_ORIGIN))) {
    return json(request, env, 403, { error: "origin_not_allowed" });
  }
  return null;
}

async function handleSubscribe(request, env) {
  const foreign = rejectForeignOrigin(request, env);
  if (foreign) return foreign;
  const denied = await requireBearer(request, env, env.VIEW_TOKEN);
  if (denied) return denied;
  const body = await readSmallJson(request, env, MAX_SUBSCRIBE_BODY_BYTES);
  if (body.error) return body.error;
  const checked = validateSubscription(body.value, env);
  if (!checked.ok) return json(request, env, 400, { error: checked.error });

  const list = await readSubscriptions(env.STATUS_KV);
  const id = await subscriptionId(checked.sub.endpoint);
  const idx = list.findIndex((s) => s.endpoint === checked.sub.endpoint);
  const record = { id, ...checked.sub, created_at: nowIsoShanghai() };
  if (idx >= 0) {
    list[idx] = { ...record, created_at: list[idx].created_at || record.created_at };
    await writeSubscriptions(env.STATUS_KV, list);
    return json(request, env, 200, { ok: true, id, created: false });
  }
  const limit = Number(env.MAX_PUSH_SUBSCRIPTIONS) > 0 ? Math.min(Number(env.MAX_PUSH_SUBSCRIPTIONS), 500) : MAX_SUBSCRIPTIONS;
  if (list.length >= limit) return json(request, env, 409, { error: "too_many_subscriptions" });
  list.push(record);
  await writeSubscriptions(env.STATUS_KV, list);
  return json(request, env, 201, { ok: true, id, created: true });
}

async function handleUnsubscribe(request, env) {
  const foreign = rejectForeignOrigin(request, env);
  if (foreign) return foreign;
  const denied = await requireBearer(request, env, env.VIEW_TOKEN);
  if (denied) return denied;
  const body = await readSmallJson(request, env, MAX_SUBSCRIBE_BODY_BYTES);
  if (body.error) return body.error;
  const endpoint = body.value && typeof body.value === "object" ? body.value.endpoint : null;
  if (typeof endpoint !== "string" || !endpoint) return json(request, env, 400, { error: "invalid_endpoint" });
  let normalized = endpoint;
  try {
    normalized = new URL(endpoint).href;
  } catch {
    return json(request, env, 400, { error: "invalid_endpoint" });
  }
  const list = await readSubscriptions(env.STATUS_KV);
  const kept = list.filter((s) => s.endpoint !== normalized);
  if (kept.length !== list.length) await writeSubscriptions(env.STATUS_KV, kept);
  return json(request, env, 200, { ok: true, removed: kept.length !== list.length });
}

async function handleGetStatus(request, env) {
  const denied = await requireBearer(request, env, env.VIEW_TOKEN);
  if (denied) return denied;

  const raw = await env.STATUS_KV.get(STATUS_KEY);
  if (!raw) {
    return json(request, env, 200, EMPTY_STATUS);
  }
  return new Response(raw, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request, env),
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(request, env),
      });
    }

    if (path === "/status") {
      if (request.method === "GET") return handleGetStatus(request, env);
      if (request.method === "PUT") return handlePutStatus(request, env, ctx);
      return text(request, env, 405, "Method Not Allowed");
    }

    if (path === "/pipelines") {
      if (request.method === "GET") return handleGetPipelines(request, env);
      if (request.method === "PUT") return handlePutPipelines(request, env);
      return text(request, env, 405, "Method Not Allowed");
    }

    if (path === "/push/public-key") {
      if (request.method === "GET") return handlePublicKey(request, env);
      return text(request, env, 405, "Method Not Allowed");
    }
    if (path === "/push/subscribe") {
      if (request.method === "POST") return handleSubscribe(request, env);
      return text(request, env, 405, "Method Not Allowed");
    }
    if (path === "/push/unsubscribe") {
      if (request.method === "POST") return handleUnsubscribe(request, env);
      return text(request, env, 405, "Method Not Allowed");
    }

    return text(request, env, 404, "Not found");
  },
};
