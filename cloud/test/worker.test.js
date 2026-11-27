import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import worker, {
  MAX_BODY_BYTES,
  STATUS_KEY,
  parseAllowedOrigins,
  timingSafeEqual,
} from "../src/index.js";

const SYNC_TOKEN = "test-sync-token";
const VIEW_TOKEN = "test-view-token";
const ALLOWED = "https://ai-office.pages.dev,http://127.0.0.1:8787";

class MemoryKV {
  constructor() {
    this.map = new Map();
  }
  async get(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }
  async put(key, value) {
    this.map.set(key, String(value));
  }
}

function env(overrides = {}) {
  return {
    STATUS_KV: new MemoryKV(),
    SYNC_TOKEN,
    VIEW_TOKEN,
    ALLOWED_ORIGIN: ALLOWED,
    ...overrides,
  };
}

function request(method, path, { token, body, origin, headers } = {}) {
  const h = new Headers(headers || {});
  if (token !== undefined) h.set("Authorization", `Bearer ${token}`);
  if (origin) h.set("Origin", origin);
  let payload = body;
  if (payload !== undefined && typeof payload !== "string" && !(payload instanceof ArrayBuffer) && !ArrayBuffer.isView(payload)) {
    payload = JSON.stringify(payload);
    if (!h.has("Content-Type")) h.set("Content-Type", "application/json");
  }
  return new Request(`https://example.test${path}`, { method, headers: h, body: payload });
}

async function call(e, method, path, opts) {
  return worker.fetch(request(method, path, opts), e);
}

async function readJson(res) {
  return JSON.parse(await res.text());
}

const samplePayload = {
  updated_at: "2026-11-27T00:12:17+08:00",
  hash: "abc123",
  items: {
    github: {
      id: "github",
      name: "GitHub发布官",
      role: "GitHub发布",
      model: "Grok Bot",
      status: "waiting",
      task: "等用户确认推送",
      updated_at: "2026-11-27T00:12:17+08:00",
    },
  },
};

test("timingSafeEqual 相同为真、不同为假", async () => {
  assert.equal(await timingSafeEqual("test-sync-token", "test-sync-token"), true);
  assert.equal(await timingSafeEqual("test-sync-token", "test-view-token"), false);
  assert.equal(await timingSafeEqual("ab", "abc"), false);
});

test("parseAllowedOrigins 忽略星号并去掉多余空白", () => {
  assert.deepEqual(parseAllowedOrigins(" https://a.pages.dev ,*,http://127.0.0.1:8787/ "), [
    "https://a.pages.dev",
    "http://127.0.0.1:8787",
  ]);
});

test("缺少 Authorization 返回 401", async () => {
  const e = env();
  const res = await call(e, "GET", "/status");
  assert.equal(res.status, 401);
  const put = await call(e, "PUT", "/status", { body: samplePayload });
  assert.equal(put.status, 401);
});

test("错误口令返回 401", async () => {
  const e = env();
  const get = await call(e, "GET", "/status", { token: "wrong-view-token" });
  assert.equal(get.status, 401);
  const put = await call(e, "PUT", "/status", { token: "wrong-sync-token", body: samplePayload });
  assert.equal(put.status, 401);
});

test("用 VIEW_TOKEN 做 PUT、用 SYNC_TOKEN 做 GET 均 401", async () => {
  const e = env();
  const put = await call(e, "PUT", "/status", { token: VIEW_TOKEN, body: samplePayload });
  assert.equal(put.status, 401);
  const get = await call(e, "GET", "/status", { token: SYNC_TOKEN });
  assert.equal(get.status, 401);
});

test("未配置口令返回 500 且不放行（含空 Bearer）", async () => {
  const noView = env({ VIEW_TOKEN: "" });
  const get = await call(noView, "GET", "/status", { token: VIEW_TOKEN });
  assert.equal(get.status, 500);
  const getEmpty = await call(noView, "GET", "/status", {
    headers: { Authorization: "Bearer " },
  });
  assert.equal(getEmpty.status, 500);

  const noSync = env({ SYNC_TOKEN: undefined });
  const put = await call(noSync, "PUT", "/status", { token: SYNC_TOKEN, body: samplePayload });
  assert.equal(put.status, 500);
  assert.equal(await noSync.STATUS_KV.get(STATUS_KEY), null);
});

test("PUT 后 GET 返回合并 JSON（含 synced_at）", async () => {
  const e = env();
  const put = await call(e, "PUT", "/status", { token: SYNC_TOKEN, body: samplePayload });
  assert.equal(put.status, 200);
  const putBody = await readJson(put);
  assert.equal(putBody.ok, true);
  assert.equal(putBody.written, true);

  const get = await call(e, "GET", "/status", { token: VIEW_TOKEN });
  assert.equal(get.status, 200);
  assert.match(get.headers.get("Content-Type"), /application\/json/);
  const got = await readJson(get);
  assert.equal(got.hash, samplePayload.hash);
  assert.equal(got.updated_at, samplePayload.updated_at);
  assert.deepEqual(got.items, samplePayload.items);
  assert.match(got.synced_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+08:00$/);
});

