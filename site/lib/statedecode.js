"use strict";
/**
 * statedecode.js — 把 index.login 全量状态（63 个数字块）解码成可读结构。
 * 页面「数据」页与 /api/accounts/:id/state 用它。
 * 说明：物品名来自 data/items.json（游戏 c_item 配置抽出来的 6641 条），
 * 以前静态脚本里拿不到名字只能显示 id，现在补上了。
 */
const { createGateway } = require("./gateway-v2");
const IN = require("./itemnames");

/* ---- 通用 DS 查找 ---- */
function findLandMap(node, best = null) {
  if (!node || typeof node !== "object") return best;
  if (!Array.isArray(node)) {
    const entries = Object.entries(node).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v));
    if (entries.length >= 3 && entries.every(([, v]) => typeof v["1"] === "number" && typeof v["0"] === "number")) {
      if (!best || entries.length > Object.keys(best).length) best = node;
    }
    for (const [, v] of Object.entries(node)) best = findLandMap(v, best);
  }
  return best;
}
function findPetIds(node) {
  // IZooTot.petMap=1；字段7是小游戏记录，也有5/14，不能递归猜宠物。
  const zoo = node?.[33] || node;
  const pets = zoo?.[1];
  if (!pets || typeof pets !== "object" || Array.isArray(pets)) return [];
  return [...new Set(Object.entries(pets)
    .filter(([, value]) => value && typeof value === "object" && !Array.isArray(value))
    .map(([key, value]) => Number(value[1] ?? key))
    .filter((id) => Number.isSafeInteger(id) && id > 0))];
}
function numKeys(obj) { return obj && typeof obj === "object" ? Object.keys(obj).map(Number).filter((n) => Number.isFinite(n)) : []; }

function isItemMap(o) {
  return o && typeof o === "object" && !Array.isArray(o) &&
    Object.keys(o).length >= 4 && Object.values(o).every((v) => typeof v === "number" && v >= 0);
}
// 背包物品图：块 119 常见（登录态在 [119][1]，部分服在 [119][0][1]），兜底全局找最密的 {id:count}
function findBagMap(full) {
  const direct = full[7]?.[0]?.[32];
  if (direct && typeof direct === "object" && !Array.isArray(direct)) return direct;
  const b = full[119];
  if (b) {
    if (isItemMap(b[1])) return b[1];
    if (b[0] && isItemMap(b[0][1])) return b[0][1];
  }
  let best = null, bestN = 4;
  (function walk(n) {
    if (!n || typeof n !== "object") return;
    if (!Array.isArray(n)) {
      const es = Object.entries(n).filter(([k, v]) => /^\d+$/.test(k) && Number.isInteger(v) && v >= 0);
      if (es.length >= 5 && es.length > bestN) { bestN = es.length; best = n; }
    }
    for (const v of Object.values(n)) if (v && typeof v === "object") walk(v);
  })(full);
  return best;
}

// 物品量级智能归类（无名称时的启发式）
function classify(id, count) {
  if (id >= 22000 && id < 24000) return "花卉";
  if (id === 1103) return "金币";
  if (count >= 100000) return "大量材料";
  if (count >= 1000) return "材料/资源";
  if (id >= 30000 && id < 40000) return "道具";
  return "物品";
}

