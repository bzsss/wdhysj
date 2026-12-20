"use strict";
/**
* worldchat.js — 世界频道聊天只读扫描，自动抓直播兑换码。
*
* 协议证据（解码客户端 game.9a3e2.js）：
* - 聊天数据块 imTot = DS 27：{0:imUsr, 1:msgMap, 2:msgList, 4:roomType2Rid}
* - IIMMsg 字段：{0:id,1:roomId,2:sid,6:roomType,7:type,8:content,11:idx,18:senderName}
* - 房间类型：1私聊 2系统 3本服世界(gsWorld) 4跨服世界(crossWorld) 5公会 6频道(channelWorld)
* - 进房拉历史：im.enter {roomId:"<type>:<rid>", lastIdx}，响应带 27 块 msgList
* - 频道房 rid 先 im.getChannelId {} 取得（响应同步 roomType2Rid）
* - 在线推送：notify im_onMsg {msgList:[...]}，网关以 push/event 事件抛出
*
* 只读：不发言（不用 gs.im.send）。进房扫描低频节流，推送实时解析。
* 抓到的疑似码写入本地码表，由 redeemCode 模块下一轮自动兑换。
*/

const ROOM_TYPES = ["3", "4", "6"]; // 本服世界 / 跨服世界 / 频道
const CODE_TOKEN_RE = /^[\u4e00-\u9fa5]{7,8}$/; // 已知直播码多为 7-8 字中文短语
const EXPLICIT_RE = /兑换码\s*[:：]?\s*([\u4e00-\u9fa5A-Za-z0-9]{4,20})/g;

/** 北京时间小时（服务器 TZ 可能不是上海，显式换算） */
function beijingHour(now = Date.now()) {
return new Date(now + 8 * 3600 * 1000).getUTCHours();
}
/** 直播时段 19:00-22:59（码约 15 分钟有效，整点后最密集） */
function isLiveWindow(now = Date.now()) {
const h = beijingHour(now);
return h >= 19 && h <= 22;
}

