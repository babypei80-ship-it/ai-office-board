import assert from "node:assert/strict";
import { test } from "node:test";
import worker, { STATUS_KEY } from "../src/index.js";
import {
  DEFAULT_PUSH_HOST_SUFFIXES,
  MAX_SUBREQUESTS_PER_PUT,
  NOTIFIED_KEY,
  SUBREQUEST_CLEANUP_RESERVE,
  SUBSCRIPTIONS_KEY,
  b64urlDecode,
  b64urlEncode,
  encryptPayload,
  isSpecificHostSuffix,
  loadVapid,
  parseHostSuffixes,
  vapidAuthorization,
} from "../src/push.js";

// 全部是测试临时值：口令为假值，VAPID 与订阅密钥在内存里现生成，不落盘。
const SYNC_TOKEN = "test-sync-token";
const VIEW_TOKEN = "test-view-token";
const ALLOWED_ORIGIN = "https://ai-office.pages.dev";
const enc = new TextEncoder();
const dec = new TextDecoder();

class MemoryKV {
  constructor() {
    this.map = new Map();
    this.ops = 0;
  }
  async get(key) {
    this.ops += 1;
    return this.map.has(key) ? this.map.get(key) : null;
  }
  async put(key, value) {
    this.ops += 1;
    this.map.set(key, String(value));
  }
}

async function genVapid() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { publicKey: b64urlEncode(publicRaw), privateKey: jwk.d, verifyKey: pair.publicKey };
}

/** 模拟浏览器端订阅：ECDH 密钥对 + 16 字节 auth。 */
async function genUserAgent(endpoint) {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    privateKey: pair.privateKey,
    publicRaw,
    authRaw: auth,
    subscription: { endpoint, keys: { p256dh: b64urlEncode(publicRaw), auth: b64urlEncode(auth) } },
  };
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
function cat(...p) {
  const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of p) {
    out.set(x, o);
    o += x.length;
  }
  return out;
}

/** 测试侧独立实现的 RFC 8291 解密（接收方视角）。 */
async function decryptAes128gcm(body, uaPrivateKey, uaPublicRaw, authRaw) {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset).getUint32(16, false);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  assert.equal(rs, 4096);
  assert.equal(idlen, 65);
  const asKey = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, uaPrivateKey, 256));
  const prkKey = await hmac(authRaw, ecdh);
  const ikm = await hmac(prkKey, cat(enc.encode("WebPush: info\0"), uaPublicRaw, asPublic, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, enc.encode("Content-Encoding: aes128gcm\0\x01"))).slice(0, 16);
  const nonce = (await hmac(prk, enc.encode("Content-Encoding: nonce\0\x01"))).slice(0, 12);
  const key = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  assert.equal(padded[end], 2, "最后一条记录分隔符应为 0x02");
  return padded.slice(0, end);
}

async function importUaPrivate(publicRaw, privateB64) {
  return crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x: b64urlEncode(publicRaw.slice(1, 33)), y: b64urlEncode(publicRaw.slice(33)), d: privateB64 },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"]
  );
}

function makeEnv(vapid, overrides = {}) {
  return {
    STATUS_KV: new MemoryKV(),
    SYNC_TOKEN,
    VIEW_TOKEN,
    ALLOWED_ORIGIN: `${ALLOWED_ORIGIN},http://127.0.0.1:4317`,
    ...(vapid ? { VAPID_PUBLIC_KEY: vapid.publicKey, VAPID_PRIVATE_KEY: vapid.privateKey, VAPID_SUBJECT: "mailto:test@example.invalid" } : {}),
    ...overrides,
  };
}

function makeCtx() {
  const pending = [];
  return { pending, waitUntil: (p) => pending.push(p), drain: () => Promise.all(pending.splice(0)) };
}

function req(method, path, { token, body, origin, headers } = {}) {
  const h = new Headers(headers || {});
  if (token !== undefined) h.set("Authorization", `Bearer ${token}`);
  if (origin) h.set("Origin", origin);
  let payload = body;
  if (payload !== undefined && typeof payload !== "string") {
    payload = JSON.stringify(payload);
    h.set("Content-Type", "application/json");
  }
  return new Request(`https://worker.example.test${path}`, { method, headers: h, body: payload });
}

