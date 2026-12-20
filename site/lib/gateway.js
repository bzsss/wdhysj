// gateway.js — 挂机网关工厂：完整 v5 登录链 + gs WebSocket 会话
// 协议来源：真机抓包逆向（2026-10-25 全链实测通过）
//
// 登录链：
//   1. /pack/queryPackageConfig        设备注册（deviceId + session0；响应根级 userParams.uuid 是服务端下发的一次性 uuid）
//   2. /game/queryInitParams           用下发的 uuid 登记，换 session0
//   3. /account/login/username/v5      v5 加密账密 + fullSignature → content/signature
//   4. /game/login                     302 URL → rpToken + open_id + mdSession1
//   5. /gw  index.login                mo 加密 → gsToken + acc.id(ws 登录的 aid) + 服务器列表
//   6. /gw  index.getGsInfoList        该服真实 gs 主机（每服不同，硬编码必连错）
//   7. wss gs index.login              进入游戏，全量数据（<3 块视为登录失败，触发全链刷新）
const P = require("./proto");
const { MiniWS } = require("./miniws");
const { EventEmitter } = require("events");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

/**
 * 深合并数据块：服务端回包里的块可能只含变更项（如 plantBatch 只回改动的那几块地），
 * 直接覆盖会丢掉未变更的条目，所以对象逐层合并、数组/标量整体替换。
 */
function deepMerge(dst, src) {
  if (src === null || src === undefined) return dst;
  if (typeof src !== "object" || Array.isArray(src)) return src;
  const out = dst && typeof dst === "object" && !Array.isArray(dst) ? dst : {};
  for (const k of Object.keys(src)) out[k] = deepMerge(out[k], src[k]);
  return out;
}

// 设备指纹（与抓包设备一致，服务端认得）
const DEV = {
  deviceId: "b10ccfc81e9e2f74",
  model: "SM-G988N", brand: "samsung", manufacturer: "samsung",
  device_product: "z3qksx", os_version: "7.1.2", cpu: "x86",
  resolution: "1080x1920", ram_gb: "4", network_type: "wifi",
  build_fingerprint: "samsung/z3qksx/z3q:7.1.2/NRD90M/700250224:user/release-keys",
  carrier: "中国移动", timezone: "Asia/Shanghai",
};

function buildCanonical(obj) {
  const n = { ...obj }; delete n.fullSignature;
  const keys = Object.keys(n).sort(); const a = [];
  for (const k of keys) { const c = n[k]; if (c != null && typeof c !== "object") a.push(k + "=" + String(c)); }
  return "POST\n/account/login/username/v5\n" + a.join("&");
}

