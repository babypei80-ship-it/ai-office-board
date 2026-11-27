/**
 * Web Push（VAPID）工具：只用 Workers 原生 WebCrypto，无第三方依赖。
 * - RFC 8291：aes128gcm 载荷加密（ECDH P-256 + HKDF-SHA-256 + AES-128-GCM）
 * - RFC 8292：VAPID JWT（ES256），Authorization: vapid t=<jwt>, k=<公钥>
 * 私钥只从 env.VAPID_PRIVATE_KEY（wrangler secret）读取，绝不写日志或错误信息。
 */

export const SUBSCRIPTIONS_KEY = "push_subscriptions";
export const NOTIFIED_KEY = "push_notified";
export const MAX_SUBSCRIPTIONS = 50;
export const MAX_SUBSCRIBE_BODY_BYTES = 4096;
export const MAX_ENDPOINT_LENGTH = 1024;
export const RECORD_SIZE = 4096;
export const DEFAULT_TTL_SECONDS = 24 * 60 * 60;
/** 一次 PUT /status 触发的子请求上限（推送 fetch + 本次产生的 KV 读写）。
 *  Workers 免费档上限是 50，这里留 10 个余量给运行时开销。 */
export const MAX_SUBREQUESTS_PER_PUT = 40;
/** 为 dispatch 结束时可能发生的「重读订阅 + 写回删除」预留的 KV 次数。 */
export const SUBREQUEST_CLEANUP_RESERVE = 2;
/** 需要提醒的状态（与 STATUS-SPEC.md 字段名一致）。 */
export const ALERT_STATUSES = Object.freeze({
  blocked: "卡住 ⛔",
  waiting: "等待确认 ⏳",
  billing: "欠费/额度用尽 🪙",
});
/** 主流浏览器推送服务的主机后缀；防止 Worker 被当作任意 URL 的请求代理。 */
export const DEFAULT_PUSH_HOST_SUFFIXES = Object.freeze([
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "notify.windows.com",
  "push.apple.com",
]);

const enc = new TextEncoder();

/* ---------------- base64url ---------------- */

export function b64urlEncode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(str)) {
    throw new Error("invalid_base64url");
  }
  let s = str.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, dataBytes));
}

/* ---------------- 密钥导入 ---------------- */

function isUncompressedP256(bytes) {
  return bytes instanceof Uint8Array && bytes.length === 65 && bytes[0] === 0x04;
}

/** 由 65 字节未压缩公钥 + 32 字节私钥构造 JWK 并导入。 */
async function importP256Private(publicRaw, privateRaw, algorithm, usages) {
  if (!isUncompressedP256(publicRaw) || !(privateRaw instanceof Uint8Array) || privateRaw.length !== 32) {
    throw new Error("invalid_key_material");
  }
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: b64urlEncode(publicRaw.slice(1, 33)),
    y: b64urlEncode(publicRaw.slice(33, 65)),
    d: b64urlEncode(privateRaw),
    ext: false,
  };
  return crypto.subtle.importKey("jwk", jwk, algorithm, false, usages);
}

/**
 * 读取 VAPID 配置。缺失或格式不对时返回 null（不抛出带密钥的错误）。
 * VAPID_PUBLIC_KEY：65 字节未压缩公钥 base64url；VAPID_PRIVATE_KEY：32 字节私钥 base64url。
 */
export async function loadVapid(env) {
  const pub = env && env.VAPID_PUBLIC_KEY;
  const priv = env && env.VAPID_PRIVATE_KEY;
  const subject = env && env.VAPID_SUBJECT;
  if (typeof pub !== "string" || !pub || typeof priv !== "string" || !priv) return null;
  if (typeof subject !== "string" || !/^(mailto:|https:\/\/)/.test(subject)) return null;
  try {
    const publicRaw = b64urlDecode(pub.trim());
    const privateRaw = b64urlDecode(priv.trim());
    const privateKey = await importP256Private(publicRaw, privateRaw, { name: "ECDSA", namedCurve: "P-256" }, ["sign"]);
    return { publicKey: b64urlEncode(publicRaw), privateKey, subject };
  } catch {
    return null;
  }
}

export function publicKeyFromEnv(env) {
  const pub = env && env.VAPID_PUBLIC_KEY;
  if (typeof pub !== "string" || !pub.trim()) return null;
  try {
    const raw = b64urlDecode(pub.trim());
    return isUncompressedP256(raw) ? b64urlEncode(raw) : null;
  } catch {
    return null;
  }
}