/** 用假 fetch 替换全局 fetch，记录请求，绝不发真实网络请求。 */
async function withMockFetch(responder, fn) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), init, body: new Uint8Array(init.body || []) };
    calls.push(call);
    return new Response(null, { status: responder(call) });
  };
  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function statusPayload(items) {
  const out = {};
  for (const [id, status, task] of items) {
    out[id] = { id, name: `${id}名`, status, task: task ?? `${id}的任务`, updated_at: "2026-11-27T10:00:00+08:00" };
  }
  return { updated_at: "2026-11-27T10:00:00+08:00", hash: JSON.stringify(items), items: out };
}

async function putStatus(env, ctx, items) {
  const res = await worker.fetch(req("PUT", "/status", { token: SYNC_TOKEN, body: statusPayload(items) }), env, ctx);
  assert.equal(res.status, 200);
  await ctx.drain();
  return res.json();
}

const FCM = "https://fcm.googleapis.com/fcm/send/";

/* ---------------- 加密与签名 ---------------- */

test("RFC 8291 第 5 节测试向量：aes128gcm 输出逐字节一致", async () => {
  const body = await encryptPayload(
    "When I grow up, I want to be a watermelon",
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    "BTBZMqHH6r4Tts7J_aSIgg",
    {
      salt: b64urlDecode("DGv6ra1nlYgDCS1FRnbzlw"),
      senderKeys: {
        publicRaw: b64urlDecode("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"),
        privateRaw: b64urlDecode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
      },
    }
  );
  assert.equal(
    b64urlEncode(body),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
  );
  // 并用测试侧接收方私钥解回
  const uaPub = b64urlDecode("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4");
  const uaPriv = await importUaPrivate(uaPub, "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94");
  const plain = await decryptAes128gcm(body, uaPriv, uaPub, b64urlDecode("BTBZMqHH6r4Tts7J_aSIgg"));
  assert.equal(dec.decode(plain), "When I grow up, I want to be a watermelon");
});

test("随机密钥 aes128gcm 载荷可被测试侧私钥解密还原（含中文）", async () => {
  const ua = await genUserAgent(`${FCM}abc`);
  const message = JSON.stringify({ title: "GitHub发布官：卡住 ⛔", body: "推送被拒" });
  const body = await encryptPayload(message, ua.subscription.keys.p256dh, ua.subscription.keys.auth);
  const plain = await decryptAes128gcm(body, ua.privateKey, ua.publicRaw, ua.authRaw);
  assert.equal(dec.decode(plain), message);
});

test("VAPID JWT（ES256）可用公钥验签，aud/sub/exp 合规", async () => {
  const keys = await genVapid();
  const vapid = await loadVapid(makeEnv(keys));
  assert.ok(vapid);
  const now = Math.floor(Date.now() / 1000);
  const header = await vapidAuthorization(`${FCM}xyz`, vapid, now);
  const m = /^vapid t=([^,]+), k=(\S+)$/.exec(header);
  assert.ok(m, header);
  assert.equal(m[2], keys.publicKey);
  const [h, c, s] = m[1].split(".");
  assert.deepEqual(JSON.parse(dec.decode(b64urlDecode(h))), { typ: "JWT", alg: "ES256" });
  const claims = JSON.parse(dec.decode(b64urlDecode(c)));
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.equal(claims.sub, "mailto:test@example.invalid");
  assert.ok(claims.exp > now && claims.exp <= now + 24 * 3600);
  const sig = b64urlDecode(s);
  assert.equal(sig.length, 64);
  const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.verifyKey, sig, enc.encode(`${h}.${c}`));
  assert.equal(ok, true);
  // 篡改后验签失败
  const bad = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.verifyKey, sig, enc.encode(`${h}.${c}x`));
  assert.equal(bad, false);
});