/* ------------------------------------------------ 全链登录（uuid 由 qpc 下发） */
async function fullChain(account, log, bundle = {}) {
  const b = { ...bundle };
  b.deviceId = b.deviceId || DEV.deviceId;
  log(`[gw] 全链登录（账号 ${account.game_user}）`);

  // 1. queryPackageConfig（设备注册；响应根级 userParams.uuid 是服务端下发的一次性 uuid，
  //    客户端自生成的 uuid 会被 queryInitParams 拒掉：params is null）
  const r0 = await P.post(P.API_HOST, "/pack/queryPackageConfig", {
    packageName: P.PKG, language: "zh", platform: "android", userParams: true,
    sysLanguage: "zh_CN", userLanguage: "", simCountryCode: "CN", networkCountryCode: "CN",
    version: "1003004", deviceId: b.deviceId, lastTimeGameId: "",
    session0: b.session0 || P.session0(), timeZone: "8", egretNativeSupportVersion: "2.0.3",
    equipmentInfo: {
      equipmentModel: DEV.model, equipmentBrand: DEV.brand, os: "android",
      osVersion: DEV.os_version, cpuType: DEV.cpu, ram: "3482",
      screenHeight: "1920", screenWidth: "1080", netWorkType: "wifi",
    },
    humeChannel: "",
  }, { "content-type": "application/json;charset=UTF-8", "accept-encoding": "gzip", "user-agent": "okhttp/4.12.0" });
  let issued = null;
  try { issued = JSON.parse(r0.body).userParams?.uuid || null; } catch {}
  // 每次全链都用新下发的 uuid（旧的可能已消费）
  b.uuid = issued || b.uuid;
  if (!b.uuid) {
    const e = new Error("qpc 未下发 uuid 且账号无缓存 uuid，无法登录");
    e.code = "GATEWAY_NEED_UUID";
    throw e;
  }
  log(`[gw] qpc OK uuid=${b.uuid}`);

  // 2. queryInitParams（uuid 在此登记，game/login 还要用同一个）
  const r1 = await P.post(P.API_HOST, `/game/queryInitParams/mdcl/c${P.CHN_ID}/mdgid/${P.GAME_ID}/env/prod`,
    { uuid: b.uuid, lang: "zh" });
  const j1 = JSON.parse(r1.body);
  if (j1.status !== "success") {
    const e = new Error("queryInitParams 失败：" + (j1.msg || r1.body.slice(0, 120)));
    e.code = "GATEWAY_UUID_CONSUMED";
    throw e;
  }
  b.session0 = j1.data.session0;
  log(`[gw] queryInitParams OK session0=${b.session0}`);

  // 3. account/login/username/v5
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
    name: account.game_user, value: Buffer.from(account.game_pass, "utf8").toString("base64"),
    showVerEighteenAgeTips: false,
    simCountryCode: "CN", networkCountryCode: "CN", sysLanguage: "zh_CN",
  };
  loginData.fullSignature = crypto.createHmac("sha256", b.deviceId).update(buildCanonical(loginData)).digest("hex");
  const r2 = await P.post(P.MOAC_HOST, "/account/login/username/v5",
    { timestamp: Number(ts), data: P.v5Encrypt(JSON.stringify(loginData), key) },
    { token: "", lang: "zh", deviceid: b.deviceId, appid: P.APP_ID, packagename: P.PKG,
      platform: "Android", version: "v1.3.4", nonce, requestsecurityivversion: "1" });
  const j2 = JSON.parse(r2.body);
  if (!j2.encryptData) {
    const e = new Error("账号登录失败：" + r2.body.slice(0, 200));
    e.code = "GATEWAY_BAD_CREDENTIAL";
    throw e;
  }
  const acc = JSON.parse(P.v5Decrypt(j2.encryptData, key)).data;
  b.v5AccountId = acc.accountId; // v5 侧 id，仅日志用；ws 登录用 gw 下发的 acc.id
  b.accountToken = acc.token;
  b.open_id = acc.open_id || b.open_id;
  log(`[gw] 账号登录 OK v5AccountId=${acc.accountId}`);

  // 4. game/login → 302 URL
  const s1 = P.session1();
  const appInfo = {
    _ip: acc.ip || "", _os: "android", _ram: "3482", _os_version: DEV.os_version,
    _cpu_type: DEV.cpu, _time_zone: "8", _game_platform: "mobilegame",
    _game_version: "480.0.27", _sdk_version: "7.0.183",
    _screen_height: 1920, _screen_width: 1080, _network_type: "wifi",
    _package_version: "1.3.4", _native_version: "1.3.4",
    _equipment_model: DEV.model.toLowerCase(), _equipment_brand: DEV.brand,
    _deviceId: b.deviceId, _equipment_language: "zh", _runtime_language: "zh",
  };
  const r3 = await P.post(P.API_HOST, `/game/login/mdcl/c${P.CHN_ID}/mdgid/${P.GAME_ID}/env/prod`, {
    content: acc.content, timestamp: acc.timestamp, signature: acc.signature,
    loginType: "account", appId: acc.appId, apiVersion: acc.apiVersion,
    isNewDevice: true, hotCloudData: '""', deeplinkUrl: "",
    packageId: "495", lang: "zh", session1: s1, appInfo: JSON.stringify(appInfo), uuid: b.uuid,
  });
  const j3 = JSON.parse(r3.body);
  if (j3.status !== "success") {
    const e = new Error("game/login 失败：" + r3.body.slice(0, 200));
    e.code = "GATEWAY_GAME_LOGIN";
    throw e;
  }
  const mTok = j3.url.match(/[?&]token=([^&]+)/);
  const mOpen = j3.url.match(/[?&]open_id=([^&]+)/);
  b.rpToken = decodeURIComponent(mTok[1]);
  b.open_id = mOpen ? mOpen[1] : b.open_id;
  log(`[gw] game/login OK rpToken=${b.rpToken.slice(0, 8)}…`);

  // 5. gw index.login → gsToken
  const gwBody = P.moPacket("index.login", {
    sdkId: 10000, chnId: P.CHN_ID,
    params: {
      token: b.rpToken, open_id: b.open_id, reportDataGeted: { reyun: {} },
      isNewDevice: true, content: j3.data.content, zoneCode: "ys",
      appVersion: "1.3.4", packageId: 495, $ms: Date.now(),
    },
    msBeforeLogin: now - 15000, msAfterLogin: Date.now(),
    osType: 2, deviceId: b.deviceId, isSimulator: 0, clientVersion: "480.0.27",
  }, null);
  const r5 = await P.post(P.GW_HOST, "/gw", gwBody, { "content-type": "application/json" });
  const j5 = JSON.parse(r5.body);
  const other = (j5.v && j5.v.$other) || {};
  if (!other.token) {
    const e = new Error("gw index.login 无 token：" + r5.body.slice(0, 200));
    e.code = "GATEWAY_GW_LOGIN";
    throw e;
  }
  b.gsToken = other.token;
  b.gsIdx = (j5.v.$gsTot && j5.v.$gsTot.list[0] && j5.v.$gsTot.list[0].idx) || account.server_index || 1;
  // ws index.login 的 aid 必须用 gw 响应里的 acc.id（平台账号 id）；
  // v5 登录返回的 accountId 是另一套 id，用它连 gs 会被拒（空数据/不在允许范围）
  b.aid = (j5.v.acc && j5.v.acc.id) || b.aid;
  log(`[gw] gw index.login OK gsToken=${b.gsToken.slice(0, 8)}… gsIdx=${b.gsIdx} aid=${b.aid}`);

  // 6. index.getGsInfoList → 该服真实 gs 主机。每个服的 gs 主机不同，硬编码会连错，
  //    连到不服务本服的 gs 会被拒："[gs:xxxx]不在当前应用允许范围内"
  try {
    const rg = await P.post(P.GW_HOST, "/gw",
      P.moPacket("index.getGsInfoList", { aid: b.aid, idx: b.gsIdx, chnId: P.CHN_ID }, b.gsToken),
      { "content-type": "application/json" });
    const jg = JSON.parse(rg.body);
    const tot = (jg.v && (jg.v.$gsTot || jg.v["6"])) || {};
    const list = tot.gsInfoList || tot["2"] || [];
    // IGsInfo: 0=host 1=port 2=port_ssl 4=status；wss 走 port_ssl
    const pick = list.find((g) => (g.status ?? g["4"]) === 1) || list[0];
    if (pick && (pick.host ?? pick["0"])) {
      b.gsHost = pick.host ?? pick["0"];
      b.gsPort = pick.port_ssl ?? pick["2"];
      log(`[gw] gs 主机 ${b.gsHost}:${b.gsPort}（getGsInfoList，共 ${list.length} 个）`);
    }
  } catch (e) {
    log(`[gw] getGsInfoList 失败（${e.message}），gs 主机用默认值`);
  }
  b.uuidConsumed = true; // uuid 已消费，标记
  return b;
}

