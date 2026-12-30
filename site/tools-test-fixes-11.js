"use strict";
/**
 * 11 项问题修复的离线回归：
 *   - 背包材料协议 bag.use
 *   - 种花：补库存达到目标停止 / 指定花朵严格白名单 / 无库存已培育花也能种
 *   - 材料商店（shopCultivate）金币材料自动购买 + 保留金币
 *   - 双倍金币看广告失败 Server酱推送（按账号 SendKey）
 *   - 首页双倍金币状态解码
 */
const assert = require("node:assert/strict");
const engine = require("./lib/engine");
const { registerModule } = engine;
const captured = new Map();
// 保留原注册，同时记录每个模块最终 run（modules3 覆盖 modules2 后仍取最新）
engine.registerModule = (id, name, run, needs) => { captured.set(id, run); return registerModule(id, name, run, needs); };
require("./lib/modules2");
require("./lib/modules3");
const mod = (id) => captured.get(id);
const modulestate = require("./lib/modulestate");
const serverchan = require("./lib/serverchan");
const accountconfig = require("./lib/accountconfig");

const emptyLands = (n) => {
  const m = {};
  for (let i = 1; i <= n; i++) m[i] = [0, 0, 0, 0, [], 0];
  return { "0": { "1": m } };
};
const sleepDelay = async (opts) => {};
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

  await check("背包材料走 bag.use（iid/num/useDstValue）", async () => {
    const ops = [];
    const session = {
      loginData: { "7": { "0": { "32": { 954: 5 } } } },
      async send(op, body) { ops.push({ op, body }); return { "7": {} }; },
    };
    const cfg = { bag_use: { item_rules: { 954: { enabled: true, keep_stock: 0, priority: 0 } } } };
    await mod("bagUse")(baseCtx(session, cfg, []));
    const use = ops.find((o) => o.op.startsWith("bag.use"));
    assert.ok(use, "应发送背包使用请求");
    assert.equal(use.op, "bag.use");
    assert.deepEqual(use.body, { iid: 954, num: 1, useDstValue: 0 });
  });

  await check("补库存达到目标后停止种植（不再轮换其它花）", async () => {
    const calls = [];
    const session = {
      loginData: {
        "7": { "0": { "32": { 23001: 2000, 23002: 2000, 23003: 2000 } } },
        "100": emptyLands(10),
        "101": { "0": { 23001: { "1": 23001, "4": 2 }, 23002: { "1": 23002, "4": 2 }, 23003: { "1": 23003, "4": 2 } } },
      },
      async send(op, body) { calls.push(op); return op === "usrLand.refresh" ? { "100": session.loginData["100"] } : {}; },
    };
    const cfg = { land_plant: {
      auto_plant: true, auto_harvest: false, unlock_land: false,
      plant_mode: "restock", restock_count: 1500, specific_flower_ids: [],
      quality_filter: [], plant_blacklist: [], plant_group_size: 0,
    } };
    const logs = [];
    await mod("landPlant")(baseCtx(session, cfg, logs));
    assert.equal(calls.filter((x) => x === "usrLand.plantBatch").length, 0, "达到目标库存后不应种任何地");
  });

  await check("指定花朵模式：配置无效编号不退回全量花", async () => {
    const calls = [];
    const session = {
      loginData: {
        "7": { "0": { "32": { 23001: 50 } } },
        "100": emptyLands(5),
        "101": { "0": { 23001: { "1": 23001, "4": 2 }, 23002: { "1": 23002, "4": 2 } } },
      },
      async send(op, body) { calls.push(op); return op === "usrLand.refresh" ? { "100": session.loginData["100"] } : {}; },
    };
    const cfg = { land_plant: {
      auto_plant: true, auto_harvest: false, unlock_land: false,
      plant_mode: "specific", specific_flower_ids: ["白百合"], restock_count: 1500,
      quality_filter: [], plant_blacklist: [],
    } };
    const logs = [];
    await mod("landPlant")(baseCtx(session, cfg, logs));
    assert.equal(calls.filter((x) => x === "usrLand.plantBatch").length, 0, "无效编号不应种出任何花");
    assert.ok(logs.some((l) => /花种池为空/.test(l)), "应记录花种池为空");
  });

  await check("无背包库存的已培育花也能被指定种植", async () => {
    const planted = [];
    const session = {
      loginData: {
        "7": { "0": { "32": { 23001: 50 } } }, // 23002 背包 0
        "100": emptyLands(4),
        "101": { "0": { 23001: { "1": 23001, "4": 2 }, 23002: { "1": 23002, "4": 2 } } },
      },
      async send(op, body) {
        if (op === "usrLand.plantBatch") {
          planted.push(body.flowerId);
          const m = session.loginData["100"]["0"]["1"];
          for (const id of body.landIds) m[String(id)] = [body.flowerId, 2, 1, 0, [], Date.now() + 3600000];
          return { "100": {} };
        }
        return op === "usrLand.refresh" ? { "100": session.loginData["100"] } : {};
      },
    };
    const cfg = { land_plant: {
      auto_plant: true, auto_harvest: false, unlock_land: false,
      plant_mode: "specific", specific_flower_ids: [23002], restock_count: 1500,
      quality_filter: [], plant_blacklist: [],
    } };
    await mod("landPlant")(baseCtx(session, cfg, []));
    assert.ok(planted.length > 0, "应种下 23002");
    assert.ok(planted.every((f) => f === 23002), "只种指定花 23002");
  });

  await check("材料商店按金币购买并向 gold_limit 保留", async () => {
    const ops = [];
    const session = {
      loginData: { "7": { "0": { "44": 20000, "41": 0, "32": {} } } },
      async send(op, body) {
        ops.push({ op, body });
        if (op === "shopCultivate.enter") {
          return { "150": {
            "1": { "10001": [1401, 3200], "10002": [1402, 4200] },
            "2": "2026-12-25T00:00:00.000Z", "3": "2026-12-25T10:00:00.000Z", "4": 0, "6": {},
          } };
        }
        return { "150": {} };
      },
    };
    const cfg = { shop_buy: { material_shop: true, gold_limit: 1000, free_refresh: false } };
    const logs = [];
    await mod("shopBuy")(baseCtx(session, cfg, logs));
    const buys = ops.filter((o) => o.op === "shopCultivate.buy").map((o) => o.body.shopId);
    assert.deepEqual(buys.sort((a, b) => a - b), [10001, 10002], "应购买两个金币材料");
    assert.ok(logs.some((l) => /花费 7400 金币/.test(l)), "日志应汇总花费");
  });

  await check("材料商店金币不足保留线时不购买", async () => {
    const ops = [];
    const session = {
      loginData: { "7": { "0": { "44": 3500, "41": 0, "32": {} } } },
      async send(op, body) {
        ops.push({ op, body });
        if (op === "shopCultivate.enter") {
          return { "150": { "1": { "10001": [1401, 3200] }, "4": 0, "6": {} } };
        }
        return { "150": {} };
      },
    };
    await mod("shopBuy")(baseCtx(session, { shop_buy: { material_shop: true, gold_limit: 1000, free_refresh: false } }, []));
    assert.equal(ops.filter((o) => o.op === "shopCultivate.buy").length, 0, "可花 2500 < 3200，不应购买");
  });

  await check("材料商店货架为空时自动免费刷新并购买刷新后的材料（园土）", async () => {
    const ops = [];
    const state = { "1": {}, "4": 0, "6": {}, "3": Date.now() };
    const session = {
      loginData: { "7": { "0": { "44": 50000, "41": 0, "32": {} } }, "150": state },
      async send(op, body) {
        ops.push({ op, body });
        if (op === "shopCultivate.enter") return { "150": state };
        if (op === "shopCultivate.buy") { state["6"][String(body.shopId)] = 1; return { "150": {} }; }
        if (op === "shopCultivate.refresh") {
          state["4"] = Number(state["4"] || 0) + 1;
          state["1"] = Number(state["4"]) === 1 ? { "10020": [1422, 3200] } : {};
          return { "150": state };
        }
        return {};
      },
    };
    const logs = [];
    await mod("shopBuy")(baseCtx(session, { shop_buy: { material_shop: true, free_refresh: true, gold_limit: 0 } }, logs));
    assert.ok(ops.filter((o) => o.op === "shopCultivate.refresh").length >= 1, "空货架应触发免费刷新");
    assert.ok(ops.some((o) => o.op === "shopCultivate.buy" && o.body.shopId === 10020), "应购买刷新后的园土");
    assert.ok(logs.some((l) => /购买 园土×1/.test(l)), "日志应显示购买园土");
    const def = accountconfig.defaultConfig().shop_buy;
    assert.equal(def.free_refresh, true, "free_refresh 默认应为 true");
  });

  await check("材料商店状态识别跳过伪状态块（不误买材料#1）", async () => {
    const ops = [];
    const real = { "1": { "10020": [1422, 3200] }, "4": 0, "6": {}, "3": Date.now() };
    const fake = { "1": { "1": [1, 1], "2": [2, 300109], "4": [4, 1798375691699] }, "2": 1, "3": 2, "4": 3, "6": {} };
    const session = {
      loginData: { "7": { "0": { "44": 50000, "41": 0, "32": {} } }, "99": fake, "150": real },
      async send(op, body) {
        ops.push({ op, body });
        if (op === "shopCultivate.enter") return {};
        if (op === "shopCultivate.buy") return { "150": {} };
        return {};
      },
    };
    await mod("shopBuy")(baseCtx(session, { shop_buy: { material_shop: true, free_refresh: false, gold_limit: 0 } }, []));
    assert.ok(ops.some((o) => o.op === "shopCultivate.buy" && o.body.shopId === 10020), "应识别真实 150 号商店状态并购买园土");
    assert.ok(!ops.some((o) => o.op === "shopCultivate.buy" && o.body.shopId === 1), "不得误买伪状态块中的材料#1");
  });

  await check("材料商店元宝自动刷新只执行不超过上限的刷新", async () => {
    const ops = [];
    const state = { "1": { "10020": [1463, 3200] }, "4": 3, "6": {}, "3": Date.now() };
    const shelves = [10020, 10021, 10022, 10023];
    let refreshIdx = 0;
    const session = {
      loginData: { "7": { "0": { "44": 50000, "41": 100, "32": {} } }, "150": state },
      async send(op, body) {
        ops.push({ op, body });
        if (op === "shopCultivate.enter") return { "150": state };
        if (op === "shopCultivate.buy") { state["6"][String(body.shopId)] = 1; return { "150": {} }; }
        if (op === "shopCultivate.refresh") {
          state["4"] = Number(state["4"] || 0) + 1;
          refreshIdx += 1;
          const id = shelves[refreshIdx];
          state["1"] = id ? { [String(id)]: [1463, 3200] } : {};
          return { "150": state };
        }
        return {};
      },
    };
    const logs = [];
    await mod("shopBuy")(baseCtx(session, { shop_buy: { material_shop: true, free_refresh: true, auto_refresh_yuanbao: 2, gold_limit: 0 } }, logs));
    assert.equal(ops.filter((o) => o.op === "shopCultivate.refresh").length, 2, "上限 2 元宝：第4次1元宝、第5次2元宝，第6次3元宝应停止");
    assert.deepEqual(ops.filter((o) => o.op === "shopCultivate.buy").map((o) => o.body.shopId), [10020, 10021, 10022], "每轮刷新后的货架都应购买");
    assert.ok(logs.some((l) => /元宝刷新 2 次，花费 3 元宝/.test(l)), "日志应汇总元宝刷新次数和花费");
    const def = accountconfig.defaultConfig().shop_buy;
    assert.equal(def.auto_refresh_yuanbao, 0, "元宝自动刷新默认应为 0（不刷新）");
    const schema = require("./public/config-schema.json");
    const shopCard = schema.cards.find((c) => c.id === "mod-shop-giftbag");
    assert.ok(shopCard.fields.some((f) => f.path === "shop_buy.auto_refresh_yuanbao" && f.label === "材料商店自动刷新"), "礼包与材料商店卡片应有材料商店自动刷新字段");
  });

  await check("材料商店元宝自动刷新上限为 0 时不使用元宝刷新", async () => {
    const ops = [];
    const state = { "1": { "10020": [1463, 3200] }, "4": 3, "6": {}, "3": Date.now() };
    const session = {
      loginData: { "7": { "0": { "44": 50000, "41": 100, "32": {} } }, "150": state },
      async send(op, body) {
        ops.push({ op, body });
        if (op === "shopCultivate.enter") return { "150": state };
        if (op === "shopCultivate.buy") { state["6"][String(body.shopId)] = 1; return { "150": {} }; }
        if (op === "shopCultivate.refresh") { state["4"] = Number(state["4"] || 0) + 1; return { "150": state }; }
        return {};
      },
    };
    await mod("shopBuy")(baseCtx(session, { shop_buy: { material_shop: true, free_refresh: true, auto_refresh_yuanbao: 0, gold_limit: 0 } }, []));
    assert.equal(ops.filter((o) => o.op === "shopCultivate.refresh").length, 0, "上限为 0 时不得用元宝刷新");
  });

  await check("所有默认配置项都在配置页 schema 中可见（无隐藏项）", async () => {
    const schema = require("./public/config-schema.json");
    const def = accountconfig.defaultConfig();
    const flat = (o, p = "", out = []) => {
      if (o && typeof o === "object" && !Array.isArray(o)) {
        for (const [k, v] of Object.entries(o)) {
          if (p === "" && k === "script_modules") continue;
          flat(v, p ? p + "." + k : k, out);
        }
      } else out.push(p);
      return out;
    };
    const schemaPaths = new Set();
    for (const c of schema.cards) for (const f of c.fields || []) schemaPaths.add(f.path);
    const missing = flat(def).filter((p) => !schemaPaths.has(p)
      && !p.includes(".item_rules.")
      && !p.startsWith("guild.race_priority.")
      && !p.endsWith(".task_priority")
      && !p.endsWith("._engine"));
    assert.deepEqual(missing, [], "存在未显示在配置页的默认配置项: " + missing.join(", "));
  });

  await check("Server酱 SendKey 解析与推送（Turbo / v3）", async () => {
    assert.equal(serverchan.parseSendKey("SCTabc").version, 2);
    assert.equal(serverchan.parseSendKey("SCTabc").key, "SCTabc");
    const v3 = serverchan.parseSendKey("sctp1234tTokenXYZ");
    assert.equal(v3.version, 3);
    assert.equal(v3.uid, "1234");
    assert.equal(v3.key, "TokenXYZ");
    assert.equal(serverchan.serverChanUrl(v3), "https://1234.push.ft07.com/send/TokenXYZ.send");
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0 }) };
    };
    const r = await serverchan.sendServerChan({ sendKey: "SCTabc", title: "T", description: "D", fetchImpl });
    assert.equal(r.ok, true);
    assert.equal(seen[0].url, "https://sctapi.ftqq.com/SCTabc.send");
    assert.ok(String(seen[0].init.body).includes("title=T"));
    assert.ok(String(seen[0].init.body).includes("desp=D"));
  });

  await check("双倍金币看广告失败触发 Server酱推送（按账号 SendKey）", async () => {
    const seen = [];
    const oldFetch = global.fetch;
    global.fetch = async (url, init) => {
      seen.push({ url, init });
      return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0 }) };
    };
    try {
      const session = {
        loginData: { "118": { "2": 0 }, "31": { "0": { "11": {} } } },
        async send(op) { throw new Error("广告播放失败"); },
      };
      const cfg = { video_double: { serverchan_sendkey: "SCTacct9" } };
      const logs = [];
      await mod("videoDouble")(baseCtx(session, cfg, logs));
      assert.equal(seen.length, 1, "应推送一次");
      assert.ok(seen[0].url.includes("SCTacct9"));
      assert.ok(decodeURIComponent(String(seen[0].init.body)).includes("广告播放失败"));
      assert.ok(logs.some((l) => /Server酱推送/.test(l)));
      // 冷却期内再次失败不重复推送
      await mod("videoDouble")(baseCtx(session, cfg, logs));
      assert.equal(seen.length, 1, "冷却期内不重复推送");
    } finally { global.fetch = oldFetch; }
  });

  await check("双倍金币状态解码（块118 eTime）", async () => {
    const now = Date.now();
    const active = modulestate.decodeAll({ "118": { "2": now + 600000 } });
    assert.equal(active.videoDouble.active, true);
    assert.ok(active.videoDouble.remainMs > 590000 && active.videoDouble.remainMs <= 600000);
    const inactive = modulestate.decodeAll({ "118": { "2": now - 1 } });
    assert.equal(inactive.videoDouble.active, false);
  });

  await check("默认配置包含双倍金币账号级 SendKey，schema 卡有对应字段", async () => {
    const d = accountconfig.defaultConfig();
    assert.equal(typeof d.video_double.serverchan_sendkey, "string");
    const schema = require("./public/config-schema.json");
    const card = schema.cards.find((c) => c.id === "mod-video-double");
    assert.ok(card.fields.some((f) => f.path === "video_double.serverchan_sendkey"));
  });

  await check("礼包与材料商店含金币材料独立开关且默认开启", async () => {
    const fs = require("node:fs");
    const d = accountconfig.defaultConfig();
    assert.equal(d.shop_buy.material_shop, true, "默认配置 shop_buy.material_shop 应为 true");
    const schema = require("./public/config-schema.json");
    const card = schema.cards.find((c) => c.id === "mod-shop-giftbag");
    assert.ok(card, "应存在礼包与材料商店卡片");
    assert.equal(card.moduleKey, "shop_giftbag");
    const field = card.fields.find((f) => f.path === "shop_buy.material_shop");
    assert.ok(field, "卡片内应有 shop_buy.material_shop 独立开关");
    assert.ok(/金币材料|材料商店/.test(field.label), "开关标签应可辨识");
    const appSrc = fs.readFileSync("./public-v2/app.js", "utf8");
    const paidLine = appSrc.split(/\r?\n/).find((l) => l.includes("const isPaidField"));
    assert.ok(paidLine && /shop_buy\\\.material_shop/.test(paidLine), "金币材料开关不应被标为付费/消耗项（否则前端默认关/弹确认）");
  });

  console.log(fail === 0 ? "ALL PASS" : `${fail} FAILED`);
  process.exit(fail === 0 ? 0 : 1);
})();
