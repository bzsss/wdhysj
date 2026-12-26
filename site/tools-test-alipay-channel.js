"use strict";
/**
 * tools-test-alipay-channel.js — 支付宝渠道接入离线回归（不联网、不登录游戏）
 *
 * 覆盖：
 *  - channels：渠道归一、凭据文本解析（cURL/Cookie/Header/JSON）、HAR 解析、渠道识别、渠道→码匹配
 *  - gateway-alipay：gw 包（sign/a）编码、gs ws 登录参数（官方 vs 支付宝）
 *  - redeemcodes：码按账号渠道过滤（unusedCodesForAccount / shouldTry / listForAccount）
 * 用临时账号 id + 唯一测试码，测后清理，不污染真实账号/码表。
 */
const assert = require("assert");
const ch = require("./lib/channels");
const P = require("./lib/proto");
const { buildGsLoginArgs } = require("./lib/gateway-v2");
const { gwPacket } = require("./lib/gateway-alipay");
const { q, db } = require("./lib/db");

let passed = 0;
const ok = (cond, name) => { if (!cond) throw new Error("FAIL " + name); passed++; console.log("  ✓ " + name); };

/* ---------------- channels：渠道归一 ---------------- */
ok(ch.normalizeChannel("alipay") === "alipay" && ch.normalizeChannel("zfb") === "alipay", "normalizeChannel 识别 alipay/zfb");
ok(ch.normalizeChannel("weichatapp") === "official" && ch.normalizeChannel(undefined) === "official", "历史 weichatapp / 空值 → official");
ok(ch.channelDef("alipay").chnId === 538 && ch.channelDef("alipay").gameId === 163, "支付宝渠道常量 538/163");
ok(ch.channelDef("alipay").pkg === "cn.hysj.zfb.minigame" && ch.channelDef("alipay").appId === "2021004163668677", "支付宝包名/appId");

/* ---------------- channels：凭据文本解析 ---------------- */
const curl = String.raw`curl "https://hygnhmzfb.babigame.cn/gw" ^
  -H "Cookie: bigfish_ctoken_abcd=ctoken-from-cookie; _openid=open-id-1; userId=2088123456789012" ^
  -H "x-game-token-pcweb: pc-token-1" ^
  -H "x-babigame-token: babi-token-1"
PC_USER_ID=2088123456789012`;
const c1 = ch.parseCredentialText(curl);
ok(c1.CTOKEN === "ctoken-from-cookie", "cURL: CTOKEN 来自 bigfish_ctoken* Cookie");
ok(c1.PC_USER_ID === "2088123456789012", "cURL: PC_USER_ID 来自 userId Cookie / 显式赋值");
ok(c1.PC_TOKEN === "pc-token-1", "cURL: PC_TOKEN 来自 x-game-token-pcweb");
ok(c1.BABI_TOKEN === "babi-token-1", "cURL: BABI_TOKEN 来自 x-babigame-token");
ok(c1.OPEN_ID === "open-id-1", "cURL: OPEN_ID 来自 _openid Cookie");
ok(ch.missingAlipayFields(c1).length === 0, "cURL 解析后 5 个字段齐全");

/* ---------------- channels：HAR 解析 ---------------- */
const har = {
  log: {
    entries: [
      {
        request: {
          url: "https://webgwmobiler.alipay.com/gamecenterhome/svc/queryPcGameAuthInfo/st?ctoken=ctoken-har-query",
          headers: [
            { name: "x-game-token-pcweb", value: "pc-token-har" },
            { name: "x-game-uid-pcweb", value: "2088000000000000" },
          ],
          cookies: [
            { name: "bigfish_ctoken_123", value: "ctoken-har" },
            { name: "_openid", value: "open-har" },
          ],
        },
      },
      {
        request: {
          url: "https://hygnhmzfb.babigame.cn/gw",
          headers: [{ name: "x-babigame-token", value: "babi-token-har" }],
        },
      },
    ],
  },
};
const h1 = ch.parseHar(JSON.stringify(har));
ok(h1.ok === true && h1.entries === 2, "HAR 解析成功并统计 entries");
ok(h1.channel === "alipay", "HAR 渠道识别为 alipay（wanyiwan/alipay 域）");
ok(h1.credentials.CTOKEN === "ctoken-har-query", "HAR: ctoken 优先取 URL query（先出现者）");
ok(h1.credentials.PC_TOKEN === "pc-token-har", "HAR: PC_TOKEN 来自 x-game-token-pcweb");
ok(h1.credentials.PC_USER_ID === "2088000000000000", "HAR: PC_USER_ID 来自 x-game-uid-pcweb");
ok(h1.credentials.BABI_TOKEN === "babi-token-har", "HAR: BABI_TOKEN 来自 x-babigame-token");
ok(h1.credentials.OPEN_ID === "open-har", "HAR: OPEN_ID 来自 _openid Cookie");
ok(h1.complete === true && h1.missing.length === 0, "HAR 解析 5 字段齐全");
ok(ch.parseHar("not-json").ok === false, "非 JSON HAR 返回 ok:false");
ok(ch.parseHar({ foo: 1 }).ok === false, "缺 log.entries 的 HAR 返回 ok:false");
ok(ch.detectHarChannel(["moac.babigame.cn", "api.babigame.cn"]) === "official", "官服域名 → official");

