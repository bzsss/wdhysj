"use strict";
/**
 * tools-test-config-editors.js — 前端配置编辑绑定回归（不依赖浏览器）
 *
 * 事故：public-v2/app.js 的 bindConfigEditors 用单元素选择器 $() 对
 * [data-ruleeditor] / [data-objeditor] 调 .forEach，渲染设置页时抛 TypeError，
 * 导致「背包材料」「材料炼化」的 item_rules（以及所有对象型规则）change 监听从未绑定，
 * 修改勾选/数值不会写回 state.config → 无法保存；同时后面的 bindSystemSettings 也全部失效。
 *
 * 校验：
 *  1) 源码里禁止 $(...) .forEach 误用；
 *  2) 抽取 bindConfigEditors 在伪 DOM 中执行，两种编辑器都能写回配置并 markDirty。
 */
const fs = require("node:fs");
const path = require("node:path");

let passed = 0;
function check(name, cond, extra = "") {
  if (!cond) throw new Error(`FAIL ${name} ${extra}`);
  passed++;
  console.log(`  ✓ ${name}`);
}

const src = fs.readFileSync(path.join(__dirname, "public-v2", "app.js"), "utf8");

/* 1) 源码守卫 */
const misuse = src.split(/\r?\n/).map((l, i) => ({ l, n: i + 1 }))
  .filter(({ l }) => /(^|[^$])\$\([^)]*\)\.(forEach|map)\(/.test(l));
check("app.js 无 $().forEach / $().map 误用", misuse.length === 0,
  misuse.map((x) => `L${x.n}: ${x.l.trim()}`).join(" | "));
check("ruleeditor 绑定使用 querySelectorAll", /\$\$\("\[data-ruleeditor\]",\s*root\)\.forEach/.test(src));
check("objeditor 绑定使用 querySelectorAll", /\$\$\("\[data-objeditor\]",\s*root\)\.forEach/.test(src));
check("设置/日志搜索框改为 change + 回车触发（不在 input 实时重渲染）",
  !/\$\("#settings-search"\)\.addEventListener\("input"/.test(src)
  && !/\$\("#log-search"\)\.addEventListener\("input"/.test(src)
  && /applySettingsSearch/.test(src) && /applyLogSearch/.test(src));

/* 2) 抽取 bindConfigEditors 行为测试 */
function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`未找到 function ${name}`);
  let i = src.indexOf("{", start), depth = 0;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) break; }
  }
  return src.slice(start, i + 1);
}

function makeEl(dataset = {}) {
  return {
    dataset, handlers: {}, classList: { add() {}, remove() {}, toggle() {} }, value: "",
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); },
    fire(type, ev) { for (const fn of this.handlers[type] || []) fn(ev); },
    closest(sel) { return null; },
  };
}

const ruleEd = makeEl({ rulepath: "material_refining.item_rules" });
const objEd = makeEl({ objpath: "timer.task_priority" });
const root = {
  querySelectorAll(sel) {
    if (sel === "[data-ruleeditor]") return [ruleEd];
    if (sel === "[data-objeditor]") return [objEd];
    return [];
  },
  querySelector() { return null; },
};
const document = { querySelectorAll: (s) => root.querySelectorAll(s), querySelector: () => null };
const state = { config: { material_refining: { item_rules: { 1401: { enabled: false, keep_stock: 100, priority: 0 } } }, timer: { task_priority: {} } } };
let dirty = 0;
const getPath = (o, p) => p.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
const setPath = (o, p, v) => {
  const ks = p.split("."); let cur = o;
  for (let i = 0; i < ks.length - 1; i++) { if (!cur[ks[i]] || typeof cur[ks[i]] !== "object") cur[ks[i]] = {}; cur = cur[ks[i]]; }
  cur[ks[ks.length - 1]] = v;
};
const clone = (x) => JSON.parse(JSON.stringify(x));
const sandbox = {
  $: (s, el = document) => el.querySelector(s),
  $$: (s, el = document) => [...el.querySelectorAll(s)],
  state, getPath, setPath, clone, markDirty: () => { dirty++; },
  renderSettings: () => {}, $el: null,
};
const fn = new Function("$", "$$", "state", "getPath", "setPath", "clone", "markDirty", "renderSettings", "document",
  `${extractFn("bindConfigEditors")}\nreturn bindConfigEditors;`)(
  sandbox.$, sandbox.$$, sandbox.state, sandbox.getPath, sandbox.setPath, sandbox.clone, sandbox.markDirty, sandbox.renderSettings, sandbox.document,
);
fn(root);
check("item_rules 编辑器绑定成功（不抛错）", ruleEd.handlers.change?.length === 1);
check("objeditor 绑定成功", objEd.handlers.change?.length === 1);

const ruleRow = { dataset: { rulekey: "1401" }, closest: () => null };
const ruleCtrl = {
  dataset: { rulefield: "enabled" }, checked: true, value: "on",
  closest(sel) { return sel === "[data-rulefield]" ? this : sel === "[data-rulekey]" ? ruleRow : null; },
};
ruleEd.fire("change", { target: ruleCtrl });
check("材料炼化勾选写回配置", state.config.material_refining.item_rules["1401"].enabled === true, JSON.stringify(state.config.material_refining));
const keepCtrl = { dataset: { rulefield: "keep_stock" }, checked: false, value: "80", closest: ruleCtrl.closest };
ruleEd.fire("change", { target: keepCtrl });
check("材料炼化保留库存写回配置", state.config.material_refining.item_rules["1401"].keep_stock === 80);

const objCtrl = {
  dataset: { objkey: "daily_task", objkind: "bool" }, checked: true, value: "on",
  closest(sel) { return sel === "[data-objkey]" ? this : null; },
};
objEd.fire("change", { target: objCtrl });
check("对象型规则写回配置", state.config.timer.task_priority.daily_task === true);
check("每次改动都 markDirty", dirty === 3, `dirty=${dirty}`);

/* 3) 背包材料同类编辑器（同一绑定路径） */
const bagState = { config: { bag_use: { item_rules: { 954: { enabled: false, keep_stock: 100, priority: 0 } } } } };
const bagEd = makeEl({ rulepath: "bag_use.item_rules" });
const root2 = { querySelectorAll: (s) => (s === "[data-ruleeditor]" ? [bagEd] : []), querySelector: () => null };
const fn2 = new Function("$", "$$", "state", "getPath", "setPath", "clone", "markDirty", "renderSettings", "document",
  `${extractFn("bindConfigEditors")}\nreturn bindConfigEditors;`)(
  (s, el = root2) => el.querySelector(s), (s, el = root2) => [...el.querySelectorAll(s)],
  bagState, getPath, setPath, clone, () => {}, () => {}, root2,
);
fn2(root2);
const bagRow = { dataset: { rulekey: "954" }, closest: () => null };
const bagCtrl = { dataset: { rulefield: "enabled" }, checked: true, closest(sel) { return sel === "[data-rulefield]" ? this : sel === "[data-rulekey]" ? bagRow : null; } };
bagEd.fire("change", { target: bagCtrl });
check("背包材料勾选写回配置", bagState.config.bag_use.item_rules["954"].enabled === true);

console.log(`\n全部通过（${passed} 项）`);