/* ---------------------------------------------------- gs WebSocket 会话 */

/** 会话级失效文案：命中即整条连接作废，交给引擎重连（不是业务拒绝，重试同一条 op 没意义） */
const SESSION_EXPIRED_RE =
  /会话已过期|请重新登录|重新登录|登录已失效|会话失效|登录失效|登录超时|未登录|账号已在别处登录|被顶号|token\s*(?:无效|失效|过期)|session\s*(?:expired|invalid)/i;

/**
 * 服务端频控/风控码（实测，两种语义完全不同，必须分开处理）：
 *
 *   A. 带 args[0]（解禁时间戳 ms）→ 账号级封禁
 *      出现在 index.login 阶段，表现就是「怎么登录都登录不了」。
 *      绝不能立刻全链重登——每次重登本身就是一次登录请求，会把封禁窗口往后续，越试越久。
 *      处理：关连接、等到 args[0]、期间一个请求都不发。
 *
 *   B. 不带 args → 单接口限流（op 级）
 *      实测 pearl.getRecommendList / pearl.getHireMyLog 连打几次就吃 97777 且无 args，
 *      而这时连接本身是好的，别的 op 照常能用。
 *      旧实现一律按 A 处理（ready=false + close），结果一个 op 被限流就把整轮模块全废掉，
 *      后面每个 op 都是 "session not ready"，看起来像「珍珠功能全坏」。
 *      处理：只拒这一个请求，连接保留；把这个 op 记进冷却表，冷却期内直接跳过不再发。
 */