function decode(full, refresh) {
  const st = {
    profile: {}, resources: [], backpack: [], tasks: {},
    land: { total: 0, planted: 0, empty: 0, ripe: 0 }, friends: { count: 0, sample: [] },
    pets: { count: 0, ids: [] }, rawBlocks: [],
  };

  // 画像：块 7
  const p = full[7] && full[7][0];
  if (p) st.profile = { uid: p[0], name: p[5], f3: p[3], f6: p[6], f7: p[7], f8: p[8], f9: p[9] };

  // 资源：若干块里的大数字，原样列出（无 schema，标注块号）
  for (const b of [170, 130, 123, 166]) {
    const blk = full[b];
    if (blk && typeof blk === "object") {
      const flat = {};
      const g = blk[0] || blk;
      for (const [k, v] of Object.entries(g)) if (typeof v === "number" && v > 0 && v < 1e12) flat[k] = v;
      if (Object.keys(flat).length) st.resources.push({ block: b, values: flat });
    }
  }

  // 背包：物品 id->count 地图（块 119，位置随登录态漂移，用 findBagMap 兜底）
  const bag = findBagMap(full);
  if (bag) {
    st.backpack = Object.entries(bag)
      .map(([id, n]) => ({ id: Number(id), count: Number(n) }))
      .filter((x) => Number.isFinite(x.id) && x.count > 0)
      .sort((a, b) => b.count - a.count)
      .map((x) => ({ ...x, name: IN.label(x.id), kind: classify(x.id, x.count) }));
  }

  // 任务：块 22
  const t = full[22];
  if (t && typeof t === "object") {
    const d = t[1] || {};
    st.tasks = {
      daily: numKeys(d[1]),
      dailyDone: numKeys(d[2]),
      claimable: numKeys(d[100]),
      points: d[4] ?? null,
      group2: numKeys(t[2] && t[2][1]),
      group3: numKeys(t[3] && t[3][1]),
    };
  }

  // 土地：块 100 拿 id 列表，refresh 拿状态
  const landIds = full[100] && full[100][0] && full[100][0][1];
  if (Array.isArray(landIds)) st.land.total = landIds.length;
  const lm = refresh?.[100]?.[0]?.[1] || full[100]?.[0]?.[1] || findLandMap(refresh || {});
  if (lm) {
    const now = Date.now();
    const lands = Object.values(lm);
    st.land.total = lands.length;
    st.land.planted = lands.filter((l) => l[0]).length;
    st.land.empty = lands.filter((l) => !l[0]).length;
    st.land.ripe = lands.filter((l) => l[0] && (Number(l[1]) === 3 || (Number(l[5]) > 0 && Number(l[5]) <= now))).length;
  }

  // 好友：块 24.0.5
  const fr = full[24] && full[24][0] && full[24][0][5];
  if (Array.isArray(fr)) { st.friends.count = fr.length; st.friends.sample = fr.slice(0, 5); }

  // 宠物：块 33
  st.pets.ids = findPetIds(full[33] || {});
  st.pets.count = st.pets.ids.length;

  // 原始块总览（给高级视图）
  st.rawBlocks = Object.keys(full).sort((a, b) => a - b).map((k) => ({ block: Number(k), keys: Object.keys(full[k]).length }));

  return st;
}

// 完整登录态判定：全量登录有 60+ 块且必含块 7（画像）；
// 残票/增量态可能只回几个块，拿来解码就是空数据
function isFullState(v) {
  return !!v && typeof v === "object" && Object.keys(v).length >= 20 && !!v[7];
}

/**
 * 连接并取回原始全量登录态（不做解码）。
 * 残票/增量态会自动关闭重连、走一次全新全链。
 * @returns {Promise<{full:object, refresh:object}>}
 */
async function fetchFullState(account, bundle, log = () => {}, onBundle = null) {
  let session = await createGateway({ account, log, bundle, watchDir: null });
  const persist = () => {
    if (onBundle && session.bundle) {
      const before = JSON.stringify(bundle || {});
      if (JSON.stringify(session.bundle) !== before) {
        try { onBundle({ ...session.bundle }); } catch {}
      }
    }
  };
  try {
    persist();
    let full = isFullState(session.loginData) ? session.loginData : await session.connect();
    if (!isFullState(full)) {
      log("[state] 登录态残缺，重新全链登录");
      try { session.close(); } catch {}
      session = await createGateway({ account, log, bundle: null, watchDir: null });
      persist();
      full = isFullState(session.loginData) ? session.loginData : await session.connect();
      if (!isFullState(full)) {
        const e = new Error(`登录后状态不完整（${Object.keys(full || {}).length} 块），该账号可能无法进入当前应用/服务器`);
        e.code = "STATE_EMPTY";
        throw e;
      }
    }
    const refresh = await session.send("usrLand.refresh", {});
    return { full, refresh };
  } finally {
    try { session.close(); } catch {}
  }
}

async function fetchAccountState(account, bundle, log = () => {}, onBundle = null) {
  const { full, refresh } = await fetchFullState(account, bundle, log, onBundle);
  return decode(full, refresh);
}

module.exports = { decode, fetchAccountState, fetchFullState, classify, findLandMap, findPetIds };
