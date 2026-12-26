"use strict";
/**
 * 监控与订单修复回归：
 *   - landPlant：居民订单缺花纳入需求优先；预览计划不消耗真实需求（订单缺花按需种下）
 *   - satinOrders / decorateOrders：先读块 105.0.6/105.0.7 订单状态（无订单/视频/冷却/缺料不发请求）
 */
const assert = require("node:assert/strict");
const engine = require("./lib/engine");
const { registerModule } = engine;
const captured = new Map();
engine.registerModule = (id, name, run, needs) => { captured.set(id, run); return registerModule(id, name, run, needs); };
require("./lib/modules2");
const m3 = require("./lib/modules3");
const mod = (id) => captured.get(id);

const baseCtx = (session, cfg, logs) => ({
  session, account: { id: 9, game_user: "u", game_nick: "测试园" },
  log: (s) => logs.push(s), signal: { aborted: false },
  opts: engine.resolveOpts({ delayMs: 300 }), cfg,
});

(async () => {
  let fail = 0;
  const check = async (name, fn) => {
    try { await fn(); console.log(`PASS ${name}`); }
    catch (e) { fail++; console.error(`FAIL ${name}: ${e.message}`); }
  };

  await check("parseResidentRequirements 已导出（供种花需求采集复用）", async () => {
    assert.equal(typeof m3.parseResidentRequirements, "function");
    assert.deepEqual(m3.parseResidentRequirements({ "2": [[23011, 2]] }), [{ itemId: 23011, need: 2 }]);
  });

  await check("landPlant：居民订单缺花优先种下，预览计划不提前消耗需求", async () => {
    const plants = [];
    const landMap = {
      "1001": [0, 0, 0, 0, [], 0],
      "1002": [0, 0, 0, 0, [], 0],
    };
    const session = {
      loginData: {
        "7": { "0": { "32": {} } },
        "100": { "0": { "1": landMap } },
        "101": { "0": { "23005": { "1": 23005, "4": 2 }, "23011": { "1": 23011, "4": 2 } } },
        // 居民订单需要红玫瑰 23011×1（视频=0、无冷却）
        "105": { "0": { "1": { "1": { "0": 1, "1": 1, "2": [[23011, 1]], "3": 0, "4": 0 } } } },
      },
      async send(op, body) {
        if (op === "usrLand.plantBatch") plants.push({ flowerId: body.flowerId, landIds: body.landIds });
        if (op === "usrLand.refresh") return { "100": { "0": { "1": landMap } } };
        return {};
      },
    };
    const cfg = {
      land_plant: {
        auto_plant: true, auto_harvest: false, unlock_land: false, plant_mode: "restock",
        restock_count: 100, task_priority: true, specific_flower_ids: [], quality_filter: [],
        plant_blacklist: [], plant_group_size: 0,
      },
      flower_art: { auto_make: false },
      customer_orders: {},
    };
    const logs = [];
    await mod("landPlant")(baseCtx(session, cfg, logs));
    const total = plants.reduce((n, p) => n + p.landIds.length, 0);
    assert.equal(total, 2, "两块空地都应种下");
    const req = plants.find((p) => p.flowerId === 23011);
    assert.equal(req?.landIds.length, 1, "需求缺花 23011×1 应只种 1 块（预览不应吃掉需求）");
    const rest = plants.find((p) => p.flowerId !== 23011);
    assert.equal(rest?.flowerId, 23005, "剩余空地交给补库存（库存同为 0，按编号取 23005）");
    assert.ok(logs.some((l) => /需求缺花/.test(l) && /红玫瑰×1/.test(l)), "日志应显示居民订单缺花进入需求");
    assert.ok(logs.some((l) => /补库存目标 100/.test(l)), "日志应输出补库存缺口监控");
  });

  await check("satinOrders：无订单/视频/冷却/缺料时不发交单请求，条件满足才交", async () => {
    assert.ok(mod("satinOrders"), "satinOrders 应已注册");
    const runCase = async (block105, bag) => {
      const calls = [];
      const session = {
        loginData: { "7": { "0": { "32": bag || {} } }, "105": block105 },
        async send(op, body) { calls.push({ op, body }); return op === "orderFlower.finishSatinOrder" ? { "7": {} } : { "105": block105 }; },
      };
      const logs = [];
      await mod("satinOrders")(baseCtx(session, { satin_orders: {} }, logs));
      return { calls, logs };
    };
    const empty = await runCase({ "0": { "1": {} } }, {});
    assert.equal(empty.calls.filter((c) => c.op === "orderFlower.finishSatinOrder").length, 0);
    assert.ok(empty.logs.some((l) => /暂无订单/.test(l)));

    const video = await runCase({ "0": { "6": { "0": [[23011, 1]], "4": 1, "6": 0 } } }, { 23011: 5 });
    assert.equal(video.calls.filter((c) => c.op === "orderFlower.finishSatinOrder").length, 0);
    // 合并上游 2c2a871e 后：视频单改走 share19（每日 5 次，不耗花），不再只是跳过
    assert.equal(video.calls.filter((c) => c.op === "usr.share" && c.body.shareId === 19).length, 1, "视频单应走 share19");

    const cd = await runCase({ "0": { "6": { "0": [[23011, 1]], "4": 0, "6": Date.now() + 600000 } } }, { 23011: 5 });
    assert.equal(cd.calls.filter((c) => c.op === "orderFlower.finishSatinOrder").length, 0);
    assert.ok(cd.logs.some((l) => /冷却中/.test(l)));

    const short = await runCase({ "0": { "6": { "0": [[23011, 2]], "4": 0, "6": 0 } } }, { 23011: 1 });
    assert.equal(short.calls.filter((c) => c.op === "orderFlower.finishSatinOrder").length, 0);
    assert.ok(short.logs.some((l) => /材料不足/.test(l)));

    const ok = await runCase({ "0": { "6": { "0": [[23011, 2]], "4": 0, "6": 0 } } }, { 23011: 2 });
    assert.equal(ok.calls.filter((c) => c.op === "orderFlower.finishSatinOrder").length, 1, "满足条件应发一次交单");
    assert.ok(ok.logs.some((l) => /本轮 1 单/.test(l)));
  });

  await check("decorateOrders：读块 105.0.7，条件满足才发 finishDecorateOrder", async () => {
    assert.ok(mod("decorateOrders"), "decorateOrders 应已注册");
    const calls = [];
    const block105 = { "0": { "7": { "0": [[23011, 1]], "4": 0, "6": 0 } } };
    const session = {
      loginData: { "7": { "0": { "32": { 23011: 3 } } }, "105": block105 },
      async send(op, body) { calls.push({ op, body }); return op === "orderFlower.finishDecorateOrder" ? { "7": {} } : { "105": block105 }; },
    };
    const logs = [];
    await mod("decorateOrders")(baseCtx(session, { decorate_orders: {} }, logs));
    assert.equal(calls.filter((c) => c.op === "orderFlower.finishDecorateOrder").length, 1);
    assert.ok(logs.some((l) => /本轮 1 单/.test(l)));
  });

  console.log(fail === 0 ? "ALL PASS" : `${fail} FAILED`);
  process.exit(fail === 0 ? 0 : 1);
})();