test("VAPID 配置缺失或格式错误时 loadVapid 返回 null", async () => {
  const keys = await genVapid();
  assert.equal(await loadVapid(makeEnv(null)), null);
  assert.equal(await loadVapid(makeEnv(keys, { VAPID_SUBJECT: "" })), null);
  assert.equal(await loadVapid(makeEnv(keys, { VAPID_PRIVATE_KEY: "not*base64" })), null);
});

/* ---------------- 接口：公钥、订阅、取消 ---------------- */

test("GET /push/public-key：未配置 503，配置后返回公钥且不含私钥", async () => {
  const keys = await genVapid();
  const none = await worker.fetch(req("GET", "/push/public-key"), makeEnv(null));
  assert.equal(none.status, 503);
  const res = await worker.fetch(req("GET", "/push/public-key", { origin: ALLOWED_ORIGIN }), makeEnv(keys));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), ALLOWED_ORIGIN);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { publicKey: keys.publicKey });
  assert.equal(text.includes(keys.privateKey), false);
});

test("订阅鉴权：无口令/错口令/SYNC 口令 401，VIEW 口令 201；未配置 VIEW_TOKEN 500", async () => {
  const env = makeEnv(null);
  const ua = await genUserAgent(`${FCM}auth-1`);
  assert.equal((await worker.fetch(req("POST", "/push/subscribe", { body: ua.subscription }), env)).status, 401);
  assert.equal((await worker.fetch(req("POST", "/push/subscribe", { token: "wrong", body: ua.subscription }), env)).status, 401);
  assert.equal((await worker.fetch(req("POST", "/push/subscribe", { token: SYNC_TOKEN, body: ua.subscription }), env)).status, 401);
  assert.equal(await env.STATUS_KV.get(SUBSCRIPTIONS_KEY), null);
  const ok = await worker.fetch(req("POST", "/push/subscribe", { token: VIEW_TOKEN, body: ua.subscription }), env);
  assert.equal(ok.status, 201);
  assert.equal((await ok.json()).created, true);
  const misconf = makeEnv(null, { VIEW_TOKEN: "" });
  assert.equal((await worker.fetch(req("POST", "/push/subscribe", { token: VIEW_TOKEN, body: ua.subscription }), misconf)).status, 500);
  // 取消订阅同样需要 VIEW 口令
  assert.equal((await worker.fetch(req("POST", "/push/unsubscribe", { body: { endpoint: ua.subscription.endpoint } }), env)).status, 401);
  assert.equal((await worker.fetch(req("POST", "/push/unsubscribe", { token: SYNC_TOKEN, body: { endpoint: ua.subscription.endpoint } }), env)).status, 401);
});

test("订阅 CORS：白名单回显、预检含 POST，非白名单 Origin 403 且不写 KV", async () => {
  const env = makeEnv(null);
  const ua = await genUserAgent(`${FCM}cors-1`);
  const pre = await worker.fetch(req("OPTIONS", "/push/subscribe", { origin: ALLOWED_ORIGIN }), env);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("Access-Control-Allow-Origin"), ALLOWED_ORIGIN);
  assert.ok(pre.headers.get("Access-Control-Allow-Methods").includes("POST"));
  const preBad = await worker.fetch(req("OPTIONS", "/push/subscribe", { origin: "https://evil.example" }), env);
  assert.equal(preBad.headers.get("Access-Control-Allow-Origin"), null);

  const evil = await worker.fetch(req("POST", "/push/subscribe", { token: VIEW_TOKEN, origin: "https://evil.example", body: ua.subscription }), env);
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal(await env.STATUS_KV.get(SUBSCRIPTIONS_KEY), null);
  const evilUnsub = await worker.fetch(req("POST", "/push/unsubscribe", { token: VIEW_TOKEN, origin: "https://evil.example", body: { endpoint: ua.subscription.endpoint } }), env);
  assert.equal(evilUnsub.status, 403);

  const ok = await worker.fetch(req("POST", "/push/subscribe", { token: VIEW_TOKEN, origin: ALLOWED_ORIGIN, body: ua.subscription }), env);
  assert.equal(ok.status, 201);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), ALLOWED_ORIGIN);
  assert.equal(ok.headers.get("Access-Control-Allow-Origin") === "*", false);
});

