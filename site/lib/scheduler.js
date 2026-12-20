"use strict";
/**
 * 调度器：队列 → 并发 → 计费 → 收尾。
 * 计费口径与商业挂机站一致：按运行分钟数扣，扣到 0 自动停。
 */
const { q, now, getSetting } = require("./db");
const engine = require("./engine");
require("./modules"); // 注册挂机模块（engine 已加载完，无循环依赖）
const runner = require("./engine-v2");

const RUNNING = new Map(); // runId -> { acct: AbortController, lastBillAt, billedMinutes }

const settingInt = (k, d) => Number(getSetting(k, String(d)));

// 抓包目录：游戏在模拟器里跑时，mitm 落盘的 gs-ws.jsonl 会热更新 token
const WATCH_DIR = getSetting("watch_dir", "D:/WAI/rea/work/nox");

function logTo(runId, line) {
  const stamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const text = `[${stamp}] ${line}\n`;
  try {
    q.appendLog.run(text, runId);
  } catch {
    /* 日志失败不阻塞 */
  }
}

function finish(runId, status, error) {
  const run = q.runById.get(runId);
  if (!run || run.status === "finished" || run.status === "failed" || run.status === "stopped") return;
  const ctx = RUNNING.get(runId);
  const minutes = ctx ? Math.max(0, Math.floor((now() - (run.started_at ?? now())) / 60000)) : 0;
  try { ctx?.stats?.flush(runId); } catch { /* 统计落库失败不阻塞 */ }
  q.updateRun.run(
    status,
    run.started_at ?? now(),
    now(),
    minutes,
    error ?? null,
    run.log ?? "",
    runId
  );
  RUNNING.delete(runId);
  q.setAccountStatus.run("idle", error ?? null, run.account_id);
  logTo(runId, `[sched] 结束：${status}${error ? " · " + error : ""} · 计费 ${minutes} 分钟`);
}

async function startRun(run) {
  const account = q.accountById.get(run.account_id);
  if (!account) return finish(run.id, "failed", "账号已删除");

  const acct = new AbortController();
  const { StatsCollector } = require("./stats");
  const stats = new StatsCollector(account.id);
  RUNNING.set(run.id, { acct, lastBillAt: now(), stats, accountId: account.id, session: null });
  q.updateRun.run("running", now(), null, 0, null, run.log ?? "", run.id);
  q.setAccountStatus.run("running", null, account.id);

  // 模块选择：账号挂机配置（script_modules 开关）优先 → 账号 module_ids → 全局默认
  const AC = require("./accountconfig");
  const accCfg = AC.resolveConfig(account.opts);
  const fromCfg = engine.resolveModulesFromConfig(accCfg);
  const moduleIds = fromCfg || engine.resolveModules(account, getSetting("default_modules", '["lazySync","heart"]'));
  // 账号缓存的登录票据（uuid/gsToken/rpToken…），空则走全链
  let bundle = null;
  try {
    if (account.token_bundle) bundle = JSON.parse(account.token_bundle);
  } catch {
    /* 缓存损坏，忽略 */
  }
  // 账号级挂机参数：完整 account_config（模块里读 cfg.* 与 opts.*）
  let opts = null;
  try {
    if (account.opts) opts = JSON.parse(account.opts);
  } catch {
    /* 配置损坏，用默认值 */
  }
  logTo(run.id, `[sched] 启动 run#${run.id}（账号 ${account.game_user}）`);
  if (bundle?.gsToken) logTo(run.id, `[sched] 使用缓存票据 gsToken=${bundle.gsToken.slice(0, 8)}…`);
  else logTo(run.id, "[sched] 无缓存票据，走全链登录（需新鲜 uuid）");

  const onBundle = (nb) => {
    try {
      q.setAccountBundle.run(JSON.stringify(nb), account.id);
    } catch {
      /* 回存失败不阻塞 */
    }
  };

  // 经营统计收集器：onOp 记录 → 每分钟 flush 落库
  const onOp = (op, v) => stats.record(op, v);

  runner
    .runEngine({
      account,
      moduleIds,
      log: (line) => logTo(run.id, line),
      signal: acct.signal,
      bundle,
      watchDir: WATCH_DIR,
      onBundle,
      onOp,
      onSession: (s) => {
        const r = RUNNING.get(run.id);
        if (r) r.session = s;
        // 顺手记游戏昵称（登录块 166 是扁平结构，字段 4 = "s1234.示例昵称"），经营统计接口要显示
        try {
          const b166 = s?.loginData?.["166"];
          const nick = b166 && b166["4"];
          if (typeof nick === "string" && nick.includes(".") && nick !== account.game_nick) {
            q.setAccountNick.run(nick, account.id);
            account.game_nick = nick;
          }
        } catch { /* 昵称拿不到不影响挂机 */ }
      },
      opts,
    })
    .then(() => { stats.flush(run.id); finish(run.id, "finished", null); })
    .catch((e) => {
      const msg = e?.code ? `[${e.code}] ${e.message}` : e?.message || String(e);
      logTo(run.id, `[engine] 失败：${msg}`);
      stats.flush(run.id);
      finish(run.id, "failed", msg);
    });
}

