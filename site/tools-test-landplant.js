"use strict";
/**
 * 离线确定性测试：直接调用真实 landPlant 模块（mock session），
 * 验证「自动种植失效」修复后的行为：
 *   1) restock 模式：花种池只留培育成功的花，单批 ≤8 块，按缺口填充
 *   2) specific 模式：specific_flower_ids 当白名单，只种指定花
 *   3) restock 模式下 specific_flower_ids 不当过滤器（不会种出 0 块）
 *   4) 指定了「未培育」的花：花种池为空 → 跳过种植（不瞎种不可种的花）
 */
// 隔离持久运行状态，避免用例间（如坏花 7 天回避）互相污染
const _os = require("os"), _path = require("path"), _fs = require("fs");
process.env.GARDEN_RUNSTATE_FILE = _path.join(_fs.mkdtempSync(_path.join(_os.tmpdir(), "garden-landplant-")), "runstate.json");
const engine = require("./lib/engine");
// 拦截 registerModule，抓取真实 run 函数（engine.listModules 不导出 run）
const captured = {};
const _origRegister = engine.registerModule;
engine.registerModule = (id, name, run, needs) => {
  captured[id] = { id, name, run, needs };
  return _origRegister(id, name, run, needs);
};
require("./lib/modules2"); // 注册 landPlant（run 被抓取）
const mod = captured["landPlant"];
if (!mod || !mod.run) { console.error("landPlant 未注册，退出"); process.exit(2); }
const runLandPlant = mod.run;

function makeSession(loginData, calls, onSend) {
  return {
    loginData,
    async send(op, body) {
      calls.push({ op, body });
      const applyPlantBatch = () => {
        const landMap = loginData?.["100"]?.["0"]?.["1"];
        if (!landMap || typeof landMap !== "object") return;
        for (const landId of body.landIds || []) {
          landMap[String(landId)] = [Number(body.flowerId) || 0, 1, 1, 0, [], Date.now() + 3600000];
        }
      };
      if (onSend) {
        const r = onSend(op, body);
        if (r instanceof Error) throw r;
        if (r) {
          if (op === "usrLand.plantBatch") applyPlantBatch();
          return r;
        }
      }
      if (op === "usrLand.refresh") return { "100": loginData["100"] };
      if (op === "usrLand.plantBatch") applyPlantBatch();
      // 其余 op 一律回成功（含 plantBatch）
      return { "100": {}, "7": {}, "23": {} };
    },
  };
}

// 20 块空地
function emptyLands(n) {
  const m = {};
  for (let i = 1; i <= n; i++) m[i] = [0, 0, 0, 0, [], 0];
  return { "0": { "1": m } };
}

const BAG = { 23001: 50, 23002: 30, 23003: 80, 23004: 10 }; // 23004 故意不在培育表里
const CULT = { "0": { 23001: { "1": 23001, "4": 2 }, 23002: { "1": 23002, "4": 2 }, 23003: { "1": 23003, "4": 2 } } };

function baseConf(over) {
  return Object.assign({
    auto_plant: true, auto_harvest: false, unlock_land: false,
    plant_mode: "restock", restock_count: 1500, plant_blacklist: [],
    quality_filter: [], specific_flower_ids: [], flower_level_min: 0, flower_level_max: 0,
    plant_group_size: 0, grouped_plant_enabled: false,
    custom_plant_enabled: false,
  }, over);
}

let scenarioSeq = 0;
async function runScenario(name, conf, opts = {}) {
  const calls = [];
  const loginData = { "7": { "0": { "32": opts.bag || BAG } }, "100": emptyLands(opts.lands ?? 20), "101": opts.cult || CULT };
  const session = makeSession(loginData, calls, opts.onSend);
  const logs = [];
  const ctx = {
    session,
    account: { id: opts.accountId ?? (++scenarioSeq) },
    log: (s) => logs.push(s),
    signal: { aborted: false },
    opts: engine.resolveOpts({}),
    cfg: { land_plant: conf },
  };
  await runLandPlant(ctx);
  const plantCalls = calls.filter((c) => c.op === "usrLand.plantBatch");
  const plantedFlowers = plantCalls.map((c) => c.body.flowerId);
  const batchSizes = plantCalls.map((c) => c.body.landIds.length);
  const plantedLands = plantCalls.reduce((n, c) => n + c.body.landIds.length, 0);
  console.log(`\n=== ${name} ===`);
  console.log("  plantBatch 次数:", plantCalls.length);
  console.log("  种植花朵序列:", plantedFlowers.join(",") || "(无)");
  console.log("  每批地块数:", batchSizes.join(",") || "(无)");
  console.log("  覆盖地块数:", plantedLands);
  console.log("  关键日志:", logs.filter((l) => /花种池|跳过|本轮种下|实际种下|种 .*×|重排|退避|核对/.test(l)).join(" | "));
  return { plantCalls, plantedFlowers, batchSizes, plantedLands, logs };
}

