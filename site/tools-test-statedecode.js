"use strict";
const assert = require("node:assert/strict");
const { decode, findPetIds } = require("./lib/statedecode");
const { resOf } = require("./lib/gamestate");
const zoo = { 1: { 12: { 1: 12, 5: 0, 14: null } },
  7: { 99: { 1: 1234, 5: {}, 6: 500, 14: Date.now() } } };
assert.deepEqual(findPetIds(zoo), [12]);
assert.deepEqual(findPetIds({ 33: zoo }), [12]);
assert.deepEqual(findPetIds({ 7: zoo[7] }), []);
const full = { 7: { 0: { 32: { 7: 12, 23001: 300 } } }, 33: zoo,
  100: { 0: { 1: {
    1: { 0: 23001, 1: 3, 5: null },
    2: { 0: 23001, 1: 1, 5: null },
    3: { 0: 0, 1: 0, 5: null },
    4: { 0: 23002, 1: 2, 5: Date.now() - 1000 },
  } } },
  119: { 1: { 10: 1, 20: 1, 30: 1, 40: 1, 50: 1 } } };
const result = decode(full, null);
assert.deepEqual(result.land, { total: 4, planted: 3, empty: 1, ripe: 2 });
assert.deepEqual(result.pets, { count: 1, ids: [12] });
assert.deepEqual(result.backpack.map((x) => x.id).sort((a, b) => a - b), [7, 23001]);
const resource = resOf({ loginData: { 7: { 0: { 2: "sdk-user-id", 41: 123, 44: 456,
  32: { 7: 78, 1002: 90 } } } } });
assert.deepEqual([resource[2], resource[5], resource[3], resource[11]], [456, 123, 78, 90]);
assert.equal(resource.yuanbao, 123);
assert.equal(resOf({}).gold, 0);
console.log("PASS: state decoder uses exact pet, bag and land schemas; game records are not pets.");