test("订阅校验：非 https、非推送服务主机、坏密钥、非法 JSON、超大体积均拒绝", async () => {
  const env = makeEnv(null);
  const ua = await genUserAgent(`${FCM}v-1`);
  const post = (body, extra) => worker.fetch(req("POST", "/push/subscribe", { token: VIEW_TOKEN, body, ...extra }), env);
  const cases = [
    [{ ...ua.subscription, endpoint: "http://fcm.googleapis.com/fcm/send/x" }, "invalid_endpoint"],
    [{ ...ua.subscription, endpoint: "https://evil.example/push" }, "endpoint_host_not_allowed"],
    [{ ...ua.subscription, endpoint: "https://fcm.googleapis.com.evil.example/x" }, "endpoint_host_not_allowed"],
    [{ ...ua.subscription, endpoint: "https://user:pw@fcm.googleapis.com/x" }, "invalid_endpoint"],
    [{ ...ua.subscription, endpoint: "https://fcm.googleapis.com:8443/x" }, "invalid_endpoint"],
    [{ ...ua.subscription, endpoint: `${FCM}${"a".repeat(1100)}` }, "invalid_endpoint"],
    [{ ...ua.subscription, keys: { p256dh: "AAAA", auth: ua.subscription.keys.auth } }, "invalid_keys"],
    [{ ...ua.subscription, keys: { p256dh: ua.subscription.keys.p256dh, auth: "AAAA" } }, "invalid_keys"],
    [{ endpoint: ua.subscription.endpoint }, "invalid_keys"],
    [[1, 2], "invalid_subscription"],
  ];
  for (const [body, error] of cases) {
    const res = await post(body);
    assert.equal(res.status, 400, error);
    assert.equal((await res.json()).error, error);
  }
  assert.equal((await post("{oops")).status, 400);
  assert.equal((await post(JSON.stringify({ ...ua.subscription, pad: "x".repeat(5000) }))).status, 413);
  assert.equal(await env.STATUS_KV.get(SUBSCRIPTIONS_KEY), null);
  // 其它主流推送服务主机可通过
  for (const host of ["updates.push.services.mozilla.com", "web.push.apple.com", "wns2-par02p.notify.windows.com"]) {
    const other = await genUserAgent(`https://${host}/p/1`);
    assert.equal((await post(other.subscription)).status, 201, host);
  }
});

test("重复订阅更新不新增；超过数量上限 409；取消订阅删除且可重复调用", async () => {
  const env = makeEnv(null, { MAX_PUSH_SUBSCRIPTIONS: "3" });
  const post = (path, body) => worker.fetch(req("POST", path, { token: VIEW_TOKEN, body }), env);
  const uas = await Promise.all([1, 2, 3, 4].map((i) => genUserAgent(`${FCM}lim-${i}`)));
  for (const ua of uas.slice(0, 3)) assert.equal((await post("/push/subscribe", ua.subscription)).status, 201);
  const again = await post("/push/subscribe", uas[0].subscription);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).created, false);
  assert.equal(JSON.parse(await env.STATUS_KV.get(SUBSCRIPTIONS_KEY)).length, 3);
  const over = await post("/push/subscribe", uas[3].subscription);
  assert.equal(over.status, 409);

  const un = await post("/push/unsubscribe", { endpoint: uas[1].subscription.endpoint });
  assert.equal(un.status, 200);
  assert.equal((await un.json()).removed, true);
  const un2 = await post("/push/unsubscribe", { endpoint: uas[1].subscription.endpoint });
  assert.equal((await un2.json()).removed, false);
  assert.equal((await post("/push/unsubscribe", { endpoint: 5 })).status, 400);
  const left = JSON.parse(await env.STATUS_KV.get(SUBSCRIPTIONS_KEY)).map((s) => s.endpoint);
  assert.deepEqual(left, [uas[0].subscription.endpoint, uas[2].subscription.endpoint]);
  assert.equal((await post("/push/subscribe", uas[3].subscription)).status, 201);
});

