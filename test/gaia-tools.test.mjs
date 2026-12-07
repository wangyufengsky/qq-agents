import { seedRuntimeGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { commitConfig } from "../src/core/config-updates.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { DESKTOP_CONVERSATION } from "../src/home/desktop-decision.mjs";
import { createServer } from "../src/server.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { TOOL_NAMES, toolSpecs } from "../src/tools/index.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

function gaiaConfig() {
  const cfg = config(2);
  cfg.gaia = { avatarRoles: ["agent-0", "agent-1"] };
  cfg.desktopHome.enabled = true;
  cfg.desktopHome.toolRoles = ["agent-0"];
  for (const role of cfg.agents) {
    role.subject.enabled = true;
    role.subject.offlineReview = true;
    role.tools.push(...GAIA_TOOLS);
  }
  return cfg;
}

function touchpoints(runtime, ctx) {
  return scopedCatalog(runtime, ctx, { names: GAIA_TOOLS }).tools;
}

test("an unconfigured resident has no world tools while the world and ordinary tools remain available", async (t) => {
  const cfg = gaiaConfig();
  delete cfg.gaia;
  const { root, runtime } = fixture(t, { cfg });
  runtime.initializeRuntime();
  runtime.syncGaia();
  const ctx = context(runtime);
  assert.equal(existsSync(join(root, "gaia")), true);
  assert.equal(runtime.gaia.boundWorld("agent-0"), undefined);
  assert.throws(() => touchpoints(runtime, ctx), /TOOL_DISABLED/);
  await assert.rejects(
    runtime.callTool(ctx, "gaia_observe", {}),
    /TOOL_DISABLED/,
  );
  assert(
    runtime
      .toolsFor(runtime.agent("agent-0"), ctx.conversation)
      .includes("memory_search"),
  );

  const desktop = runtime.makeContext("agent-0", DESKTOP_CONVERSATION, {
    controller: new AbortController(),
    unified: true,
    kind: "chat",
  });
  assert(GAIA_TOOLS.every((name) => desktop.allowedTools.includes(name)));
  await assert.rejects(
    runtime.callModelTool(desktop, "gaia_observe", {}),
    /TOOL_DISABLED/,
  );
});

test("real QQ bridge discovers strict Gaia contracts and binds requester identity", async (t) => {
  const { runtime } = fixture(t, { cfg: gaiaConfig() });
  runtime.clock = () => new Date(100);
  runtime.initializeRuntime();
  seedRuntimeGenesisPlant(runtime);
  const app = createServer({ runtime, token: randomBytes(32).toString("hex") });
  const port = await app.listen();
  t.after(() => app.close());
  const qa = context(runtime, "agent-0");
  const qb = context(runtime, "agent-1");
  const request = async (ctx, route, body) => {
    const response = await fetch("http://127.0.0.1:" + port + route, {
      method: "POST",
      headers: { "x-agent-capability": ctx.token },
      body: JSON.stringify(body),
    });
    const wrapped = await response.json();
    return {
      isError: wrapped.isError === true,
      value: JSON.parse(wrapped.content[0].text),
    };
  };
  const call = (ctx, name, args) =>
    request(ctx, "/agent/tools", { name, arguments: args });
  const discovery = await request(qa, "/agent/catalog", { names: GAIA_TOOLS });
  assert.equal(discovery.isError, false);
  assert.deepEqual(discovery.value.tools, toolSpecs(GAIA_TOOLS));
  const actionSchema = discovery.value.tools[1].inputSchema;
  assert.match(JSON.stringify(actionSchema), /"const":"use-service"/);
  assert.match(JSON.stringify(actionSchema), /"const":"activity.create"/);
  assert.match(JSON.stringify(actionSchema), /"const":"activity.invite"/);
  assert.doesNotMatch(JSON.stringify(actionSchema), /"const":"process-visit"/);
  const diy = actionSchema.oneOf.filter(
    (entry) => entry.properties.action.const === "astral.diy",
  );
  assert.deepEqual(
    diy.map(({ properties }) => properties.operation.const),
    ["place", "move", "remove", "paint", "write"],
  );
  assert.ok(
    diy.every(
      ({ required, additionalProperties }) =>
        required.includes("expectedRevision") && additionalProperties === false,
    ),
  );
  for (const action of ["room.door", "room.answer", "room.dismiss"]) {
    const shape = actionSchema.oneOf.find(
      (entry) => entry.properties.action.const === action,
    );
    assert.equal(shape.additionalProperties, false);
    assert(!Object.hasOwn(shape.properties, "expectedVersion"));
    if (action === "room.answer")
      assert.deepEqual(shape.required.sort(), [
        "accept",
        "action",
        "knockId",
        "requestId",
        "target",
      ]);
  }
  assert.match(discovery.value.tools[1].description, /房主用 room\.door/);
  assert(GAIA_TOOLS.every((name) => TOOL_NAMES.includes(name)));

  const { value: a } = await call(qa, "gaia_observe", {});
  const { value: b } = await call(qb, "gaia_observe", {});
  assert.equal(a.worldId, b.worldId);
  assert.notEqual(a.avatar.id, b.avatar.id);
  assert.equal(
    (await call(qa, "gaia_observe", { agentId: "agent-1" })).isError,
    true,
  );
  const args = {
    action: "set-moisture",
    requestId: "water-off",
    target: "plant",
    expectedVersion: a.entities.find(({ id }) => id === "plant").version,
    moist: false,
  };
  assert.equal(
    (await call(qa, "gaia_act", { ...args, expectedVersion: undefined }))
      .isError,
    true,
  );
  const { value: result } = await call(qa, "gaia_act", args);
  assert.equal(result.status, "succeeded");
  assert.equal(
    (await call(qb, "gaia_action_status", { requestId: args.requestId }))
      .isError,
    true,
  );
  const { value: own } = await call(qa, "gaia_action_status", {
    requestId: args.requestId,
  });
  assert.equal(own.status, result.status);
  const door = {
    action: "room.door",
    requestId: "discovered-room-door",
    mode: "knock",
  };
  assert.equal(
    (await call(qa, "gaia_act", { ...door, expectedVersion: 1 })).isError,
    true,
  );
  assert.equal(
    (await call(qa, "gaia_act", { ...door, ownerAgentId: qb.agentId })).isError,
    true,
  );
  assert.equal(
    (await call(qa, "gaia_act", { ...door, mode: "closed" })).isError,
    true,
  );
  assert.equal((await call(qa, "gaia_act", door)).value.status, "succeeded");
  assert.equal(
    (await call(qa, "gaia_action_status", { requestId: door.requestId })).value
      .action,
    "room.door",
  );
});

test("desktop, QQ and subject see one avatar; config and role pause revoke access at execution", async (t) => {
  const { runtime, configStore } = fixture(t, { cfg: gaiaConfig() });
  const qa = context(runtime);
  const subject = context(runtime, qa.agentId, "@subject");
  const desktop = runtime.makeContext(qa.agentId, DESKTOP_CONVERSATION, {
    controller: new AbortController(),
    unified: true,
    kind: "chat",
  });
  for (const ctx of [qa, subject, desktop]) {
    assert.deepEqual(
      touchpoints(runtime, ctx).map(({ name }) => name),
      GAIA_TOOLS,
    );
    const result = await runtime.callModelTool(
      ctx,
      "gaia_observe",
      {},
      { deferInput: true },
    );
    const world = runtime.gaia.boundWorld(qa.agentId);
    assert.equal(result.avatar.id, world.observe(qa.agentId).avatar.id);
  }
  assert.equal(
    runtime
      .toolsFor(runtime.agent(qa.agentId), "@social:invitation")
      .some((name) => GAIA_TOOLS.includes(name)),
    false,
  );
  const next = structuredClone(runtime.config);
  next.gaia.avatarRoles = ["agent-1"];
  await commitConfig(runtime, next, configStore.revision);
  assert.equal(runtime.gaia.boundWorld(qa.agentId), undefined);
  await assert.rejects(
    runtime.callTool(qa, "gaia_observe", {}),
    /TOOL_DISABLED/,
  );
  await assert.rejects(
    runtime.callModelTool(desktop, "gaia_observe", {}),
    /TOOL_DISABLED/,
  );
  await runtime.callTool(qa, "memory_search", { query: "fixture" });

  const qb = context(runtime, "agent-1");
  runtime.config.agents[1].paused = true;
  await assert.rejects(
    runtime.callTool(qb, "gaia_observe", {}),
    /AGENT_PAUSED_OR_EXPIRED/,
  );
});

test("configured host advances the isolated world while roles are paused and reopens the same world", (t) => {
  const cfg = gaiaConfig();
  cfg.globalPaused = true;
  const { root, runtime } = fixture(t, { cfg });
  let ms = 100;
  runtime.clock = () => new Date(ms);
  runtime.initializeRuntime();
  seedRuntimeGenesisPlant(runtime);
  const file = join(root, "gaia", "gaia.sqlite");
  assert.equal(existsSync(file), true);
  const before = runtime.gaia.boundWorld("agent-0").observe("agent-0");
  ms += 2000;
  runtime.syncGaia();
  runtime.gaia.close();
  const reopened = new WorldKernel(file);
  try {
    const observed = reopened.observe("agent-0");
    assert.equal(observed.worldId, before.worldId);
    assert.equal(observed.avatar.id, before.avatar.id);
    assert.equal(
      observed.entities.find(({ id }) => id === "plant").state.stage,
      "flower",
    );
  } finally {
    reopened.close();
  }
});

test("Gaia definitions initialize regardless of the fresh-process import entry point", () => {
  for (const file of [
    "../src/cli/setup.mjs",
    "../src/cli/doctor.mjs",
    "../src/tools/definitions.mjs",
    "../src/tools/registry.mjs",
    "../src/tools/gaia.mjs",
    "../src/gaia/habitat.mjs",
  ]) {
    const entry = new URL(file, import.meta.url).href;
    execFileSync(
      process.execPath,
      ["--input-type=module", "--eval", "await import(process.argv[1])", entry],
      { timeout: 20_000, stdio: "pipe" },
    );
  }
});
