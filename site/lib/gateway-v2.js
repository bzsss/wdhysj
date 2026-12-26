"use strict";

// A compatible gateway implementation kept beside gateway.js until callers
// have been moved over. Network behavior is bounded and all response values
// used as tickets are validated before they enter the session bundle.
const P = require("./proto");
const { MiniWS } = require("./miniws");
const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { normalizeChannel } = require("./channels");
const { alipayFullChain } = require("./gateway-alipay");

const HTTP_TIMEOUT_MS = 15000;
const HTTP_MAX_BYTES = 2 * 1024 * 1024;
const WS_CONNECT_TIMEOUT_MS = 15000;
const WS_LOGIN_TIMEOUT_MS = 20000;
const MAX_PENDING = 128;
const DEFAULT_GS_HOST = "hy2gnhf128.babigame.cn";
const DEFAULT_GS_PORT = 55975;
const RATE_LIMIT_CODES = new Set([97777, 97778]);
// Local retry policy, not a claim about the server's actual ban duration.
const RATE_LIMIT_OP_COOLDOWN = 10 * 60 * 1000;
const RATE_LIMIT_MAX_COOLDOWN = 60 * 60 * 1000;
const RATE_LIMIT_HEALTHY_RESET_MS = 30 * 60 * 1000;
const RATE_LIMIT_STATE_FILE = path.join(__dirname, "..", "data", "gateway-rate-limits.json");
const SESSION_EXPIRED_RE = /会话已过期|请重新登录|重新登录|登录已失效|会话失效|登录失效|登录超时|未登录|账号已在别处登录|被顶号|token\s*(?:无效|失效|过期)|session\s*(?:expired|invalid)/i;

const DEV = Object.freeze({
  deviceId: "b10ccfc81e9e2f74",
  model: "SM-G988N", brand: "samsung", manufacturer: "samsung",
  device_product: "z3qksx", os_version: "7.1.2", cpu: "x86",
  resolution: "1080x1920", ram_gb: "4", network_type: "wifi",
  build_fingerprint: "samsung/z3qksx/z3q:7.1.2/NRD90M/700250224:user/release-keys",
  carrier: "中国移动", timezone: "Asia/Shanghai",
});

function makeError(code, message, detail) {
  const error = new Error(message);
  error.code = code;
  if (detail !== undefined) error.detail = detail;
  return error;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requiredString(value, label, maxLength = 4096) {
  if (typeof value !== "string") throw makeError("GATEWAY_BAD_RESPONSE", `${label} 缺失或格式错误`);
  const result = value.trim();
  if (!result || result.length > maxLength || /[\u0000-\u001f\u007f]/.test(result)) {
    throw makeError("GATEWAY_BAD_RESPONSE", `${label} 缺失或格式错误`);
  }
  return result;
}

function optionalString(value, maxLength = 4096) {
  if (typeof value !== "string") return "";
  const result = value.trim();
  return result && result.length <= maxLength && !/[\u0000-\u001f\u007f]/.test(result) ? result : "";
}

function positiveInt(value, label) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw makeError("GATEWAY_BAD_RESPONSE", `${label} 缺失或格式错误`);
  return n;
}

function parseJsonObject(text, label) {
  let value;
  try { value = JSON.parse(text); } catch { throw makeError("GATEWAY_BAD_RESPONSE", `${label} 不是合法 JSON`); }
  if (!isRecord(value)) throw makeError("GATEWAY_BAD_RESPONSE", `${label} 结构错误`);
  return value;
}

function safeLog(log, message) {
  try { if (typeof log === "function") log(message); } catch { /* logging cannot break a connection */ }
}

function buildCanonical(obj) {
  const n = { ...obj };
  delete n.fullSignature;
  const fields = Object.keys(n).sort().flatMap((key) => {
    const value = n[key];
    return value != null && typeof value !== "object" ? [`${key}=${String(value)}`] : [];
  });
  return `POST\n/account/login/username/v5\n${fields.join("&")}`;
}

function postJson(host, requestPath, body, extraHeaders = {}, options = {}) {
  const timeoutMs = Math.min(60000, Math.max(1000, Number(options.timeoutMs) || HTTP_TIMEOUT_MS));
  const maxBytes = Math.min(8 * 1024 * 1024, Math.max(1024, Number(options.maxBytes) || HTTP_MAX_BYTES));
  const signal = options.signal;
  const data = Buffer.from(JSON.stringify(body), "utf8");

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeError("GATEWAY_ABORTED", "网关请求已取消", signal.reason));
      return;
    }
    let settled = false;
    let timer;
    let req;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => {
      const error = makeError("GATEWAY_ABORTED", "网关请求已取消", signal?.reason);
      req?.destroy(error);
      finish(error);
    };

    try {
      req = P.https.request({
        host,
        path: requestPath,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": P.UA,
          "Accept-Encoding": "identity",
          "Content-Length": data.length,
          ...extraHeaders,
        },
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            const error = makeError("GATEWAY_RESPONSE_TOO_LARGE", "网关响应超过大小限制");
            res.destroy(error);
            finish(error);
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (error) => finish(error));
        res.on("end", () => {
          if (settled) return;
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode < 200 || res.statusCode >= 300) {
            finish(makeError("GATEWAY_HTTP_STATUS", `网关返回 HTTP ${res.statusCode}`));
            return;
          }
          try { finish(null, parseJsonObject(text, "网关响应")); }
          catch (error) { finish(error); }
        });
      });
      req.on("error", (error) => {
        if (!error.code) error.code = "GATEWAY_HTTP_NETWORK";
        finish(error);
      });
      req.setTimeout(timeoutMs, () => {
        const error = makeError("GATEWAY_HTTP_TIMEOUT", `网关请求超时（${timeoutMs}ms）`);
        req.destroy(error);
        finish(error);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      timer = setTimeout(() => {
        const error = makeError("GATEWAY_HTTP_TIMEOUT", `网关请求超时（${timeoutMs}ms）`);
        req.destroy(error);
        finish(error);
      }, timeoutMs);
      req.end(data);
    } catch (error) {
      finish(error);
    }
  });
}

