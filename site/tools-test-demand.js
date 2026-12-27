"use strict";
/** 离线测试：demand 消耗统计 + demand 种植模式优先级。 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "garden-demand-"));
process.env.GARDEN_DEMAND_FILE = path.join(tmp, "flower-demand.json");
process.env.GARDEN_RUNSTATE_FILE = path.join(tmp, "runstate.json");

const demand = require("./lib/demand");
const { _pickSequence } = require("./lib/modules2");

let fail = 0;
const check = (name, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${name}`);
  if (!cond) fail++;
};

// 记录与日消耗率（首日分母=1）
demand.record(1, 23001, 70);
demand.recordList(1, [[23002, 30], [23003, 10]]);
demand.record(1, 999, 100); // 非花段忽略
demand.record(2, 23001, 5); // 账号隔离
check("日消耗率 23001=70", demand.dailyRate(1, 23001) === 70);
check("账号隔离", demand.dailyRate(2, 23001) === 5);
check("非花段忽略", demand.dailyRate(1, 999) === 0);
check("rates 只含正消耗", demand.rates(1).size === 3);

// demand 模式：可撑天数少的优先
// 23001 日耗70 库存70 → 可撑1天；23002 日耗30 库存300 → 10天(已覆盖7天)；
// 23003 日耗10 库存20 → 2天；23004 无消耗 库存5（restock 缺口最大但不应抢 demand 优先位）
const pool = [
  { flower_id: 23001, name: "a", count: 70 },
  { flower_id: 23002, name: "b", count: 300 },
  { flower_id: 23003, name: "c", count: 20 },
  { flower_id: 23004, name: "d", count: 5 },
];
const seq = _pickSequence(16, pool, {
  plant_mode: "demand", restock_count: 1500, demand_cover_days: 7, demand_min_rate: 1,
  _demandRates: demand.rates(1),
});
check("demand 序列长度=16", seq.length === 16);
check("demand 优先补可撑1天的23001", seq[0] === 23001);
check("demand 已覆盖的23002不抢优先位", !seq.slice(0, 8).includes(23002));

// 无消耗数据时退回 restock（缺口最大=库存最少的23004优先）
const seq2 = _pickSequence(8, pool, {
  plant_mode: "demand", restock_count: 1500, _demandRates: new Map(),
});
check("无消耗数据退回restock", seq2[0] === 23004);

// 高消耗花全部覆盖时退回 restock
const rich = pool.map((p) => ({ ...p, count: 100000 }));
const seq3 = _pickSequence(8, rich, {
  plant_mode: "demand", restock_count: 1500, demand_cover_days: 7,
  _demandRates: demand.rates(1),
});
check("全覆盖退回轮换", seq3.length === 8);

demand._saveNow();
check("落盘文件存在", fs.existsSync(process.env.GARDEN_DEMAND_FILE));

console.log(fail ? `\n${fail} FAIL` : "\nALL PASS");
process.exit(fail ? 1 : 0);
