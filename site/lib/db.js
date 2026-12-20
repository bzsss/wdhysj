"use strict";
/**
 * 数据层：node:sqlite 内置，零依赖。
 * 表结构就是挂机站的骨架：用户 → 余额 → 账号 → 运行记录 → 流水。
 */
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const fs = require("node:fs");

const DATA_DIR = path.join(__dirname, "..", "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

// 库文件放在 data/db/ 子目录：WAL/SHM 与库同目录，独立一层便于整体搬迁与备份，
// 也避免和抓包/配置类 json 混在一起被外部工具（杀软、索引器）扫到而占用句柄。
const DB_DIR = path.join(DATA_DIR, "db");
fs.mkdirSync(DB_DIR, { recursive: true });
const DB_PATH = path.join(DB_DIR, "app.db");

// 旧位置 data/app.db 存在且新位置为空时，自动迁移一次（迁移后旧文件保留作备份）
const LEGACY_DB = path.join(DATA_DIR, "app.db");
if (!fs.existsSync(DB_PATH) && fs.existsSync(LEGACY_DB)) {
  fs.copyFileSync(LEGACY_DB, DB_PATH);
}

const db = new DatabaseSync(DB_PATH);

// 进程被强杀后 WAL 句柄可能短暂被外部进程占用，PRAGMA 会报 disk I/O error。
// 这种是瞬时锁，退避重试即可，不要因此让整个服务起不来。
function execWithRetry(sql, tries = 6) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { db.exec(sql); return; }
    catch (e) {
      lastErr = e;
      if (!/disk I\/O error|locked|busy/i.test(String(e.message))) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
  throw lastErr;
}

execWithRetry("PRAGMA journal_mode = WAL");
db.exec("PRAGMA foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  username     TEXT NOT NULL UNIQUE,
  pass_hash    TEXT NOT NULL,
  role         TEXT NOT NULL DEFAULT 'user',
  minutes      INTEGER NOT NULL DEFAULT 0,
  is_active    INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label         TEXT NOT NULL,
  game_user     TEXT NOT NULL,
  game_pass     TEXT NOT NULL,
  channel       TEXT NOT NULL DEFAULT 'weichatapp',
  server_index  INTEGER,
  status        TEXT NOT NULL DEFAULT 'idle',
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  UNIQUE(user_id, game_user)
);

CREATE TABLE IF NOT EXISTS runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status      TEXT NOT NULL DEFAULT 'queued',
  started_at  INTEGER,
  finished_at INTEGER,
  minutes_used INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  log         TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delta      INTEGER NOT NULL,
  reason     TEXT NOT NULL,
  run_id     INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS config_templates (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  config     TEXT NOT NULL,
  is_public  INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS account_stats (
  account_id              INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  stat_date               TEXT NOT NULL,
  gld                     INTEGER NOT NULL DEFAULT 0,
  exp                     INTEGER NOT NULL DEFAULT 0,
  dmd                     INTEGER NOT NULL DEFAULT 0,
  speed_up_card           INTEGER NOT NULL DEFAULT 0,
  flower_shop_coin        INTEGER NOT NULL DEFAULT 0,
  flower_harvest_num      INTEGER NOT NULL DEFAULT 0,
  flower_art_sell_num     INTEGER NOT NULL DEFAULT 0,
  order_flower_finish_num INTEGER NOT NULL DEFAULT 0,
  order_palace_finish_num INTEGER NOT NULL DEFAULT 0,
  order_customer_finish_num INTEGER NOT NULL DEFAULT 0,
  order_satin_finish_num  INTEGER NOT NULL DEFAULT 0,
  satin                   INTEGER NOT NULL DEFAULT 0,
  order_decorate_finish_num INTEGER NOT NULL DEFAULT 0,
  wood                    INTEGER NOT NULL DEFAULT 0,
  last_synced_run_id      INTEGER,
  updated_at              INTEGER NOT NULL,
  PRIMARY KEY (account_id, stat_date)
);

CREATE INDEX IF NOT EXISTS idx_runs_user ON runs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_account ON runs(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(user_id, created_at DESC);
`);

/* 幂等加列：账号级 token 缓存（gsToken/rpToken/uuid 等）与模块配置 */
{
  const cols = db.prepare("PRAGMA table_info(accounts)").all();
  if (!cols.some((c) => c.name === "token_bundle")) {
    db.exec("ALTER TABLE accounts ADD COLUMN token_bundle TEXT");
  }
  if (!cols.some((c) => c.name === "module_ids")) {
    db.exec("ALTER TABLE accounts ADD COLUMN module_ids TEXT");
  }
  if (!cols.some((c) => c.name === "opts")) {
    db.exec("ALTER TABLE accounts ADD COLUMN opts TEXT");
  }
  // 游戏内昵称（登录块 166 字段 4，形如 "s1234.示例昵称"）。经营统计接口要显示，
  // 挂机连上时顺手记一次，省得每次查都去登录取。
  if (!cols.some((c) => c.name === "game_nick")) {
    db.exec("ALTER TABLE accounts ADD COLUMN game_nick TEXT");
  }
  // 开机自启：1 = 服务重启后自动恢复挂机。
  // 没有这列时，进程重启只把残留的 running 标记成「服务重启，运行已中断」就完事，
  // 账号一直躺着不跑 —— 表现就是「地里花都熟了，没人收也没人种」。
  if (!cols.some((c) => c.name === "auto_start")) {
    db.exec("ALTER TABLE accounts ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 0");
  }
}

const now = () => Date.now();

/* ------------------------------------------------------------- settings */

function getSetting(key, fallback = null) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  db.prepare(
    "INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, String(value));
}

/* ----------------------------------------------------------------- users */

const q = {
  userByName: db.prepare("SELECT * FROM users WHERE username = ?"),
  userById: db.prepare("SELECT * FROM users WHERE id = ?"),
  insertUser: db.prepare(
    "INSERT INTO users(username, pass_hash, role, minutes, created_at) VALUES(?, ?, ?, ?, ?)"
  ),
  addMinutes: db.prepare("UPDATE users SET minutes = minutes + ? WHERE id = ?"),
  setMinutes: db.prepare("UPDATE users SET minutes = ? WHERE id = ?"),
  setPassword: db.prepare("UPDATE users SET pass_hash = ? WHERE id = ?"),
  setActive: db.prepare("UPDATE users SET is_active = ? WHERE id = ?"),
  listUsers: db.prepare("SELECT * FROM users ORDER BY id"),

  insertSession: db.prepare("INSERT INTO sessions(token, user_id, expires_at) VALUES(?, ?, ?)"),
  sessionByToken: db.prepare("SELECT * FROM sessions WHERE token = ?"),
  deleteSession: db.prepare("DELETE FROM sessions WHERE token = ?"),
  purgeSessions: db.prepare("DELETE FROM sessions WHERE expires_at < ?"),

  insertAccount: db.prepare(
    `INSERT INTO accounts(user_id, label, game_user, game_pass, channel, server_index, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?)`
  ),
  accountsOf: db.prepare("SELECT * FROM accounts WHERE user_id = ? ORDER BY id"),
  accountById: db.prepare("SELECT * FROM accounts WHERE id = ?"),
  allAccounts: db.prepare("SELECT * FROM accounts ORDER BY id"),
  setAccountStatus: db.prepare("UPDATE accounts SET status = ?, last_error = ? WHERE id = ?"),
  setAccountNick: db.prepare("UPDATE accounts SET game_nick = ? WHERE id = ?"),
  setAccountServer: db.prepare("UPDATE accounts SET server_index = ? WHERE id = ?"),
  setAccountBundle: db.prepare("UPDATE accounts SET token_bundle = ? WHERE id = ?"),
  setAccountModules: db.prepare("UPDATE accounts SET module_ids = ? WHERE id = ?"),
  setAccountAutoStart: db.prepare("UPDATE accounts SET auto_start = ? WHERE id = ?"),
  setAccountOpts: db.prepare("UPDATE accounts SET opts = ? WHERE id = ?"),
  deleteAccount: db.prepare("DELETE FROM accounts WHERE id = ?"),

  insertRun: db.prepare(
    "INSERT INTO runs(account_id, user_id, status, created_at) VALUES(?, ?, ?, ?)"
  ),
  runById: db.prepare("SELECT * FROM runs WHERE id = ?"),
  activeRunOfAccount: db.prepare(
    "SELECT * FROM runs WHERE account_id = ? AND status IN ('queued','running') ORDER BY id DESC LIMIT 1"
  ),
  runningRunsOfUser: db.prepare(
    "SELECT * FROM runs WHERE user_id = ? AND status = 'running'"
  ),
  queuedRuns: db.prepare("SELECT * FROM runs WHERE status = 'queued' ORDER BY id"),
  lastRunOfAccount: db.prepare("SELECT * FROM runs WHERE account_id = ? ORDER BY id DESC LIMIT 1"),
  runsOfUser: db.prepare("SELECT * FROM runs WHERE user_id = ? ORDER BY id DESC LIMIT ?"),
  recentRuns: db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT ?"),
  updateRun: db.prepare(
    `UPDATE runs SET status = ?, started_at = ?, finished_at = ?, minutes_used = ?, error = ?, log = ?
     WHERE id = ?`
  ),
  appendLog: db.prepare("UPDATE runs SET log = log || ? WHERE id = ?"),

  insertLedger: db.prepare(
    "INSERT INTO ledger(user_id, delta, reason, run_id, created_at) VALUES(?, ?, ?, ?, ?)"
  ),
  ledgerOf: db.prepare("SELECT * FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT ?"),

  insertTemplate: db.prepare(
    "INSERT INTO config_templates(user_id, name, config, is_public, created_at) VALUES(?, ?, ?, ?, ?)"
  ),
  templateById: db.prepare("SELECT * FROM config_templates WHERE id = ?"),
  templatesOfUser: db.prepare("SELECT * FROM config_templates WHERE user_id = ? OR is_public = 1 ORDER BY id DESC"),
  allTemplates: db.prepare("SELECT * FROM config_templates ORDER BY id DESC"),
  updateTemplate: db.prepare("UPDATE config_templates SET name = ?, config = ?, is_public = ? WHERE id = ?"),
  deleteTemplate: db.prepare("DELETE FROM config_templates WHERE id = ?"),

  statByDay: db.prepare("SELECT * FROM account_stats WHERE account_id = ? AND stat_date = ?"),
  statsOfAccount: db.prepare("SELECT * FROM account_stats WHERE account_id = ? ORDER BY stat_date DESC LIMIT ?"),
  upsertStat: db.prepare(`
    INSERT INTO account_stats(account_id, stat_date, gld, exp, dmd, speed_up_card, flower_shop_coin,
      flower_harvest_num, flower_art_sell_num, order_flower_finish_num, order_palace_finish_num,
      order_customer_finish_num, order_satin_finish_num, satin, order_decorate_finish_num, wood,
      last_synced_run_id, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, stat_date) DO UPDATE SET
      gld = excluded.gld, exp = excluded.exp, dmd = excluded.dmd, speed_up_card = excluded.speed_up_card,
      flower_shop_coin = excluded.flower_shop_coin, flower_harvest_num = excluded.flower_harvest_num,
      flower_art_sell_num = excluded.flower_art_sell_num, order_flower_finish_num = excluded.order_flower_finish_num,
      order_palace_finish_num = excluded.order_palace_finish_num, order_customer_finish_num = excluded.order_customer_finish_num,
      order_satin_finish_num = excluded.order_satin_finish_num, satin = excluded.satin,
      order_decorate_finish_num = excluded.order_decorate_finish_num, wood = excluded.wood,
      last_synced_run_id = excluded.last_synced_run_id, updated_at = excluded.updated_at
  `),

  stats: db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM users)                          AS users,
      (SELECT COUNT(*) FROM accounts)                       AS accounts,
      (SELECT COUNT(*) FROM runs WHERE status = 'running')   AS running,
      (SELECT COALESCE(SUM(minutes),0) FROM users)           AS minutes,
      (SELECT COUNT(*) FROM runs WHERE status = 'failed')    AS failed
  `),
};

module.exports = { db, q, getSetting, setSetting, now };
