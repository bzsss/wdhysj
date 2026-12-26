"use strict";
/**
 * gateway-alipay.js — 支付宝渠道服登录链（www.wanyiwan.top 支付宝游戏中心 H5/PC 版）
 *
 * 对照实现：xjskp-sync-multi-next work/inspect-garden-dryrun.mjs:14751-14890。
 * 与官服（账号密码 v5 登录链）完全不同，支付宝渠道没有账号密码，走 5 个网页登录态字段：
 *   CTOKEN / PC_USER_ID / PC_TOKEN / BABI_TOKEN / OPEN_ID
 *
 * 登录链（任何一步失败都会抛出带 ALIPAY_* 错误码的 Error）：
 *  1. webgw queryPcGameAuthInfo：POST https://webgwmobiler.alipay.com/gamecenterhome/<service>/queryPcGameAuthInfo/<station>?ctoken=…
 *     headers：x-game-token-pcweb / x-game-uid-pcweb / x-webgw-appId / x-webgw-version / origin / referer
 *     → data.authCode
 *  2. 游戏联运（yxt）登录：POST https://h5sdk.hnycgames.cn/Channel/login/yxtGame/wdhysj/yxtChannel/myxyx/yxtSubChannel/myxyx
 *     form：{ authCode, scene: "other" } → data.{yxtGame,yxtChannel,yxtUserId,yxtLoginTime,yxtSign,yxtChannelUserId}
 *  3. 包初始化：POST https://apizfbfast.babigame.cn/pack/init/packageName/<pkg>
 *     → data.userParams（appVersion / packageId / zoneCode）
 *  4. 游戏登录：POST https://apizfbfast.babigame.cn/game/login/mdcl/c538/mdgid/163/env/prod
 *     body：open_data + system_info + yxt* 字段 → data.content
 *  5. gw 登录：POST https://hygnhmzfb.babigame.cn/gw（form：sign + a，action=index.login）
 *     params.token = BABI_TOKEN，params.open_id = OPEN_ID，params.content = 上一步 content
 *     → v.$other.token（gwToken）+ v.acc.id（aid）+ v.acc.lastGsIdx（区服）
 *  6. gw 选服：POST …/gw（gw.index.getGsInfoList）→ gs host / port_ssl
 *  之后交给 gateway-v2 的 GsSession（channel=alipay 的 ws 登录参数）建立 gs WebSocket 会话。
 */
const P = require("./proto");
const ch = require("./channels");

const SERVICE = "com.alipay.gamecenterhome.common.facade.service.GameCenterPcGameFacade";
const STATION = "uprodhatchstation66500008";
const WEBGW_ORIGIN = "https://webgwmobiler.alipay.com";
const WEBGW_APP_ID = "180020010001270314";
const WEBGW_VERSION = "2.0";
const WANYIWAN_GAME_URL = "https://www.wanyiwan.top/game/xjskp";
const YXT_LOGIN_URL =
  "https://h5sdk.hnycgames.cn/Channel/login/yxtGame/wdhysj/yxtChannel/myxyx/yxtSubChannel/myxyx";
const PACK_INIT_VERSION = "2.2.209";
const HTTP_TIMEOUT_MS = 15000;

