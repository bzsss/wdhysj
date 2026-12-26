"use strict";

const assert = require("node:assert/strict");
const engine = require("./lib/engine");
const { step } = require("./lib/gamestate");
require("./lib/modules");

const CONTROL_CODES = ["GS_RATE_LIMIT", "GATEWAY_ABORTED", "GS_SESSION_EXPIRED", "ABORTED"];
const makeError = (code) => Object.assign(new Error(`test ${code}`), { code });
const logs = [];

async function expectReject(promise, code, label) {
  await assert.rejects(promise, (error) => error.code === code, label);
}

async function runModule(id, session) {
  const module = engine.getModule(id);
  assert.ok(module, `registered module ${id}`);
  return module.run({
    session,
    account: { id: 1 },
    log: (message) => logs.push(message),
    signal: new AbortController().signal,
    opts: { delayMs: 0 },
    cfg: {},
  });
}

function fakeSession(send) {
  return { send };
}

(async () => {
  for (const code of CONTROL_CODES) {
    for (const id of ["harvest", "plant", "waterwheel", "freeWater", "pets", "salary"]) {
      await expectReject(runModule(id, fakeSession(async () => { throw makeError(code); })), code, `${id} propagates ${code}`);
    }

    await expectReject(step(fakeSession(async () => { throw makeError(code); }), () => {}, "test.op"), code, `step propagates ${code}`);
  }
  const ordinary = await step(fakeSession(async () => { throw Object.assign(new Error("business refusal"), { code: "BUSINESS_REFUSAL" }); }), (s) => logs.push(s), "test.op");
  assert.equal(ordinary, null, "step keeps ordinary business failures as skips");

  for (const code of CONTROL_CODES) {
    await expectReject(runModule("tasks", fakeSession(async (op) => {
      if (op === "taskDly.enter") return { "22": { "1": { "100": { "10000": { "1": 1 } }, "1": { "1": 1 }, "3": {} } } };
      if (op === "taskDly.recv") throw makeError(code);
      return {};
    })), code, `tasks propagates ${code}`);

    await expectReject(runModule("tasks", fakeSession(async (op) => {
      if (op === "taskDly.enter") return { "22": { "1": { "4": 100, "5": {} } } };
      if (op === "taskDly.recvBox") throw makeError(code);
      return {};
    })), code, `task box path propagates ${code}`);

    await expectReject(runModule("mail", fakeSession(async (op) => {
      if (op === "mail.pickOneKey") throw makeError(code);
      return {};
    })), code, `mail propagates ${code}`);

    await expectReject(runModule("randomEvent", fakeSession(async (op) => {
      if (op === "randomEvent.enter") return { "1001": {} };
      if (op === "randomEvent.doAffair") throw makeError(code);
      return {};
    })), code, `randomEvent propagates ${code}`);
  }

  await runModule("mail", fakeSession(async (op) => {
    if (op === "mail.pickOneKey") throw Object.assign(new Error("no mail to claim"), { code: "BUSINESS_REFUSAL" });
    return {};
  }));
  await runModule("randomEvent", fakeSession(async (op) => {
    if (op === "randomEvent.enter") return { "1001": {} };
    if (op === "randomEvent.doAffair") throw Object.assign(new Error("event unavailable"), { code: "BUSINESS_REFUSAL" });
    return {};
  }));

  const waterCalls = [];
  await runModule("freeWater", fakeSession(async (op, body) => {
    waterCalls.push(body.idx);
    if (body.idx === 0) throw Object.assign(new Error("该档已领取"), { code: "BUSINESS_REFUSAL" });
    return {};
  }));
  assert.deepEqual(waterCalls, [0, 1], "已领取一个水滴档位不能跳过其他档位");

  console.log("PASS: step and active task/mail/random-event handlers propagate rate-limit, abort, and session-expired errors; ordinary business refusals remain skippable.");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
