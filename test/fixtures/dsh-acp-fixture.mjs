import fs from "node:fs";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
const patch = JSON.parse(fs.readFileSync(process.argv.at(-1)));
const route = patch.find((x) => x.id === "acp").config;
assert.equal(process.argv[3], "qq-agents-acp");
assert.ok(patch.some((x) => x.id === "tool-bash" && x.disabled));
assert.equal(process.env.QQ_ADMIN_TOKEN, undefined);
const log = (event) =>
  fs.appendFileSync("trace.jsonl", JSON.stringify(event) + "\n");
const marker = (event) => fs.writeSync(3, JSON.stringify(event) + "\n");
const send = (event) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...event }) + "\n");
if (route.model === "early-exit") process.exit(1);
marker({ type: "ready", ...route, efforts: ["high", "low"], image: true });
const value = JSON.stringify([route.provider, route.model]);
const options = (effort) => ({
  configOptions: [
    {
      id: "model",
      currentValue: value,
      options: [{ group: route.provider, options: [{ value }] }],
    },
    { id: "reasoning_effort", currentValue: effort },
  ],
});
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params: p, error } = JSON.parse(line);
  if (id === 999) {
    log({ denied: error?.code === -32601 });
    continue;
  }
  log({ method, session: p.sessionId, effort: p.value });
  let result = {};
  if (method === "initialize")
    result = {
      protocolVersion: 1,
      agentInfo: { name: "deepseek-harness-acp" },
      agentCapabilities: {
        promptCapabilities: { image: true },
        sessionCapabilities: { list: {}, resume: {}, close: {} },
      },
    };
  if (method === "session/new" || method === "session/resume") {
    assert.equal(fs.realpathSync(p.cwd), fs.realpathSync(process.cwd()));
    if (p.mcpServers.length) {
      assert.equal(p.mcpServers.length, 1);
      assert.equal(p.mcpServers[0].name, "qq-unified");
      log({ url: p.mcpServers[0].env[0].value });
      assert.deepEqual(
        p.mcpServers[0].env.map((x) => x.name),
        ["QQ_UNIFIED_URL", "QQ_UNIFIED_RELAY_TOKEN_FILE"],
      );
    }
    result = {
      ...options(""),
      ...(p.sessionId ? {} : { sessionId: randomUUID() }),
    };
  }
  if (method === "session/set_config_option") result = options(p.value);
  if (method === "session/prompt") {
    log({ prompt: p.prompt });
    marker({ type: "turn/start", sessionId: p.sessionId, turn: "1" });
    if (p.prompt[0].text === "refused") {
      send({ id, error: { code: -32000, message: "synthetic failure" } });
      await new Promise((resolve) => setTimeout(resolve, 60));
      marker({
        type: "turn/end",
        sessionId: p.sessionId,
        turn: "0",
        code: "TRANSPORT",
      });
      marker({
        type: "turn/end",
        sessionId: p.sessionId,
        turn: "1",
        code: "CONTENT_REFUSED",
      });
      continue;
    }
    if (p.prompt[0].text === "disconnect") process.exit(2);
    if (p.prompt[0].text === "pending") continue;
    send({ method: "session/request_permission", id: 999, params: {} });
    send({
      method: "session/update",
      params: {
        sessionId: p.sessionId,
        update: { sessionUpdate: "usage_update", used: 76, size: 20000 },
      },
    });
    marker({ type: "turn/end", sessionId: p.sessionId, turn: "1" });
    result = { stopReason: "end_turn" };
  }
  if (method === "session/cancel") continue;
  send({ id, result });
}
