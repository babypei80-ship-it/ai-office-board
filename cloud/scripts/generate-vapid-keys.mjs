#!/usr/bin/env node
/**
 * 生成一对 VAPID 密钥（P-256），只打印到终端，不写任何文件。
 * 由服务器管家在部署时执行，输出直接喂给 wrangler secret put，不要提交、不要贴到聊天。
 *
 *   node scripts/generate-vapid-keys.mjs           # 输出两行 VAPID_PUBLIC_KEY=... / VAPID_PRIVATE_KEY=...
 */
import { webcrypto } from "node:crypto";
import { pathToFileURL } from "node:url";

const subtle = (globalThis.crypto || webcrypto).subtle;

function b64url(bytes) {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 返回 { publicKey, privateKey }：65 字节未压缩公钥、32 字节私钥，均为 base64url（与 web-push 库格式相同）。 */
export async function generateVapidKeys() {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicRaw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  const jwk = await subtle.exportKey("jwk", pair.privateKey);
  return { publicKey: b64url(publicRaw), privateKey: jwk.d };
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const keys = await generateVapidKeys();
  process.stdout.write(`VAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}\n`);
}