/* ---------------- RFC 8292：VAPID JWT ---------------- */

export async function createVapidJwt({ audience, subject, privateKey, expiresAt }) {
  const header = { typ: "JWT", alg: "ES256" };
  const claims = { aud: audience, exp: expiresAt, sub: subject };
  const signingInput = `${b64urlEncode(enc.encode(JSON.stringify(header)))}.${b64urlEncode(enc.encode(JSON.stringify(claims)))}`;
  // WebCrypto 的 ECDSA 签名本身就是 JWS 需要的 r||s（各 32 字节）格式
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, enc.encode(signingInput));
  return `${signingInput}.${b64urlEncode(new Uint8Array(sig))}`;
}

export async function vapidAuthorization(endpoint, vapid, nowSeconds = Math.floor(Date.now() / 1000)) {
  const audience = new URL(endpoint).origin;
  // RFC 8292 要求 exp 不超过 24 小时，这里取 12 小时
  const jwt = await createVapidJwt({
    audience,
    subject: vapid.subject,
    privateKey: vapid.privateKey,
    expiresAt: nowSeconds + 12 * 60 * 60,
  });
  return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

/* ---------------- RFC 8291：aes128gcm ---------------- */

/**
 * 加密推送载荷。options.salt / options.senderKeys 仅供 RFC 测试向量使用。
 * senderKeys: { publicRaw: Uint8Array(65), privateRaw: Uint8Array(32) }
 */
export async function encryptPayload(plaintext, p256dhB64, authB64, options = {}) {
  const uaPublic = b64urlDecode(p256dhB64);
  const authSecret = b64urlDecode(authB64);
  if (!isUncompressedP256(uaPublic) || authSecret.length !== 16) {
    throw new Error("invalid_subscription_keys");
  }
  const data = typeof plaintext === "string" ? enc.encode(plaintext) : plaintext;
  // 单记录：明文 + 1 字节分隔符 + 16 字节标签不能超过 rs；推送服务一般限 4096
  if (data.length + 1 + 16 + 86 > RECORD_SIZE) throw new Error("payload_too_large");

  let senderPrivate;
  let senderPublic;
  if (options.senderKeys) {
    senderPublic = options.senderKeys.publicRaw;
    senderPrivate = await importP256Private(senderPublic, options.senderKeys.privateRaw, { name: "ECDH", namedCurve: "P-256" }, ["deriveBits"]);
  } else {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    senderPrivate = pair.privateKey;
    senderPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  }
  const salt = options.salt || crypto.getRandomValues(new Uint8Array(16));

  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, senderPrivate, 256));

  // HKDF(auth_secret, ecdh_secret, "WebPush: info"||0x00||ua_public||as_public, 32)
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPublic, senderPublic);
  const ikm = await hmacSha256(prkKey, concat(keyInfo, new Uint8Array([1])));
  // HKDF(salt, IKM, ...) → CEK(16) 与 NONCE(12)
  const prk = await hmacSha256(salt, ikm);
  const cek = (await hmacSha256(prk, concat(enc.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmacSha256(prk, concat(enc.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);

  const padded = concat(data, new Uint8Array([2])); // 0x02 = 最后一条记录
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, padded));

  const header = new Uint8Array(16 + 4 + 1 + senderPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false);
  header[20] = senderPublic.length;
  header.set(senderPublic, 21);
  return concat(header, ciphertext);
}

/* ---------------- 订阅校验 ---------------- */

/** 主机后缀至少两段（如 fcm.googleapis.com），拒绝 "com"、"org" 这种单段 TLD。 */
export function isSpecificHostSuffix(value) {
  if (typeof value !== "string") return false;
  const s = value.trim().toLowerCase();
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(s);
}

export function parseHostSuffixes(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [...DEFAULT_PUSH_HOST_SUFFIXES];
  const parsed = raw
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/^\*?\./, ""))
    .filter(Boolean);
  const specific = parsed.filter(isSpecificHostSuffix);
  // 配了值但全是单段 TLD / 非法项时回退默认名单，避免误配成 "com" 放行整个公网，也避免把推送全部关掉。
  return specific.length > 0 ? specific : [...DEFAULT_PUSH_HOST_SUFFIXES];
}

