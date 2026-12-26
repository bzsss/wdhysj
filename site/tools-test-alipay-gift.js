"use strict";
/**
 * tools-test-alipay-gift.js — 支付宝渠道礼包（日/周/月）离线回归（不联网、不触库）
 *
 * 覆盖：上海时钟与 01:00 闸门边界、三礼包周期键、先查后领/HAS_DONE 不重复领、
 * 缺条目 not-offered、领取失败 10 分钟冷却后重试、查询失败冷却、子功能开关、
 * 状态文件原子读写/损坏回退/profileId 串号、支付宝响应形状解析、HTTP 传输封装。
 */
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const AG = require("./lib/alipaygift");

let passed = 0;
const ok = (cond, name) => { if (!cond) throw new Error("FAIL " + name); passed++; console.log("  ✓ " + name); };
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), `${name}（got ${JSON.stringify(a)}）`);

const T = (dateKey, h, m = 0, s = 0) => AG.shanghaiDateTimeToMs(dateKey, h, m, s);
const MIN = 60 * 1000;

function giftList() {
  return [
    { sourceType: "DAILY", receiveStatus: "TO_RECEIVE", giftIdList: ["G-DAILY-1"], goodsList: [{ goodsId: "1", goodsName: "金币", goodsNum: 1000 }] },
    { sourceType: "PC_LOGIN", receiveStatus: "TO_RECEIVE", giftIdList: ["G-WEEK-1"], goodsList: [{ goodsId: "2", goodsName: "花坊币", goodsNum: 50 }, { goodsId: "1", goodsName: "金币", goodsNum: 5000 }] },
    { sourceType: "MONTHLY", receiveStatus: "HAS_DONE", giftIdList: ["G-MONTH-1"], goodsList: [{ goodsId: "3", goodsName: "元宝", goodsNum: 50 }, { goodsId: "1", goodsName: "金币", goodsNum: 5000 }] },
  ];
}
const queryOk = (list = giftList()) => async () => ({ success: true, data: { gameGiftDTOList: list } });
const receiveOk = async () => ({ data: { receiveSuccess: true, resultCode: "SUCCESS", failReason: null, toastMessage: null }, success: true });
const newState = (profileId = "5") => AG.createAlipayGiftState({ profileId, nowMs: T("2026-12-01", 2) });

