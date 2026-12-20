"use strict";
/**
 * stats.js — 经营统计（与参考站 business-statistics 同构）。
 * 数据来源：挂机时引擎代理 session.send，把每个 op 的响应交给收集器解析奖励与计数。
 *
 * 奖励结构（实测标定）：op 响应 v["7"]["2"]["0"] = 本次获得物品 {物品id: 数量}
 * 物品 id（名称取自 data/items.json 的 c_item 表，描述里写明了产出途径）：
 *   11=金币  2=经验  1=元宝  7=水滴
 *   1001=加速卡（speed_up_card）  1002=花坊币（flower_shop_coin，"完成顾客订单获得"）
 *   1106=绸缎（satin，"完成绸缎订单获得"）  1340=建材（wood，"完成建材订单获得"）
 *   23000-23999=花（flower_harvest_num，按朵累加）
 */
const { q, now } = require("./db");

/* op → 计数器字段（成功即有产出） */
const OP_COUNTERS = {
  "orderPalace.finishOrder": "order_palace_finish_num",
  "orderCustomer.finishOrder": "order_customer_finish_num",
  "orderFlower.finishSatinOrder": "order_satin_finish_num",
  "orderFlower.finishDecorateOrder": "order_decorate_finish_num",
  "orderFlower.finishOrder": "order_flower_finish_num",
  "flowerRack.sellOneKey": "flower_art_sell_num",
  "flowerRack.sell": "flower_art_sell_num",
};

/* 物品 id → 统计字段 */
const ITEM_STATS = {
  11: "gld",             // 金币
  2: "exp",              // 经验
  1: "dmd",              // 钻石/元宝
  1001: "speed_up_card", // 加速卡（以前没映射，这一列一直是 0）
  1002: "flower_shop_coin", // 花坊币
  1106: "satin",         // 绸缎（缎带订单产出，上游字段名 satin）
  1340: "wood",          // 建材
};

/** 从 op 响应里取本次奖励物品表 */
function extractReward(v) {
  if (!v || typeof v !== "object") return null;
  const b7 = v["7"];
  if (!b7) return null;
  const b2 = b7["2"];
  if (!b2) return null;
  const r = b2["0"];
  return r && typeof r === "object" ? r : null;
}

/** 累加一条 op 响应到统计 delta */
function applyOp(delta, op, v) {
  // 计数器：调用成功（有响应体）即 +1
  const counter = OP_COUNTERS[op];
  if (counter && v && Object.keys(v).length) delta[counter] = (delta[counter] || 0) + 1;
  // 奖励物品
  const rwd = extractReward(v);
  if (!rwd) return;
  for (const [id, n] of Object.entries(rwd)) {
    const itemId = Number(id);
    const cnt = Number(n) || 0;
    if (cnt <= 0) continue;
    if (itemId >= 23000 && itemId < 24000) {
      delta.flower_harvest_num = (delta.flower_harvest_num || 0) + cnt; // 收花按朵计
      continue;
    }
    const field = ITEM_STATS[itemId];
    if (field) delta[field] = (delta[field] || 0) + cnt;
  }
}

/** 本地日期 'YYYY-MM-DD'。
 * 不能用 toISOString().slice(0,10) —— 那是 UTC 日期，东八区凌晨 0-8 点会算成前一天，
 * 结果「今天」的统计里查不到凌晨挂机的数据，而凌晨恰恰是挂机产出最多的时候。 */
const pad2 = (n) => String(n).padStart(2, "0");
function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 账号级统计收集器：内存累加，定期落库 */
class StatsCollector {
  constructor(accountId) {
    this.accountId = accountId;
    this.delta = {};
  }
  record(op, v) {
    try { applyOp(this.delta, op, v); } catch { /* 解析失败不影响挂机 */ }
  }
  /** 合并进 db 并清空内存 */
  flush(runId = null) {
    const keys = Object.keys(this.delta).filter((k) => this.delta[k] > 0);
    if (!keys.length) return;
    const day = localDate();
    const row = q.statByDay.get(this.accountId, day);
    const cur = row ? row : { gld: 0, exp: 0, dmd: 0, speed_up_card: 0, flower_shop_coin: 0, flower_harvest_num: 0, flower_art_sell_num: 0, order_flower_finish_num: 0, order_palace_finish_num: 0, order_customer_finish_num: 0, order_satin_finish_num: 0, satin: 0, order_decorate_finish_num: 0, wood: 0 };
    for (const k of keys) cur[k] = (cur[k] || 0) + this.delta[k];
    cur.last_synced_run_id = runId ?? cur.last_synced_run_id ?? null;
    q.upsertStat.run(
      this.accountId, day, cur.gld, cur.exp, cur.dmd, cur.speed_up_card, cur.flower_shop_coin,
      cur.flower_harvest_num, cur.flower_art_sell_num, cur.order_flower_finish_num,
      cur.order_palace_finish_num, cur.order_customer_finish_num, cur.order_satin_finish_num,
      cur.satin, cur.order_decorate_finish_num, cur.wood, cur.last_synced_run_id, now()
    );
    this.delta = {};
  }
}

module.exports = { StatsCollector, extractReward, applyOp, OP_COUNTERS, ITEM_STATS, localDate };