/* ---------------- channels：码渠道匹配 ---------------- */
ok(ch.channelAllowsCode("official", "all") && ch.channelAllowsCode("official", "official"), "官服账号可兑 全渠道/官服 码");
ok(!ch.channelAllowsCode("official", "alipay"), "官服账号不可兑 支付宝专属码");
ok(ch.channelAllowsCode("alipay", "all") && ch.channelAllowsCode("alipay", "alipay"), "支付宝账号可兑 全渠道/支付宝 码");
ok(!ch.channelAllowsCode("alipay", "official") && !ch.channelAllowsCode("alipay", "douyin"), "支付宝账号不可兑 官服/抖音 专属码");

/* ---------------- gateway-alipay：gw 包与 ws 登录参数 ---------------- */
const pkt = gwPacket("gw.index.login", { sdkId: 10000 }, null);
const decoded = JSON.parse(P.deCharCode(pkt.a));
ok(decoded[0] === "index.login" && decoded[1].sdkId === 10000 && decoded[2] === null, "gwPacket: action 去前缀 + 参数 + null token");
ok(pkt.sign === P.moSign(pkt.a), "gwPacket: sign = md5(a + smallaitt)");

const officialArgs = buildGsLoginArgs({ aid: 1, gsIdx: 2, gsToken: "t", deviceId: "dev" }, "official");
const alipayArgs = buildGsLoginArgs({ aid: 1, gsIdx: 2, gsToken: "t", deviceId: "pc-web", appVersion: "351.0.2" }, "alipay");
ok(officialArgs.osType === 2 && officialArgs.isNative === true && officialArgs.chnId === 459, "官服 ws 登录参数不变（osType 2 / chnId 459）");
ok(alipayArgs.osType === 0 && alipayArgs.isNative === false && alipayArgs.deviceId === "pc-web", "支付宝 ws 登录参数（osType 0 / pc-web）");
ok(alipayArgs.deviceInfo.appVersion === "351.0.2" && alipayArgs.chnId === undefined, "支付宝 ws 登录参数带 appVersion、无 chnId");

/* ---------------- gateway-alipay：完整登录链（mock fetch） ---------------- */
async function testAlipayChain() {
  const { alipayFullChain, readAlipayCredentials } = require("./lib/gateway-alipay");
  const creds = { CTOKEN: "ct-1", PC_USER_ID: "u-1", PC_TOKEN: "pt-1", BABI_TOKEN: "bt-1", OPEN_ID: "oid-1" };
  const account = { id: 1, channel: "alipay", alipay_creds: JSON.stringify(creds), server_index: null };

  let threw = null;
  try { readAlipayCredentials({ alipay_creds: JSON.stringify({ CTOKEN: "only" }) }); } catch (e) { threw = e; }
  ok(threw && threw.code === "ALIPAY_BAD_CREDENTIAL", "凭据缺字段时 readAlipayCredentials 抛 ALIPAY_BAD_CREDENTIAL");

  const seq = [
    { data: { authCode: "AUTH-CODE" } }, // 1 webgw
    { errorCode: 0, data: { yxtGame: "wdhysj", yxtChannel: "myxyx", yxtUserId: "yxt-u", yxtLoginTime: 123, yxtSign: "sig", yxtChannelUserId: "yxt-c" } }, // 2 yxt
    { data: { userParams: JSON.stringify({ appVersion: "351.0.2", packageId: 520, zoneCode: "my" }) } }, // 3 pack init
    { data: { content: "GAME-CONTENT" } }, // 4 game/login
    { v: { $other: { token: "gw-token-1" }, acc: { id: 777, lastGsIdx: 888 } } }, // 5 gw index.login
    { v: { $gsTot: { gsInfoList: [{ idx: 888, host: "gs.example.com", port_ssl: 12345, status: 1 }] } } }, // 6 getGsInfoList
  ];
  const origFetch = global.fetch;
  const reqs = [];
  global.fetch = async (url, init) => {
    reqs.push({ url: String(url), init });
    const payload = seq[reqs.length - 1];
    if (!payload) throw new Error("unexpected fetch #" + reqs.length + " " + url);
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  };
  let bundle = null;
  try {
    bundle = await alipayFullChain(account, () => {}, {}, {});
  } finally {
    global.fetch = origFetch;
  }
  ok(reqs.length === 6, "支付宝登录链共 6 个请求");
  ok(/webgwmobiler\.alipay\.com.*queryPcGameAuthInfo.*ctoken=ct-1/.test(reqs[0].url), "1) webgw queryPcGameAuthInfo 带 ctoken");
  ok(reqs[0].init.headers["x-game-token-pcweb"] === "pt-1" && reqs[0].init.headers["x-game-uid-pcweb"] === "u-1", "1) webgw 头带 PC_TOKEN / PC_USER_ID");
  ok(reqs[1].url.includes("h5sdk.hnycgames.cn/Channel/login/yxtGame/wdhysj") && String(reqs[1].init.body).includes("authCode=AUTH-CODE"), "2) yxt 登录传 authCode");
  ok(reqs[2].url.includes("apizfbfast.babigame.cn/pack/init/packageName/cn.hysj.zfb.minigame"), "3) pack init 用支付宝包名");
  ok(reqs[3].url.includes("/game/login/mdcl/c538/mdgid/163/env/prod") && JSON.parse(reqs[3].init.body).yxtSign === "sig", "4) game/login 用 538/163 + yxt 字段");
  ok(reqs[4].url === "https://hygnhmzfb.babigame.cn/gw" && reqs[4].init.headers["content-type"] === "application/x-www-form-urlencoded", "5) gw index.login 走 form-urlencoded");
  ok(bundle.gsToken === "gw-token-1" && bundle.aid === 777 && bundle.gsIdx === 888, "5) bundle 带 gwToken / aid / gsIdx(lastGsIdx)");
  ok(bundle.gsHost === "gs.example.com" && bundle.gsPort === 12345 && bundle.channel === "alipay", "6) bundle 带 gs 地址与渠道");
  ok(bundle.appVersion === "351.0.2" && bundle.packageId === 520 && bundle.zoneCode === "my", "3) bundle 带 pack init 的 appVersion/packageId/zoneCode");
}

