"use strict";
/**
 * alipay.js — 支付宝渠道账号落库辅助（渠道无关的 channels.js 之外，唯一碰 DB 的支付宝模块）
 *
 * 数据模型：
 *  - accounts.channel = 'alipay'     渠道标记（官服账号是 'official' / 历史值 'weichatapp'）
 *  - accounts.game_user = 'alipay:<OPEN_ID>'  唯一键（UNIQUE(user_id, game_user)），不是账号密码
 *  - accounts.game_pass = ''         支付宝渠道没有密码（列 NOT NULL，空串占位）
 *  - accounts.alipay_creds = JSON    { CTOKEN, PC_USER_ID, PC_TOKEN, BABI_TOKEN, OPEN_ID }
 */
const { q, now } = require("./db");
const ch = require("./channels");

/**
 * 归一化「HAR 文本 / 凭据对象」→ { credentials, missing, complete, channel, entries }。
 * HAR 解析失败时退回纯文本解析（KEY=VALUE / Cookie / Header）。
 */
function parseAlipayInput(input = {}) {
  let credentials = {};
  let channel = "alipay";
  let entries = null;
  const har = input && (input.har != null ? input.har : input.content);
  if (har != null && String(har).trim()) {
    const parsed = ch.parseHar(har);
    if (parsed && parsed.ok) {
      entries = parsed.entries;
      channel = parsed.channel || "alipay";
      credentials = { ...(parsed.credentials || {}) };
    } else {
      const text = ch.parseCredentialText(String(har));
      if (text) credentials = { ...text };
    }
  }
  if (input && input.credentials && typeof input.credentials === "object") {
    credentials = { ...credentials, ...ch.normalizeAlipayCredentials(input.credentials) };
  }
  credentials = ch.normalizeAlipayCredentials(credentials);
  const missing = ch.missingAlipayFields(credentials);
  return { credentials, missing, complete: missing.length === 0, channel, entries };
}

function alipayGameUser(credentials) {
  return `alipay:${credentials.OPEN_ID}`;
}

function defaultAlipayLabel(credentials) {
  const tail = String(credentials.OPEN_ID || "").slice(-6) || "新号";
  return `支付宝-${tail}`;
}

function assertComplete(parsed) {
  if (!parsed.complete) {
    const err = new Error(`支付宝凭据不完整，缺少：${parsed.missing.join("、")}`);
    err.status = 400;
    err.code = "ALIPAY_CREDENTIAL_INCOMPLETE";
    err.missing = parsed.missing;
    throw err;
  }
}

/**
 * 新建支付宝渠道账号；同一用户同 OPEN_ID 已存在时改为更新其凭据（不重复建号）。
 * @returns {{ account: object, created: boolean }}
 */
function createAlipayAccount(userId, { label, credentials, serverIndex = null } = {}) {
  const parsed = parseAlipayInput({ credentials });
  assertComplete(parsed);
  const creds = parsed.credentials;
  const gameUser = alipayGameUser(creds);
  const existing = q.accountByGameUser.get(Number(userId), gameUser);
  if (existing) {
    updateAlipayCredentials(existing, creds);
    return { account: q.accountById.get(existing.id), created: false };
  }
  const text = String(label || "").trim() || defaultAlipayLabel(creds);
  const idx = serverIndex == null || serverIndex === "" ? null : Number(serverIndex);
  const safeIdx = Number.isSafeInteger(idx) && idx > 0 ? idx : null;
  const id = Number(q.insertAccount.run(
    Number(userId), text, gameUser, "", "alipay", safeIdx, now()
  ).lastInsertRowid);
  q.setAccountAlipayCreds.run(JSON.stringify(creds), id);
  return { account: q.accountById.get(id), created: true };
}

/** 更新已有支付宝账号凭据；旧票据作废，下次启动重新走支付宝登录链 */
function updateAlipayCredentials(account, credentials) {
  const parsed = parseAlipayInput({ credentials });
  assertComplete(parsed);
  q.setAccountAlipayCreds.run(JSON.stringify(parsed.credentials), account.id);
  try { q.setAccountBundle.run(null, account.id); } catch { /* 清票据失败不阻断凭据保存 */ }
  return q.accountById.get(account.id);
}

/** 凭据状态（脱敏）：控制台/总览展示用，不返回原值 */
function alipayCredsView(account) {
  let raw = null;
  try { raw = JSON.parse(account && account.alipay_creds ? account.alipay_creds : "null"); } catch { raw = null; }
  if (!raw || typeof raw !== "object") return { configured: false };
  const norm = ch.normalizeAlipayCredentials(raw);
  return {
    configured: true,
    complete: ch.missingAlipayFields(norm).length === 0,
    masked: ch.maskCredentials(norm),
  };
}

module.exports = {
  parseAlipayInput, createAlipayAccount, updateAlipayCredentials, alipayCredsView,
  alipayGameUser, defaultAlipayLabel,
};
