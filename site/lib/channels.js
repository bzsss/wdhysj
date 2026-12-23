"use strict";
/**
 * channels.js — 渠道定义 + 支付宝渠道凭据解析（纯函数：无 IO、无网络、无 DB）
 *
 * 两个可挂机渠道：
 *  - official：官服（Android 官包 cn.lbwdhysj.gw，CHN_ID 459 / GAME_ID 160），账号密码登录；
 *  - alipay  ：支付宝渠道服（H5/PC 网页版 cn.hysj.zfb.minigame，MDCL 538 / MDGID 163），
 *              没有账号密码，凭据是 5 个网页登录态字段：
 *                CTOKEN / PC_USER_ID / PC_TOKEN / BABI_TOKEN / OPEN_ID
 *
 * 支付宝凭据来源（按 xjskp-sync-multi-next 的 work/system/credentials.mjs 别名表）：
 *  1) 浏览器 DevTools → Network → Save all as HAR 导出的 .har 文件（本模块 parseHar）；
 *  2) 复制为 cURL / 请求头 / Cookie 文本 / KEY=VALUE 片段（parseCredentialText）。
 *
 * 两个入口的字段来源：
 *  - webgwmobiler.alipay.com queryPcGameAuthInfo 请求：query 带 ctoken，
 *    header 带 x-game-token-pcweb（PC_TOKEN）与 x-game-uid-pcweb（PC_USER_ID）；
 *  - 游戏中心/网关请求：x-babigame-token（BABI_TOKEN）、open_id/_openid（OPEN_ID）等。
 */

/* ------------------------------------------------------------ 渠道定义 */

const CHANNELS = Object.freeze({
  official: Object.freeze({
    key: "official",
    label: "官服（Android 官包）",
    chnId: 459,
    gameId: 160,
    pkg: "cn.lbwdhysj.gw",
    appId: "95cdabc1e87532edb21c99f4ed845653",
    apiHost: "api.babigame.cn",
    gwHost: "hygnhf2.babigame.cn",
    packageId: 495,
    version: "480.0.27",
    zoneCode: "ys",
  }),
  alipay: Object.freeze({
    key: "alipay",
    label: "支付宝渠道服",
    chnId: 538, // xjskp 里的 MDCL
    gameId: 163, // xjskp 里的 MDGID
    pkg: "cn.hysj.zfb.minigame",
    appId: "2021004163668677",
    apiHost: "apizfbfast.babigame.cn",
    gwHost: "hygnhmzfb.babigame.cn",
    packageId: 520,
    version: "351.0.2",
    zoneCode: "my",
  }),
});

const CHANNEL_KEYS = Object.freeze(Object.keys(CHANNELS));

/** 历史值与别名都映射到两个渠道之一；未知值按官服（兼容旧数据 weichatapp） */
function normalizeChannel(value) {
  const s = String(value == null ? "" : value).trim().toLowerCase();
  if (s === "alipay" || s === "zfb" || s === "zhifubao" || s === "aliapp") return "alipay";
  return "official";
}

function channelDef(channel) {
  return CHANNELS[normalizeChannel(channel)];
}

function channelLabel(channel) {
  return channelDef(channel).label;
}

/* --------------------------------------------------------- 支付宝凭据模型 */

const ALIPAY_CRED_FIELDS = Object.freeze([
  "CTOKEN", "PC_USER_ID", "PC_TOKEN", "BABI_TOKEN", "OPEN_ID",
]);

/** 字段别名（对齐 xjskp credentials.mjs，补 x-game-uid-pcweb → PC_USER_ID） */
const ALIPAY_CRED_ALIASES = Object.freeze({
  CTOKEN: ["ctoken", "bigfish_ctoken"],
  PC_USER_ID: ["pc_user_id", "pcuserid", "pcuserId", "userId", "userid", "uid",
    "x-game-uid-pcweb", "x_game_uid_pcweb"],
  PC_TOKEN: ["pc_token", "pctoken", "x-game-token-pcweb", "x_game_token_pcweb"],
  BABI_TOKEN: ["babi_token", "babitoken", "x-babigame-token", "x_babigame_token", "token"],
  OPEN_ID: ["open_id", "openid", "_openid"],
});

const normalizeKey = (key) => String(key == null ? "" : key).trim().replace(/-/g, "_").toLowerCase();

const ALIAS_TO_FIELD = (() => {
  const m = new Map();
  for (const field of ALIPAY_CRED_FIELDS) {
    m.set(normalizeKey(field), field);
    for (const alias of ALIPAY_CRED_ALIASES[field] || []) m.set(normalizeKey(alias), field);
  }
  return m;
})();

function normalizeAlipayCredentials(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const out = {};
  for (const field of ALIPAY_CRED_FIELDS) {
    const v = src[field] ?? src[field.toLowerCase()];
    if (v != null && String(v).trim()) out[field] = String(v).trim();
  }
  // 也接受别名键的对象（如 { ctoken, open_id } / { x-game-token-pcweb }）
  for (const [k, v] of Object.entries(src)) {
    if (v == null || typeof v === "object") continue;
    const field = ALIAS_TO_FIELD.get(normalizeKey(k));
    if (field && !out[field] && String(v).trim()) out[field] = String(v).trim();
  }
  return out;
}

