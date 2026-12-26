"use strict";
/**
 * serverchan.js — Server酱推送（按账号独立 SendKey）
 *
 * 支持两种 Key：
 *   - Turbo：SCTxxxxx → https://sctapi.ftqq.com/<key>.send
 *   - Server酱³：sctp<uid>t<token> → https://<uid>.push.ft07.com/send/<token>.send
 * 推送只做尽力而为：任何网络/接口错误都吞掉并返回结果对象，不抛异常，
 * 不能因为通知失败打断挂机主循环。
 */

function parseSendKey(raw) {
  const text = String(raw == null ? "" : raw).trim();
  if (!text) return null;
  const v3 = /^sctp(\d+)t([A-Za-z0-9_-]+)$/i.exec(text);
  if (v3) return { version: 3, uid: v3[1], key: v3[2], raw: text };
  return { version: 2, uid: null, key: text, raw: text };
}

function serverChanUrl(parsed) {
  if (!parsed) return null;
  if (parsed.version === 3) return `https://${parsed.uid}.push.ft07.com/send/${parsed.key}.send`;
  return `https://sctapi.ftqq.com/${parsed.key}.send`;
}

/**
 * @param {object} opts
 * @param {string} opts.sendKey   账号配置的 SendKey
 * @param {string} opts.title     标题
 * @param {string} opts.desp      正文（markdown）
 * @param {number} [opts.timeoutMs]
 * @param {Function} [opts.fetchImpl]
 * @returns {Promise<{ok:boolean,sent:boolean,reason?:string,statusCode?:number,detail?:string}>}
 */
async function sendServerChan({ sendKey, title, description, desp, timeoutMs = 10000, fetchImpl } = {}) {
  const parsed = parseSendKey(sendKey);
  if (!parsed) return { ok: false, sent: false, reason: "missing-sendkey" };
  const url = serverChanUrl(parsed);
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== "function") return { ok: false, sent: false, reason: "fetch-unavailable" };
  const form = new URLSearchParams({
    title: String(title || "挂机通知").slice(0, 120),
    desp: String(description ?? desp ?? ""),
  });
  let resp;
  try {
    resp = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: form.toString(),
      signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 10000)),
    });
  } catch (e) {
    return { ok: false, sent: false, reason: "network-error", detail: String(e?.message || e).slice(0, 200) };
  }
  let text = "";
  try { text = await resp.text(); } catch { /* ignore */ }
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  const code = body && body.code;
  // Server酱 Turbo：code=0 成功；Server酱³：code=0 成功
  if (resp.ok && (code === 0 || code === "0")) {
    return { ok: true, sent: true, statusCode: resp.status, detail: text.slice(0, 200) };
  }
  const reason = String(body?.message || body?.msg || body?.info || `http-${resp.status}`).slice(0, 120);
  return { ok: false, sent: false, reason, statusCode: resp.status, detail: text.slice(0, 200) };
}

module.exports = { parseSendKey, serverChanUrl, sendServerChan };