(async () => {
  let fail = 0;
  const ok = (cond, msg) => { console.log(`  [${cond ? "PASS" : "FAIL"}] ${msg}`); if (!cond) fail++; };

  // 场景 1：restock，应种已培育花（23001/23002/23003 之一或组合），绝不种 23004
  {
    const r = await runScenario("restock 模式", baseConf({ plant_mode: "restock", restock_count: 1500 }));
    ok(r.plantCalls.length > 0, "restock 模式有种植");
    ok(r.plantedFlowers.every((f) => f !== 23004), "未培育的 23004 没有被种");
    ok(r.batchSizes.every((s) => s <= 8), "每批 ≤8 块（已拆批）");
    ok(r.plantedFlowers.every((f) => [23001, 23002, 23003].includes(f)), "只种培育成功的花");
  }

  // 场景 2：specific 模式指定 23002，应只种 23002
  {
    const r = await runScenario("specific 模式 (指定 23002)", baseConf({ plant_mode: "specific", specific_flower_ids: [23002] }));
    ok(r.plantCalls.length > 0, "specific 模式有种植");
    ok(r.plantedFlowers.every((f) => f === 23002), "只种指定花 23002（白名单生效）");
    ok(r.batchSizes.every((s) => s <= 8), "每批 ≤8 块");
  }

  // 场景 3：restock 模式下填了 specific_flower_ids（非 specific 模式），不应被当成过滤器
  {
    const r = await runScenario("restock+误填指定花", baseConf({ plant_mode: "restock", restock_count: 1500, specific_flower_ids: [23002] }));
    ok(r.plantCalls.length > 0, "restock 模式即使填了指定花也照样种植（不空池）");
    ok(r.plantedFlowers.every((f) => f !== 23004), "仍不种未培育花");
  }

  // 场景 4：specific 模式指定了未培育花 23004 → 池空 → 跳过
  {
    const r = await runScenario("specific 指定未培育花", baseConf({ plant_mode: "specific", specific_flower_ids: [23004] }));
    ok(r.plantCalls.length === 0, "指定未培育花时不出 plantBatch（不瞎种）");
    ok(r.logs.some((l) => /花种池为空/.test(l)), "打印了「花种池为空」提示");
  }

  // 场景 5【线上 0/64 回归】：缺口最大的一朵服务端拒收（培育未成功），
  // 其余花必须顶上，不能全场 0 块
  {
    const r = await runScenario(
      "线上回归：首推花被服务端拒收",
      baseConf({ plant_mode: "restock", restock_count: 1500 }),
      {
        lands: 20,
        // 模拟：只有 flowerId=23001 会被服务端拒收
        onSend: (op, body) => {
          if (op === "usrLand.plantBatch" && body.flowerId === 23001) {
            return new Error("花朵培育尚未成功");
          }
          return null;
        },
      }
    );
    ok(r.plantedLands > 0, `被拒收的花不拖累全场（本轮种下 ${r.plantedLands} 块，>0）`);
    ok(r.plantedFlowers.some((f) => f !== 23001), "其它花在顶替种植");
    ok(r.logs.some((l) => /跳过不可种花/.test(l)), "记录了被跳过的花名");
  }

  // 场景 6【回归】：restock 缺口悬殊时不得一株通吃
  //  23001 缺口 1491 / 23002、23003 缺口各 1 → 旧实现 64 块全给 23001
  {
    const bag = { 23001: 9, 23002: 1499, 23003: 1499 };
    const r = await runScenario(
      "gapFill 不得一株通吃",
      baseConf({ plant_mode: "restock", restock_count: 1500 }),
      { lands: 20, bag }
    );
    const uniq = [...new Set(r.plantedFlowers)];
    ok(uniq.length >= 2, `用到多种花（${uniq.length} 种：${uniq.join(",")}），未一株通吃`);
    ok(r.batchSizes.every((s) => s <= 8), "每批仍 ≤8 块");
    ok(r.plantedLands === 20, `20 块地全部种下（实际 ${r.plantedLands}）`);
  }

  // 场景 7【线上「偶发不种/出现空地」回归】：
  //   首轮全部命中「操作频繁」软失败。旧实现会 !progress 直接 break → 整场 0 块、留下空地。
  //   新实现应退避重试，最终把 20 块种满。
  {
    let batchCalls = 0;
    const r = await runScenario(
      "限频回归：首轮操作频繁",
      baseConf({ plant_mode: "restock", restock_count: 1500 }),
      {
        lands: 20,
        onSend: (op) => {
          if (op === "usrLand.plantBatch") {
            batchCalls++;
            if (batchCalls <= 3) return new Error("操作过于频繁，请稍后再试");
          }
          return null;
        },
      }
    );
    ok(r.logs.some((l) => /退避/.test(l)), "限频时进入退避重试（不整场放弃）");
    ok(r.logs.some((l) => /实际种下 20 块/.test(l)), `退避后补种满 20 块（日志：${r.logs.filter((l) => /实际种下/.test(l)).join("") || "无"}）`);
  }

  console.log(`\n==== 结果：${fail === 0 ? "全部通过" : fail + " 项失败"} ====`);
  process.exit(fail === 0 ? 0 : 1);
})();