/** 每分钟扣费；扣到 0 就中断。有代币先扣代币（billing_transactions 落流水），否则扣 users.minutes */
function hasBalance(userId) {
  const billing = require("./billing");
  const tokens = billing.S.tokensOfUser.all(userId).filter((t) => t.is_enabled);
  if (tokens.some((t) => t.balance_minutes > 0)) return true;
  const u = q.userById.get(userId);
  return !!u && u.minutes > 0;
}

function bill() {
  const billing = require("./billing");
  for (const [runId, ctx] of RUNNING) {
    const run = q.runById.get(runId);
    if (!run || run.status !== "running") {
      RUNNING.delete(runId);
      continue;
    }
    // 经营统计随计费周期落库（每分钟）
    try { ctx.stats?.flush(runId); } catch { /* 统计落库失败不阻塞 */ }
    if (now() - ctx.lastBillAt < 60000) continue;

    const user = q.userById.get(run.user_id);
    if (!user) {
      ctx.acct.abort();
      finish(runId, "failed", "用户不存在");
      continue;
    }
    // 代币优先
    const tokens = billing.S.tokensOfUser.all(user.id).filter((t) => t.is_enabled);
    const token = tokens.find((t) => t.balance_minutes > 0);
    if (token) {
      billing.txn({ tokenId: token.id, userId: user.id, type: "consume", delta: -1, reason: "挂机扣费", runId });
      ctx.lastBillAt = now();
      continue;
    }
    if (user.minutes <= 0) {
      logTo(runId, "[sched] 余额为 0，停止挂机");
      ctx.acct.abort();
      finish(runId, "stopped", "余额不足");
      continue;
    }

    q.addMinutes.run(-1, user.id);
    q.insertLedger.run(user.id, -1, "runtime", runId, now());
    ctx.lastBillAt = now();
  }
}

/** 队列派发 */
function dispatch() {
  const maxPerUser = settingInt("max_running_per_user", 10);
  for (const run of q.queuedRuns.all()) {
    const user = q.userById.get(run.user_id);
    if (!user || !user.is_active || !hasBalance(user.id)) {
      finish(run.id, "failed", user ? "余额不足" : "用户不可用");
      continue;
    }
    const running = q.runningRunsOfUser.all(run.user_id).length;
    if (running >= maxPerUser) continue;
    // 同一个游戏账号只能有一个 run：两个 run 抢同一条 gs 会话会互相顶号，
    // 表现为「会话已过期，请重新登录」并让两边都跑不成
    const dup = duplicateGameAccountRun(run);
    if (dup) {
      finish(run.id, "failed", `同一游戏账号已在运行（run#${dup.id}），并发会被顶号`);
      continue;
    }
    startRun(run);
  }
}

/** 找「同一个 game_user 但属于别的 account 行」的进行中 run */
function duplicateGameAccountRun(run) {
  const account = q.accountById.get(run.account_id);
  if (!account) return null;
  for (const other of q.allAccounts.all()) {
    if (other.id === account.id) continue;
    if (other.game_user !== account.game_user) continue;
    const active = q.activeRunOfAccount.get(other.id);
    if (active && active.id !== run.id) return active;
  }
  return null;
}

