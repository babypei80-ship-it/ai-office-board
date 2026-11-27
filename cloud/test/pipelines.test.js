import assert from "node:assert/strict";
import { test } from "node:test";
import worker, {
  PIPELINES_KEY,
  MAX_BODY_BYTES,
  PIPELINE_FIELDS,
  sanitizePipelineItem,
  sanitizePipelinesPayload,
} from "../src/index.js";

const SYNC_TOKEN = "test-sync-token";
const VIEW_TOKEN = "test-view-token";
const ALLOWED = "https://ai-office.pages.dev";
const SECRET = "sk-NEVER-STORE-THIS-123456";

class MemoryKV {
  constructor() {
    this.map = new Map();
    this.puts = 0;
  }
  async get(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  async put(key, value) {
    this.puts += 1;
    this.map.set(key, String(value));
  }
}

function env(overrides = {}) {
  return { STATUS_KV: new MemoryKV(), SYNC_TOKEN, VIEW_TOKEN, ALLOWED_ORIGIN: ALLOWED, ...overrides };
}

function req(method, path, { token, body, origin } = {}) {
  const h = new Headers();
  if (token !== undefined) h.set("Authorization", `Bearer ${token}`);
  if (origin) h.set("Origin", origin);
  let payload = body;
  if (payload !== undefined && typeof payload !== "string") {
    payload = JSON.stringify(payload);
    h.set("Content-Type", "application/json");
  }
  return new Request(`https://example.test${path}`, { method, headers: h, body: payload });
}

const call = (e, method, path, opts) => worker.fetch(req(method, path, opts), e, { waitUntil() {} });
const readJson = async (res) => JSON.parse(await res.text());

const item = (over = {}) => ({
  id: "quant/backtest-0001",
  project: "quant",
  stage: "backtest",
  state: "running",
  owner: "codex",
  next: "deepseek",
  gate: "none",
  updated_at: "2026-11-27T10:00:00+08:00",
  ...over,
});

const payload = (...items) => ({
  updated_at: "x",
  hash: "a".repeat(64),
  items: Object.fromEntries(items.map((i) => [i.id, i])),
});

test("PUT /pipelines：缺口令 401，VIEW 口令不能写，错口令 401", async () => {
  const e = env();
  assert.equal((await call(e, "PUT", "/pipelines", { body: payload(item()) })).status, 401);
  assert.equal((await call(e, "PUT", "/pipelines", { token: VIEW_TOKEN, body: payload(item()) })).status, 401);
  assert.equal((await call(e, "PUT", "/pipelines", { token: "bad", body: payload(item()) })).status, 401);
  assert.equal(e.STATUS_KV.puts, 0);
});

test("GET /pipelines：SYNC 口令不能读、无口令 401；未配置口令 500", async () => {
  const e = env();
  assert.equal((await call(e, "GET", "/pipelines")).status, 401);
  assert.equal((await call(e, "GET", "/pipelines", { token: SYNC_TOKEN })).status, 401);
  assert.equal((await call(env({ VIEW_TOKEN: "" }), "GET", "/pipelines", { token: "" })).status, 500);
});

test("PUT 后 GET 取回摘要；无数据时返回空结构", async () => {
  const e = env();
  const empty = await call(e, "GET", "/pipelines", { token: VIEW_TOKEN });
  assert.equal(empty.status, 200);
  assert.deepEqual(await readJson(empty), { updated_at: null, hash: null, items: {} });

  const put = await call(e, "PUT", "/pipelines", { token: SYNC_TOKEN, body: payload(item(), item({ id: "quant/data-1", stage: "data", updated_at: "2026-11-27T11:00:00+08:00" })) });
  assert.equal(put.status, 200);
  assert.deepEqual(await readJson(put), { ok: true, written: true, count: 2 });

  const got = await readJson(await call(e, "GET", "/pipelines", { token: VIEW_TOKEN }));
  assert.equal(Object.keys(got.items).length, 2);
  assert.equal(got.updated_at, "2026-11-27T11:00:00+08:00");
  assert.match(got.synced_at, /\+08:00$/);
  assert.equal(got.hash, "a".repeat(64));
});

test("内容未变的第二次 PUT 不写 KV", async () => {
  const e = env();
  await call(e, "PUT", "/pipelines", { token: SYNC_TOKEN, body: payload(item()) });
  assert.equal(e.STATUS_KV.puts, 1);
  const again = await call(e, "PUT", "/pipelines", { token: SYNC_TOKEN, body: payload(item()) });
  assert.deepEqual(await readJson(again), { ok: true, written: false });
  assert.equal(e.STATUS_KV.puts, 1);
  await call(e, "PUT", "/pipelines", { token: SYNC_TOKEN, body: payload(item({ state: "blocked", gate: "error" })) });
  assert.equal(e.STATUS_KV.puts, 2);
});

test("服务端再次过滤：额外字段、自由文本、非法枚举都存不进去", async () => {
  const e = env();
  const dirty = {
    ...item({ state: "totally-made-up", gate: "send " + SECRET, stage: "x".repeat(200), updated_at: "昨天" }),
    history: [{ note: SECRET }],
    budget: { spent_usd: 9 },
    inputs: [SECRET],
    goal: SECRET,
    token: SECRET,
  };
  const res = await call(e, "PUT", "/pipelines", { token: SYNC_TOKEN, body: { items: { [dirty.id]: dirty } } });
  assert.equal(res.status, 200);
  const stored = e.STATUS_KV.map.get(PIPELINES_KEY);
  assert.ok(!stored.includes(SECRET));
  for (const bad of ["history", "budget", "inputs", "goal", "token"]) assert.ok(!stored.includes(`"${bad}"`), bad);
  const got = JSON.parse(stored).items["quant/backtest-0001"];
  assert.deepEqual(Object.keys(got), PIPELINE_FIELDS);
  assert.equal(got.state, null);
  assert.equal(got.gate, null);
  assert.equal(got.stage, null);
  assert.equal(got.updated_at, null);
});

test("非法 JSON、非对象、缺 items、超大请求体", async () => {
  const e = env();
  assert.equal((await call(e, "PUT", "/pipelines", { token: SYNC_TOKEN, body: "{nope" })).status, 400);
  assert.equal((await call(e, "PUT", "/pipelines", { token: SYNC_TOKEN, body: "[1]" })).status, 400);
  const noItems = await call(e, "PUT", "/pipelines", { token: SYNC_TOKEN, body: { hash: "x" } });
  assert.equal(noItems.status, 400);
  assert.deepEqual(await readJson(noItems), { error: "invalid_payload" });
  const big = await call(e, "PUT", "/pipelines", { token: SYNC_TOKEN, body: " ".repeat(MAX_BODY_BYTES + 1) });
  assert.equal(big.status, 413);
});

test("非法 id 被丢弃；最多 200 张", () => {
  assert.equal(sanitizePipelineItem({ id: "has space" }), null);
  assert.equal(sanitizePipelineItem({ id: "../../etc" })?.id, "../../etc"); // 只是字符串，不会拿来读文件
  assert.equal(sanitizePipelineItem({ id: 5 }), null);
  assert.equal(sanitizePipelineItem(null), null);
  const many = {};
  for (let i = 0; i < 260; i++) many[`quant/t-${String(i).padStart(3, "0")}`] = item({ id: `quant/t-${String(i).padStart(3, "0")}` });
  const clean = sanitizePipelinesPayload({ items: many });
  assert.equal(Object.keys(clean.items).length, 200);
  assert.equal(clean.hash, null);
});

test("CORS：白名单 Origin 回显，其它不出现；OPTIONS 预检；错误方法 405", async () => {
  const e = env();
  const ok = await call(e, "GET", "/pipelines", { token: VIEW_TOKEN, origin: ALLOWED });
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), ALLOWED);
  const evil = await call(e, "GET", "/pipelines", { token: VIEW_TOKEN, origin: "https://evil.example" });
  assert.equal(evil.headers.get("Access-Control-Allow-Origin"), null);
  const pre = await call(e, "OPTIONS", "/pipelines", { origin: ALLOWED });
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get("Access-Control-Allow-Methods"), /GET/);
  assert.match(pre.headers.get("Access-Control-Allow-Methods"), /PUT/);
  assert.equal((await call(e, "POST", "/pipelines", { token: SYNC_TOKEN, body: {} })).status, 405);
  assert.equal((await call(e, "DELETE", "/pipelines", { token: SYNC_TOKEN })).status, 405);
});

test("/pipelines 与 /status 互不干扰；PUT /pipelines 不触发推送键", async () => {
  const e = env();
  await call(e, "PUT", "/pipelines", { token: SYNC_TOKEN, body: payload(item({ state: "blocked", gate: "error" })) });
  assert.deepEqual([...e.STATUS_KV.map.keys()], [PIPELINES_KEY]);
  const status = await readJson(await call(e, "GET", "/status", { token: VIEW_TOKEN }));
  assert.deepEqual(status.items, {});
});

test("owner/next 只允许已知 Bot id，其它丢弃", () => {
  assert.equal(sanitizePipelineItem(item({ owner: "codex", next: "deepseek" })).owner, "codex");
  assert.equal(sanitizePipelineItem(item({ owner: "codex", next: "deepseek" })).next, "deepseek");
  assert.equal(sanitizePipelineItem(item({ owner: "not-a-bot" })).owner, null);
  assert.equal(sanitizePipelineItem(item({ next: "sk-looks-like-token" })).next, null);
  assert.equal(sanitizePipelineItem(item({ owner: "claude2" })).owner, null);
  assert.equal(sanitizePipelineItem(item({ owner: "gemini" })).owner, "gemini");
});