const RATE_LIMIT_CODES = new Set([97777, 97778]);

/** op 级限流冷却时长：服务端不告诉我们要等多久，取实测可恢复的下限 */
const RATE_LIMIT_OP_COOLDOWN = 60 * 1000;

/**
 * 解析频控回包。
 * @param raw  服务端 m 字段
 * @param op   触发限流的 op 名（op 级冷却需要）
 */
function rateLimitError(raw, op) {
  const until = Array.isArray(raw && raw.args) && Number(raw.args[0]) > 0 ? Number(raw.args[0]) : 0;
  const scope = until ? "login" : "op";
  const waitSec = until ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : Math.ceil(RATE_LIMIT_OP_COOLDOWN / 1000);
  const text = scope === "login"
    ? `服务端频控(code ${raw.code})，解禁时间 ${new Date(until).toLocaleTimeString("zh-CN", { hour12: false })}（约 ${waitSec}s 后）`
    : `服务端频控(code ${raw.code})，账号静默期${op ? "（" + op + " 触发）" : ""}，冷却 ${waitSec}s`;
  return Object.assign(new Error(text), { code: "GS_RATE_LIMIT", scope, until, op, detail: raw });
}

class GsSession extends EventEmitter {
  constructor(bundle, log) {
    super();
    this.b = bundle;
    this.log = log;
    this.ws = null;
    this.pending = new Map(); // k → {resolve, reject, timer, op}
    this.seq = 0;
    this.ready = false;
    // 软限流状态（97777 无 args）：{until, strikes}。
    // 账号级静默期，strikes 用来做指数退避——连续撞墙说明服务端窗口比我们猜的长。
    this.softLimit = { until: 0, strikes: 0 };
  }

