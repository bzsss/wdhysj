"use strict";
/**
 * modules-alipaygift.js — 「支付宝渠道礼包」模块（日礼包 / 周礼包 / 月礼包自动领取）
 *
 * 挂在自动化主循环里：每轮做一次轻量本地判定（无 due 不发请求、不落盘、不打日志），
 * 到点后查询一次礼包列表并领取 TO_RECEIVE 的对应礼包；全部异常只记日志、绝不抛给主循环。
 * 仅对 channel=alipay 且支付宝三凭据齐全的账号生效；开关：script_modules.alipay_gift（默认开），
 * 子功能开关：alipay_gift.daily / alipay_gift.weekly / alipay_gift.monthly（默认全开）。
 * 纯逻辑与协议细节见 lib/alipaygift.js；状态落盘 <data>/alipay-gift-claim/<accountId>.json。
 */
const engine = require("./engine");
const { registerModule } = engine;
const AG = require("./alipaygift");

function giftsDisabledByEnv() {
  const raw = String(process.env.XJSKP_ALIPAY_GIFT_CLAIM ?? "").trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

function logEvent(log, ev) {
  if (!ev || !ev.type) return;
  if (ev.type === "query-failed") {
    log(`[alipayGift] 礼包查询失败：${String(ev.message || "").slice(0, 160)}；10 分钟内不再查询`);
    return;
  }
  if (ev.type === "claim-failed") {
    log(`[alipayGift] ${ev.label || ev.kind} 领取失败（${ev.outcome}）：${String(ev.message || "").slice(0, 160)}；10 分钟后重试`);
    return;
  }
  if (ev.type === "settled") {
    if (ev.outcome === "claimed") {
      const txt = AG.describeAlipayGiftRewards(ev.rewards);
      log(`[alipayGift] ${ev.label} 领取成功${txt ? `：${txt}` : ""}（${ev.periodKey}）`);
    } else if (ev.outcome === "already-received") {
      log(`[alipayGift] ${ev.label} 本周期已领过（${ev.periodKey}）`);
    } else {
      log(`[alipayGift] ${ev.label} 本周期未提供（${ev.sourceType}），跳过`);
    }
  }
}

registerModule("alipayGift", "支付宝渠道礼包", async ({ account, log, cfg }) => {
  try {
    if (giftsDisabledByEnv()) return;
    if (!account || account.channel !== "alipay") return;
    const conf = (cfg && cfg.alipay_gift) || {};
    const enabledKinds = AG.ALIPAY_GIFT_KINDS.filter((k) => conf[k] !== false);
    if (!enabledKinds.length) return;
    const creds = AG.extractGiftCredentials(account);
    if (!creds) return; // 缺 CTOKEN/PC_TOKEN/PC_USER_ID ⇒ 静默跳过，不发任何外网请求
    const profileId = String(account.id);
    const statePath = AG.resolveAlipayGiftStatePath({ accountId: profileId });
    const nowMs = Date.now();
    const loaded = AG.readAlipayGiftState({ statePath, profileId, nowMs });
    if (loaded.loadError) log(`[alipayGift] 状态文件读取失败，已重置：${String(loaded.loadError).slice(0, 120)}`);
    // 本地判定：本周期都已结算或未到点 ⇒ 直接返回（不查询、不落盘、不打日志）
    const plan = AG.resolveAlipayGiftClaimPlan({ state: loaded.state, nowMs });
    if (!enabledKinds.some((k) => plan[k].due)) return;
    let transport;
    try { transport = AG.createAlipayGiftTransport({ creds }); }
    catch (e) { log(`[alipayGift] 跳过：${String(e && e.message || e).slice(0, 120)}`); return; }
    const result = await AG.runAlipayGiftClaimCheck({
      state: loaded.state, nowMs, profileId, enabledKinds,
      queryBenefits: transport.queryBenefits, receiveBenefit: transport.receiveBenefit,
    });
    if (result.changed) {
      try { AG.saveAlipayGiftState({ statePath, state: result.state, nowMs }); }
      catch (e) { log(`[alipayGift] 状态写入失败：${String(e && e.message || e).slice(0, 120)}`); }
    }
    for (const ev of result.events || []) logEvent(log, ev);
  } catch (e) {
    log(`[alipayGift] 异常（不影响其它模块）：${String(e && e.message || e).slice(0, 160)}`);
  }
});