test("内容未变的第二次 PUT 不写 KV 并返回 written=false", async () => {
  const e = env();
  await call(e, "PUT", "/status", { token: SYNC_TOKEN, body: samplePayload });
  const first = await e.STATUS_KV.get(STATUS_KEY);
  const put2 = await call(e, "PUT", "/status", { token: SYNC_TOKEN, body: samplePayload });
  const body = await readJson(put2);
  assert.equal(put2.status, 200);
  assert.equal(body.written, false);
  assert.equal(await e.STATUS_KV.get(STATUS_KEY), first);
});

test("无数据时 GET 返回空结构", async () => {
  const e = env();
  const get = await call(e, "GET", "/status", { token: VIEW_TOKEN });
  assert.equal(get.status, 200);
  assert.deepEqual(await readJson(get), { updated_at: null, hash: null, items: {} });
});

test("非法 JSON 与非对象返回 400", async () => {
  const e = env();
  const bad = await call(e, "PUT", "/status", { token: SYNC_TOKEN, body: "{not-json" });
  assert.equal(bad.status, 400);
  const arr = await call(e, "PUT", "/status", { token: SYNC_TOKEN, body: "[1,2]" });
  assert.equal(arr.status, 400);
  const nul = await call(e, "PUT", "/status", { token: SYNC_TOKEN, body: "null" });
  assert.equal(nul.status, 400);
  const num = await call(e, "PUT", "/status", { token: SYNC_TOKEN, body: "1" });
  assert.equal(num.status, 400);
  assert.equal(await e.STATUS_KV.get(STATUS_KEY), null);
});

test("超大请求体返回 413", async () => {
  const e = env();
  const oversized = "x".repeat(MAX_BODY_BYTES + 1);
  const byLength = await call(e, "PUT", "/status", {
    token: SYNC_TOKEN,
    body: "{}",
    headers: { "Content-Length": String(MAX_BODY_BYTES + 8), "Content-Type": "application/json" },
  });
  assert.equal(byLength.status, 413);

  const bigObj = JSON.stringify({ pad: oversized });
  const byBody = await call(e, "PUT", "/status", { token: SYNC_TOKEN, body: bigObj });
  assert.equal(byBody.status, 413);
});

test("CORS 白名单 Origin 回显，非白名单与 * 都不应出现", async () => {
  const e = env();
  const allowedOrigin = "https://ai-office.pages.dev";
  const ok = await call(e, "GET", "/status", { token: VIEW_TOKEN, origin: allowedOrigin });
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), allowedOrigin);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin") === "*", false);

  const denied = await call(e, "GET", "/status", {
    token: VIEW_TOKEN,
    origin: "https://evil.example",
  });
  assert.equal(denied.headers.get("Access-Control-Allow-Origin"), null);

  const preOk = await call(e, "OPTIONS", "/status", { origin: allowedOrigin });
  assert.equal(preOk.status, 204);
  assert.equal(preOk.headers.get("Access-Control-Allow-Origin"), allowedOrigin);
  assert.ok(preOk.headers.get("Access-Control-Allow-Methods").includes("PUT"));
  assert.ok(preOk.headers.get("Access-Control-Allow-Headers").includes("Authorization"));

  const preBad = await call(e, "OPTIONS", "/status", { origin: "https://evil.example" });
  assert.equal(preBad.status, 204);
  assert.equal(preBad.headers.get("Access-Control-Allow-Origin"), null);
});

test("未知路径 404；错误方法 405", async () => {
  const e = env();
  const missing = await call(e, "GET", "/nope", { token: VIEW_TOKEN });
  assert.equal(missing.status, 404);
  const wrong = await call(e, "POST", "/status", { token: SYNC_TOKEN, body: samplePayload });
  assert.equal(wrong.status, 405);
});

test("可用本地 http 服务器走一遍（不连 Cloudflare）", async () => {
  const e = env();
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const url = `http://127.0.0.1${req.url}`;
        const headers = new Headers();
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
        }
        const body = Buffer.concat(chunks);
        const requestObj = new Request(url, {
          method: req.method,
          headers,
          body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
        });
        const out = await worker.fetch(requestObj, e);
        const buf = Buffer.from(await out.arrayBuffer());
        res.writeHead(out.status, Object.fromEntries(out.headers));
        res.end(buf);
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const base = `http://127.0.0.1:${port}`;
    const put = await fetch(`${base}/status`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${SYNC_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(samplePayload),
    });
    assert.equal(put.status, 200);
    const get = await fetch(`${base}/status`, {
      headers: { Authorization: `Bearer ${VIEW_TOKEN}` },
    });
    assert.equal(get.status, 200);
    const got = await get.json();
    assert.deepEqual(got.items, samplePayload.items);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
