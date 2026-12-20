"use strict";
const assert = require("node:assert/strict");
const { applyOp } = require("./lib/stats");
const delta = {};
applyOp(delta, "example.reward", { 7: { 2: { 0: { 1: 3, 2: 17, 11: 900, 23001: 4 } } } });
assert.deepEqual(delta, { dmd: 3, exp: 17, gld: 900, flower_harvest_num: 4 });
console.log("PASS: real item IDs map gold (11), experience (2), yuanbao (1), and flowers correctly.");