/* ---------------- redeemcodes：按账号渠道过滤 ---------------- */
const RC = require("./lib/redeemcodes");
// 注意：兑换码 CODE_RE 只允许中文/字母/数字（2-40 字），测试码 TAG 不能带下划线
const TAG = "支付宝测试" + Date.now().toString(36);
const codes = {
  alipay: `${TAG}支付宝专属码`,
  official: `${TAG}官服专属码`,
  all: `${TAG}全渠道通用码`,
};
let userId = 0;
let accAlipay = 0;
let accOfficial = 0;
function cleanup() {
  for (const c of Object.values(codes)) {
    db.prepare("DELETE FROM game_redeem_attempts WHERE code = ?").run(c);
    db.prepare("DELETE FROM game_redeem_codes WHERE code = ?").run(c);
  }
  if (accAlipay) db.prepare("DELETE FROM accounts WHERE id = ?").run(accAlipay);
  if (accOfficial) db.prepare("DELETE FROM accounts WHERE id = ?").run(accOfficial);
  if (userId) db.prepare("DELETE FROM users WHERE id = ?").run(userId);
}
cleanup();
try {
  userId = Number(q.insertUser.run(TAG, "x", "user", 0, Date.now()).lastInsertRowid);
  accOfficial = Number(q.insertAccount.run(userId, "official-test", TAG + ":official", "", "official", null, Date.now()).lastInsertRowid);
  accAlipay = Number(q.insertAccount.run(userId, "alipay-test", TAG + ":alipay", "", "alipay", null, Date.now()).lastInsertRowid);
  db.prepare("UPDATE accounts SET alipay_creds = ? WHERE id = ?").run(
    JSON.stringify({ CTOKEN: "c", PC_USER_ID: "u", PC_TOKEN: "p", BABI_TOKEN: "b", OPEN_ID: "o" }), accAlipay);

  ok(RC.accountChannelOf(accAlipay) === "alipay" && RC.accountChannelOf(accOfficial) === "official", "accountChannelOf 读账号渠道");
  ok(RC.neededChannels().includes("alipay") && RC.neededChannels().includes("official"), "neededChannels 含 official + alipay");

  RC.upsertCodes([
    { code: codes.alipay, kind: "long", source: "nixi", channel: "alipay", created_at: new Date().toISOString() },
    { code: codes.official, kind: "long", source: "nixi", channel: "official", created_at: new Date().toISOString() },
    { code: codes.all, kind: "long", source: "419g", created_at: new Date().toISOString() },
  ]);
  const alipayList = RC.unusedCodesForAccount(accAlipay, 3).map((c) => c.code);
  const officialList = RC.unusedCodesForAccount(accOfficial, 3).map((c) => c.code);
  ok(alipayList.includes(codes.alipay) && alipayList.includes(codes.all) && !alipayList.includes(codes.official), "支付宝账号：可兑 支付宝/全渠道，过滤官服专属");
  ok(officialList.includes(codes.official) && officialList.includes(codes.all) && !officialList.includes(codes.alipay), "官服账号：可兑 官服/全渠道，过滤支付宝专属");
  ok(RC.shouldTry(accAlipay, codes.official) === false && RC.shouldTry(accAlipay, codes.alipay) === true, "shouldTry 按渠道拦截");
  const viewCodes = RC.listForAccount(accAlipay).codes.map((c) => c.code);
  ok(viewCodes.includes(codes.alipay) && !viewCodes.includes(codes.official), "listForAccount 按渠道过滤");
} finally {
  cleanup();
}

testAlipayChain()
  .then(() => console.log(`\ntools-test-alipay-channel OK（${passed} 项）`))
  .catch((e) => { console.error(e); process.exit(1); });