function requestStart(userId, accountId, isAdmin = false) {
  const account = q.accountById.get(accountId);
  if (!account || (account.user_id !== userId && !isAdmin)) throw Object.assign(new Error("账号不存在"), { status: 404 });

  const existing = q.activeRunOfAccount.get(accountId);
  if (existing) throw Object.assign(new Error("该账号已有进行中的任务"), { status: 409 });

  // 同一游戏账号重复导入成多个 account 行时，同时跑会互相顶号（会话已过期）
  for (const other of q.allAccounts.all()) {
    if (other.id === accountId || other.game_user !== account.game_user) continue;
    const active = q.activeRunOfAccount.get(other.id);
    if (active) {
      throw Object.assign(
        new Error(`游戏账号 ${account.game_user} 已在账号#${other.id} 运行（run#${active.id}），同时启动会被顶号`),
        { status: 409 }
      );
    }
  }

  const user = q.userById.get(userId);
  if (!user || !hasBalance(user.id)) throw Object.assign(new Error("余额不足，请先充值"), { status: 402 });

  const id = Number(
    q.insertRun.run(accountId, userId, "queued", now()).lastInsertRowid
  );
  // 手动启动 = 希望它一直跑，记下开机自启标记（重启后自动恢复）
  try { q.setAccountAutoStart.run(1, accountId); } catch { /* 老库没这列时忽略 */ }
  logTo(id, "[sched] 已入队");
  setImmediate(dispatch);
  return id;
}

function requestStop(userId, runId, isAdmin = false) {
  const run = q.runById.get(runId);
  if (!run || (run.user_id !== userId && !isAdmin)) throw Object.assign(new Error("任务不存在"), { status: 404 });
  // 手动停止 = 用户不想让它跑，顺手关掉开机自启，否则下次重启又被拉起来
  try { q.setAccountAutoStart.run(0, run.account_id); } catch { /* 老库没这列时忽略 */ }
  const ctx = RUNNING.get(runId);
  if (ctx) ctx.acct.abort();
  finish(runId, "stopped", "手动停止");
}

/**
 * 开机自启 / 掉线自恢复。
 *
 * 原来进程重启只把残留的 running 标成「服务重启，运行已中断」就结束，
 * 账号一直 idle —— 地里花全熟了没人收、也没人补种，用户看到的就是
 * 「成熟了为什么不自动种植」。现在只要 accounts.auto_start=1，
 * 重启后会自动重新入队；跑完/异常退出超过 auto_restart_secs 也会自动重来。
 *
 * 防打转：同一个账号在 auto_restart_secs 内失败过就不再自动拉起，
 * 避免登录失败/限流时变成 5 秒一次的重试风暴。
 */
function autoStart() {
  const gapSec = settingInt("auto_restart_secs", 60);
  const maxPerUser = settingInt("max_running_per_user", 10);
  for (const a of q.allAccounts.all()) {
    if (!a.auto_start) continue;
    if (a.status === "running" || a.status === "queued") continue;
    if (q.activeRunOfAccount.get(a.id)) continue;
    const user = q.userById.get(a.user_id);
    if (!user || !user.is_active || !hasBalance(user.id)) continue;
    if (q.runningRunsOfUser.all(a.user_id).length >= maxPerUser) continue;
    // 最近一次运行还没过冷静期就跳过
    const last = q.lastRunOfAccount.get(a.id);
    if (last && now() - (last.created_at ?? 0) < gapSec * 1000) continue;
    try {
      const id = Number(q.insertRun.run(a.id, a.user_id, "queued", now()).lastInsertRowid);
      logTo(id, `[sched] 开机自启：账号 ${a.game_user} 自动入队`);
    } catch (e) {
      console.error("[sched] 自启失败", a.id, e.message);
    }
  }
}

function tick() {
  try {
    bill();
    dispatch();
    autoStart();
  } catch (e) {
    console.error("[sched]", e.message);
  }
}

function start() {
  setInterval(tick, 5000);
  setInterval(bill, 15000);
  // 进程重启后，把上次残留的 running 标记为中断；账号状态同步归位
  for (const run of q.recentRuns.all(200)) {
    if (run.status === "running") {
      q.updateRun.run("failed", run.started_at, now(), 0, "服务重启中断", run.log ?? "", run.id);
    }
  }
  for (const a of q.allAccounts.all()) {
    if (a.status === "running") q.setAccountStatus.run("idle", "服务重启，运行已中断", a.id);
  }
}

/**
 * 取某账号正在挂机的实时 session（没在挂机 / 连接已断则 null）。
 * 面板查状态优先用它：同账号再开一条 ws 会把挂机那条顶掉，
 * 挂机就得重连，重连又是一次登录请求 —— 连环撞限流。
 */
function getLiveSession(accountId) {
  const id = Number(accountId);
  for (const [, v] of RUNNING) {
    if (v.accountId === id && v.session && v.session.ready && v.session.loginData) return v.session;
  }
  return null;
}

module.exports = { start, requestStart, requestStop, RUNNING, getLiveSession };