  async connect() {
    // 频控窗口内直接拒绝：连上去也只会再吃一次 97778，而且每次尝试都在给封禁续期
    if (this.rateLimitedUntil && Date.now() < this.rateLimitedUntil) {
      throw rateLimitError({ code: 97778, args: [this.rateLimitedUntil] });
    }
    try { this.ws?.close?.(); } catch { /* 旧连接可能已断 */ }
    this.ready = false;
    const url = `wss://${this.b.gsHost || "hy2gnhf128.babigame.cn"}:${this.b.gsPort || 55975}/?sgid=${this.b.gsIdx}`;
    this.log(`[gw] ws 连接 ${url}`);
    this.ws = new MiniWS(url, {
      headers: {
        Origin: `https://${this.b.gsHost || "hy2gnhf128.babigame.cn"}:${this.b.gsPort || 55975}`,
        "User-Agent": "okhttp/3.12.14-SNAPSHOT",
        "Accept-Encoding": "gzip",
      },
    });
    await this.ws.connect();
    this.ws.on("message", (payload, isBinary) => this._onMessage(payload, isBinary));
    this.ws.on("close", () => { this.ready = false; this._failPending("ws closed"); this.emit("close"); });
    // 'error' 事件没有监听者时 Node 会直接抛崩进程（DNS 瞬时失败就中招）：
    // 只记日志 + 唤睡挂起请求，有外部监听者才转发
    this.ws.on("error", (e) => {
      this.log(`[gw] ws 错误：${e.message}`);
      this._failPending("ws error: " + e.message);
      if (this.listenerCount("error")) this.emit("error", e);
    });

    // index.login
    const k = "ws|" + Date.now() + "|" + (10 + Math.floor(Math.random() * 90));
    const loginResp = this._register(k, 20000, "index.login");
    this.ws.send(P.wsPacket("index.login", {
      aid: this.b.aid, gsIdx: this.b.gsIdx, token: this.b.gsToken,
      osType: 2, isNative: true, deviceId: this.b.deviceId, isSimulator: 0,
      deviceInfo: {
        osType: "Android", deviceId: this.b.deviceId, isEmulator: false, osVersion: "7.1.2",
        brand: "samsung", model: "SM-G988N", networkType: "wifi", sysLanguage: "zh",
        screenWidthPx: 1080, screenHeightPx: 1920, deviceType: "Phone", appVersion: "1.3.4",
      },
      inviter: {}, version: "480.0.27", area: "cn", chnId: P.CHN_ID,
    }, null, k));
    const v = await loginResp;
    // 服务端对无效 token 不报错、只回空数据（0 块）——必须识别，否则上层拿到空会话以为登录成功
    if (!v || Object.keys(v).length < 3) {
      const e = new Error(`index.login 返回空数据（${Object.keys(v || {}).length} 块），token 无效或票据不完整`);
      e.code = "GATEWAY_EMPTY_LOGIN";
      throw e;
    }
    this.ready = true;
    this.loginData = v; // 保存首次全量登录状态（数据解码用）
    this.log(`[gw] index.login OK（${Object.keys(v || {}).length} 个数据块）`);
    return v;
  }