function isRecord(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function makeError(code, message, detail) {
  const err = new Error(message);
  err.code = code;
  if (detail !== undefined) err.detail = detail;
  return err;
}

function safeLog(log, message) {
  try { if (typeof log === "function") log(message); } catch { /* 日志不能影响登录 */ }
}

/* ------------------------------------------------------------ HTTP 基础 */

/**
 * 最小 JSON 请求（Node 内置 fetch）。body 为 string / URLSearchParams 时原样发送，
 * 为对象时按 JSON 发送并补 content-type。返回解析后的 JSON。
 */
async function requestJson(url, { method = "POST", headers = {}, body, timeoutMs = HTTP_TIMEOUT_MS, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const init = { method, headers: { ...headers }, signal: controller.signal };
    if (body !== undefined && body !== null) {
      if (typeof body === "string" || body instanceof URLSearchParams) {
        init.body = body;
      } else {
        init.body = JSON.stringify(body);
        if (!init.headers["content-type"] && !init.headers["Content-Type"]) {
          init.headers["content-type"] = "application/json";
        }
      }
    }
    const res = await fetch(url, init);
    const text = await res.text();
    if (!res.ok) {
      throw makeError("ALIPAY_HTTP", `支付宝接口 HTTP ${res.status}：${text.slice(0, 160)}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw makeError("ALIPAY_BAD_RESPONSE", `支付宝接口返回非 JSON：${text.slice(0, 160)}`);
    }
  } catch (error) {
    if (error && error.code) throw error;
    const reason = controller.signal.aborted
      ? `请求超时（${timeoutMs}ms）或已取消`
      : (error && error.message ? error.message : String(error));
    throw makeError("ALIPAY_NETWORK", `支付宝接口请求失败：${reason}`);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/* ------------------------------------------------------- 凭据读取与检查 */

/** 从 accounts 行读取支付宝凭据（alipay_creds 为 JSON 文本）；缺失即抛错 */
function readAlipayCredentials(account) {
  let raw = null;
  try { raw = JSON.parse(account && account.alipay_creds ? account.alipay_creds : "null"); } catch { raw = null; }
  const creds = ch.normalizeAlipayCredentials(raw || {});
  const missing = ch.missingAlipayFields(creds);
  if (missing.length) {
    throw makeError(
      "ALIPAY_BAD_CREDENTIAL",
      `支付宝凭据缺失（${missing.join("、")}），请在控制台重新上传 HAR 文件`
    );
  }
  return creds;
}

/* --------------------------------------------------------- 登录链各步骤 */

async function queryPcGameAuthInfo(creds, options = {}) {
  const def = ch.channelDef("alipay");
  const url = `${WEBGW_ORIGIN}/gamecenterhome/${SERVICE}/queryPcGameAuthInfo/${STATION}` +
    `?ctoken=${encodeURIComponent(creds.CTOKEN)}`;
  return requestJson(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-game-token-pcweb": creds.PC_TOKEN,
      "x-game-uid-pcweb": creds.PC_USER_ID,
      "x-webgw-appId": WEBGW_APP_ID,
      "x-webgw-version": WEBGW_VERSION,
      origin: "https://www.wanyiwan.top",
      referer: WANYIWAN_GAME_URL,
    },
    body: { appId: def.appId },
    signal: options.signal,
  });
}

async function yxtLogin(authCode, options = {}) {
  const body = new URLSearchParams({ authCode: String(authCode), scene: "other" }).toString();
  return requestJson(YXT_LOGIN_URL, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://www.wanyiwan.top",
      referer: WANYIWAN_GAME_URL,
    },
    body,
    signal: options.signal,
  });
}

function buildOpenData() {
  return JSON.stringify({
    query: {
      gameId: "xjskp",
      chInfo: "pc_default",
      mBizScenario: "",
      mPageState: "",
      fullURL: WANYIWAN_GAME_URL,
      ref: WANYIWAN_GAME_URL,
    },
    scene: "other",
  });
}

function buildSystemInfo() {
  return JSON.stringify({
    model: "Windows PC",
    brand: "",
    platform: "windows",
    system: "Windows 10",
    screenHeight: 1280,
    screenWidth: 2048,
    language: "zh-CN",
  });
}

/* ---- /game/login 客户端网络层附加字段（对齐官方客户端 filterSendData，见 xjskp client-login-extras） ---- */
const CLIENT_TOKEN_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function clientRandomToken(length) {
  let out = "";
  for (let i = 0; i < length; i += 1) out += CLIENT_TOKEN_ALPHABET.charAt(Math.floor(Math.random() * CLIENT_TOKEN_ALPHABET.length));
  return out;
}
function buildClientAppInfo(systemInfo, appVersion) {
  let si = systemInfo;
  if (typeof si === "string") { try { si = JSON.parse(si); } catch { si = {}; } }
  si = si || {};
  const info = {
    _os: String(si.platform || "").toLowerCase(),
    _os_version: si.system || "",
    _time_zone: "8",
    _game_version: appVersion || "",
    _native_version: appVersion || "",
    _package_version: appVersion || "",
    _screen_height: si.screenHeight ?? "",
    _screen_width: si.screenWidth ?? "",
    _equipment_model: String(si.model || "").toLowerCase(),
    _equipment_brand: String(si.brand || "").toLowerCase(),
    _equipment_language: si.language || "",
    _runtime_language: si.language || "",
  };
  for (const k of Object.keys(info)) if (!info[k]) delete info[k];
  return JSON.stringify(info);
}
function buildClientLoginExtras({ up = {}, systemInfo = {}, appVersion = "", notifyUrl = "" } = {}) {
  const extras = {};
  const uuid = String(up?.uuid || "").trim();
  if (uuid) extras.uuid = uuid;
  const lang = String(up?.lang || "").trim();
  if (lang) extras.lang = lang;
  const serverSession1 = String(up?.mdSession1 || "").trim();
  extras.session1 = serverSession1 || `s1${clientRandomToken(17)}${Date.now()}`;
  extras.appInfo = buildClientAppInfo(systemInfo, appVersion);
  const url = String(notifyUrl || "").trim();
  if (url) extras.notifyUrl = url;
  return extras;
}

/** 从 game/login 响应的 url query 里采纳刷新后的 token / open_id / mdSession1（同客户端 GAME_URL） */
function adoptLoginUrl(loginUrl, creds) {
  const out = { token: "", openId: "", mdSession1: "" };
  try {
    const q = new URL(String(loginUrl || ""), "https://placeholder.invalid/").searchParams;
    out.token = String(q.get("token") || "");
    out.openId = String(q.get("open_id") || "");
    out.mdSession1 = String(q.get("mdSession1") || "");
  } catch { /* 非法 URL 忽略 */ }
  if (out.token.length >= 20) creds.BABI_TOKEN = out.token;
  if (out.openId) creds.OPEN_ID = out.openId;
  return out;
}

async function packInit(options = {}) {
  const def = ch.channelDef("alipay");
  const reply = await requestJson(
    `https://${def.apiHost}/pack/init/packageName/${encodeURIComponent(def.pkg)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { open_data: buildOpenData(), system_info: buildSystemInfo(), version: PACK_INIT_VERSION, userParams: 1 },
      signal: options.signal,
    }
  );
  const packData = isRecord(reply) && isRecord(reply.data) ? reply.data : reply;
  let up = packData && packData.userParams;
  if (typeof up === "string") {
    try { up = JSON.parse(up); } catch { up = null; }
  }
  const appVersion = up && up.appVersion ? String(up.appVersion) : def.version;
  const packageId = Number(up && up.packageId) > 0 ? Number(up.packageId) : def.packageId;
  const zoneCode = (up && up.zoneCode) || def.zoneCode;
  const url = (reply && reply.url) || (packData && packData.url) || "";
  return { appVersion, packageId, zoneCode, raw: up, url };
}

async function gameLogin(yxtData, pkg, options = {}) {
  const def = ch.channelDef("alipay");
  const systemInfo = buildSystemInfo();
  const extras = buildClientLoginExtras({
    up: (pkg && pkg.raw) || {},
    systemInfo,
    appVersion: pkg && pkg.appVersion,
    notifyUrl: (pkg && pkg.url) || "",
  });
  safeLog(options.log, `[alipay] game/login extras: ${Object.keys(extras).join(",")} (uuid=${extras.uuid ? "yes" : "missing"})`);
  const reply = await requestJson(
    `https://${def.apiHost}/game/login/mdcl/c${def.chnId}/mdgid/${def.gameId}/env/prod`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: {
        open_data: buildOpenData(),
        system_info: systemInfo,
        yxtGame: yxtData.yxtGame,
        yxtChannel: yxtData.yxtChannel,
        yxtUserId: yxtData.yxtUserId,
        yxtLoginTime: yxtData.yxtLoginTime,
        yxtSign: yxtData.yxtSign,
        yxtChannelUserId: yxtData.yxtChannelUserId,
        ...extras,
      },
      signal: options.signal,
    }
  );
  const content = reply && reply.data && reply.data.content;
  if (!content) {
    throw makeError(
      "ALIPAY_GAME_LOGIN",
      `支付宝渠道 game/login 未返回 content：${JSON.stringify(reply).slice(0, 200)}`
    );
  }
  return { content: String(content), url: (reply && reply.url) || "" };
}

/** gw 协议包：action = iface 去掉第一段（"gw.index.login" → "index.login"），a = XOR 编码的 JSON 数组 */
function gwPacket(iface, arg, token = null) {
  const action = iface.slice(iface.indexOf(".") + 1);
  const a = P.enCharCode(JSON.stringify([action, arg || {}, token]));
  return { sign: P.moSign(a), a };
}

async function gwCall(iface, arg, token, options = {}) {
  const def = ch.channelDef("alipay");
  const packet = gwPacket(iface, arg, token);
  const body = new URLSearchParams({ sign: packet.sign, a: packet.a }).toString();
  return requestJson(`https://${def.gwHost}/gw`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: options.signal,
  });
}