function hostAllowed(hostname, suffixes) {
  const h = hostname.toLowerCase();
  return suffixes.some((s) => h === s || h.endsWith(`.${s}`));
}

/** 返回 { ok: true, sub } 或 { ok: false, error }。 */
export function validateSubscription(input, env) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "invalid_subscription" };
  const { endpoint, keys } = input;
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > MAX_ENDPOINT_LENGTH) {
    return { ok: false, error: "invalid_endpoint" };
  }
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, error: "invalid_endpoint" };
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    return { ok: false, error: "invalid_endpoint" };
  }
  if (!hostAllowed(url.hostname, parseHostSuffixes(env && env.PUSH_ALLOWED_HOSTS))) {
    return { ok: false, error: "endpoint_host_not_allowed" };
  }
  if (!keys || typeof keys !== "object" || typeof keys.p256dh !== "string" || typeof keys.auth !== "string") {
    return { ok: false, error: "invalid_keys" };
  }
  try {
    const p = b64urlDecode(keys.p256dh);
    const a = b64urlDecode(keys.auth);
    if (!isUncompressedP256(p) || a.length !== 16) return { ok: false, error: "invalid_keys" };
  } catch {
    return { ok: false, error: "invalid_keys" };
  }
  return { ok: true, sub: { endpoint: url.href, keys: { p256dh: keys.p256dh, auth: keys.auth } } };
}

/* ---------------- KV 存取 ---------------- */