  _register(k, timeoutMs, op) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(k); reject(new Error("timeout: " + k)); }, timeoutMs || 15000);
      this.pending.set(k, { resolve, reject, timer, op });
    });
  }

  _failPending(reason) {
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(reason)); }
    this.pending.clear();
  }

  _onMessage(payload, isBinary) {
    if (isBinary) { this.emit("push", payload); return; } // mo.PKG 推送（bst/sysMsg）
    const t = payload.toString("utf8");
    if (t === '"connectionEnabled"') return;
    let j;
    try { j = JSON.parse(t); } catch { return; }
    if (j && j.e === "response") {
      const k = j.d && j.d.k;
      const p = this.pending.get(k);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(k);
        const v = j.d.v || {};
        // 5000 = 令牌陈旧 / 反外挂：业务接口「未执行」，回显 ifaceName/ifaceArgs。
        // 旧实现只在 v 为空时才判错，回显时 v 非空 → 把「没执行」当成功，
        // 模块一直假装成功、且永远不会触发换票，表现为「账户不种植、留空地」。
        const mCode = j.d.m && j.d.m.code;
        const isEcho = v && typeof v === "object" && typeof v.ifaceName === "string";
        // 频控判定必须在 5000 之前：带解禁时间的属于账号级封禁，不带的是单接口限流。
        // 两者处理方式相反——前者必须断连干等，后者断连反而把还能用的连接一起废掉。
        if (RATE_LIMIT_CODES.has(Number(mCode))) {
          const err = rateLimitError(j.d.m, p.op);
          if (err.scope === "login") {
            this.rateLimitedUntil = err.until;
            this.ready = false;
            try { this.ws?.close?.(); } catch { /* 已断 */ }
            this._failPending("rate limited: " + err.message);
          } else {
            // 账号级软限流：连接留着，整个账号进静默期。
            // 指数退避：连续撞墙（strikes 递增）说明服务端窗口比初始猜测长，
            // 60s → 120s → 240s → 480s 封顶，成功跑通一次业务 op 后归零。
            this.softLimit.strikes = Math.min(4, (this.softLimit.strikes || 0) + 1);
            const cool = Math.min(RATE_LIMIT_OP_COOLDOWN * 2 ** (this.softLimit.strikes - 1), 8 * 60 * 1000);
            this.softLimit.until = Date.now() + cool;
            this.log(`[gw] ${p.op} 触发账号级限流，静默 ${Math.round(cool / 1000)}s（第 ${this.softLimit.strikes} 次，连接保留）`);
          }
          p.reject(err);
          return;
        }
        if (mCode === 5000) {
          const text = (j.d.m && (j.d.m.msg || j.d.m.message)) || "业务接口被拒(code 5000)";
          this.staleSession = true;
          this.ready = false;
          try { this.ws?.close?.(); } catch { /* 已断 */ }
          this._failPending("stale session: " + text);
          p.reject(Object.assign(new Error("业务接口被拒(令牌陈旧/反外挂)：" + text), { code: "GS_STALE_SESSION", detail: j.d.m }));
          return;
        }
        // 服务端业务拒绝：v 为空，或回显 ifaceName（如 90003「路由参数有误」= op 名不存在）。
        // 注意这类不是令牌问题，不能触发换票，按普通业务拒绝抛出。
        if (j.d.m && (Object.keys(v).length === 0 || isEcho)) {
          // d.m 有时是对象（如 {code,msg}），统一转成可读文本，别让上层看到 [object Object]
          const raw = j.d.m;
          const text = typeof raw === "string" ? raw
            : (raw && typeof raw === "object")
              ? (raw.msg || raw.message || raw.reason || JSON.stringify(raw))
              : String(raw);
          // 会话级失效（被顶号 / gsToken 过期）：整个连接作废，让引擎走重连，
          // 否则上层每个 op 都会收到同一句拒绝，日志刷屏且永远不会自己恢复。
          if (SESSION_EXPIRED_RE.test(text)) {
            this.ready = false;
            try { this.ws?.close?.(); } catch { /* 已断 */ }
            this._failPending("session expired: " + text);
            p.reject(Object.assign(new Error(text), { code: "GS_SESSION_EXPIRED", detail: raw }));
            return;
          }
          p.reject(Object.assign(new Error(text), { code: "GS_REJECT", detail: raw }));
        } else {
          p.resolve(v);
        }
      } else {
        this.emit("event", j.d);
      }
    } else if (j && j.e === "request") {
      this.emit("push", t); // 服务端主动请求
    }
  }

  // 业务调用：session.send("butler.execCal", {})
  send(op, payload = {}, timeoutMs = 15000) {
    // 连接已作废：立刻用 GS_SESSION_EXPIRED 拒掉，让模块中断而不是逐条刷「not ready」
    if (!this.ready) {
      return Promise.reject(Object.assign(new Error("session not ready"), { code: "GS_SESSION_EXPIRED" }));
    }
    // 软限流静默期：97777 是账号级的（实测一个 op 被拒后，同账号后续 op 全部被拒），
    // 静默期内一个请求都不发——每个撞上去的请求都会让服务端把窗口往后推。
    // 直接按业务拒绝返回，模块跳过该步继续跑下一步，不中断整轮、不断连接。
    if (this.softLimit.until > Date.now()) {
      const left = Math.ceil((this.softLimit.until - Date.now()) / 1000);
      return Promise.reject(Object.assign(
        new Error(`服务端频控(code 97777)，账号静默期剩 ${left}s（${op} 未发送）`),
        { code: "GS_RATE_LIMIT", scope: "op", until: 0, op },
      ));
    }
    const k = "ws|" + Date.now() + "|" + (10 + Math.floor(Math.random() * 90));
    const tk = this.b.gsToken + "|" + this.b.gsIdx;
    const p = this._register(k, timeoutMs, op);
    this.ws.send(P.wsPacket(op, payload, tk, k));
    // 把回包数据块合并进 loginData —— 真实客户端就是这么做的。
    // 旧实现只存登录瞬间快照，模块读 loginData 判断状态永远是旧的，
    // 于是「refresh 拿到了新数据却不用、按旧状态决策」，表现为功能无效。
    return p.then((v) => {
      this._applyBlocks(v);
      // 业务真的跑通了 = 限流窗口已过，退避计数归零，下次从 60s 起算
      if (this.softLimit.strikes) this.softLimit.strikes = 0;
      return v;
    });
  }

  /** 把一次 op 回包的数据块深合并进 loginData（部分块只含变更项，必须深合并而非覆盖） */
  _applyBlocks(v) {
    if (!v || typeof v !== "object") return;
    if (!this.loginData) { this.loginData = v; return; }
    for (const k of Object.keys(v)) {
      if (k === "ifaceName" || k === "ifaceArgs") continue;
      this.loginData[k] = deepMerge(this.loginData[k], v[k]);
    }
  }

  close() {
    try { this.ws.close(); } catch {}
    this.ready = false;
  }
}

