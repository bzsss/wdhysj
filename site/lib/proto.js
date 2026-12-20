// 完整挂机协议客户端 —— v5 登录 + gw 网关 + gs WebSocket + heartbeat
// 全部算法来自真机抓包逆向（mo.cd5d4.js）
const crypto = require("crypto");
const https = require("https");

// ─── 常量（抓包实测）────────────────────────────────────────────
const KEY = "smallaitt";          // CRYPTO 默认 key
const K = 119;                    // KEY 全部字符 charCode 的 XOR 和
const IV = "rI9SFNo4PYP8^6MQ";    // v5 AES IV
const UA = "Dalvik/2.1.0 (Linux; U; Android 7.1.2; SM-G988N Build/N2G48H)";
const APP_ID = "95cdabc1e87532edb21c99f4ed845653";
const CHN_ID = 459;
const GAME_ID = 160;
const PKG = "cn.lbwdhysj.gw";
const GW_HOST = "hygnhf2.babigame.cn";
const API_HOST = "api.babigame.cn";
const MOAC_HOST = "moac.babigame.cn";
const RP_HOST = "apirp.babigame.cn";

// ─── v5 加密层 ─────────────────────────────────────────────────
const md5hex = (s) => crypto.createHash("md5").update(s, "utf8").digest("hex");
function v5Key(deviceId, nonce, ts) {
  return crypto.createHash("sha256").update(Buffer.from(md5hex(deviceId + nonce + ts), "hex")).digest();
}
function v5Encrypt(json, key) {
  const c = crypto.createCipheriv("aes-256-cbc", key, IV);
  return Buffer.concat([c.update(Buffer.from(json, "utf8")), c.final(), c.getAuthTag ? Buffer.alloc(0) : Buffer.alloc(0)]).toString("base64");
}
function v5EncryptNoPad(json, key) {
  const c = crypto.createCipheriv("aes-256-cbc", key, IV);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(Buffer.from(json, "utf8")), c.final()]).toString("base64");
}
function v5Decrypt(b64, key) {
  const d = crypto.createDecipheriv("aes-256-cbc", key, IV);
  d.setAutoPadding(false);
  const raw = Buffer.concat([d.update(Buffer.from(b64, "base64")), d.final()]);
  // 明文是 JSON，尾部可能有 AES 垃圾；截到最后一个 '}'
  const s = raw.toString("utf8");
  const end = s.lastIndexOf("}");
  return end >= 0 ? s.slice(0, end + 1) : s;
}

// ─── mo 协议层（gw/gs 通用）────────────────────────────────────
function enCharCode(str) {
  const out = [];
  for (const ch of str) out.push(ch.charCodeAt(0) ^ K);
  return JSON.stringify(out);
}
function deCharCode(aJson) {
  return JSON.parse(aJson).map((n) => String.fromCharCode(n ^ K)).join("");
}
function moSign(aStr) {
  return md5hex(aStr + KEY);
}
// 构造 $#|#$ / gw body
function moPacket(iface, arg, token) {
  const plain = JSON.stringify([iface, arg || {}, token === undefined ? null : token]);
  const a = enCharCode(plain);
  return { sign: moSign(a), a, l: "zh" };
}

// ─── HTTP 工具 ─────────────────────────────────────────────────
function post(host, path, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = typeof body === "string" ? body : JSON.stringify(body);
    const req = https.request(
      {
        host, path, method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": UA,
          "Accept-Encoding": "identity",
          "Content-Length": Buffer.byteLength(data),
          ...extraHeaders,
        },
      },
      (res) => {
        let chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      }
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

function genNonce(ms) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 10; i++) s += chars[Math.floor(Math.random() * 36)];
  return `v5-${ms}-${s}`;
}
function uuid32() {
  return crypto.randomBytes(16).toString("hex");
}
function uuid22() {
  // 抓包样本: hd0VfmIroEyDvNAiNEoqyLDAlpHpmQU (32 字符)
  const c = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 32; i++) s += c[Math.floor(Math.random() * 62)];
  return s;
}
function session0() {
  const c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += c[Math.floor(Math.random() * 36)];
  return s;
}
function session1() {
  return "s1" + uuid22().slice(0, 17) + Date.now();
}

// ws 文本帧：$#|#$ + {"e":"request","d":{"r":"gs","p":{sign,a,l},"k":...}}
function wsPacket(iface, arg, token, k) {
  const pkt = moPacket(iface, arg, token);
  const kk = k || ("ws|" + Date.now() + "|" + (10 + Math.floor(Math.random() * 90)));
  return "$#|#$" + JSON.stringify({ e: "request", d: { r: "gs", p: pkt, k: kk } });
}

module.exports = {
  KEY, K, IV, UA, APP_ID, CHN_ID, GAME_ID, PKG, GW_HOST, API_HOST, MOAC_HOST, RP_HOST,
  md5hex, v5Key, v5Encrypt, v5EncryptNoPad, v5Decrypt,
  enCharCode, deCharCode, moSign, moPacket,
  post, genNonce, uuid32, uuid22, session0, session1, wsPacket, crypto, https,
};
