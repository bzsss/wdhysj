"use strict";
/**
 * alipaygift.js — 支付宝游戏中心「日礼包 / 周礼包 / 月礼包」自动领取（纯逻辑 + 状态落盘 + 传输封装）。
 *
 * 礼包分辨（sourceType 是唯一稳定判据，来自 queryPcGameUserBenefits 的 gameGiftDTOList）：
 *   DAILY    → 日礼包（金币×1000）              每天 01:00 后可领；periodKey=当天 YYYY-MM-DD
 *   PC_LOGIN → 周礼包（花坊币×50 + 金币×5000）  每周一 01:00 后可领；periodKey=当周周一 YYYY-MM-DD
 *   MONTHLY  → 月礼包（元宝×50 + 金币×5000）    每月 1 日 01:00 后可领；periodKey=当月 YYYY-MM-01
 * 其余 sourceType 忽略。giftId 每个账号可能不同，禁止写死，一律取查询结果的 giftIdList[0]。
 *
 * 时间规则显式锚定 Asia/Shanghai（UTC+8，无夏令时），不依赖进程时区：
 *   00:00–00:59 落在 01:00 闸门之前：不领新周期，也不补领刚结束的旧周期；
 *   到点后同一周期内任意时刻可补领一次（进程晚起也补）。
 *
 * 幂等与重试：
 *   · 先查后领；receiveStatus=HAS_DONE 直接结算为 already-received（绝不发领取请求）；
 *   · 只有成功/已领过/列表无此项才写 periodKey；失败保持旧 periodKey，写 nextRetryAtMs=now+10min；
 *   · 查询失败写 lastQueryFailureAtMs，10 分钟内不再查询；
 *   · 任何接口/解析错误只转成事件返回，绝不 throw（不能影响自动化主循环）。
 *
 * 状态文件：<data>/alipay-gift-claim/<accountId>.json，每账号独立，profileId 写进内容并校验，
 * 串号/损坏直接丢弃重建。临时文件 + rename 原子写。
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const ALIPAY_GIFT_STATE_VERSION = 1;
const ALIPAY_GIFT_CLAIM_HOUR = 1;
const ALIPAY_GIFT_GAME_ID = "xjskp";
const ALIPAY_GIFT_APP_ID = "2021004163668677";
const ALIPAY_GIFT_FRONT_SERVICE = "com.alipay.gamecenterhome.common.facade.service.GameCenterPcGameFrontFacade";
const ALIPAY_GIFT_STATION = "uprodhatchstation66500008";
const ALIPAY_GIFT_HOST = "webgwmobiler.alipay.com";

const ALIPAY_GIFT_KINDS = Object.freeze(["daily", "weekly", "monthly"]);
const ALIPAY_GIFT_SOURCE_TYPES = Object.freeze({
  daily: "DAILY",
  weekly: "PC_LOGIN",
  monthly: "MONTHLY",
});
const ALIPAY_GIFT_KIND_LABELS = Object.freeze({
  daily: "日礼包",
  weekly: "周礼包",
  monthly: "月礼包",
});

const DEFAULT_ALIPAY_GIFT_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const DEFAULT_ALIPAY_GIFT_QUERY_FAILURE_COOLDOWN_MS = 10 * 60 * 1000;

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SHANGHAI_PARTS_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function resolveNowMs(value) {
  if (value instanceof Date) return value.getTime();
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function normalizeProfileId(value) {
  const id = String(value ?? "").trim();
  return id || "default";
}

function resolveCooldownMs(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

/** Asia/Shanghai 墙上时间：dateKey / weekKey（当周周一）/ 时/分/秒 / weekday（周一=1…周日=7）。 */
function getAlipayGiftClock(nowMs = Date.now()) {
  const resolvedNowMs = resolveNowMs(nowMs);
  const parts = Object.fromEntries(
    SHANGHAI_PARTS_FORMATTER
      .formatToParts(new Date(resolvedNowMs))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const utcDayMs = Date.UTC(year, month - 1, day);
  const dayOfWeek = new Date(utcDayMs).getUTCDay(); // 0=Sun..6=Sat
  const weekday = ((dayOfWeek + 6) % 7) + 1; // Mon=1..Sun=7
  const mondayUtcMs = utcDayMs - (weekday - 1) * DAY_MS;
  return {
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
    weekKey: new Date(mondayUtcMs).toISOString().slice(0, 10),
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday,
  };
}

/** Asia/Shanghai 指定日期 + 时刻 → epoch ms。 */
function shanghaiDateTimeToMs(dateKey, hour = ALIPAY_GIFT_CLAIM_HOUR, minute = 0, second = 0) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ""));
  if (!match) return NaN;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), hour, minute, second) - SHANGHAI_OFFSET_MS;
}