test("错误方法 405", async () => {
  const env = makeEnv(null);
  assert.equal((await worker.fetch(req("GET", "/push/subscribe", { token: VIEW_TOKEN }), env)).status, 405);
  assert.equal((await worker.fetch(req("POST", "/push/public-key"), env)).status, 405);
  assert.equal((await worker.fetch(req("GET", "/push/unsubscribe", { token: VIEW_TOKEN }), env)).status, 405);
});

/* ---------------- PUT /status 触发推送 ---------------- */

async function subscribedEnv(n = 1) {
  const keys = await genVapid();
  const env = makeEnv(keys);
  const uas = [];
  for (let i = 0; i < n; i++) {
    const ua = await genUserAgent(`${FCM}sub-${i}`);
    uas.push(ua);
    assert.equal((await worker.fetch(req("POST", "/push/subscribe", { token: VIEW_TOKEN, body: ua.subscription }), env)).status, 201);
  }
  return { env, uas, keys };
}

test("blocked / waiting / billing 各推一次；同状态不重复；变回后再变会重推", async () => {
  const { env, uas, keys } = await subscribedEnv(1);
  const ctx = makeCtx();
  await withMockFetch(() => 201, async (calls) => {
    await putStatus(env, ctx, [["github", "idle"], ["openai", "running"]]);
    assert.equal(calls.length, 0, "空闲/进行中不推");

    const r1 = await putStatus(env, ctx, [["github", "blocked", "推送被拒"], ["openai", "running"]]);
    assert.equal(r1.alerts, 1);
    assert.equal(calls.length, 1);
    const sent = calls[0];
    assert.equal(sent.url, uas[0].subscription.endpoint);
    assert.equal(sent.init.method, "POST");
    assert.equal(sent.init.headers["Content-Encoding"], "aes128gcm");
    assert.ok(Number(sent.init.headers.TTL) > 0);
    assert.match(sent.init.headers.Authorization, new RegExp(`^vapid t=[^,]+, k=${keys.publicKey}$`));
    const msg = JSON.parse(dec.decode(await decryptAes128gcm(sent.body, uas[0].privateKey, uas[0].publicRaw, uas[0].authRaw)));
    assert.equal(msg.title, "github名：卡住 ⛔");
    assert.equal(msg.body, "推送被拒");
    assert.equal(msg.id, "github");
    assert.equal(msg.status, "blocked");

    await putStatus(env, ctx, [["github", "blocked", "推送被拒（任务描述更新）"], ["openai", "running"]]);
    assert.equal(calls.length, 1, "同一状态不重复推");

    await putStatus(env, ctx, [["github", "waiting", "等用户确认"], ["openai", "running"]]);
    assert.equal(calls.length, 2, "blocked→waiting 推一次");
    await putStatus(env, ctx, [["github", "waiting", "等用户确认"], ["openai", "billing", "额度用尽"]]);
    assert.equal(calls.length, 3, "billing 推一次");
    const m3 = JSON.parse(dec.decode(await decryptAes128gcm(calls[2].body, uas[0].privateKey, uas[0].publicRaw, uas[0].authRaw)));
    assert.equal(m3.title, "openai名：欠费/额度用尽 🪙");
    assert.equal(m3.body, "额度用尽");

    await putStatus(env, ctx, [["github", "waiting", "仍在等"], ["openai", "billing", "额度用尽"]]);
    assert.equal(calls.length, 3, "都未变化不推");

    await putStatus(env, ctx, [["github", "running"], ["openai", "billing", "额度用尽"]]);
    assert.equal(calls.length, 3, "变回 running 不推");
    assert.deepEqual(JSON.parse(await env.STATUS_KV.get(NOTIFIED_KEY)), { openai: "billing" });

    await putStatus(env, ctx, [["github", "waiting", "再次等待"], ["openai", "billing", "额度用尽"]]);
    assert.equal(calls.length, 4, "变回后再变 waiting 重推");
  });
});