function missingAlipayFields(credentials = {}) {
  const normalized = normalizeAlipayCredentials(credentials);
  return ALIPAY_CRED_FIELDS.filter((f) => !normalized[f]);
}

/** 展示/日志用掩码：只留首 4 位与长度 */
function maskSecret(value) {
  const s = String(value == null ? "" : value);
  if (!s) return "";
  const head = s.slice(0, Math.min(4, s.length));
  return `${head}…(${s.length})`;
}

function maskCredentials(credentials = {}) {
  const out = {};
  for (const [k, v] of Object.entries(normalizeAlipayCredentials(credentials))) out[k] = maskSecret(v);
  return out;
}

/* ------------------------------------------------- 凭据文本解析（非 HAR） */

function assignAlias(result, rawName, rawValue) {
  const value = String(rawValue == null ? "" : rawValue).trim().replace(/^["']|["']$/g, "");
  if (!value) return false;
  const normalizedName = normalizeKey(rawName);
  let field = ALIAS_TO_FIELD.get(normalizedName);
  if (!field && normalizedName.startsWith("bigfish_ctoken")) field = "CTOKEN";
  if (!field) return false;
  if (!result[field]) result[field] = value;
  return true;
}

function decodeCookieValue(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function collectCookiePairs(cookieText, result) {
  let hit = false;
  for (const pair of String(cookieText == null ? "" : cookieText).split(";")) {
    const idx = pair.indexOf("=");
    if (idx < 1) continue;
    const name = pair.slice(0, idx).trim();
    const value = decodeCookieValue(pair.slice(idx + 1).trim());
    if (assignAlias(result, name, value)) hit = true;
  }
  return hit;
}

function collectExplicitAssignments(text, result) {
  let hit = false;
  const names = [...ALIPAY_CRED_FIELDS, ...Object.values(ALIPAY_CRED_ALIASES).flat()];
  for (const name of names) {
    const escaped = String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(
      String.raw`(?:^|[\s;&"'` + "`" + String.raw`])${escaped}\s*[:=]\s*(?:"([^"]+)"|'([^']+)'|([^\s;&"'` + "`" + String.raw`]+))`,
      "gim"
    );
    let match;
    while ((match = pattern.exec(text))) {
      if (assignAlias(result, name, match[1] ?? match[2] ?? match[3])) hit = true;
    }
  }
  return hit;
}

function collectHeaderLines(text, result) {
  let hit = false;
  const headerPattern = /(?:-H\s+)?["']?([A-Za-z0-9_-]+)\s*:\s*([^"'\r\n]+)/g;
  let match;
  while ((match = headerPattern.exec(text))) {
    const name = match[1];
    const value = match[2].trim().replace(/[\\^]+$/, "").trim();
    if (normalizeKey(name) === "cookie") {
      if (collectCookiePairs(value, result)) hit = true;
    } else if (assignAlias(result, name, value)) hit = true;
  }
  return hit;
}

function visitJson(value, result, key = "") {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === "object" && "name" in item && "value" in item) {
        assignAlias(result, item.name, item.value);
      }
      visitJson(item, result, key);
    }
    return;
  }
  if (!value || typeof value !== "object") {
    if (key) assignAlias(result, key, value);
    return;
  }
  for (const [childKey, childValue] of Object.entries(value)) {
    if (childKey === "cookies" || childKey === "headers") visitJson(childValue, result, childKey);
    else if (childValue && typeof childValue === "object") visitJson(childValue, result, childKey);
    else assignAlias(result, childKey, childValue);
  }
}

/**
 * 解析粘贴文本（KEY=VALUE / Cookie 行 / 请求头 / JSON / cURL）为支付宝凭据。
 * 识别不了的字段不报错，调用方用 missingAlipayFields 检查缺项。
 */
function parseCredentialText(text) {
  const raw = String(text == null ? "" : text);
  const result = {};
  if (!raw.trim()) return result;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { visitJson(JSON.parse(trimmed), result); } catch { /* 不是 JSON，继续按文本解析 */ }
  }
  collectExplicitAssignments(raw, result);
  collectHeaderLines(raw, result);
  collectCookiePairs(raw, result);
  return normalizeAlipayCredentials(result);
}

/* --------------------------------------------------------------- HAR 解析 */

const HAR_CHANNEL_MARKERS = Object.freeze({
  alipay: [
    "wanyiwan.top",
    "webgwmobiler.alipay.com",
    "alipay.com",
    "hnycgames.cn",
    "apizfbfast.babigame.cn",
    "hygnhmzfb.babigame.cn",
  ],
  official: [
    "moac.babigame.cn",
    "api.babigame.cn",
    "hygnhf2.babigame.cn",
  ],
});

function hostMatches(host, marker) {
  const h = String(host || "").toLowerCase();
  const m = String(marker || "").toLowerCase();
  return h === m || h.endsWith("." + m);
}