/** 三个礼包本周期是否已到 01:00 闸门 + 各自的 periodKey / dueAtMs。 */
function resolveAlipayGiftPeriods(nowMs = Date.now()) {
  const resolvedNowMs = resolveNowMs(nowMs);
  const clock = getAlipayGiftClock(resolvedNowMs);
  const dailyDueAtMs = shanghaiDateTimeToMs(clock.dateKey, ALIPAY_GIFT_CLAIM_HOUR);
  const weeklyDueAtMs = shanghaiDateTimeToMs(clock.weekKey, ALIPAY_GIFT_CLAIM_HOUR);
  const monthFirstKey = `${clock.year}-${String(clock.month).padStart(2, "0")}-01`;
  const monthlyDueAtMs = shanghaiDateTimeToMs(monthFirstKey, ALIPAY_GIFT_CLAIM_HOUR);
  return {
    nowMs: resolvedNowMs,
    clock,
    daily: {
      kind: "daily",
      label: ALIPAY_GIFT_KIND_LABELS.daily,
      sourceType: ALIPAY_GIFT_SOURCE_TYPES.daily,
      periodKey: clock.dateKey,
      dueAtMs: dailyDueAtMs,
      eligible: resolvedNowMs >= dailyDueAtMs,
    },
    weekly: {
      kind: "weekly",
      label: ALIPAY_GIFT_KIND_LABELS.weekly,
      sourceType: ALIPAY_GIFT_SOURCE_TYPES.weekly,
      periodKey: clock.weekKey,
      dueAtMs: weeklyDueAtMs,
      eligible: resolvedNowMs >= weeklyDueAtMs,
    },
    monthly: {
      kind: "monthly",
      label: ALIPAY_GIFT_KIND_LABELS.monthly,
      sourceType: ALIPAY_GIFT_SOURCE_TYPES.monthly,
      periodKey: monthFirstKey,
      dueAtMs: monthlyDueAtMs,
      eligible: resolvedNowMs >= monthlyDueAtMs,
    },
  };
}

/** 状态文件路径：<dataDir>/alipay-gift-claim/<profileId>.json（dataDir 默认 lib/../data）。 */
function resolveAlipayGiftStatePath({ statePath, dataDir, accountId, profileId } = {}) {
  if (statePath) return path.resolve(String(statePath));
  const base = dataDir ? path.resolve(String(dataDir)) : path.join(__dirname, "..", "data");
  const id = normalizeProfileId(profileId ?? accountId);
  return path.join(base, "alipay-gift-claim", `${id}.json`);
}

function createKindState() {
  return {
    lastPeriodKey: null,
    lastOutcome: null,
    lastMessage: null,
    lastAttemptAtMs: null,
    lastSettledAtMs: null,
    lastFailureAtMs: null,
    nextRetryAtMs: null,
    lastGiftId: null,
    lastRewards: null,
  };
}

function createAlipayGiftState({ profileId = "default", nowMs = Date.now() } = {}) {
  const resolvedNowMs = resolveNowMs(nowMs);
  return {
    version: ALIPAY_GIFT_STATE_VERSION,
    profileId: normalizeProfileId(profileId),
    daily: createKindState(),
    weekly: createKindState(),
    monthly: createKindState(),
    lastQueryFailureAtMs: null,
    lastQueryFailureMessage: null,
    updatedAt: new Date(resolvedNowMs).toISOString(),
  };
}