function extractQueryParam(value, name) {
  if (typeof value !== "string") return "";
  try {
    const parsed = new URL(value);
    const item = parsed.searchParams.get(name);
    return optionalString(item);
  } catch {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = value.match(new RegExp(`[?&]${escaped}=([^&#]*)`));
    if (!match) return "";
    try { return optionalString(decodeURIComponent(match[1].replace(/\+/g, "%20"))); }
    catch { return ""; }
  }
}

function extractMessage(raw) {
  if (typeof raw === "string") return raw;
  if (!isRecord(raw)) return raw == null ? "服务器拒绝请求" : String(raw);
  const message = optionalString(raw.msg) || optionalString(raw.message) || optionalString(raw.reason);
  const details = [];
  if (typeof raw.code === "number" && Number.isFinite(raw.code)) details.push(`code=${raw.code}`);
  else if (typeof raw.code === "string") {
    const code = optionalString(raw.code, 128);
    // Symbolic error identifiers are safe to display; arbitrary values in
    // server args can contain account/session data and are never copied out.
    details.push(`code=${code && /^[A-Za-z0-9_$.:+-]+$/.test(code) ? code : "[string]"}`);
  }
  if (Array.isArray(raw.args)) {
    const args = raw.args.slice(0, 8).map((value) => {
      if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
      if (typeof value === "string") return `[string:${value.length}]`;
      return Array.isArray(value) ? `[array:${value.length}]` : `[${typeof value}]`;
    });
    details.push(`args=${JSON.stringify(args)}${raw.args.length > args.length ? "..." : ""}`);
  }
  return `${message || "服务器拒绝请求"}${details.length ? `（${details.join(" ")}）` : ""}`;
}

function rateLimitError(raw, op) {
  // There is no confirmed retry-at schema for args. Preserve numeric args
  // diagnostically; do not turn an unknown count/id into a server deadline.
  const scope = /^(?:gs\.)?index\.(?:login|reLogin)$/.test(op || "") ? "login" : "op";
  const numericArgs = Array.isArray(raw?.args)
    ? raw.args.filter((value) => typeof value === "number" && Number.isFinite(value)).slice(0, 8) : [];
  const message = `服务端频控(code ${raw.code} args=${JSON.stringify(numericArgs)})${op ? `，${op}` : ""}`;
  return Object.assign(makeError("GS_RATE_LIMIT", message, raw), { scope, until: 0, op });
}

function readRateLimitState(filename) {
  if (!filename) return {};
  try {
    if (fs.statSync(filename).size > 1024 * 1024) return {};
    const state = JSON.parse(fs.readFileSync(filename, "utf8"));
    return isRecord(state.accounts) ? state.accounts : {};
  } catch { return {}; }
}

function validateHost(host) {
  const text = requiredString(String(host || ""), "gsHost", 253);
  if (net.isIP(text) || /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(text)) return text;
  throw makeError("GATEWAY_BAD_TICKET", "gsHost 格式错误");
}

function normalizeBundle(input) {
  if (!isRecord(input)) throw makeError("GATEWAY_BAD_TICKET", "登录票据结构错误");
  const b = { ...input };
  b.gsToken = requiredString(b.gsToken, "gsToken");
  b.aid = positiveInt(b.aid, "aid");
  b.gsIdx = positiveInt(b.gsIdx, "gsIdx");
  b.deviceId = requiredString(b.deviceId, "deviceId", 128);
  b.gsHost = validateHost(b.gsHost || DEFAULT_GS_HOST);
  b.gsPort = b.gsPort == null || b.gsPort === "" ? DEFAULT_GS_PORT : positiveInt(b.gsPort, "gsPort");
  if (b.gsPort > 65535) throw makeError("GATEWAY_BAD_TICKET", "gsPort 超出范围");
  return b;
}