// 极简 EventEmitter 兼容层已改为直接使用 node:events

/**
 * 给 session 挂上「重连失败 → 全链刷新票据 → 再连」的能力。
 * 引擎只需要调 session.connect()，不用关心是 ws 断了还是 gsToken 过期了。
 */
function attachRelogin(session, account, log) {
  const raw = GsSession.prototype.connect;
  session.connect = async function () {
    // 令牌陈旧（业务 op 被 5000 拒）：旧 gsToken 仍能 index.login（只读），
    // 直接重连会「成功」但业务 op 继续 5000，永远恢复不了。必须强制全链换新票。
    if (this.staleSession) {
      this.staleSession = false;
      log("[gw] 令牌陈旧，强制全链刷新票据");
      const nb = await fullChain(account, log, { ...this.b });
      this.b = nb;
      this.bundle = nb;
      return await raw.call(this);
    }
    try {
      return await raw.call(this);
    } catch (e) {
      // 频控不是票据问题：换票只会再撞一次墙，并把封禁窗口往后推
      if (e.code === "GS_RATE_LIMIT") throw e;
      log(`[gw] 重连失败（${e.message}），全链刷新票据`);
      const nb = await fullChain(account, log, { ...this.b });
      this.b = nb;
      this.bundle = nb;
      return await raw.call(this);
    }
  };
  return session;
}