/**
* 从一条聊天文本提取疑似兑换码。
* - 显式「兑换码 XXX」：任何时段都取
* - 整条消息就是 6-10 字中文：任何时段都取（玩家刷码的典型形态）
* - 句子中夹的 7-8 字中文词元：仅直播时段取，降低误抓
*/
function extractCodesFromText(text, { live = isLiveWindow()} = {}) {
const out = [];
if (typeof text!== "string" ||!text) return out;
const clean = text.replace(/<[^>]*>/g, " ").trim();
for (const m of clean.matchAll(EXPLICIT_RE)) out.push(m[1]);
// 整条刷码只在直播时段取：非直播时段世界频道多为闲聊，误抓率高
if (live && CODE_TOKEN_RE.test(clean) && !/[吗呢没]$|码出来|兑换|图纸/.test(clean)) out.push(clean);
if (live) {
for (const tok of clean.split(/[\s，。！？、；：,.!?;:|/\\()（）\[\]"'“”‘’]+/)) {
if (/^[\u4e00-\u9fa5]{7,8}$/.test(tok) && !/[吗呢没]$|码出来|兑换|图纸/.test(tok)) out.push(tok);
}
}
return [...new Set(out)];
}

/** 从 DS 27 块（或任意嵌套对象）收集聊天消息文本与最大 idx */
function collectMessages(node, acc = { texts: [], maxIdx: 0}, depth = 0) {
if (!node || typeof node!== "object" || depth > 6) return acc;
// IIMMsg 形状：有 content(8) 且有 roomType(6) 或 roomId(1)
if (typeof node["8"] === "string" && (node["6"]!== undefined || node["1"]!== undefined)) {
const rt = String(node["6"]?? "");
if (!rt || ROOM_TYPES.includes(rt)) {
acc.texts.push(node["8"]);
const idx = Number(node["11"]) || 0;
if (idx > acc.maxIdx) acc.maxIdx = idx;
}
return acc;
}
for (const v of Object.values(node)) {
if (v && typeof v === "object") collectMessages(v, acc, depth + 1);
}
return acc;
}

/** 解析任意响应/推送对象，返回疑似兑换码数组 */
function extractCodesFromPayload(payload, opts) {
const { texts} = collectMessages(payload);
const codes = new Set();
for (const t of texts) for (const c of extractCodesFromText(t, opts)) codes.add(c);
return { codes: [...codes], messageCount: texts.length};
}

/* ---------------- 进房扫描（节流） ---------------- */
const state = {
lastScanAt: 0,
lastIdxByRoom: new Map(),
channelRid: null,
attached: new WeakSet(),
};

function scanIntervalMs(now = Date.now()) {
return isLiveWindow(now)? 2 * 60 * 1000: 15 * 60 * 1000;
}

/**
* 扫描世界频道历史消息并把新码入库。
* @returns {Promise<null|{rooms:number,messages:number,added:string[]}>} null=节流跳过
*/
async function scanWorldChat(session, log = () => {}, { force = false} = {}) {
if (!session?.ready || typeof session.send!== "function") return null;
const now = Date.now();
if (!force && now - state.lastScanAt < scanIntervalMs(now)) return null;
state.lastScanAt = now;

const RC = require("./redeemcodes");
const before = new Set(RC.S.allCodes.all().map((c) => c.code));
const roomType2Rid = session.loginData?.["27"]?.["4"] || {};

// 频道房 rid 不在登录块里，先向服务器要（客户端 PChatChannelWorldPanel 同样做法）
if (!state.channelRid &&!roomType2Rid["6"]) {
try {
const r = await session.send("im.getChannelId", {}, 10000);
const rid = r?.["27"]?.["4"]?.["6"]?? session.loginData?.["27"]?.["4"]?.["6"];
if (rid!= null) state.channelRid = rid;
} catch (e) {
log(`[worldChat] getChannelId 失败（跳过频道房）：${String(e.message || e).slice(0, 80)}`);
}
}

let rooms = 0, messages = 0;
const found = new Set();
for (const type of ROOM_TYPES) {
const rid = type === "6"? (state.channelRid?? roomType2Rid["6"]): roomType2Rid[type];
if (rid == null) continue;
const roomId = `${type}:${rid}`;
try {
const resp = await session.send("im.enter",
{ roomId, lastIdx: state.lastIdxByRoom.get(roomId) || 0}, 10000);
rooms++;
const { texts, maxIdx} = collectMessages(resp?.["27"]?? resp);
messages += texts.length;
if (maxIdx) state.lastIdxByRoom.set(roomId, maxIdx);
for (const t of texts) for (const c of extractCodesFromText(t)) found.add(c);
} catch (e) {
if (e?.code === "GS_RATE_LIMIT" || e?.code === "GS_SESSION_EXPIRED" || e?.code === "GS_STALE_SESSION") throw e;
log(`[worldChat] 进房 ${roomId} 失败：${String(e.message || e).slice(0, 80)}`);
}
}

const fresh = [...found].filter((c) =>!before.has(c)).slice(0, 20);
if (fresh.length) {
RC.upsertCodes(fresh.map((code) => ({ code, created_at: new Date().toISOString()})));
log(`[worldChat] 世界频道抓到 ${fresh.length} 个新疑似兑换码：${fresh.join(" / ")}`);
}
return { rooms, messages, added: fresh};
}

/**
* 监听网关推送（im_onMsg），实时解析新消息中的兑换码入库。
* 同一 session 只挂一次。只读，不发言。
*/
function attachPushListener(session, log = () => {}) {
if (!session || typeof session.on!== "function" || state.attached.has(session)) return false;
state.attached.add(session);
const handle = (payload) => {
try {
let obj = payload;
if (typeof payload === "string") { try { obj = JSON.parse(payload);} catch { return;}}
if (!obj || typeof obj!== "object") return;
const { codes, messageCount} = extractCodesFromPayload(obj);
if (!messageCount ||!codes.length) return;
const RC = require("./redeemcodes");
const before = new Set(RC.S.allCodes.all().map((c) => c.code));
const fresh = codes.filter((c) =>!before.has(c)).slice(0, 20);
if (fresh.length) {
RC.upsertCodes(fresh.map((code) => ({ code, created_at: new Date().toISOString()})));
log(`[worldChat] 推送消息抓到 ${fresh.length} 个新疑似兑换码：${fresh.join(" / ")}`);
}
} catch { /* 推送解析失败不影响托管 */}
};
session.on("push", handle);
session.on("event", handle);
return true;
}

module.exports = {
ROOM_TYPES, beijingHour, isLiveWindow,
extractCodesFromText, collectMessages, extractCodesFromPayload,
scanWorldChat, attachPushListener, _state: state,
};