async function fullChain(account, log, inputBundle = {}, options = {}) {
  if (!isRecord(account)) throw makeError("GATEWAY_BAD_ACCOUNT", "游戏账号信息缺失");
  const gameUser = requiredString(String(account.game_user || ""), "game_user", 256);
  const gamePass = requiredString(String(account.game_pass || ""), "game_pass", 4096);
  const b = isRecord(inputBundle) ? { ...inputBundle } : {};
  b.deviceId = optionalString(b.deviceId, 128) || DEV.deviceId;
  safeLog(log, `[gw] 全链登录（账号 ${gameUser}）`);

  const qpc = await postJson(P.API_HOST, "/pack/queryPackageConfig", {
    packageName: P.PKG, language: "zh", platform: "android", userParams: true,
    sysLanguage: "zh_CN", userLanguage: "", simCountryCode: "CN", networkCountryCode: "CN",
    version: "1003004", deviceId: b.deviceId, lastTimeGameId: "",
    session0: optionalString(b.session0, 128) || P.session0(), timeZone: "8", egretNativeSupportVersion: "2.0.3",
    equipmentInfo: {
      equipmentModel: DEV.model, equipmentBrand: DEV.brand, os: "android",
      osVersion: DEV.os_version, cpuType: DEV.cpu, ram: "3482",
      screenHeight: "1920", screenWidth: "1080", netWorkType: "wifi",
    },
    humeChannel: "",
  }, { "content-type": "application/json;charset=UTF-8", "accept-encoding": "identity", "user-agent": "okhttp/4.12.0" }, options);
  const issuedUuid = optionalString(qpc.userParams?.uuid, 256);
  if (!issuedUuid) throw makeError("GATEWAY_NEED_UUID", "queryPackageConfig 未返回 uuid");
  b.uuid = issuedUuid;

  const init = await postJson(P.API_HOST, `/game/queryInitParams/mdcl/c${P.CHN_ID}/mdgid/${P.GAME_ID}/env/prod`, {
    uuid: b.uuid, lang: "zh",
  }, {}, options);
  if (init.status !== "success" || !isRecord(init.data)) {
    throw makeError("GATEWAY_UUID_CONSUMED", "queryInitParams 登录阶段失败");
  }
  b.session0 = requiredString(init.data.session0, "session0", 256);

  const now = Date.now();
  const nonce = P.genNonce(now);
  const ts = String(now);
  const key = P.v5Key(b.deviceId, nonce, ts);
  const loginData = {
    appId: P.APP_ID, platform: "Android", version: "v1.3.4", packageName: P.PKG,
    clid: "91", deviceId: b.deviceId, requestSecurityIvVersion: "1",
    gpu: "UnKnow", os_version: DEV.os_version, language: "zh", carrier: DEV.carrier,
    sdk_version: "7.1.2", timezone: DEV.timezone, cpu: DEV.cpu, model: DEV.model,
    network_type: DEV.network_type, resolution: DEV.resolution, ram_gb: DEV.ram_gb,
    brand: DEV.brand, manufacturer: DEV.manufacturer, device_product: DEV.device_product,
    app_instance_id: `${b.deviceId}_${now - 300000}`, keychain_id: b.deviceId,
    idfv: "", darwin_version: "", android_id: b.deviceId,
    build_fingerprint: DEV.build_fingerprint, oaid: "", lang: "zh",
    name: gameUser, value: Buffer.from(gamePass, "utf8").toString("base64"),
    showVerEighteenAgeTips: false,
    simCountryCode: "CN", networkCountryCode: "CN", sysLanguage: "zh_CN",
  };
  loginData.fullSignature = crypto.createHmac("sha256", b.deviceId).update(buildCanonical(loginData)).digest("hex");
  const accountLogin = await postJson(P.MOAC_HOST, "/account/login/username/v5", {
    timestamp: Number(ts), data: P.v5Encrypt(JSON.stringify(loginData), key),
  }, {
    token: "", lang: "zh", deviceid: b.deviceId, appid: P.APP_ID,
    packagename: P.PKG, platform: "Android", version: "v1.3.4",
    nonce, requestsecurityivversion: "1",
  }, options);
  if (typeof accountLogin.encryptData !== "string" || !accountLogin.encryptData) {
    throw makeError("GATEWAY_BAD_CREDENTIAL", "账号服务器未返回加密登录结果");
  }
  let decrypted;
  try { decrypted = parseJsonObject(P.v5Decrypt(accountLogin.encryptData, key), "账号登录解密结果"); }
  catch { throw makeError("GATEWAY_BAD_RESPONSE", "账号登录解密结果无效"); }
  const acc = decrypted.data;
  if (!isRecord(acc)) throw makeError("GATEWAY_BAD_RESPONSE", "账号登录数据结构错误");
  b.v5AccountId = positiveInt(acc.accountId, "accountId");
  b.accountToken = requiredString(acc.token, "account token");
  b.open_id = optionalString(acc.open_id, 512);
  const content = requiredString(acc.content, "account content");
  const signature = requiredString(acc.signature, "account signature");
  const timestamp = Number(acc.timestamp);
  const appId = requiredString(String(acc.appId ?? ""), "account appId", 128);
  const apiVersion = requiredString(String(acc.apiVersion ?? ""), "account apiVersion", 128);
  if (!Number.isFinite(timestamp) || timestamp <= 0) throw makeError("GATEWAY_BAD_RESPONSE", "account timestamp 格式错误");
  safeLog(log, `[gw] 账号登录成功（id ${b.v5AccountId}）`);

  const s1 = P.session1();
  const appInfo = {
    _ip: optionalString(acc.ip, 64), _os: "android", _ram: "3482", _os_version: DEV.os_version,
    _cpu_type: DEV.cpu, _time_zone: "8", _game_platform: "mobilegame",
    _game_version: "480.0.27", _sdk_version: "7.0.183",
    _screen_height: 1920, _screen_width: 1080, _network_type: "wifi",
    _package_version: "1.3.4", _native_version: "1.3.4",
    _equipment_model: DEV.model.toLowerCase(), _equipment_brand: DEV.brand,
    _deviceId: b.deviceId, _equipment_language: "zh", _runtime_language: "zh",
  };
  const gameLogin = await postJson(P.API_HOST, `/game/login/mdcl/c${P.CHN_ID}/mdgid/${P.GAME_ID}/env/prod`, {
    content, timestamp, signature, loginType: "account", appId, apiVersion,
    isNewDevice: true, hotCloudData: '""', deeplinkUrl: "", packageId: "495", lang: "zh",
    session1: s1, appInfo: JSON.stringify(appInfo), uuid: b.uuid,
  }, {}, options);
  if (gameLogin.status !== "success" || typeof gameLogin.url !== "string" || !isRecord(gameLogin.data)) {
    throw makeError("GATEWAY_GAME_LOGIN", "game/login 响应不完整");
  }
  b.rpToken = requiredString(extractQueryParam(gameLogin.url, "token"), "rpToken");
  b.open_id = requiredString(extractQueryParam(gameLogin.url, "open_id") || b.open_id, "open_id", 512);
  const gameContent = requiredString(gameLogin.data.content, "game login content");

  const gwLogin = await postJson(P.GW_HOST, "/gw", P.moPacket("index.login", {
    sdkId: 10000, chnId: P.CHN_ID,
    params: {
      token: b.rpToken, open_id: b.open_id, reportDataGeted: { reyun: {} },
      isNewDevice: true, content: gameContent, zoneCode: "ys",
      appVersion: "1.3.4", packageId: 495, $ms: Date.now(),
    },
    msBeforeLogin: now - 15000, msAfterLogin: Date.now(),
    osType: 2, deviceId: b.deviceId, isSimulator: 0, clientVersion: "480.0.27",
  }, null), { "content-type": "application/json" }, options);
  if (!isRecord(gwLogin.v)) throw makeError("GATEWAY_GW_LOGIN", "gw index.login 响应结构错误");
  const other = gwLogin.v.$other;
  const accInfo = gwLogin.v.acc;
  const gsTot = gwLogin.v.$gsTot;
  if (!isRecord(other) || !isRecord(accInfo) || !isRecord(gsTot)) {
    throw makeError("GATEWAY_GW_LOGIN", "gw index.login 缺少账号或服务器票据");
  }
  b.gsToken = requiredString(other.token, "gsToken");
  b.aid = positiveInt(accInfo.id, "aid");
  const idxList = Array.isArray(gsTot.list) ? gsTot.list : [];
  const configuredIdx = Number(account.server_index);
  const fallbackIdx = Number.isSafeInteger(configuredIdx) && configuredIdx > 0 ? configuredIdx  : 1;
  const pickedIdx = idxList.find((entry) => isRecord(entry) && Number(entry.idx) > 0)?.idx ?? fallbackIdx;
  b.gsIdx = positiveInt(pickedIdx, "gsIdx");

  const serverReply = await postJson(P.GW_HOST, "/gw",
    P.moPacket("index.getGsInfoList", { aid: b.aid, idx: b.gsIdx, chnId: P.CHN_ID }, b.gsToken),
    { "content-type": "application/json" }, options);
  if (!isRecord(serverReply.v)) throw makeError("GATEWAY_GS_LIST", "getGsInfoList 响应结构错误");
  const serverData = serverReply.v.$gsTot || serverReply.v["6"];
  if (!isRecord(serverData)) throw makeError("GATEWAY_GS_LIST", "getGsInfoList 未返回服务器列表");
  const serverList = serverData.gsInfoList || serverData["2"];
  if (!Array.isArray(serverList) || !serverList.length) throw makeError("GATEWAY_GS_LIST", "getGsInfoList 服务器列表为空");
  const selected = serverList.find((row) => isRecord(row) && Number(row.status ?? row["4"]) === 1) || serverList[0];
  if (!isRecord(selected)) throw makeError("GATEWAY_GS_LIST", "gs 服务器项结构错误");
  b.gsHost = validateHost(selected.host ?? selected["0"]);
  b.gsPort = positiveInt(selected.port_ssl ?? selected["2"], "gsPort");
  if (b.gsPort > 65535) throw makeError("GATEWAY_GS_LIST", "gsPort 超出范围");
  b.uuidConsumed = true;
  safeLog(log, `[gw] 登录票据已更新（区服 ${b.gsIdx}，gs ${b.gsHost}:${b.gsPort}）`);
  return b;
}