async function readJsonKey(kv, key, fallback) {
  const raw = await kv.get(key);
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export async function readSubscriptions(kv) {
  const list = await readJsonKey(kv, SUBSCRIPTIONS_KEY, []);
  return Array.isArray(list) ? list.filter((s) => s && typeof s.endpoint === "string" && s.keys) : [];
}

export async function writeSubscriptions(kv, list) {
  await kv.put(SUBSCRIPTIONS_KEY, JSON.stringify(list));
}

export async function readNotified(kv) {
  const raw = await kv.get(NOTIFIED_KEY);
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

/* ---------------- 状态比对 ---------------- */

export function itemsOf(payload) {
  if (!payload || typeof payload !== "object") return {};
  const items = payload.items;
  return items && typeof items === "object" && !Array.isArray(items) ? items : {};
}

function alertStatusOf(item) {
  if (!item || typeof item !== "object") return null;
  const s = typeof item.status === "string" ? item.status.trim().toLowerCase() : "";
  return Object.prototype.hasOwnProperty.call(ALERT_STATUSES, s) ? s : null;
}

/**
 * 根据“已通知指纹”决定要推哪些 Bot。
 * notified：{ botId: "blocked" | "waiting" | "billing" }；变回非提醒状态即删除，下次再变会重推。
 * 若 notified 为 null（首次启用），用上一次状态做基线，避免对早已卡住的 Bot 补推。
 */
export function diffAlerts(notified, prevPayload, nextPayload) {
  const base = notified === null ? baselineFrom(prevPayload) : { ...notified };
  const next = {};
  const toNotify = [];
  const items = itemsOf(nextPayload);
  for (const [id, item] of Object.entries(items)) {
    const alert = alertStatusOf(item);
    if (!alert) continue;
    next[id] = alert;
    if (base[id] !== alert) {
      toNotify.push({
        id,
        status: alert,
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
        task: typeof item.task === "string" ? item.task.trim() : "",
      });
    }
  }
  const changed = notified === null || JSON.stringify(sortObj(next)) !== JSON.stringify(sortObj(notified));
  return { toNotify, nextNotified: next, changed };
}

function baselineFrom(prevPayload) {
  const out = {};
  for (const [id, item] of Object.entries(itemsOf(prevPayload))) {
    const alert = alertStatusOf(item);
    if (alert) out[id] = alert;
  }
  return out;
}

function sortObj(obj) {
  return Object.fromEntries(Object.entries(obj || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function buildNotification(alert) {
  const task = alert.task.length > 140 ? `${alert.task.slice(0, 139)}…` : alert.task;
  return {
    title: `${alert.name}：${ALERT_STATUSES[alert.status]}`,
    body: task || "（无任务说明）",
    tag: `ai-office-${alert.id}`,
    id: alert.id,
    status: alert.status,
    url: "./",
  };
}

/* ---------------- 发送 ---------------- */

function isRedirectResponse(res) {
  if (!res) return true;
  if (res.type === "opaqueredirect") return true;
  const status = Number(res.status);
  return status === 0 || (status >= 300 && status < 400);
}

export async function sendOne(sub, payloadBytes, vapid, fetchImpl = fetch) {
  const body = await encryptPayload(payloadBytes, sub.keys.p256dh, sub.keys.auth);
  // redirect: "manual"：不跟随 3xx，避免被推到非白名单地址；跳转当作失败，不按 404/410 删订阅。
  const res = await fetchImpl(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidAuthorization(sub.endpoint, vapid),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: String(DEFAULT_TTL_SECONDS),
      Urgency: "high",
    },
    body,
    redirect: "manual",
  });
  if (isRedirectResponse(res)) return 0;
  return res.status;
}

/**
 * 给所有订阅者发送若干条通知；404/410 的订阅从 KV 删除。
 * 只记录数量与 HTTP 状态码，不记录 endpoint、密钥或载荷。
 *
 * 子请求预算（opts.alreadyUsed 计入本次 PUT 已经发生的 KV 次数）：
 * 推送 fetch + 本次 PUT 产生的 KV 读写合计不超过 MAX_SUBREQUESTS_PER_PUT（40）。
 * 发送前预留 SUBREQUEST_CLEANUP_RESERVE 次给可能的订阅清理。
 * 策略：按「先告警、后订阅」的顺序尽量发；超出预算的 (告警, 订阅) 对本轮丢弃，记入 deferred，
 * 不另写待发队列。因为 push_notified 已在派发前落盘，同一状态下次 PUT 不会重推这些漏掉的订阅；
 * 只有该 Bot 离开提醒状态再进入，或其它告警变化时才会再推。免费档 50 子请求限制下，这是有意取舍。
 */
export async function dispatchAlerts(env, alerts, fetchImpl, opts = {}) {
  const result = { sent: 0, failed: 0, removed: 0, skipped: false, deferred: 0 };
  if (!alerts.length) return result;
  const vapid = await loadVapid(env);
  const limit = MAX_SUBREQUESTS_PER_PUT;
  let used = Number(opts.alreadyUsed) > 0 ? Number(opts.alreadyUsed) : 0;
  if (used + 1 > limit) {
    result.skipped = true;
    result.deferred = alerts.length;
    console.log(`push: alerts=${alerts.length} sent=0 failed=0 removed=0 deferred=${result.deferred} skipped=budget`);
    return result;
  }
  used += 1;
  const subs = await readSubscriptions(env.STATUS_KV);
  if (!vapid || subs.length === 0) {
    result.skipped = true;
    return result;
  }
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  const gone = new Set();
  const reserve = SUBREQUEST_CLEANUP_RESERVE;
  for (const alert of alerts) {
    const bytes = enc.encode(JSON.stringify(buildNotification(alert)));
    const targets = subs.filter((s) => !gone.has(s.endpoint));
    const batch = [];
    for (const s of targets) {
      if (used + 1 + reserve > limit) {
        result.deferred += 1;
        continue;
      }
      used += 1;
      batch.push(s);
    }
    if (batch.length === 0) continue;
    const outcomes = await Promise.allSettled(batch.map(async (s) => [s, await sendOne(s, bytes, vapid, doFetch)]));
    for (const o of outcomes) {
      if (o.status !== "fulfilled") {
        result.failed += 1;
        continue;
      }
      const [s, status] = o.value;
      if (status === 404 || status === 410) gone.add(s.endpoint);
      else if (status >= 200 && status < 300) result.sent += 1;
      else result.failed += 1;
    }
  }
  if (gone.size) {
    if (used + 2 <= limit) {
      used += 2;
      const latest = await readSubscriptions(env.STATUS_KV);
      const kept = latest.filter((s) => !gone.has(s.endpoint));
      result.removed = latest.length - kept.length;
      await writeSubscriptions(env.STATUS_KV, kept);
    } else {
      // 预算不够写回时保留订阅，下次 404/410 再删，避免超限。
      console.log("push: stale subscriptions kept; kv budget exhausted");
    }
  }
  console.log(
    `push: alerts=${alerts.length} sent=${result.sent} failed=${result.failed} removed=${result.removed} deferred=${result.deferred}`
  );
  return result;
}

export async function subscriptionId(endpoint) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(endpoint)));
  return b64urlEncode(d.slice(0, 12));
}