async function main() {

/* ---------------- 1. 常量 ---------------- */
eq(AG.ALIPAY_GIFT_SOURCE_TYPES, { daily: "DAILY", weekly: "PC_LOGIN", monthly: "MONTHLY" }, "sourceType 映射");
ok(AG.ALIPAY_GIFT_CLAIM_HOUR === 1, "领取闸门 01:00");

/* ---------------- 2. 上海时钟 ---------------- */
const c1 = AG.getAlipayGiftClock(T("2026-12-21", 0, 30));
ok(c1.dateKey === "2026-12-21" && c1.weekKey === "2026-12-21" && c1.weekday === 1, "周一 00:30 上海时钟（weekday=1）");
const c2 = AG.getAlipayGiftClock(T("2026-12-20", 23, 59));
ok(c2.dateKey === "2026-12-20" && c2.weekKey === "2026-12-14", "周日 23:59 weekKey 仍是上一个周一");
ok(AG.getAlipayGiftClock(T("2026-12-21", 0, 0)).weekKey === "2026-12-21", "跨到周一 00:00 weekKey 切换");

/* ---------------- 3. 边界 ---------------- */
const pMon005959 = AG.resolveAlipayGiftPeriods(T("2026-12-21", 0, 59, 59));
ok(!pMon005959.daily.eligible && !pMon005959.weekly.eligible && pMon005959.monthly.eligible, "周一 00:59:59 日/周不可领，月（已过 1 日 01:00）可领");
const pMon0100 = AG.resolveAlipayGiftPeriods(T("2026-12-21", 1, 0, 0));
ok(pMon0100.daily.eligible && pMon0100.weekly.eligible, "周一 01:00:00 日/周同时可领");
const pTue0030 = AG.resolveAlipayGiftPeriods(T("2026-12-22", 0, 30));
ok(!pTue0030.daily.eligible && pTue0030.weekly.eligible && pTue0030.weekly.periodKey === "2026-12-21", "周二 00:30 日不可领，周（本周一）可补领");
ok(AG.resolveAlipayGiftPeriods(T("2026-12-22", 1, 0)).daily.eligible, "周二 01:00 日可领");
const pJan1 = AG.resolveAlipayGiftPeriods(T("2027-01-01", 0, 59, 59));
ok(!pJan1.monthly.eligible && pJan1.monthly.periodKey === "2027-01-01", "1 月 1 日 00:59 月新周期未到点");
ok(AG.resolveAlipayGiftPeriods(T("2027-01-01", 1, 0)).monthly.eligible, "1 月 1 日 01:00 月可领");
ok(AG.resolveAlipayGiftPeriods(T("2026-12-31", 12, 0)).monthly.periodKey === "2026-12-01", "月末最后一天仍属当月周期");

/* ---------------- 4. due 计划 ---------------- */
{
  const st = newState();
  st.daily.lastPeriodKey = "2026-12-22";
  st.weekly.lastPeriodKey = "2026-12-21";
  st.monthly.lastPeriodKey = "2026-12-01";
  const plan = AG.resolveAlipayGiftClaimPlan({ state: st, nowMs: T("2026-12-22", 9, 0) });
  ok(!plan.daily.due && !plan.weekly.due && !plan.monthly.due, "已领本周期不再 due");
  const planNext = AG.resolveAlipayGiftClaimPlan({ state: st, nowMs: T("2026-12-23", 1, 0) });
  ok(planNext.daily.due && !planNext.weekly.due && !planNext.monthly.due, "次日 01:00 日礼包重新 due");
  const planNextWeek = AG.resolveAlipayGiftClaimPlan({ state: st, nowMs: T("2026-12-28", 1, 0) });
  ok(planNextWeek.weekly.due && !planNextWeek.weekly.reason.includes("cool") , "新周一 01:00 周礼包重新 due");
  const planNextMonth = AG.resolveAlipayGiftClaimPlan({ state: st, nowMs: T("2027-01-01", 1, 0) });
  ok(planNextMonth.monthly.due, "新月份 1 日 01:00 月礼包重新 due");
}

/* ---------------- 5. 周一同点：一次查询、先 daily 再 weekly，MONTHLY=HAS_DONE 不领 ---------------- */
{
  const st = newState();
  const calls = { query: [], receive: [] };
  const r = await AG.runAlipayGiftClaimCheck({
    state: st, nowMs: T("2026-12-21", 1, 0, 0), profileId: "5",
    queryBenefits: async (b) => { calls.query.push(b); return { success: true, data: { gameGiftDTOList: giftList() } }; },
    receiveBenefit: async (b) => { calls.receive.push(b); return receiveOk(); },
  });
  eq(calls.query, [{ appId: "2021004163668677", gameId: "xjskp" }], "只有一次查询，body 逐字匹配");
  eq(calls.receive, [
    { gameId: "xjskp", giftId: "G-DAILY-1", giftSourceType: "DAILY" },
    { gameId: "xjskp", giftId: "G-WEEK-1", giftSourceType: "PC_LOGIN" },
  ], "按 daily→weekly 两次领取，MONTHLY 为 HAS_DONE 不发领取");
  const outcomes = r.events.map((e) => `${e.kind}:${e.outcome}`);
  eq(outcomes, ["daily:claimed", "weekly:claimed", "monthly:already-received"], "结算事件顺序与结果");
  ok(r.state.daily.lastPeriodKey === "2026-12-21" && r.state.weekly.lastPeriodKey === "2026-12-21" && r.state.monthly.lastPeriodKey === "2026-12-01", "三个周期键均写盘");
  eq(AG.describeAlipayGiftRewards(r.events[0].rewards), "金币×1000", "奖励文案");
  eq(r.events[1].rewards.map((x) => `${x.goodsName}×${x.goodsNum}`), ["花坊币×50", "金币×5000"], "goodsList 记录");
}

/* ---------------- 6. 每月 1 日 01:00 ---------------- */
{
  const st = newState();
  st.daily.lastPeriodKey = "2027-01-01";
  st.weekly.lastPeriodKey = "2026-12-28";
  const list = [{ sourceType: "MONTHLY", receiveStatus: "TO_RECEIVE", giftIdList: ["G-MONTH-9"], goodsList: [{ goodsName: "元宝", goodsNum: 50 }, { goodsName: "金币", goodsNum: 5000 }] }];
  const calls = [];
  const r = await AG.runAlipayGiftClaimCheck({
    state: st, nowMs: T("2027-01-01", 1, 0, 0), profileId: "5",
    queryBenefits: queryOk(list),
    receiveBenefit: async (b) => { calls.push(b); return receiveOk(); },
  });
  eq(calls, [{ gameId: "xjskp", giftId: "G-MONTH-9", giftSourceType: "MONTHLY" }], "月礼包按 MONTHLY 领取");
  ok(r.state.monthly.lastPeriodKey === "2027-01-01" && r.state.monthly.lastOutcome === "claimed", "月礼包写 periodKey=当月 1 日");
  ok(r.state.monthly.lastGiftId === "G-MONTH-9" && r.state.monthly.lastRewards.length === 2, "记录 giftId 与奖励");
  const r2 = await AG.runAlipayGiftClaimCheck({
    state: r.state, nowMs: T("2027-01-20", 9, 0), profileId: "5", enabledKinds: ["monthly"],
    queryBenefits: async () => { throw new Error("should not query"); }, receiveBenefit: receiveOk,
  });
  ok(r2.skipped === "not-due" && r2.events.length === 0 && r2.changed === false, "当月后续日期不再查询");
}

/* ---------------- 7. HAS_DONE：只查询不领取 ---------------- */
{
  const st = newState();
  st.weekly.lastPeriodKey = "2026-12-21";
  st.monthly.lastPeriodKey = "2026-12-01";
  const list = [{ sourceType: "DAILY", receiveStatus: "HAS_DONE", giftIdList: ["G-D"], goodsList: [] }];
  let receiveCalls = 0;
  const r = await AG.runAlipayGiftClaimCheck({
    state: st, nowMs: T("2026-12-22", 2, 0), profileId: "5",
    queryBenefits: queryOk(list), receiveBenefit: async () => { receiveCalls++; return receiveOk(); },
  });
  ok(receiveCalls === 0, "HAS_DONE 不发领取请求");
  ok(r.state.daily.lastPeriodKey === "2026-12-22" && r.state.daily.lastOutcome === "already-received", "结算为 already-received 并写 periodKey");
}

/* ---------------- 8. 缺 sourceType → not-offered，下轮不重复查 ---------------- */
{
  const st = newState();
  st.weekly.lastPeriodKey = "2026-12-21";
  st.monthly.lastPeriodKey = "2026-12-01";
  const r = await AG.runAlipayGiftClaimCheck({
    state: st, nowMs: T("2026-12-22", 3, 0), profileId: "5",
    queryBenefits: queryOk([{ sourceType: "PC_LOGIN", receiveStatus: "TO_RECEIVE", giftIdList: ["x"], goodsList: [] }]),
    receiveBenefit: receiveOk,
  });
  ok(r.state.daily.lastPeriodKey === "2026-12-22" && r.state.daily.lastOutcome === "not-offered", "缺条目记 not-offered 并写 periodKey");
  let queried = 0;
  const r2 = await AG.runAlipayGiftClaimCheck({
    state: r.state, nowMs: T("2026-12-22", 12, 0), profileId: "5",
    queryBenefits: async () => { queried++; return { success: true, data: { gameGiftDTOList: [] } }; },
    receiveBenefit: receiveOk,
  });
  ok(queried === 0 && r2.skipped === "not-due", "not-offered 后同周期不再查");
}

/* ---------------- 9. 领取失败/异常：不写 periodKey，10 分钟冷却后重试成功 ---------------- */
{
  const st = newState();
  st.weekly.lastPeriodKey = "2026-12-21";
  st.monthly.lastPeriodKey = "2026-12-01";
  const t0 = T("2026-12-22", 4, 0);
  let receiveCalls = 0;
  const r = await AG.runAlipayGiftClaimCheck({
    state: st, nowMs: t0, profileId: "5",
    queryBenefits: queryOk([{ sourceType: "DAILY", receiveStatus: "TO_RECEIVE", giftIdList: ["G-D"], goodsList: [] }]),
    receiveBenefit: async () => { receiveCalls++; return { success: false, errorCode: "BUSY", errorMsg: "稍后再试", data: { resultCode: "REJECT", failReason: "busy" } }; },
  });
  ok(receiveCalls === 1 && r.state.daily.lastPeriodKey === null, "领取被拒保持旧 periodKey");
  ok(r.state.daily.nextRetryAtMs === t0 + 10 * MIN && r.state.daily.lastOutcome === "rejected", "写 10 分钟冷却 nextRetryAtMs");
  ok(r.events[0].type === "claim-failed" && r.events[0].message.includes("BUSY"), "claim-failed 事件带错误码");

  let queried = 0;
  const rCooldown = await AG.runAlipayGiftClaimCheck({
    state: r.state, nowMs: t0 + 5 * MIN, profileId: "5",
    queryBenefits: async () => { queried++; return { success: true, data: { gameGiftDTOList: [] } }; },
    receiveBenefit: receiveOk,
  });
  ok(queried === 0 && rCooldown.skipped === "not-due", "冷却期内不查询不重试");

  const r2 = await AG.runAlipayGiftClaimCheck({
    state: r.state, nowMs: t0 + 10 * MIN, profileId: "5",
    queryBenefits: queryOk([{ sourceType: "DAILY", receiveStatus: "TO_RECEIVE", giftIdList: ["G-D"], goodsList: [] }]),
    receiveBenefit: receiveOk,
  });
  ok(r2.state.daily.lastPeriodKey === "2026-12-22" && r2.state.daily.lastOutcome === "claimed", "冷却后重试成功结算");

  // 网络异常同样进入冷却
  const t1 = T("2026-12-23", 4, 0);
  const st2 = newState();
  st2.weekly.lastPeriodKey = "2026-12-21";
  st2.monthly.lastPeriodKey = "2026-12-01";
  const r3 = await AG.runAlipayGiftClaimCheck({
    state: st2, nowMs: t1, profileId: "5",
    queryBenefits: queryOk([{ sourceType: "DAILY", receiveStatus: "TO_RECEIVE", giftIdList: ["G-D"], goodsList: [] }]),
    receiveBenefit: async () => { throw new Error("ECONNRESET"); },
  });
  ok(r3.state.daily.lastOutcome === "request-failed" && r3.state.daily.nextRetryAtMs === t1 + 10 * MIN, "领取异常 → request-failed + 冷却");
}

/* ---------------- 10. 查询失败与查询冷却 ---------------- */
{
  const st = newState();
  st.weekly.lastPeriodKey = "2026-12-21";
  st.monthly.lastPeriodKey = "2026-12-01";
  const t0 = T("2026-12-22", 5, 0);
  const r = await AG.runAlipayGiftClaimCheck({
    state: st, nowMs: t0, profileId: "5",
    queryBenefits: async () => { throw new Error("timeout"); }, receiveBenefit: receiveOk,
  });
  ok(r.state.lastQueryFailureAtMs === t0 && r.state.lastQueryFailureMessage === "timeout", "查询异常写 lastQueryFailureAtMs");
  ok(r.state.daily.lastPeriodKey === null, "查询失败不改礼包 periodKey");
  ok(r.events[0].type === "query-failed", "query-failed 事件");

  let queried = 0;
  const r2 = await AG.runAlipayGiftClaimCheck({
    state: r.state, nowMs: t0 + 5 * MIN, profileId: "5",
    queryBenefits: async () => { queried++; return { success: true, data: { gameGiftDTOList: [] } }; },
    receiveBenefit: receiveOk,
  });
  ok(queried === 0 && r2.skipped === "query-cooldown", "查询冷却内跳过");

  const r3 = await AG.runAlipayGiftClaimCheck({
    state: r.state, nowMs: t0 + 10 * MIN, profileId: "5",
    queryBenefits: async () => ({ success: false, errorCode: "E1", errorMsg: "busy", data: { resultCode: "FAIL", failReason: "f", toastMessage: "忙" } }),
    receiveBenefit: receiveOk,
  });
  ok(r3.state.lastQueryFailureAtMs === t0 + 10 * MIN && r3.events[0].message === "E1 / busy / FAIL / f / 忙", "success:false 记查询失败并拼错误文案");

  const r4 = await AG.runAlipayGiftClaimCheck({
    state: r3.state, nowMs: t0 + 20 * MIN, profileId: "5",
    queryBenefits: async () => ({ success: true, data: { gameGiftDTOList: [{ sourceType: "DAILY", receiveStatus: "TO_RECEIVE", giftIdList: ["G-D"], goodsList: [] }] } }),
    receiveBenefit: receiveOk,
  });
  ok(r4.state.lastQueryFailureAtMs === null && r4.state.lastQueryFailureMessage === null && r4.state.daily.lastOutcome === "claimed", "恢复后清空查询失败并正常领取");
}

/* ---------------- 11. 状态文件：原子写、损坏回退、profileId 串号 ---------------- */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alipay-gift-test-"));
  try {
    const statePath = AG.resolveAlipayGiftStatePath({ dataDir: dir, accountId: "42" });
    ok(statePath === path.join(dir, "alipay-gift-claim", "42.json"), "状态文件路径 <data>/alipay-gift-claim/<id>.json");
    const st = newState("42");
    st.daily.lastPeriodKey = "2026-12-22";
    st.daily.lastOutcome = "claimed";
    AG.saveAlipayGiftState({ statePath, state: st, nowMs: Date.now() });
    const back = AG.readAlipayGiftState({ statePath, profileId: "42" });
    ok(back.reset === false && back.loadError === null && back.state.daily.lastPeriodKey === "2026-12-22", "写入后可回读");
    const leftovers = fs.readdirSync(path.dirname(statePath)).filter((f) => f.endsWith(".tmp"));
    ok(leftovers.length === 0, "原子写不残留 tmp 文件");

    const wrong = AG.readAlipayGiftState({ statePath, profileId: "99" });
    ok(wrong.reset === true && wrong.state.profileId === "99" && wrong.state.daily.lastPeriodKey === null, "profileId 串号丢弃重建");

    fs.writeFileSync(statePath, "{ not-json", "utf8");
    const broken = AG.readAlipayGiftState({ statePath, profileId: "42" });
    ok(broken.reset === true && typeof broken.loadError === "string" && broken.state.daily.lastPeriodKey === null, "损坏文件回退空状态并记 loadError");

    const missing = AG.readAlipayGiftState({ statePath: path.join(dir, "nope.json"), profileId: "1" });
    ok(missing.reset === true && missing.loadError === null, "缺失文件静默新建（无 loadError）");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- 12. 真实 HAR 响应形状解析 + 响应判定 ---------------- */
{
  const harResp = {
    success: true,
    data: {
      gameGiftDTOList: [
        { sourceType: "DAILY", receiveStatus: "HAS_DONE", giftIdList: ["31CA6270E323B1ACBB372EAB0DAF079D"], goodsList: [{ goodsId: "1004", goodsName: "水滴", goodsNum: 5 }, { goodsId: "1001", goodsName: "金币", goodsNum: 1000 }] },
        { sourceType: "PC_LOGIN", receiveStatus: "TO_RECEIVE", giftIdList: ["B59C5BD00EF52E298736698D53B51378"], goodsList: [{ goodsId: "1002", goodsName: "花坊币", goodsNum: 50 }, { goodsId: "1001", goodsName: "金币", goodsNum: 5000 }] },
        { sourceType: "MONTHLY", receiveStatus: "HAS_DONE", giftIdList: ["M-1"], goodsList: [{ goodsId: "1003", goodsName: "元宝", goodsNum: 100 }, { goodsId: "1004", goodsName: "水滴", goodsNum: 50 }] },
        { sourceType: "SOMETHING_NEW", receiveStatus: "TO_RECEIVE", giftIdList: ["X"], goodsList: [] },
      ],
    },
  };
  const list = AG.extractAlipayGameGiftList(harResp);
  ok(Array.isArray(list) && list.length === 4, "extractAlipayGameGiftList 取到 4 条");
  ok(AG.extractAlipayGameGiftList({ success: false, data: { gameGiftDTOList: [] } }) === null, "success!==true → null");
  ok(AG.extractAlipayGameGiftList({ success: true, data: { gameGiftDTOList: "x" } }) === null, "gameGiftDTOList 非数组 → null");
  ok(AG.isAlipayReceiveSuccess({ data: { receiveSuccess: true } }) === true, "receiveSuccess===true 判成功");
  ok(AG.isAlipayReceiveSuccess({ success: true, data: { resultCode: "SUCCESS" } }) === true, "兼容 resultCode=SUCCESS");
  ok(AG.isAlipayReceiveSuccess({ success: true, data: { resultCode: "FAIL" } }) === false, "FAIL 判失败");
  eq(AG.extractAlipayResponseMessage({ errorCode: "E", errorMsg: "M", data: { resultCode: "R", failReason: "F", toastMessage: "T" } }), "E / M / R / F / T", "错误文案拼接");

  // 未知 sourceType 被忽略：只结算对应三种
  const st = newState();
  st.weekly.lastPeriodKey = "2026-12-21";
  st.monthly.lastPeriodKey = "2026-12-01";
  const r = await AG.runAlipayGiftClaimCheck({
    state: st, nowMs: T("2026-12-22", 6, 0), profileId: "5",
    queryBenefits: async () => harResp, receiveBenefit: receiveOk,
  });
  ok(r.events.length === 1 && r.events[0].kind === "daily" && r.events[0].outcome === "already-received", "未知 sourceType 不领取，只结算已知三项");
}

/* ---------------- 13. 子功能开关 ---------------- */
{
  const st = newState();
  const calls = { query: 0, receive: [] };
  const r = await AG.runAlipayGiftClaimCheck({
    state: st, nowMs: T("2026-12-21", 1, 0, 0), profileId: "5", enabledKinds: ["daily"],
    queryBenefits: async () => { calls.query++; return { success: true, data: { gameGiftDTOList: giftList() } }; },
    receiveBenefit: async (b) => { calls.receive.push(b); return receiveOk(); },
  });
  ok(calls.query === 1 && calls.receive.length === 1 && calls.receive[0].giftSourceType === "DAILY", "只启用日礼包时只领日礼包");
  ok(r.state.daily.lastPeriodKey === "2026-12-21" && r.state.weekly.lastPeriodKey === null && r.state.monthly.lastPeriodKey === null, "未启用子项不写 periodKey（之后开启可补领）");
  const r2 = await AG.runAlipayGiftClaimCheck({
    state: r.state, nowMs: T("2026-12-21", 2, 0, 0), profileId: "5", enabledKinds: [],
    queryBenefits: async () => { calls.query++; return { success: true, data: { gameGiftDTOList: giftList() } }; },
    receiveBenefit: async (b) => { calls.receive.push(b); return receiveOk(); },
  });
  ok(r2.skipped === "not-due" && calls.query === 1, "全部子项关闭时完全不查询");
}

/* ---------------- 14. 凭据提取与 HTTP 传输封装 ---------------- */
{
  const credsAccount = {
    channel: "alipay",
    alipay_creds: JSON.stringify({ CTOKEN: "ct/ok+1", PC_TOKEN: "pc-tok", PC_USER_ID: "2088000000000000", BABI_TOKEN: "b", OPEN_ID: "o" }),
  };
  const creds = AG.extractGiftCredentials(credsAccount);
  eq(creds, { CTOKEN: "ct/ok+1", PC_TOKEN: "pc-tok", PC_USER_ID: "2088000000000000" }, "凭据提取（alipay）");
  ok(AG.extractGiftCredentials({ channel: "official", alipay_creds: credsAccount.alipay_creds }) === null, "官服账号不启用（返回 null）");
  ok(AG.extractGiftCredentials({ channel: "alipay", alipay_creds: JSON.stringify({ CTOKEN: "c", PC_TOKEN: "", PC_USER_ID: "u" }) }) === null, "缺任一凭据返回 null");

  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, init });
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: { gameGiftDTOList: [] } }) };
  };
  const transport = AG.createAlipayGiftTransport({ creds, fetchImpl: fakeFetch });
  await transport.queryBenefits({ appId: "2021004163668677", gameId: "xjskp" });
  await transport.receiveBenefit({ gameId: "xjskp", giftId: "G", giftSourceType: "DAILY" });
  const base = "https://webgwmobiler.alipay.com/gamecenterhome/com.alipay.gamecenterhome.common.facade.service.GameCenterPcGameFrontFacade";
  ok(seen[0].url === `${base}/queryPcGameUserBenefits/uprodhatchstation66500008?ctoken=${encodeURIComponent("ct/ok+1")}`, "查询 URL 与 ctoken 编码");
  ok(seen[1].url === `${base}/receiveUserGiftBenefits/uprodhatchstation66500008?ctoken=${encodeURIComponent("ct/ok+1")}`, "领取 URL");
  ok(seen[0].init.method === "POST" && seen[0].init.headers["content-type"] === "application/json", "POST + JSON");
  ok(seen[0].init.headers["x-game-token-pcweb"] === "pc-tok" && seen[0].init.headers["x-game-uid-pcweb"] === "2088000000000000", "鉴权头");
  ok(seen[0].init.headers["x-webgw-appId"] === "180020010001270314" && seen[0].init.headers["x-webgw-version"] === "2.0", "webgw 版本头");
  ok(seen[0].init.headers.origin === "https://www.wanyiwan.top" && seen[0].init.headers.referer === "https://www.wanyiwan.top/game/xjskp", "origin/referer");
  eq(JSON.parse(seen[0].init.body), { appId: "2021004163668677", gameId: "xjskp" }, "查询请求体");
  eq(JSON.parse(seen[1].init.body), { gameId: "xjskp", giftId: "G", giftSourceType: "DAILY" }, "领取请求体");

  const badFetch = async () => ({ ok: false, status: 502, text: async () => "bad gateway" });
  const bad = AG.createAlipayGiftTransport({ creds, fetchImpl: badFetch });
  let errMsg = "";
  try { await bad.queryBenefits({}); } catch (e) { errMsg = e.message; }
  ok(/HTTP 502/.test(errMsg), "HTTP 非 2xx 抛错（由上层记 query-failed）");
  let credErr = "";
  try { AG.createAlipayGiftTransport({ creds: { CTOKEN: "x" }, fetchImpl: fakeFetch }); } catch (e) { credErr = e.message; }
  ok(/缺少支付宝凭据/.test(credErr), "缺凭据构造传输直接抛错（模块侧先拦截）");
}

  console.log(`\n支付宝渠道礼包离线回归全部通过（${passed} 项）`);
}

main().catch((e) => { console.error(e); process.exit(1); });