/* ----------------------------------------------- 网关工厂（接入 engine） */
async function createGateway({ account, log, bundle, watchDir }) {
  let b = bundle ? { ...bundle } : {};

  // 从抓包目录热更新 token（游戏在跑时自动续期）。
  // 注意：抓包目录里是「手机上当前账号」的 token，只能回填给 aid 相同的账号，
  // 否则会把 A 账号的 token 写进 B 账号（多账号站必踩的坑）。
  if (watchDir) {
    const fresh = readLatestTokens(watchDir);
    if (fresh.gsToken && b.aid && fresh.aid && fresh.aid === b.aid) b.gsToken = fresh.gsToken;
    if (fresh.rpToken && b.aid && fresh.aid && fresh.aid === b.aid) b.rpToken = fresh.rpToken;
  }

  // 票据不完整（缺 aid/gsIdx/deviceId 的残票）或没有 gsToken → 直接全链，
  // 别拿残票去连（服务端不报错、只回 0 块，表现为"数据全空"）
  const need = ["gsToken", "aid", "gsIdx", "deviceId"];
  const complete = need.every((k) => b[k] !== undefined && b[k] !== null && b[k] !== "");
  if (!complete) {
    log("[gw] 缓存票据不完整，走全链登录");
    b = await fullChain(account, log, b);
  }

  const session = new GsSession(b, log);
  try {
    await session.connect();
  } catch (e) {
    // 频控：全链刷新也是登录请求，越刷越久，直接抛给上层等解禁
    if (e.code === "GS_RATE_LIMIT") {
      log(`[gw] ${e.message}，本账号暂停登录`);
      throw e;
    }
    // token 失效/残票 → 全链刷新后重连
    log(`[gw] ws 登录失败（${e.message}），走全链刷新`);
    b = await fullChain(account, log, b);
    const s2 = new GsSession(b, log);
    await s2.connect();
    s2.bundle = b;
    return attachRelogin(s2, account, log);
  }
  session.bundle = b;
  // 业务探针：旧 gsToken 可能只读放行（index.login 成功）但业务 op 被 5000 拒，
  // 提前探一次，避免第一轮模块全部「假成功、空地」。探针被拒则全链换票重连。
  try {
    await session.send("usrLand.refresh", {}, 10000);
  } catch (e) {
    if (e.code === "GS_STALE_SESSION") {
      log("[gw] 业务探针被拒(5000)，全链换新票");
      try { session.close(); } catch {}
      b = await fullChain(account, log, b);
      const s3 = new GsSession(b, log);
      await s3.connect();
      s3.bundle = b;
      return attachRelogin(s3, account, log);
    }
    /* 其它业务拒绝/超时不影响连接可用性 */
    if (e.code === "GS_RATE_LIMIT") {
      log(`[gw] 业务探针被限流（${e.scope === "op" ? "账号静默期，本轮先不换票" : "登录封禁"}）`);
    }
  }
  return attachRelogin(session, account, log);
}

// 从 mitm 抓包读最新 token（与 idle.js 同源）
function readLatestTokens(dir) {
  const out = {};
  try {
    const wsFile = path.join(dir, "gs-ws.jsonl");
    const lines = fs.readFileSync(wsFile, "utf8").trim().split("\n").map(JSON.parse);
    for (let i = lines.length - 1; i >= 0; i--) {
      const r = lines[i];
      if (r.event === "ws_msg" && r.from_client && r.text && r.text.includes("$#|#$")) {
        const inner = JSON.parse(r.text.slice(r.text.indexOf("$#|#$") + 5));
        const plain = JSON.parse(P.deCharCode(inner.d.p.a));
        if ((plain[0] === "index.login" || plain[0] === "index.reLogin") && plain[1] && plain[1].token) {
          out.gsToken = plain[1].token;
          out.aid = plain[1].aid; // 令牌归属的账号，用于防跨账号污染
          break;
        }
      }
    }
  } catch {}
  try {
    const httpFile = path.join(dir, "game-login.jsonl");
    const lines = fs.readFileSync(httpFile, "utf8").trim().split("\n").map(JSON.parse);
    for (let i = lines.length - 1; i >= 0; i--) {
      const r = lines[i];
      if (r.url && r.url.includes("/game/login/") && r.resp_body) {
        const m = r.resp_body.match(/[?&]token=([^&]+)/);
        if (m) { out.rpToken = decodeURIComponent(m[1]); break; }
      }
    }
  } catch {}
  return out;
}

module.exports = { createGateway, fullChain, readLatestTokens, GsSession, DEV, SESSION_EXPIRED_RE, RATE_LIMIT_CODES, RATE_LIMIT_OP_COOLDOWN, rateLimitError };
