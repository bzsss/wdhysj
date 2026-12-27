"use strict";
/**
 * demand.js — 花朵实际消耗统计（site/data/flower-demand.json，不入库）。
 *
 * 背景（2026-12-27）：种植原为 restock 补到固定库存，目标达成后按库存
 * 最低轮换，种什么与订单实际消耗什么无关。用户要求「看明天任务消耗
 * 哪些消耗多就补种」：订单/花艺/花市等模块在真实消耗发生时记录到这里，
 * landPlant 的 demand 模式按「库存可撑天数」优先补高消耗花。
 *
 * 只存 flowerId 与数量，不存任何账号标识（accountId 为本地 DB 主键）。
 */
const fs = require("fs");
const path = require("path");

const FILE = process.env.GARDEN_DEMAND_FILE
  || path.join(__dirname, "..", "data", "flower-demand.json");
const KEEP_DAYS = 14;

let cache = null;
let saveTimer = null;

function todayStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function load() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { cache = {}; }
  if (!cache || typeof cache !== "object") cache = {};
  return cache;
}

function saveNow() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, FILE);
  } catch { /* 落盘失败不阻断托管 */ }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 5000);
  if (saveTimer.unref) saveTimer.unref();
}

function prune(entry) {
  const cutoff = Date.now() - KEEP_DAYS * 86400000;
  for (const day of Object.keys(entry.days || {})) {
    if (new Date(day + "T00:00:00").getTime() < cutoff) delete entry.days[day];
  }
}

/** 记录一次真实消耗。count<=0 或 id 非花段直接忽略。 */
function record(accountId, flowerId, count) {
  const fid = Number(flowerId);
  const n = Number(count);
  if (!accountId || !(fid >= 23000 && fid < 24000) || !(n > 0)) return;
  const all = load();
  const acct = all[String(accountId)] || (all[String(accountId)] = {});
  const entry = acct[String(fid)] || (acct[String(fid)] = { days: {}, firstAt: Date.now() });
  const day = todayStr();
  entry.days[day] = (Number(entry.days[day]) || 0) + n;
  entry.lastAt = Date.now();
  prune(entry);
  scheduleSave();
}

/** 批量记录 [[flowerId,count],...]（订单 flowers 字段形态兼容对象/数组） */
function recordList(accountId, list) {
  if (!Array.isArray(list)) return;
  for (const it of list) {
    if (Array.isArray(it)) record(accountId, it[0], it[1] ?? 1);
    else if (it && typeof it === "object") {
      record(accountId, it.flowerId ?? it.id ?? it["0"], it.count ?? it.num ?? it["1"] ?? 1);
    }
  }
}

/**
 * 近 windowDays 天平均日消耗（朵/天）。
 * 分母取「首次记录至今」与 windowDays 的较小值（至少 1 天），
 * 避免刚开始记录时把一天的量摊薄到整个窗口。
 */
function dailyRate(accountId, flowerId, windowDays = 3) {
  const entry = load()?.[String(accountId)]?.[String(Number(flowerId))];
  if (!entry) return 0;
  const cutoff = Date.now() - windowDays * 86400000;
  let sum = 0;
  for (const [day, n] of Object.entries(entry.days || {})) {
    if (new Date(day + "T23:59:59").getTime() >= cutoff) sum += Number(n) || 0;
  }
  if (!sum) return 0;
  const observedDays = Math.max(1, Math.ceil((Date.now() - Number(entry.firstAt || Date.now())) / 86400000));
  return sum / Math.min(windowDays, observedDays);
}

/** 账号全部花的日消耗率 Map<flowerId, rate>（仅 >0） */
function rates(accountId, windowDays = 3) {
  const out = new Map();
  const acct = load()?.[String(accountId)] || {};
  for (const fid of Object.keys(acct)) {
    const r = dailyRate(accountId, fid, windowDays);
    if (r > 0) out.set(Number(fid), r);
  }
  return out;
}

module.exports = { record, recordList, dailyRate, rates, _file: FILE, _saveNow: saveNow, _reset: () => { cache = null; } };