function deepMerge(dst, src) {
  if (src === undefined) return dst;
  if (src === null) return null;
  if (typeof src !== "object" || Array.isArray(src)) return src;
  const out = isRecord(dst) ? dst : {};
  for (const key of Object.keys(src)) out[key] = deepMerge(out[key], src[key]);
  return out;
}

function timeoutPromise(promise, ms, onTimeout, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { onTimeout?.(); } catch { /* timeout cleanup is best effort */ }
        reject(makeError("GATEWAY_WS_TIMEOUT", message));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * ws index.login 的登录参数：官服（Android 官包）与支付宝渠道（PC 网页版）取值不同。
 * 官服：osType 2 / Android deviceInfo / version 480.0.27 / area cn / chnId 459
 * 支付宝：osType 0 / isNative false / pc-web + Windows deviceInfo / appVersion（来自 pack init），
 *        不带 version/area/chnId（对照 xjskp-sync-multi-next inspect-garden-dryrun.mjs:14878-14895）
 */
function buildGsLoginArgs(b, channel) {
  if (channel === "alipay") {
    // PC 网页版的 deviceId 形如 "zfb|<平台>|<时间戳>|<序号>"（对照 xjskp CLIENT_DEVICE_ID），
    // deviceInfo.appVersion 用游戏客户端版本号（不是 H5 包的 2.2.209）。
    const deviceId = optionalString(b.deviceId, 128) || "zfb|zfeee|1790767483313|2";
    const appVersion = optionalString(b.appVersion, 64) || "531.0.25";
    return {
      aid: b.aid, gsIdx: b.gsIdx, token: b.gsToken,
      osType: 0, isNative: false, deviceId, isSimulator: 0,
      deviceInfo: {
        osType: "Windows", deviceId, isEmulator: 0,
        osVersion: "Windows 10", brand: "", model: "Windows PC",
        networkType: "4g", sysLanguage: "zh-CN",
        screenWidthPx: 2048, screenHeightPx: 1280,
        deviceType: "PC", appVersion,
      },
    };
  }
  return {
    aid: b.aid, gsIdx: b.gsIdx, token: b.gsToken,
    osType: 2, isNative: true, deviceId: b.deviceId, isSimulator: 0,
    deviceInfo: {
      osType: "Android", deviceId: b.deviceId, isEmulator: false,
      osVersion: DEV.os_version, brand: DEV.brand, model: DEV.model,
      networkType: "wifi", sysLanguage: "zh", screenWidthPx: 1080,
      screenHeightPx: 1920, deviceType: "Phone", appVersion: "1.3.4",
    },
    inviter: {}, version: "480.0.27", area: "cn", chnId: P.CHN_ID,
  };
}

class GsSession extends EventEmitter {
  constructor(bundle, log, options = {}) {
    super();
    this.b = normalizeBundle(bundle);
    this.bundle = this.b;
    this.channel = normalizeChannel(this.b.channel);
    this.log = log;
    this.ws = null;
    this.pending = new Map();
    this.seq = 0;
    this.requestPrefix = crypto.randomBytes(8).toString("hex");
    this.ready = false;
    this.closed = false;
    this.loginData = null;
    this.softLimit = { until: 0, strikes: 0, lastLimitedAt: 0 };
    this.rateLimitedUntil = 0;
    this.staleSession = false;
    this.rateLimitStateFile = options.rateLimitStateFile === undefined ? RATE_LIMIT_STATE_FILE : options.rateLimitStateFile;
    this.rateLimitStateKey = crypto.createHash("sha256").update(`${this.b.aid}|${this.b.gsIdx}`).digest("hex");
    const saved = readRateLimitState(this.rateLimitStateFile)[this.rateLimitStateKey];
    if (isRecord(saved) && Number(saved.updatedAt) > Date.now() - 24 * 60 * 60 * 1000) {
      this.softLimit.until = Math.max(0, Number(saved.softUntil) || 0);
      this.softLimit.strikes = Math.min(16, Math.max(0, Number(saved.strikes) || 0));
      this.softLimit.lastLimitedAt = Math.max(0, Number(saved.lastLimitedAt) || 0);
      this.rateLimitedUntil = Math.max(0, Number(saved.loginUntil) || 0);
    }
  }

  _persistRateLimit() {
    if (!this.rateLimitStateFile) return;
    let temporary;
    try {
      const accounts = readRateLimitState(this.rateLimitStateFile);
      const now = Date.now();
      for (const [key, value] of Object.entries(accounts)) {
        if (!isRecord(value) || Number(value.updatedAt) < now - 24 * 60 * 60 * 1000) delete accounts[key];
      }
      accounts[this.rateLimitStateKey] = { softUntil: this.softLimit.until, strikes: this.softLimit.strikes,
        lastLimitedAt: this.softLimit.lastLimitedAt, loginUntil: this.rateLimitedUntil, updatedAt: now };
      fs.mkdirSync(path.dirname(this.rateLimitStateFile), { recursive: true });
      temporary = `${this.rateLimitStateFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, accounts }));
      fs.renameSync(temporary, this.rateLimitStateFile);
    } catch (error) {
      if (temporary) { try { fs.unlinkSync(temporary); } catch {} }
      safeLog(this.log, `[gw] 频控状态保存失败：${error.code || "IO_ERROR"}`);
    }
  }

  _requestId() {
    this.seq += 1;
    return `ws|${Date.now()}|${this.requestPrefix}|${this.seq}`;
  }

  _register(key, timeoutMs, op) {
    if (this.pending.size >= MAX_PENDING) throw makeError("GS_BACKPRESSURE", "待处理请求已达上限");
    const delay = Math.min(120000, Math.max(500, Number(timeoutMs) || 15000));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(makeError("GS_TIMEOUT", `接口超时：${op}`));
      }, delay);
      this.pending.set(key, { resolve, reject, timer, op });
    });
  }

  _rejectPending(error) {
    for (const [key, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(error instanceof Error ? error : makeError("GS_SESSION_EXPIRED", String(error)));
      this.pending.delete(key);
    }
  }

  _closeSocket(socket = this.ws) {
    try { socket?.close?.(); } catch { /* already closed */ }
  }

  async connect() {
    if (this.closed) throw makeError("GS_SESSION_EXPIRED", "session closed");
    if (this.rateLimitedUntil > Date.now()) {
      throw Object.assign(rateLimitError({ code: 97778, args: [] }, "index.login"), { until: this.rateLimitedUntil });
    }
    this.ready = false;
    this._rejectPending(makeError("GS_SESSION_EXPIRED", "连接已重建"));
    const previous = this.ws;
    if (previous) this._closeSocket(previous);

    const host = validateHost(this.b.gsHost);
    const port = positiveInt(this.b.gsPort, "gsPort");
    // 支付宝渠道（PC 网页版）的 gs 地址不带 sgid 查询串（对照 xjskp openGameWsSession）
    const url = this.channel === "alipay"
      ? `wss://${host}:${port}`
      : `wss://${host}:${port}/?sgid=${encodeURIComponent(this.b.gsIdx)}`;
    safeLog(this.log, `[gw] ws 连接 ${host}:${port}`);
    const ws = new MiniWS(url, {
      headers: {
        Origin: `https://${host}:${port}`,
        "User-Agent": "okhttp/3.12.14-SNAPSHOT",
        "Accept-Encoding": "identity",
      },
    });
    this.ws = ws;
    ws.on("message", (payload, isBinary) => {
      if (this.ws === ws) this._onMessage(payload, isBinary);
    });
    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.ready = false;
      this._rejectPending(makeError("GS_SESSION_EXPIRED", "ws closed"));
      this.emit("close");
    });
    ws.on("error", (error) => {
      if (this.ws !== ws) return;
      safeLog(this.log, `[gw] ws 错误：${error.message}`);
      this.ready = false;
      this._rejectPending(Object.assign(error, { code: error.code || "GS_NETWORK" }));
      if (this.listenerCount("error")) this.emit("error", error);
    });

    try {
      await timeoutPromise(ws.connect(), WS_CONNECT_TIMEOUT_MS, () => this._closeSocket(ws), "ws 握手超时");
      if (this.closed || this.ws !== ws) throw makeError("GS_SESSION_EXPIRED", "连接已关闭");
      const key = this._requestId();
      const response = this._register(key, WS_LOGIN_TIMEOUT_MS, "index.login");
      const loginArgs = buildGsLoginArgs(this.b, this.channel);
      try { ws.send(P.wsPacket("index.login", loginArgs, null, key)); }
      catch (error) {
        const pending = this.pending.get(key);
        if (pending) { clearTimeout(pending.timer); this.pending.delete(key); pending.reject(error); }
      }
      const blocks = await response;
      const count = Object.keys(blocks).length;
      if (count < 3) throw makeError("GATEWAY_EMPTY_LOGIN", `index.login 数据块不足（${count}）`);
      // 支付宝渠道：业务令牌在登录响应的 2.1 块（形如 "<32位>|<gsIdx>"），后续业务请求必须用它；
      // 沿用 gwToken 会被服务端以 90000「会话已过期」拒绝（对照 xjskp $other.token）。
      if (this.channel === "alipay") {
        const sessionToken = blocks["2"] && typeof blocks["2"]["1"] === "string" ? blocks["2"]["1"] : "";
        if (sessionToken) this.b.gsToken = sessionToken;
      }
      this.loginData = blocks;
      this.ready = true;
      safeLog(this.log, `[gw] index.login OK（${count} 个数据块）`);
      return blocks;
    } catch (error) {
      this.ready = false;
      this._rejectPending(error);
      this._closeSocket(ws);
      if (this.ws === ws) this.ws = null;
      throw error;
    }
  }

  _onMessage(payload, isBinary) {
    if (isBinary) { this.emit("push", payload); return; }
    const text = payload.toString("utf8");
    if (text === '"connectionEnabled"') return;
    let message;
    try { message = JSON.parse(text); }
    catch { this.emit("protocolError", makeError("GS_BAD_MESSAGE", "ws 返回非法 JSON")); return; }
    if (!isRecord(message)) { this.emit("protocolError", makeError("GS_BAD_MESSAGE", "ws 消息结构错误")); return; }
    if (message.e === "request") { this.emit("push", text); return; }
    if (message.e !== "response") return;
    if (!isRecord(message.d) || typeof message.d.k !== "string") {
      this.emit("protocolError", makeError("GS_BAD_MESSAGE", "ws 响应缺少 request id"));
      return;
    }
    const request = this.pending.get(message.d.k);
    if (!request) { this.emit("event", message.d); return; }
    clearTimeout(request.timer);
    this.pending.delete(message.d.k);

    const d = message.d;
    const rawError = d.m;
    const rawCode = isRecord(rawError) ? rawError.code : undefined;
    const code = typeof rawCode === "number" ? rawCode
      : typeof rawCode === "string" && /^-?\d+$/.test(rawCode.trim()) ? Number(rawCode) : NaN;
    const namedCode = typeof rawCode === "string" && rawCode.trim() !== "" && !Number.isFinite(code);
    const value = d.v;
    const validValue = isRecord(value);
    const echo = validValue && typeof value.ifaceName === "string";
    if (RATE_LIMIT_CODES.has(code)) {
      const error = rateLimitError(rawError, request.op);
      this.softLimit.strikes = Math.min(16, this.softLimit.strikes + 1);
      const wait = Math.min(RATE_LIMIT_OP_COOLDOWN * 2 ** (this.softLimit.strikes - 1), RATE_LIMIT_MAX_COOLDOWN);
      this.softLimit.lastLimitedAt = Date.now();
      this.softLimit.until = Math.max(Date.now() + wait, error.until || 0);
      error.until = this.softLimit.until;
      error.localWaitMs = wait;
      error.message += `；本地第 ${this.softLimit.strikes} 次退避 ${Math.ceil((error.until - Date.now()) / 1000)}s`;
      if (error.scope === "login") {
        this.rateLimitedUntil = error.until;
        this.ready = false;
        this._closeSocket();
        this._rejectPending(error);
      } else {
        safeLog(this.log, `[gw] ${request.op} 触发频控，保留连接，本地静默 ${Math.round(wait / 1000)}s`);
      }
      this._persistRateLimit();
      request.reject(error);
      return;
    }
    if (code === 5000) {
      const error = makeError("GS_STALE_SESSION", `业务接口被拒(code 5000)：${extractMessage(rawError)}`, rawError);
      this.staleSession = true;
      this.ready = false;
      this._closeSocket();
      this._rejectPending(error);
      request.reject(error);
      return;
    }
    const messageText = extractMessage(rawError);
    if (code === 90000 || SESSION_EXPIRED_RE.test(messageText)) {
      const error = makeError("GS_SESSION_EXPIRED", messageText, rawError);
      this.ready = false;
      this._closeSocket();
      this._rejectPending(error);
      request.reject(error);
      return;
    }
    if (echo || namedCode || (Number.isFinite(code) && code !== 0)
      || (rawError && (typeof rawError === "string" || !isRecord(rawError)))
      || (isRecord(rawError) && rawCode === undefined && (!validValue || Object.keys(value).length === 0))) {
      request.reject(makeError("GS_REJECT", messageText, rawError));
      return;
    }
    if (isRecord(rawError) && rawError.code !== undefined && !Number.isFinite(code)) {
      request.reject(makeError("GS_BAD_RESPONSE", `接口错误码格式无效：${request.op}`, rawError));
      return;
    }
    if (!validValue) {
      request.reject(makeError("GS_BAD_RESPONSE", `接口响应缺少数据对象：${request.op}`, d));
      return;
    }
    request.resolve(value);
  }

  send(op, payload = {}, timeoutMs = 15000) {
    if (!this.ready || !this.ws) return Promise.reject(makeError("GS_SESSION_EXPIRED", "session not ready"));
    if (typeof op !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(op)) {
      return Promise.reject(makeError("GS_BAD_REQUEST", "接口名格式错误"));
    }
    if (!isRecord(payload)) return Promise.reject(makeError("GS_BAD_REQUEST", "接口参数必须是对象"));
    if (this.softLimit.until > Date.now()) {
      const left = Math.ceil((this.softLimit.until - Date.now()) / 1000);
      return Promise.reject(Object.assign(makeError("GS_RATE_LIMIT", `服务端频控，账号静默期剩 ${left}s（${op} 未发送）`), {
        scope: "op", until: this.softLimit.until, op,
      }));
    }
    const key = this._requestId();
    let response;
    try { response = this._register(key, timeoutMs, op); }
    catch (error) { return Promise.reject(error); }
    // 官服业务 token 是 "gsToken|gsIdx"；支付宝渠道（PC 网页版）直接传 gsToken
    const wireToken = this.channel === "alipay" ? this.b.gsToken : `${this.b.gsToken}|${this.b.gsIdx}`;
    try { this.ws.send(P.wsPacket(op, payload, wireToken, key)); }
    catch (error) {
      const pending = this.pending.get(key);
      if (pending) { clearTimeout(pending.timer); this.pending.delete(key); pending.reject(error); }
    }
    return response.then((value) => {
      this._applyBlocks(value);
      if (this.softLimit.strikes && Date.now() - this.softLimit.lastLimitedAt >= RATE_LIMIT_HEALTHY_RESET_MS) {
        this.softLimit = { until: 0, strikes: 0, lastLimitedAt: 0 };
        this.rateLimitedUntil = 0;
        this._persistRateLimit();
      }
      return value;
    });
  }

  _applyBlocks(value) {
    if (!isRecord(value)) return;
    if (!this.loginData) this.loginData = {};
    for (const key of Object.keys(value)) {
      if (key === "ifaceName" || key === "ifaceArgs") continue;
      this.loginData[key] = deepMerge(this.loginData[key], value[key]);
    }

    // G.IUsrTot.oi = 7.2; G.IOutIn.bd = 2 holds final item totals.
    // The real UsrCtrl.updateTot applies bd to data.bag (7.0.32), while bi/bo
    // are gain/consume notifications, not another delta to apply to that bag.
    const usr = value["7"];
    if (isRecord(usr)) {
      const data = this.loginData["7"]["0"] ||= {};
      if (isRecord(usr["0"]?.["32"])) data["32"] = { ...usr["0"]["32"] };
      const totals = usr["2"]?.["2"];
      if (isRecord(totals)) {
        const bag = data["32"] ||= {};
        // ITEM.__itemId2PropName and IUsr schema in the real game client.
        const resourceFields = { 1: "41", 2: "35", 3: "37", 11: "44" };
        for (const [iid, amount] of Object.entries(totals)) {
          const count = Math.max(Number(amount) || 0, 0);
          const field = resourceFields[iid];
          if (field) data[field] = count;
          else if (count) bag[iid] = count;
          else delete bag[iid];
        }
      }
    }

    // IUsrLandTot.chgLandMap (100.1) contains replacement ILand records;
    // UsrLandCtrl._updateLandMap writes each record into usrLand.landMap.
    const land = value["100"];
    if (isRecord(land)) {
      const data = this.loginData["100"]["0"] ||= {};
      if (isRecord(land["0"]?.["1"])) data["1"] = { ...land["0"]["1"] };
      if (isRecord(land["1"])) {
        const map = data["1"] ||= {};
        for (const [landId, record] of Object.entries(land["1"])) {
          map[landId] = isRecord(record) ? { ...record } : record;
        }
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this._rejectPending(makeError("GS_SESSION_EXPIRED", "session closed"));
    this._closeSocket();
    this.ws = null;
  }
}

function applyBundle(session, bundle) {
  const normalized = normalizeBundle(bundle);
  session.b = normalized;
  session.bundle = normalized;
}

async function connectWithSignal(session, connect, signal) {
  if (!signal) return connect();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => {
      reject(makeError("GATEWAY_ABORTED", "网关连接已取消", signal.reason));
      session.close();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        if (signal.aborted) throw makeError("GATEWAY_ABORTED", "网关连接已取消", signal.reason);
        return connect();
      }),
      aborted,
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function attachRelogin(session, account, log, options, refreshChain = fullChain) {
  const rawConnect = session.connect.bind(session);
  const connect = () => connectWithSignal(session, rawConnect, options.signal);
  session.connect = async function () {
    if (this.closed) throw makeError("GS_SESSION_EXPIRED", "session closed");
    if (this.staleSession) {
      safeLog(log, "[gw] 票据失效，刷新登录票据");
      applyBundle(this, await refreshChain(account, log, this.b, options));
      this.staleSession = false;
      return connect();
    }
    try { return await connect(); }
    catch (error) {
      if (error.code === "GS_RATE_LIMIT" || error.code === "GATEWAY_ABORTED" || this.closed) throw error;
      safeLog(log, `[gw] ws 重连失败（${error.message}），刷新登录票据`);
      applyBundle(this, await refreshChain(account, log, this.b, options));
      return connect();
    }
  };
  return session;
}

function isCompleteTicket(bundle) {
  try { normalizeBundle(bundle); return true; } catch { return false; }
}

function watchTicketCandidate(current, watchDir) {
  if (!watchDir) return null;
  const fresh = readLatestTokens(watchDir);
  const oldAid = Number(current.aid);
  if (!Number.isSafeInteger(oldAid) || oldAid <= 0 || oldAid !== Number(fresh.aid)) return null;
  const candidate = { ...current };
  if (fresh.gsToken) candidate.gsToken = fresh.gsToken;
  if (fresh.rpToken) candidate.rpToken = fresh.rpToken;
  return isCompleteTicket(candidate) ? candidate : null;
}

async function createGateway({ account, log = () => {}, bundle, watchDir, signal } = {}) {
  if (signal?.aborted) throw makeError("GATEWAY_ABORTED", "网关启动已取消", signal.reason);
  let current = isRecord(bundle) ? { ...bundle } : {};
  const options = { signal };
  // 渠道分派：官服走原 v5 全链；支付宝渠道走 webgw→yxt→game/login→gw 链
  const channel = normalizeChannel(account && account.channel);
  const refreshChain = channel === "alipay" ? alipayFullChain : fullChain;
  const useWatch = channel === "official";

  // A historical capture must never replace a usable database ticket.
  // Only incomplete caches need watch data before their first connection.
  if (useWatch && !isCompleteTicket(current)) current = watchTicketCandidate(current, watchDir) || current;
  let refreshed = false;
  if (!isCompleteTicket(current)) {
    safeLog(log, "[gw] 缓存票据不完整，刷新登录票据");
    current = await refreshChain(account, log, current, options);
    refreshed = true;
  }
  const session = new GsSession(current, log);
  const controlError = (error) => signal?.aborted || ["GS_RATE_LIMIT", "GATEWAY_ABORTED", "ABORTED"].includes(error?.code);
  const connect = () => connectWithSignal(session, () => session.connect(), signal);
  try {
    try { await connect(); }
    catch (error) {
      if (controlError(error)) throw error;
      let lastError = error;
      let recovered = false;
      // Re-read only after cache failure so captures updated during the
      // initial attempt remain available as same-account fallback candidates.
      const candidate = useWatch ? watchTicketCandidate(session.b, watchDir) : null;
      if (candidate && candidate.gsToken !== session.b.gsToken) {
        safeLog(log, "[gw] 缓存连接失败，尝试同账号抓包候选票据");
        applyBundle(session, candidate);
        try { await connect(); recovered = true; }
        catch (watchError) {
          if (controlError(watchError)) throw watchError;
          lastError = watchError;
        }
      }
      if (!recovered) {
        if (refreshed) throw lastError;
        safeLog(log, `[gw] ws 登录失败（${lastError.message}），刷新登录票据`);
        applyBundle(session, await refreshChain(account, log, session.b, options));
        await connect();
      }
    }
    return attachRelogin(session, account, log, options, refreshChain);
  } catch (error) {
    session.close();
    throw error;
  }
}

function readTailLines(filename, maxBytes = 32 * 1024 * 1024) {
  let fd;
  try {
    fd = fs.openSync(filename, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) return [];
    const start = Math.max(0, stat.size - maxBytes);
    const buffer = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    let text = buffer.toString("utf8").replace(/^\uFEFF/, "");
    if (start > 0) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
    }
    return text.split(/\r?\n/).filter((line) => line.trim()).reverse();
  } catch {
    return [];
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignored */ } }
  }
}