function isValidAlipayGiftState(value, { profileId = null } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.version !== ALIPAY_GIFT_STATE_VERSION) return false;
  if (typeof value.profileId !== "string" || !value.profileId.trim()) return false;
  if (profileId != null && value.profileId !== normalizeProfileId(profileId)) return false;
  return true;
}

function normalizeNullableNumber(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeKindState(raw) {
  const base = createKindState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  return {
    lastPeriodKey: typeof raw.lastPeriodKey === "string" && raw.lastPeriodKey ? raw.lastPeriodKey : null,
    lastOutcome: raw.lastOutcome == null ? null : String(raw.lastOutcome),
    lastMessage: raw.lastMessage == null ? null : String(raw.lastMessage),
    lastAttemptAtMs: normalizeNullableNumber(raw.lastAttemptAtMs),
    lastSettledAtMs: normalizeNullableNumber(raw.lastSettledAtMs),
    lastFailureAtMs: normalizeNullableNumber(raw.lastFailureAtMs),
    nextRetryAtMs: normalizeNullableNumber(raw.nextRetryAtMs),
    lastGiftId: raw.lastGiftId == null ? null : String(raw.lastGiftId),
    lastRewards: Array.isArray(raw.lastRewards) ? raw.lastRewards.map((item) => ({ ...item })) : null,
  };
}

function normalizeAlipayGiftState(value, { profileId = "default", nowMs = Date.now() } = {}) {
  const base = createAlipayGiftState({ profileId, nowMs });
  if (!isValidAlipayGiftState(value, { profileId })) {
    if (!isValidAlipayGiftState(value, { profileId: null })) return base;
    if (value.profileId !== base.profileId) return base;
  }
  return {
    version: ALIPAY_GIFT_STATE_VERSION,
    profileId: base.profileId,
    daily: normalizeKindState(value.daily),
    weekly: normalizeKindState(value.weekly),
    monthly: normalizeKindState(value.monthly),
    lastQueryFailureAtMs: normalizeNullableNumber(value.lastQueryFailureAtMs),
    lastQueryFailureMessage: value.lastQueryFailureMessage == null ? null : String(value.lastQueryFailureMessage),
    updatedAt: typeof value.updatedAt === "string" && value.updatedAt ? value.updatedAt : base.updatedAt,
  };
}

function atomicWriteJson(fileSystem, filePath, value, nowMs) {
  const temporaryPath = `${filePath}.${process.pid}.${nowMs}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fileSystem.mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    fileSystem.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fileSystem.renameSync(temporaryPath, filePath);
  } finally {
    try { fileSystem.rmSync(temporaryPath, { force: true }); } catch { /* 清理失败忽略 */ }
  }
}

function saveAlipayGiftState({ statePath, state, nowMs = Date.now(), fileSystem = fs } = {}) {
  if (!statePath) return false;
  atomicWriteJson(fileSystem, path.resolve(String(statePath)), state, resolveNowMs(nowMs));
  return true;
}

function readAlipayGiftState({ statePath, profileId = "default", nowMs = Date.now(), fileSystem = fs } = {}) {
  const resolvedNowMs = resolveNowMs(nowMs);
  let loaded = null;
  let loadError = null;
  if (statePath) {
    try {
      loaded = JSON.parse(fileSystem.readFileSync(path.resolve(String(statePath)), "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") loadError = error?.message || String(error);
    }
  }
  const usable = isValidAlipayGiftState(loaded, { profileId }) ? loaded : null;
  const state = usable
    ? normalizeAlipayGiftState(loaded, { profileId, nowMs: resolvedNowMs })
    : createAlipayGiftState({ profileId, nowMs: resolvedNowMs });
  return { state, reset: !usable, loadError };
}

/** 本轮 due 判定：到点 && 本周期未结算 && 不在重试冷却。 */
function resolveAlipayGiftClaimPlan({ state, nowMs = Date.now(), retryCooldownMs = DEFAULT_ALIPAY_GIFT_RETRY_COOLDOWN_MS } = {}) {
  const periods = resolveAlipayGiftPeriods(nowMs);
  const normalized = normalizeAlipayGiftState(state, { profileId: state?.profileId || "default", nowMs: periods.nowMs });
  const cooldown = resolveCooldownMs(retryCooldownMs, DEFAULT_ALIPAY_GIFT_RETRY_COOLDOWN_MS);
  const describe = (kind) => {
    const period = periods[kind];
    const itemState = normalized[kind];
    const nextRetryAtMs = itemState.nextRetryAtMs;
    let due = false;
    let reason;
    if (!period.eligible) {
      reason = kind === "daily" ? "before-daily-0100" : kind === "weekly" ? "before-weekly-monday-0100" : "before-monthly-day1-0100";
    } else if (itemState.lastPeriodKey === period.periodKey) {
      reason = "already-settled";
    } else if (nextRetryAtMs != null && periods.nowMs < nextRetryAtMs) {
      reason = "retry-cooldown";
    } else {
      due = true;
      reason = "due";
    }
    return {
      ...period,
      due,
      reason,
      nextRetryAtMs,
      lastOutcome: itemState.lastOutcome,
      lastSettledAtMs: itemState.lastSettledAtMs,
    };
  };
  return {
    nowMs: periods.nowMs,
    clock: periods.clock,
    daily: describe("daily"),
    weekly: describe("weekly"),
    monthly: describe("monthly"),
  };
}

function isAlipayGiftQueryInCooldown(state, nowMs = Date.now(), cooldownMs = DEFAULT_ALIPAY_GIFT_QUERY_FAILURE_COOLDOWN_MS) {
  const last = normalizeNullableNumber(state?.lastQueryFailureAtMs);
  if (last == null) return false;
  const cooldown = resolveCooldownMs(cooldownMs, DEFAULT_ALIPAY_GIFT_QUERY_FAILURE_COOLDOWN_MS);
  return resolveNowMs(nowMs) - last < cooldown;
}

/** 响应校验：仅 response.success===true 且 data.gameGiftDTOList 为数组才算查询成功。 */
function extractAlipayGameGiftList(response) {
  if (!response || typeof response !== "object" || Array.isArray(response)) return null;
  if (response.success !== true) return null;
  const list = response.data?.gameGiftDTOList;
  return Array.isArray(list) ? list : null;
}

function normalizeAlipayGiftRewards(goodsList) {
  if (!Array.isArray(goodsList)) return [];
  return goodsList
    .filter((item) => item && typeof item === "object")
    .slice(0, 20)
    .map((item) => ({
      goodsId: item.goodsId == null ? null : String(item.goodsId),
      goodsName: item.goodsName == null ? null : String(item.goodsName),
      goodsNum: Number.isFinite(Number(item.goodsNum)) ? Number(item.goodsNum) : null,
    }));
}

function describeAlipayGiftRewards(rewards) {
  if (!Array.isArray(rewards) || rewards.length === 0) return "";
  return rewards
    .map((item) => `${item?.goodsName || item?.goodsId || "道具"}×${item?.goodsNum ?? "?"}`)
    .join(" + ");
}

function extractAlipayResponseMessage(response) {
  if (!response || typeof response !== "object") return "empty-response";
  const parts = [response.errorCode, response.errorMsg, response.data?.resultCode, response.data?.failReason, response.data?.toastMessage]
    .filter((part) => part != null && String(part).trim() !== "")
    .map((part) => String(part));
  return parts.length ? parts.join(" / ") : "unknown-response";
}

function isAlipayReceiveSuccess(response) {
  if (!response || typeof response !== "object") return false;
  if (response.data?.receiveSuccess === true) return true;
  return response.success === true && response.data?.resultCode === "SUCCESS";
}

function markSettled(state, kind, { periodKey, outcome, nowMs, giftId, rewards, message }) {
  const previous = state[kind];
  state[kind] = {
    ...previous,
    lastPeriodKey: periodKey,
    lastOutcome: outcome,
    lastMessage: message == null ? null : String(message),
    lastAttemptAtMs: nowMs,
    lastSettledAtMs: nowMs,
    lastFailureAtMs: null,
    nextRetryAtMs: null,
    lastGiftId: giftId ?? previous.lastGiftId ?? null,
    lastRewards: Array.isArray(rewards) ? rewards : (previous.lastRewards ?? null),
  };
}

function markFailed(state, kind, { outcome, nowMs, message, retryCooldownMs, giftId }) {
  const previous = state[kind];
  state[kind] = {
    ...previous,
    lastOutcome: outcome,
    lastMessage: message == null ? null : String(message),
    lastAttemptAtMs: nowMs,
    lastFailureAtMs: nowMs,
    nextRetryAtMs: nowMs + retryCooldownMs,
    lastGiftId: giftId ?? previous.lastGiftId ?? null,
  };
}

function touchUpdatedAt(state, nowMs) {
  state.updatedAt = new Date(nowMs).toISOString();
}

/**
 * 执行一轮：本地判定 → 一次查询 → 按 daily→weekly→monthly 处理 due 礼包。
 * enabledKinds 给定时，只有在该列表里的礼包才参与判定（对应三个子功能开关）；
 * 未启用礼包的 lastPeriodKey 不写，重新开启后仍可补领本周期。
 * 永不 throw：错误转成 query-failed / claim-failed 事件并写冷却。
 */
async function runAlipayGiftClaimCheck({
  state,
  nowMs = Date.now(),
  profileId = state?.profileId || "default",
  queryBenefits,
  receiveBenefit,
  enabledKinds = null,
  retryCooldownMs = DEFAULT_ALIPAY_GIFT_RETRY_COOLDOWN_MS,
  queryFailureCooldownMs = DEFAULT_ALIPAY_GIFT_QUERY_FAILURE_COOLDOWN_MS,
} = {}) {
  const resolvedNowMs = resolveNowMs(nowMs);
  const current = normalizeAlipayGiftState(state, { profileId, nowMs: resolvedNowMs });
  const retryCooldown = resolveCooldownMs(retryCooldownMs, DEFAULT_ALIPAY_GIFT_RETRY_COOLDOWN_MS);
  const queryCooldown = resolveCooldownMs(queryFailureCooldownMs, DEFAULT_ALIPAY_GIFT_QUERY_FAILURE_COOLDOWN_MS);
  const plan = resolveAlipayGiftClaimPlan({ state: current, nowMs: resolvedNowMs, retryCooldownMs: retryCooldown });
  const enabledSet = Array.isArray(enabledKinds) ? new Set(enabledKinds) : null;
  const dueKinds = ALIPAY_GIFT_KINDS.filter((kind) => plan[kind].due && (!enabledSet || enabledSet.has(kind)));
  const events = [];
  if (dueKinds.length === 0) {
    return { state: current, changed: false, events, plan, skipped: "not-due" };
  }
  if (isAlipayGiftQueryInCooldown(current, resolvedNowMs, queryCooldown)) {
    return { state: current, changed: false, events, plan, skipped: "query-cooldown" };
  }
  if (typeof queryBenefits !== "function" || typeof receiveBenefit !== "function") {
    events.push({ type: "missing-transport", kinds: dueKinds, message: "queryBenefits/receiveBenefit not provided" });
    return { state: current, changed: false, events, plan, skipped: "missing-transport" };
  }

  const recordQueryFailure = (message) => {
    current.lastQueryFailureAtMs = resolvedNowMs;
    current.lastQueryFailureMessage = String(message);
    touchUpdatedAt(current, resolvedNowMs);
    events.push({ type: "query-failed", kinds: dueKinds, message: String(message) });
    return { state: current, changed: true, events, plan };
  };

  let queryResponse;
  try {
    queryResponse = await queryBenefits({ appId: ALIPAY_GIFT_APP_ID, gameId: ALIPAY_GIFT_GAME_ID });
  } catch (err) {
    return recordQueryFailure(err?.message || String(err));
  }
  const giftList = extractAlipayGameGiftList(queryResponse);
  if (!giftList) {
    return recordQueryFailure(extractAlipayResponseMessage(queryResponse));
  }
  current.lastQueryFailureAtMs = null;
  current.lastQueryFailureMessage = null;

  for (const kind of dueKinds) {
    const period = plan[kind];
    const sourceType = ALIPAY_GIFT_SOURCE_TYPES[kind];
    const label = ALIPAY_GIFT_KIND_LABELS[kind];
    const entry = giftList.find(
      (item) => item && typeof item === "object" && String(item.sourceType || "").toUpperCase() === sourceType,
    );
    if (!entry) {
      markSettled(current, kind, {
        periodKey: period.periodKey,
        outcome: "not-offered",
        nowMs: resolvedNowMs,
        message: `benefits list missing ${sourceType}`,
      });
      events.push({
        type: "settled", kind, label, sourceType, periodKey: period.periodKey,
        outcome: "not-offered", message: `benefits list missing ${sourceType}`,
      });
      continue;
    }
    const receiveStatus = String(entry.receiveStatus || "").toUpperCase();
    const giftId = Array.isArray(entry.giftIdList) ? String(entry.giftIdList[0] ?? "").trim() : "";
    const rewards = normalizeAlipayGiftRewards(entry.goodsList);
    if (receiveStatus === "HAS_DONE") {
      markSettled(current, kind, {
        periodKey: period.periodKey,
        outcome: "already-received",
        nowMs: resolvedNowMs,
        giftId: giftId || null,
        rewards,
      });
      events.push({
        type: "settled", kind, label, sourceType, periodKey: period.periodKey,
        outcome: "already-received", giftId: giftId || null, rewards,
      });
      continue;
    }
    if (receiveStatus !== "TO_RECEIVE") {
      const message = `unexpected receiveStatus=${receiveStatus || "(empty)"}`;
      markFailed(current, kind, {
        outcome: "unexpected-status", nowMs: resolvedNowMs, message,
        retryCooldownMs: retryCooldown, giftId: giftId || null,
      });
      events.push({
        type: "claim-failed", kind, label, sourceType, periodKey: period.periodKey,
        outcome: "unexpected-status", giftId: giftId || null, rewards, message,
      });
      continue;
    }
    if (!giftId) {
      const message = "giftIdList is empty";
      markFailed(current, kind, {
        outcome: "missing-gift-id", nowMs: resolvedNowMs, message, retryCooldownMs: retryCooldown,
      });
      events.push({
        type: "claim-failed", kind, label, sourceType, periodKey: period.periodKey,
        outcome: "missing-gift-id", rewards, message,
      });
      continue;
    }

    let receiveResponse;
    try {
      receiveResponse = await receiveBenefit({ gameId: ALIPAY_GIFT_GAME_ID, giftId, giftSourceType: sourceType });
    } catch (err) {
      const message = err?.message || String(err);
      markFailed(current, kind, {
        outcome: "request-failed", nowMs: resolvedNowMs, message,
        retryCooldownMs: retryCooldown, giftId,
      });
      events.push({
        type: "claim-failed", kind, label, sourceType, periodKey: period.periodKey,
        outcome: "request-failed", giftId, rewards, message,
      });
      continue;
    }
    if (isAlipayReceiveSuccess(receiveResponse)) {
      markSettled(current, kind, {
        periodKey: period.periodKey, outcome: "claimed", nowMs: resolvedNowMs, giftId, rewards,
      });
      events.push({
        type: "settled", kind, label, sourceType, periodKey: period.periodKey,
        outcome: "claimed", giftId, rewards, resultCode: receiveResponse?.data?.resultCode ?? null,
      });
    } else {
      const message = extractAlipayResponseMessage(receiveResponse);
      markFailed(current, kind, {
        outcome: "rejected", nowMs: resolvedNowMs, message, retryCooldownMs: retryCooldown, giftId,
      });
      events.push({
        type: "claim-failed", kind, label, sourceType, periodKey: period.periodKey,
        outcome: "rejected", giftId, rewards, message,
      });
    }
  }
  touchUpdatedAt(current, resolvedNowMs);
  return { state: current, changed: true, events, plan };
}

/** 支付宝通道里需要的三条凭据（缺任意一项返回 null，调用方应静默跳过）。 */
function extractGiftCredentials(account) {
  if (!account || account.channel !== "alipay") return null;
  let raw = account.alipay_creds;
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  if (!raw || typeof raw !== "object") return null;
  const CTOKEN = String(raw.CTOKEN ?? "").trim();
  const PC_TOKEN = String(raw.PC_TOKEN ?? "").trim();
  const PC_USER_ID = String(raw.PC_USER_ID ?? "").trim();
  if (!CTOKEN || !PC_TOKEN || !PC_USER_ID) return null;
  return { CTOKEN, PC_TOKEN, PC_USER_ID };
}

/** 真实 HTTP 传输：queryPcGameUserBenefits / receiveUserGiftBenefits。 */
function createAlipayGiftTransport({ creds, fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("fetch 不可用");
  if (!creds || !creds.CTOKEN || !creds.PC_TOKEN || !creds.PC_USER_ID) throw new Error("缺少支付宝凭据");
  const base = `https://${ALIPAY_GIFT_HOST}/gamecenterhome/${ALIPAY_GIFT_FRONT_SERVICE}`;
  const headers = {
    "content-type": "application/json",
    "x-game-token-pcweb": creds.PC_TOKEN,
    "x-game-uid-pcweb": creds.PC_USER_ID,
    "x-webgw-appId": "180020010001270314",
    "x-webgw-version": "2.0",
    origin: "https://www.wanyiwan.top",
    referer: "https://www.wanyiwan.top/game/xjskp",
  };
  const call = async (method, body) => {
    const url = `${base}/${method}/${ALIPAY_GIFT_STATION}?ctoken=${encodeURIComponent(creds.CTOKEN)}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: ctrl.signal });
      const text = await resp.text();
      if (!resp.ok) throw new Error(`HTTP ${resp.status}：${text.slice(0, 200)}`);
      try { return JSON.parse(text); } catch { throw new Error(`响应非 JSON：${text.slice(0, 120)}`); }
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    queryBenefits: (body) => call("queryPcGameUserBenefits", body),
    receiveBenefit: (body) => call("receiveUserGiftBenefits", body),
  };
}

module.exports = {
  ALIPAY_GIFT_STATE_VERSION, ALIPAY_GIFT_CLAIM_HOUR, ALIPAY_GIFT_GAME_ID, ALIPAY_GIFT_APP_ID,
  ALIPAY_GIFT_FRONT_SERVICE, ALIPAY_GIFT_STATION, ALIPAY_GIFT_HOST,
  ALIPAY_GIFT_KINDS, ALIPAY_GIFT_SOURCE_TYPES, ALIPAY_GIFT_KIND_LABELS,
  DEFAULT_ALIPAY_GIFT_RETRY_COOLDOWN_MS, DEFAULT_ALIPAY_GIFT_QUERY_FAILURE_COOLDOWN_MS,
  getAlipayGiftClock, shanghaiDateTimeToMs, resolveAlipayGiftPeriods, resolveAlipayGiftStatePath,
  createAlipayGiftState, isValidAlipayGiftState, normalizeAlipayGiftState,
  readAlipayGiftState, saveAlipayGiftState, resolveAlipayGiftClaimPlan, isAlipayGiftQueryInCooldown,
  extractAlipayGameGiftList, normalizeAlipayGiftRewards, describeAlipayGiftRewards,
  extractAlipayResponseMessage, isAlipayReceiveSuccess, runAlipayGiftClaimCheck,
  extractGiftCredentials, createAlipayGiftTransport,
};