test("推送异步：PUT 响应不等待推送完成，后台任务交给 ctx.waitUntil", async () => {
  const { env } = await subscribedEnv(1);
  const ctx = makeCtx();
  let release;
  const gate = new Promise((r) => (release = r));
  const original = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => {
    called++;
    await gate;
    return new Response(null, { status: 201 });
  };
  try {
    const res = await worker.fetch(req("PUT", "/status", { token: SYNC_TOKEN, body: statusPayload([["github", "blocked"]]) }), env, ctx);
    assert.equal(res.status, 200);
    assert.equal(ctx.pending.length, 1, "推送已登记到 waitUntil");
    release();
    await ctx.drain();
    assert.equal(called, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test("推送服务返回 410/404 时删除对应订阅，500 保留", async () => {
  const { env, uas } = await subscribedEnv(3);
  const ctx = makeCtx();
  const codes = { [uas[0].subscription.endpoint]: 410, [uas[1].subscription.endpoint]: 404, [uas[2].subscription.endpoint]: 500 };
  await withMockFetch((c) => codes[c.url], async (calls) => {
    await putStatus(env, ctx, [["github", "blocked"]]);
    assert.equal(calls.length, 3);
  });
  const left = JSON.parse(await env.STATUS_KV.get(SUBSCRIPTIONS_KEY)).map((s) => s.endpoint);
  assert.deepEqual(left, [uas[2].subscription.endpoint]);
});

test("首次启用时以上一次状态为基线，不对早已卡住的 Bot 补推", async () => {
  const { env } = await subscribedEnv(1);
  // 模拟升级前 KV 已有状态、但还没有通知指纹
  await env.STATUS_KV.put(STATUS_KEY, JSON.stringify(statusPayload([["github", "blocked", "旧任务"]])));
  assert.equal(await env.STATUS_KV.get(NOTIFIED_KEY), null);
  const ctx = makeCtx();
  await withMockFetch(() => 201, async (calls) => {
    await putStatus(env, ctx, [["github", "blocked", "新描述"], ["openai", "waiting"]]);
    assert.equal(calls.length, 1, "只推新变成 waiting 的 openai");
    const auth = calls[0].init.headers.Authorization;
    assert.ok(auth.startsWith("vapid "));
  });
});

test("未配置 VAPID 或无订阅时不发请求，但仍记录指纹", async () => {
  const env = makeEnv(null);
  const ctx = makeCtx();
  await withMockFetch(() => 201, async (calls) => {
    await putStatus(env, ctx, [["github", "blocked"]]);
    assert.equal(calls.length, 0);
  });
  assert.deepEqual(JSON.parse(await env.STATUS_KV.get(NOTIFIED_KEY)), { github: "blocked" });
});

test("日志不含私钥、endpoint 与载荷", async () => {
  const { env, uas, keys } = await subscribedEnv(1);
  const ctx = makeCtx();
  const logs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...a) => logs.push(a.join(" "));
  console.warn = (...a) => logs.push(a.join(" "));
  try {
    await withMockFetch(() => 410, async () => {
      await putStatus(env, ctx, [["github", "billing", "机密任务描述"]]);
    });
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  const all = logs.join("\n");
  assert.ok(all.includes("push: alerts=1"));
  for (const secret of [keys.privateKey, uas[0].subscription.endpoint, uas[0].subscription.keys.auth, "机密任务描述"]) {
    assert.equal(all.includes(secret), false);
  }
});

test("PUSH_ALLOWED_HOSTS 拒绝单段 TLD，完整主机名或具体后缀可通过", async () => {
  assert.equal(isSpecificHostSuffix("com"), false);
  assert.equal(isSpecificHostSuffix("org"), false);
  assert.equal(isSpecificHostSuffix(".com"), false);
  assert.equal(isSpecificHostSuffix("fcm.googleapis.com"), true);
  assert.equal(isSpecificHostSuffix("push.apple.com"), true);
  assert.deepEqual(parseHostSuffixes("com"), [...DEFAULT_PUSH_HOST_SUFFIXES]);
  assert.deepEqual(parseHostSuffixes("com, org, .net"), [...DEFAULT_PUSH_HOST_SUFFIXES]);
  assert.deepEqual(parseHostSuffixes("com, fcm.googleapis.com, org"), ["fcm.googleapis.com"]);

  const keys = await genVapid();
  const uaFcm = await genUserAgent(`${FCM}tld-1`);
  const uaCom = await genUserAgent("https://evil.com/push/1");
  const env = makeEnv(keys, { PUSH_ALLOWED_HOSTS: "com" });
  const post = (body) => worker.fetch(req("POST", "/push/subscribe", { token: VIEW_TOKEN, body }), env);
  // "com" 被忽略并回退默认名单：FCM 可通过，任意 .com 主机不行
  assert.equal((await post(uaFcm.subscription)).status, 201);
  const denied = await post(uaCom.subscription);
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).error, "endpoint_host_not_allowed");

  const tight = makeEnv(keys, { PUSH_ALLOWED_HOSTS: "com, updates.push.services.mozilla.com" });
  const uaMoz = await genUserAgent("https://updates.push.services.mozilla.com/w/1");
  const postTight = (body) => worker.fetch(req("POST", "/push/subscribe", { token: VIEW_TOKEN, body }), tight);
  assert.equal((await postTight(uaMoz.subscription)).status, 201);
  const fcmOnTight = await postTight(uaFcm.subscription);
  assert.equal(fcmOnTight.status, 400);
  assert.equal((await fcmOnTight.json()).error, "endpoint_host_not_allowed");
});

test("推送遇到 3xx 不跟随跳转，当作失败且不删订阅", async () => {
  const { env, uas } = await subscribedEnv(1);
  const ctx = makeCtx();
  await withMockFetch(() => 302, async (calls) => {
    await putStatus(env, ctx, [["github", "blocked"]]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.redirect, "manual");
    assert.equal(calls[0].init.method, "POST");
  });
  const left = JSON.parse(await env.STATUS_KV.get(SUBSCRIPTIONS_KEY)).map((s) => s.endpoint);
  assert.deepEqual(left, [uas[0].subscription.endpoint]);
});

test("大量订阅时一次 PUT 的推送 fetch 与 KV 次数合计不超过 40，超出丢弃", async () => {
  const keys = await genVapid();
  const env = makeEnv(keys);
  const n = 50;
  const list = [];
  for (let i = 0; i < n; i++) {
    const ua = await genUserAgent(`${FCM}bulk-${i}`);
    list.push({ id: `bulk-${i}`, ...ua.subscription, created_at: "2026-11-27T10:00:00+08:00" });
  }
  await env.STATUS_KV.put(SUBSCRIPTIONS_KEY, JSON.stringify(list));
  env.STATUS_KV.ops = 0;
  const ctx = makeCtx();
  await withMockFetch(() => 201, async (calls) => {
    const body = await putStatus(env, ctx, [
      ["github", "blocked", "大批量推送"],
      ["openai", "waiting", "第二个告警"],
    ]);
    assert.equal(body.alerts, 2);
    const total = env.STATUS_KV.ops + calls.length;
    assert.ok(total <= MAX_SUBREQUESTS_PER_PUT, `子请求 ${total} 应 ≤ ${MAX_SUBREQUESTS_PER_PUT}`);
    assert.equal(
      calls.every((c) => c.init.redirect === "manual"),
      true
    );
    const needed = n * 2;
    assert.ok(calls.length < needed, `应丢弃超出预算的发送（实际 ${calls.length}，需要 ${needed}）`);
    // 预算：PUT 本身 4 次 KV（读/写 status、读/写 notified）+ 读订阅 1 次 + 预留下次清理 2 次
    const expectedFetches = MAX_SUBREQUESTS_PER_PUT - 4 - 1 - SUBREQUEST_CLEANUP_RESERVE;
    assert.equal(calls.length, expectedFetches);
    assert.ok(expectedFetches > 0);
  });
});

test("本地密钥脚本生成的格式可被 Worker 直接使用（只在内存中，不落盘）", async () => {
  const { generateVapidKeys } = await import("../scripts/generate-vapid-keys.mjs");
  const keys = await generateVapidKeys();
  assert.equal(b64urlDecode(keys.publicKey).length, 65);
  assert.equal(b64urlDecode(keys.privateKey).length, 32);
  const vapid = await loadVapid({ VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey, VAPID_SUBJECT: "mailto:test@example.invalid" });
  assert.ok(vapid);
});