function parseGsTicketLine(line) {
  let row;
  try { row = JSON.parse(line); } catch { return null; }
  if (!isRecord(row) || row.event !== "ws_msg" || row.from_client !== true || typeof row.text !== "string") return null;
  const marker = row.text.indexOf("$#|#$");
  if (marker < 0) return null;
  let envelope;
  try { envelope = JSON.parse(row.text.slice(marker + 5)); } catch { return null; }
  const packet = envelope?.d?.p;
  if (!isRecord(packet) || typeof packet.a !== "string") return null;
  let decoded;
  try { decoded = JSON.parse(P.deCharCode(packet.a)); } catch { return null; }
  if (!Array.isArray(decoded) || !["index.login", "index.reLogin"].includes(decoded[0]) || !isRecord(decoded[1])) return null;
  const token = optionalString(decoded[1].token);
  const aid = Number(decoded[1].aid);
  if (!token || !Number.isSafeInteger(aid) || aid <= 0) return null;
  return { gsToken: token, aid };
}

function parseRpTicketLine(line) {
  let row;
  try { row = JSON.parse(line); } catch { return ""; }
  if (!isRecord(row) || typeof row.url !== "string" || !row.url.includes("/game/login/") || typeof row.resp_body !== "string") return "";
  return extractQueryParam(row.resp_body, "token");
}

function readLatestTokens(dir) {
  const output = {};
  let base;
  try { base = path.resolve(String(dir)); } catch { return output; }
  for (const line of readTailLines(path.join(base, "gs-ws.jsonl"))) {
    const result = parseGsTicketLine(line);
    if (result) { Object.assign(output, result); break; }
  }
  for (const line of readTailLines(path.join(base, "game-login.jsonl"))) {
    const token = parseRpTicketLine(line);
    if (token) { output.rpToken = token; break; }
  }
  return output;
}

module.exports = {
  createGateway, fullChain, readLatestTokens, GsSession, DEV,
  buildGsLoginArgs,
  SESSION_EXPIRED_RE, RATE_LIMIT_CODES, RATE_LIMIT_OP_COOLDOWN, rateLimitError,
};
