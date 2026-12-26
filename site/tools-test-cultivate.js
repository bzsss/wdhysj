"use strict";
/**
 * 苗圃（鲜花培育）离线测试 —— 复现并验证线上「只收获、从不种下」的 bug 已修复。
 *
 * 线上现象（用户日志）：
 *   [培育] 收获 栀子花 跳过：尚未培育
 *   [培育] 收获 梦紫郁金香 跳过：已收获
 *   （没有任何 [培育] 培育 X 行 → 苗圃永远是空的）
 *
 * 根因：收获阶段把「尚未培育 / 已收获」的花塞进 skip 集合，
 *      培育阶段又用 `if (skip.has(...)) continue`，于是全部被跳过。
 * 修复后：培育阶段只看 skipCultivate（已培育/未开放），
 *        「尚未培育」「已收获」的花必须被 cultivate 种下去。
 */
const engine = require("./lib/engine");
const captured = {};
const _orig = engine.registerModule;
engine.registerModule = (id, name, run, needs) => { captured[id] = { id, name, run, needs }; return _orig(id, name, run, needs); };
require("./lib/modules3");
const runCultivate = captured["cultivate"]?.run;
if (!runCultivate) { console.error("cultivate 未注册"); process.exit(2); }

const NOW = Date.now();

// 6 个花种：3 个「尚未培育」，3 个「已收获」，culTime 均已过期
function cultBlock(ids) {
  const m = {};
  for (const id of ids) m[id] = { "0": 10000000000001, "1": id, "2": 16, "3": NOW - 3600e3, "4": 0, "7": 1 };
  return { "0": m };
}

async function runScenario(name, opts = {}) {
  const ids = opts.ids || [23001, 23002, 23003, 23004, 23005, 23006];
  const recvNotCultivated = new Set(opts.recvNotCultivated || [23001, 23002, 23003]);
  const recvHarvested = new Set(opts.recvHarvested || [23004, 23005, 23006]);
  const cultivating = new Set(opts.cultivating || []);

  const loginData = { "101": cultBlock(ids) };
  const calls = [];
  const session = {
    loginData,
    async send(op, body) {
      calls.push({ op, body });
      if (op === "cultivate.enterCultivate") return { "101": cultBlock(ids) };
      if (op === "cultivate.recv") {
        if (recvNotCultivated.has(body.flowerId)) throw new Error("尚未培育");
        if (recvHarvested.has(body.flowerId)) throw new Error("已收获");
        return { "1": {} };
      }
      if (op === "cultivate.cultivate") {
        if (cultivating.has(body.flowerId)) throw new Error("已培育");
        return { "1": {} };
      }
      return {};
    },
  };

  const logs = [];
  await runCultivate({
    session, account: { id: 2 }, log: (s) => logs.push(s),
    signal: { aborted: false }, opts: engine.resolveOpts({}), cfg: { cultivate: opts.conf || {} },
  });

  const recvCalls = calls.filter((c) => c.op === "cultivate.recv" && c.body?.flowerId);
  const cultCalls = calls.filter((c) => c.op === "cultivate.cultivate");
  console.log(`\n=== ${name} ===`);
  console.log("  recv 次数:", recvCalls.length, " cultivate 次数:", cultCalls.length);
  console.log("  被培育的花:", cultCalls.map((c) => c.body.flowerId).join(",") || "(无)");
  console.log("  日志:", logs.join(" | "));
  return { cultCalls, recvCalls, logs };
}

(async () => {
  let fail = 0;
  const ok = (c, m) => { console.log(`  [${c ? "PASS" : "FAIL"}] ${m}`); if (!c) fail++; };

  // 场景 1：线上原样复现 —— 收获全部业务拒绝，培育必须照常进行
  {
    const r = await runScenario("线上复现：收获全拒，培育仍要发生");
    ok(r.cultCalls.length === 6, `6 个花种都被培育（实际 ${r.cultCalls.length}）`);
    ok(r.cultCalls.some((c) => c.body.flowerId === 23001), "「尚未培育」的花也被种下");
    ok(r.cultCalls.some((c) => c.body.flowerId === 23004), "「已收获」的花也被种下");
    ok(r.logs.some((l) => /培育 .*→/.test(l)), "日志出现「培育 X →」行");
  }

  // 场景 2：已在培育中（culTime 未到）的花不重复培育
  {
    const ids = [23101, 23102];
    const block = cultBlock(ids);
    block["0"][23101]["3"] = NOW + 3600e3; block["0"][23101]["4"] = 1; // 培育中，未来成熟
    const calls = [];
    const session = {
      loginData: { "101": block },
      async send(op, body) {
        calls.push({ op, body });
        if (op === "cultivate.enterCultivate") return { "101": block };
        if (op === "cultivate.recv") throw new Error("尚未培育");
        if (op === "cultivate.cultivate") return { "1": {} };
        return {};
      },
    };
    const logs = [];
    await runCultivate({ session, account: { id: 2 }, log: (s) => logs.push(s), signal: { aborted: false }, opts: engine.resolveOpts({}), cfg: { cultivate: {} } });
    const cult = calls.filter((c) => c.op === "cultivate.cultivate").map((c) => c.body.flowerId);
    console.log("\n=== 培育中的花不重复培育 ===");
    console.log("  培育调用:", cult.join(",") || "(无)");
    ok(!cult.includes(23101), "culTime 未到的 23101 没有被重复培育");
    ok(cult.includes(23102), "到期的 23102 被培育");
  }

  // 场景 3：auto_cultivate=false 时只收不种
  {
    const r = await runScenario("auto_cultivate=false", { conf: { auto_cultivate: false } });
    ok(r.cultCalls.length === 0, "关闭培育后不出 cultivate 调用");
  }

  // 场景 4：服务端回「已培育」→ 后续阶段跳过，不死循环
  {
    const r = await runScenario("服务端回「已培育」", { cultivating: new Set([23001]) });
    ok(r.cultCalls.filter((c) => c.body.flowerId === 23001).length === 1, "「已培育」只请求一次，不重复刷");
  }

  console.log(`\n==== 结果：${fail === 0 ? "全部通过" : fail + " 项失败"} ====`);
  process.exit(fail === 0 ? 0 : 1);
})();
