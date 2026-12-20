import assert from "node:assert/strict";
import test from "node:test";
import { evaluateLogic } from "../src/gaia/web-logic.mjs";

test("character limits on a saved story apply equally to Chinese text across the worker pipe", async () => {
  const source = `
 function observe(s){
  return {text:[s.a?.length??0,typeof process,typeof require,typeof fetch].join(" "),actions:["full","extra"]};
 }
 function act(s,id){
  return {a:"花".repeat(id==="full"?32760:32761)};
 }`;
  const input = { source, state: "{}", action: "full", clock: 0 };
  const result = await evaluateLogic(input);
  assert.equal(result.state?.length, 32768);
  assert.equal(result.page.text, "32760 undefined undefined undefined");
  assert.equal(
    (await evaluateLogic({ ...input, state: result.state, action: null })).page
      .text,
    result.page.text,
  );
  const extra = await evaluateLogic({
    ...input,
    state: result.state,
    action: "extra",
  });
  assert.equal(extra.error, "GAIA_WEB_LOGIC_FAILED");
  assert.equal(extra.state, undefined);
});

test("each action sees the saved object and the same world clock as its view", async () => {
  const source = `
 function observe(s,clock){
    const before=s.count;
    s.count=100;
    return {text:String(before)+" @"+clock,actions:["add","invalid"]};
 }
 function act(s,id,clock){
    if(id==="invalid")return [];
    s.count++;
    s.last=clock;
    return s;
 }`;
  const base = { source, state: JSON.stringify({ count: 2 }), clock: 7500 };
  const read = await evaluateLogic({ ...base, action: null });
  assert.equal(read.page.text, "2 @7500");
  assert.equal(read.state, undefined);
  const next = await evaluateLogic({ ...base, action: "add" });
  assert.equal(next.page.text, "3 @7500");
  assert.deepEqual(JSON.parse(next.state), { count: 3, last: 7500 });
  assert.deepEqual(await evaluateLogic({ ...base, action: "unlisted" }), {
    error: "GAIA_ACTION_INVALID",
  });
  assert.deepEqual(await evaluateLogic({ ...base, action: "invalid" }), {
    error: "GAIA_WEB_LOGIC_FAILED",
  });
});

test("a host scheduling pause does not spend a web project's computation time", async () => {
  const { spawnSync } = await import("node:child_process");
  const runner = new URL("../src/gaia/web-logic-runner.mjs", import.meta.url)
    .href;
  // Simulate a long gap between scheduling the guest and the first check.
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
 let time=Date.now();
 Date.now=()=>time+=500;
 await import(${JSON.stringify(runner)});
 `,
    ],
    {
      timeout: 4000,
      encoding: "utf8",
      input: JSON.stringify({
        source: 'function observe(s){return {text:"花"};}',
        state: "{}",
        action: null,
        clock: 100,
      }),
    },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).page.text, "花");
});