function positiveIntOr(value, fallback) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function validateHost(host) {
  const text = String(host || "").trim();
  if (/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(text) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) return text;
  throw makeError("ALIPAY_BAD_RESPONSE", `gsHost 格式错误：${String(host).slice(0, 60)}`);
}

/* ------------------------------------------------------------- 完整登录链 */

/**
 * 支付宝渠道完整登录链：产出 GsSession 可用的票据 bundle。
 * @param {object} account  accounts 行（至少含 alipay_creds、server_index）
 * @param {Function} log
 * @param {object} inputBundle 上次缓存的票据（保留 deviceId 等）
 * @param {object} options { signal }
 */
async function alipayFullChain(account, log = () => {}, inputBundle = {}, options = {}) {
  const creds = readAlipayCredentials(account);
  const def = ch.channelDef("alipay");
  const b = isRecord(inputBundle) ? { ...inputBundle } : {};
  b.channel = "alipay";
  safeLog(log, `[alipay] 支付宝渠道登录（OPEN_ID ${ch.maskSecret(creds.OPEN_ID)}）`);

  /* 1) webgw → authCode */
  const auth = await queryPcGameAuthInfo(creds, options);
  const authCode = auth && auth.data && auth.data.authCode;
  if (!authCode) {
    const msg = (auth && (auth.errorMsg || auth.msg || auth.message)) || "未返回 authCode";
    throw makeError(
      "ALIPAY_AUTH",
      `支付宝换取 authCode 失败：${String(msg).slice(0, 120)}（CTOKEN / PC_TOKEN 可能已过期，请重新导出 HAR）`
    );
  }
  safeLog(log, "[alipay] 1/6 webgw authCode OK");

  /* 2) yxt 联运登录 */
  const yxt = await yxtLogin(authCode, options);
  if (!yxt || Number(yxt.errorCode) !== 0 || !isRecord(yxt.data)) {
    const msg = yxt && (yxt.errorMsg || yxt.errorCode || yxt.message);
    throw makeError("ALIPAY_YXT_LOGIN", `yxt 登录失败：${String(msg || "未知错误").slice(0, 160)}`);
  }
  safeLog(log, "[alipay] 2/6 yxt 登录 OK");

  /* 3) 包初始化（拿 appVersion / packageId / zoneCode） */
  const pkg = await packInit(options);
  safeLog(log, `[alipay] 3/6 packInit OK（appVersion ${pkg.appVersion}，packageId ${pkg.packageId}，zoneCode ${pkg.zoneCode}）`);

  /* 4) game/login → content（并采纳响应 url 里刷新后的 token/open_id） */
  const login = await gameLogin(yxt.data, pkg, { ...options, log });
  const content = login.content;
  const adopted = adoptLoginUrl(login.url, creds);
  safeLog(log, `[alipay] 4/6 game/login OK（采纳新票据：token=${adopted.token ? adopted.token.length + "位" : "沿用"}，open_id=${adopted.openId ? "是" : "沿用"}）`);

  /* 5) gw index.login（token=BABI_TOKEN，open_id=OPEN_ID） */
  const now = Date.now();
  const gwLoginRaw = await gwCall("gw.index.login", {
    sdkId: 10000,
    chnId: def.chnId,
    params: {
      token: creds.BABI_TOKEN,
      open_id: creds.OPEN_ID,
      content,
      zoneCode: pkg.zoneCode,
      launchOptions: { query: {}, scene: "" },
      appVersion: pkg.appVersion,
      packageId: pkg.packageId,
      $ms: now,
    },
    msBeforeLogin: now - 1000,
    msAfterLogin: now,
    osType: 0,
    deviceId: "pc-web",
    clientVersion: pkg.appVersion,
  }, null, options);

  const gwLogin = gwLoginRaw && gwLoginRaw.v;
  if (!isRecord(gwLogin)) {
    throw makeError("ALIPAY_GW_LOGIN", `gw index.login 响应异常：${JSON.stringify(gwLoginRaw).slice(0, 200)}`);
  }
  if (gwLoginRaw.m) {
    throw makeError("ALIPAY_GW_LOGIN", `gw index.login 被拒：${String(gwLoginRaw.m).slice(0, 160)}`);
  }
  const gwToken = gwLogin.$other && gwLogin.$other.token;
  const accInfo = gwLogin.acc;
  if (!gwToken || !isRecord(accInfo) || !accInfo.id) {
    const why = (gwLoginRaw && (gwLoginRaw.m || gwLoginRaw.errMsg)) || "缺少 gwToken / aid";
    throw makeError("ALIPAY_GW_LOGIN", `gw index.login 失败：${String(why).slice(0, 160)}`);
  }
  safeLog(log, "[alipay] 5/6 gw index.login OK");

  /* 6) 选服 + getGsInfoList */
  const configuredIdx = positiveIntOr(account && account.server_index, 0);
  const lastIdx = positiveIntOr(accInfo.lastGsIdx, 0);
  const gsIdx = configuredIdx || lastIdx || 730;
  const gsReply = await gwCall("gw.index.getGsInfoList", { aid: accInfo.id, idx: gsIdx, chnId: def.chnId }, gwToken, options);
  const gsSync = gsReply && gsReply.v;
  if (!isRecord(gsSync)) {
    throw makeError("ALIPAY_GS_LIST", `getGsInfoList 响应异常：${JSON.stringify(gsReply).slice(0, 200)}`);
  }
  const gsTot = gsSync.$gsTot || gsSync["6"] || {};
  const gsList = Array.isArray(gsTot.gsInfoList) ? gsTot.gsInfoList
    : Array.isArray(gsTot["2"]) ? gsTot["2"] : [];
  if (!gsList.length) throw makeError("ALIPAY_GS_LIST", "getGsInfoList 服务器列表为空");
  const target = gsList.find((row) => isRecord(row) && positiveIntOr(row.idx, 0) === gsIdx)
    || gsList.find((row) => isRecord(row) && Number(row.status ?? row["4"]) === 1)
    || gsList[0];
  if (!isRecord(target)) throw makeError("ALIPAY_GS_LIST", "gs 服务器项结构错误");
  const gsHost = validateHost(target.host ?? target["0"]);
  const gsPort = positiveIntOr(target.port_ssl ?? target["2"], 0);
  if (!gsPort || gsPort > 65535) throw makeError("ALIPAY_GS_LIST", "gsPort 缺失或超出范围");
  safeLog(log, `[alipay] 6/6 选服 OK（区服 ${gsIdx}，gs ${gsHost}:${gsPort}）`);

  b.gsToken = String(gwToken);
  b.aid = positiveIntOr(accInfo.id, 0);
  b.gsIdx = gsIdx;
  b.deviceId = "zfb|zfeee|1790767483313|2";
  b.gsHost = gsHost;
  b.gsPort = gsPort;
  // 游戏客户端版本号（gs 登录 deviceInfo.appVersion 用）：优先读 huayuan 配置的生效版本，其次环境变量
  b.appVersion = resolveGameClientVersion(pkg.appVersion);
  b.packageId = pkg.packageId;
  b.zoneCode = pkg.zoneCode;
  b.h5AppVersion = pkg.appVersion;
  b.channel = "alipay";
  b.uuidConsumed = true;
  return b;
}

function resolveGameClientVersion(fallback) {
  try {
    const dir = process.env.GARDEN_GAME_DATA_DIR || "";
    if (dir) {
      const raw = JSON.parse(require("node:fs").readFileSync(require("node:path").join(dir, "status", "game-release-active.json"), "utf8"));
      if (raw && raw.codeVersion) return String(raw.codeVersion);
    }
  } catch { /* 读不到就用回退值 */ }
  return String(process.env.GARDEN_GAME_VERSION || fallback || "531.0.25");
}

module.exports = {
  alipayFullChain, readAlipayCredentials,
  queryPcGameAuthInfo, yxtLogin, packInit, gameLogin, gwPacket, gwCall,
  WEBGW_ORIGIN, YXT_LOGIN_URL, SERVICE, STATION,
};