function detectHarChannel(hosts) {
  const votes = { alipay: 0, official: 0 };
  for (const host of hosts) {
    for (const ch of ["alipay", "official"]) {
      if (HAR_CHANNEL_MARKERS[ch].some((m) => hostMatches(host, m))) votes[ch] += 1;
    }
  }
  if (votes.alipay > 0 && votes.alipay >= votes.official) return "alipay";
  if (votes.official > 0) return "official";
  return "alipay"; // HAR 上传入口就是给支付宝渠道用的，识别不到时按支付宝处理
}

/**
 * 解析浏览器导出的 HAR（字符串或已 parse 的对象）：
 *  - 扫 request.url 的 query（ctoken 等）；
 *  - 扫 request.headers（x-game-token-pcweb / x-game-uid-pcweb / x-babigame-token / …）；
 *  - 扫 request.cookies（bigfish_ctoken* / _openid / userId …）；
 *  - 扫 request.postData.text（JSON 或 urlencoded）；
 *  - 顺带根据请求 Host 投票识别渠道（alipay / official）。
 *
 * 返回 { ok, channel, entries, credentials, missing, complete, matchedEntries }；
 * 输入不是合法 HAR 时返回 { ok:false, error }。
 */
function parseHar(input) {
  let har = input;
  if (typeof input === "string") {
    try { har = JSON.parse(input); } catch (e) {
      return { ok: false, error: `HAR 不是合法 JSON：${e.message}` };
    }
  }
  if (!har || typeof har !== "object") return { ok: false, error: "HAR 内容为空或格式错误" };
  const entries = har.log && Array.isArray(har.log.entries)
    ? har.log.entries
    : Array.isArray(har.entries) ? har.entries : null;
  if (!entries) return { ok: false, error: "HAR 缺少 log.entries（请确认是 DevTools 导出的 .har 文件）" };

  const result = {};
  const hosts = [];
  let matchedEntries = 0;

  for (const entry of entries) {
    const req = entry && entry.request;
    if (!req) continue;
    let hit = false;

    /* 1) URL query */
    try {
      const u = new URL(String(req.url || ""));
      hosts.push(u.hostname);
      for (const [k, v] of u.searchParams) {
        if (assignAlias(result, k, v)) hit = true;
      }
    } catch { /* 非法 URL 忽略 */ }

    /* 2) request.headers（含 Cookie 头） */
    const headers = Array.isArray(req.headers) ? req.headers
      : req.headers && typeof req.headers === "object"
        ? Object.entries(req.headers).map(([name, value]) => ({ name, value })) : [];
    for (const h of headers) {
      if (!h || h.name == null) continue;
      if (normalizeKey(h.name) === "cookie") {
        if (collectCookiePairs(h.value, result)) hit = true;
      } else if (assignAlias(result, h.name, h.value)) hit = true;
    }

    /* 3) request.cookies */
    for (const c of Array.isArray(req.cookies) ? req.cookies : []) {
      if (c && c.name != null && assignAlias(result, c.name, c.value)) hit = true;
    }

    /* 4) postData.text：JSON 或 urlencoded */
    const postText = req.postData && typeof req.postData.text === "string" ? req.postData.text : "";
    if (postText) {
      const trimmed = postText.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        const before = JSON.stringify(result);
        try { visitJson(JSON.parse(trimmed), result); } catch { /* ignore */ }
        if (JSON.stringify(result) !== before) hit = true;
      } else {
        for (const pair of trimmed.split("&")) {
          const idx = pair.indexOf("=");
          if (idx < 1) continue;
          const name = decodeCookieValue(pair.slice(0, idx));
          const value = decodeCookieValue(pair.slice(idx + 1).replace(/\+/g, "%20"));
          if (assignAlias(result, name, value)) hit = true;
        }
      }
    }

    if (hit) matchedEntries += 1;
  }

  const credentials = normalizeAlipayCredentials(result);
  const missing = missingAlipayFields(credentials);
  return {
    ok: true,
    channel: detectHarChannel(hosts),
    entries: entries.length,
    matchedEntries,
    credentials,
    missing,
    complete: missing.length === 0,
  };
}

/* -------------------------------------------------- 兑换码渠道匹配规则 */

/**
 * 码的 channel 取值：'all'（全渠道）/ 'official' / 'alipay' / 'douyin'。
 * 账号只能兑「全渠道」码 + 自己渠道的专属码。
 */
function channelAllowsCode(accountChannel, codeChannel) {
  const c = String(codeChannel == null ? "all" : codeChannel).trim().toLowerCase() || "all";
  if (c === "all" || c === "") return true;
  return c === normalizeChannel(accountChannel);
}

function allowedCodeChannels(accountChannel) {
  return ["all", normalizeChannel(accountChannel)];
}

module.exports = {
  CHANNELS, CHANNEL_KEYS,
  normalizeChannel, channelDef, channelLabel,
  ALIPAY_CRED_FIELDS, ALIPAY_CRED_ALIASES,
  normalizeAlipayCredentials, missingAlipayFields,
  maskSecret, maskCredentials,
  parseCredentialText,
  parseHar, detectHarChannel,
  channelAllowsCode, allowedCodeChannels,
};
