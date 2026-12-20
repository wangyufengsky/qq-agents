import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  AntigravityBackend,
  antigravitySchemaContract,
} from "../src/backends/antigravity.mjs";
import { CodexDesktopBridge } from "../src/backends/codex-desktop-bridge.mjs";
import { createServer } from "../src/server.mjs";
import { writeRelayToken } from "../src/core/relay-auth.mjs";
import { TOOL_NAMES, toolSpecs, dispatchTool } from "../src/tools/index.mjs";
import {
  DESKTOP_ACTIVITY_DECISION,
  DESKTOP_DECISION,
  FUNCTIONAL_AGENT_RESULT,
  DREAM_STORY,
  DREAM_LIST,
  DREAM_SUBMIT,
} from "../src/tools/names.mjs";
import { registry } from "../src/tools/registry.mjs";
import {
  scopedCatalog,
  desktopSessionSpecOptions,
} from "../src/tools/catalog.mjs";
import { config, fixture } from "./helpers.mjs";

test("every advertised tool has exactly one schema and handler, and unknown/prototype names fail closed", async (t) => {
  assert.deepEqual(
    toolSpecs().map((tool) => tool.name),
    Object.keys(registry).filter(
      (name) =>
        ![
          FUNCTIONAL_AGENT_RESULT,
          DREAM_STORY,
          DREAM_LIST,
          DREAM_SUBMIT,
          DESKTOP_ACTIVITY_DECISION,
          DESKTOP_DECISION,
        ].includes(name),
    ),
  );
  for (const name of TOOL_NAMES) {
    assert.equal(typeof registry[name].handler, "function");
    assert.equal(typeof registry[name].schema.parse, "function");
  }
  assert.deepEqual(toolSpecs(["toString", "__proto__", "unknown"]), []);
  const f = fixture(t),
    ctx = f.runtime.makeContext("agent-0", "group:20000");
  for (const name of ["toString", "__proto__", "unknown"])
    await assert.rejects(
      dispatchTool(f.runtime, ctx, name, {}),
      /UNKNOWN_TOOL/,
    );
  await assert.rejects(
    dispatchTool(f.runtime, ctx, "qq_send", { text: "missing request id" }),
  );
  await assert.rejects(
    dispatchTool(f.runtime, ctx, "qq_send", {
      requestId: "synthetic",
      text: ctx.token,
    }),
    /CAPABILITY_EXFILTRATION_BLOCKED/,
  );
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 0);
});

test("discovery describes accepted input before defaults and preserves source constraints", () => {
  const names = [
    "media_list",
    "github_read",
    "board_read",
    "qq_voice_read",
    "file_download",
    "image_save",
    "qq_profile_update",
  ];
  const specs = Object.fromEntries(
    toolSpecs(names).map((t) => [t.name, t.inputSchema]),
  );
  for (const name of ["media_list", "board_read"]) {
    assert.equal(registry[name].schema.safeParse({}).success, true);
    assert.deepEqual(specs[name].required ?? [], []);
  }
  assert.deepEqual(specs.github_read.required, ["repository"]);
  for (const [name, fields] of Object.entries({
    qq_voice_read: ["audioId", "eventId"],
    file_download: ["url", "eventId"],
    image_save: ["url", "fileId"],
    qq_profile_update: ["nickname", "signature", "mediaId"],
  }))
    assert.deepEqual(
      specs[name].oneOf.map((option) => option.required),
      fields.map((field) => [field]),
    );
});

test("native and bridge discovery explain historical dream reads without changing input", (t) => {
  const cfg = config(1);
  cfg.agents[0].dream.enabled = true;
  const { runtime } = fixture(t, { cfg });
  const ctx = runtime.makeContext("agent-0", "group:20000");
  const [native] = toolSpecs(["dream_read"]);
  const [bridge] = scopedCatalog(runtime, ctx, { names: ["dream_read"] }).tools;
  assert.deepEqual(native, bridge);
  assert.match(native.description, /historical=true.*旧版本/);
  assert.match(native.description, /currentId.*dream_read.*修订理由/);
  assert.deepEqual(native.inputSchema.required, ["id"]);
  assert.ok(
    registry.dream_read.schema.safeParse({ id: "cognition:fixture:2" }).success,
  );
});

test("model discovery describes immediate gifts, legacy pending gifts and garden receipt replay", (t) => {
  const cfg = config(1);
  cfg.gaia = { avatarRoles: ["agent-0"] };
  cfg.agents[0].home.enabled = true;
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].tools.push("garden_act", "gaia_act");
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.home.garden.initialize(runtime.now());
  const ctx = runtime.makeContext("agent-0", "@subject");
  for (const name of ["garden_act", "gaia_act"]) {
    const [native] = toolSpecs([name]);
    const [bridge] = scopedCatalog(runtime, ctx, { names: [name] }).tools;
    assert.deepEqual(bridge, native);
    if (name === "garden_act") {
      assert.match(
        native.description,
        /craft_gift、buy_gift 和 send_gift 成功即交付/,
      );
      assert.match(native.description, /use-service 共用原请求回执/);
      assert.match(native.description, /GAIA_BACKLOG_PENDING/);
    } else {
      assert.match(native.description, /item\.offer 成功时礼物立即转归收件人/);
      assert.match(
        native.description,
        /待收礼物继续使用 item\.respond.*赠送人可以取消/,
      );
    }
  }
});

test("native and bridge discovery agree on structured world proposals and preserve original Gaia access", (t) => {
  const cfg = config(1);
  cfg.gaia = { avatarRoles: ["agent-0"] };
  cfg.agents[0].tools.push("gaia_observe", "gaia_act", "gaia_action_status");
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].subject.inboxEnabled = true;
  const { runtime } = fixture(t, { cfg });
  const sourceTools = [
    "subject_inbox_submit",
    "subject_inbox_list",
    "gaia_observe",
    "gaia_act",
    "gaia_action_status",
  ];
  for (const scope of ["group:20000", "private:30000"]) {
    const ctx = runtime.makeContext("agent-0", scope);
    const native = toolSpecs(sourceTools);
    assert.deepEqual(
      scopedCatalog(runtime, ctx, { names: sourceTools }).tools,
      native,
    );
    assert.match(native[0].description, /world-action.*parameters/);
    assert.match(native[1].description, /world:<uuid>/);
    assert.throws(
      () => scopedCatalog(runtime, ctx, { names: ["subject_inbox_decide"] }),
      /TOOL_DISABLED/,
    );
  }
  const [submission] = toolSpecs(["subject_inbox_submit"]);
  const branches = submission.inputSchema.properties.proposal.oneOf.find(
    (branch) => branch.oneOf,
  ).oneOf;
  assert.deepEqual(
    branches.map((branch) => branch.properties.tool.const),
    ["gaia_act", "garden_act", "room_scene_patch"],
  );
  const handoff = JSON.stringify(branches[0].properties.parameters);
  assert.match(handoff, /useLimit/);
  assert.doesNotMatch(handoff, /shelfMode/);
  const garden = branches.find(
    (branch) => branch.properties.tool.const === "garden_act",
  );
  const water = garden.properties.parameters.oneOf.find(
    (branch) => branch.properties.kind.const === "water",
  );
  assert.deepEqual(water.properties.args.required, ["plot", "plantId"]);
  assert.equal(water.properties.args.additionalProperties, false);
  const [native] = toolSpecs(["subject_inbox_decide"]);
  const ctx = runtime.makeContext("agent-0", "@subject");
  assert.deepEqual(
    scopedCatalog(runtime, ctx, { names: ["subject_inbox_decide"] }).tools,
    [native],
  );
  assert.match(native.description, /executing.*原提议 id.*accept/);
  assert.match(native.description, /reason/);
});

test("world proposal input uses the original typed action, and legacy decisions retain optional reason", () => {
  const { subject_inbox_submit, subject_inbox_list, subject_inbox_decide } =
    registry;
  const move = {
    requestId: "move-later",
    proposal: {
      kind: "world-action",
      tool: "gaia_act",
      parameters: { action: "move", target: "hall", expectedVersion: 3 },
      note: "想去门廊看看。",
    },
  };
  assert.deepEqual(subject_inbox_submit.schema.parse(move), move);
  const create = {
    ...move.proposal.parameters,
    action: "proposal.create",
    durationMs: 300000,
  };
  const propose = (fields) =>
    subject_inbox_submit.schema.safeParse({
      ...move,
      proposal: { ...move.proposal, parameters: { ...create, ...fields } },
    }).success;
  assert.equal(propose({ useLimit: 3 }), true);
  const shelf = { shelfMode: "daily", reason: "让后来者也有机会" };
  assert.equal(propose(shelf), false);
  const direct = (fields) =>
    registry.gaia_act.schema.safeParse({
      ...create,
      ...fields,
      requestId: "discuss",
    }).success;
  assert.equal(direct(shelf), true);
  assert.equal(direct({ ...shelf, useLimit: 3 }), false);
  assert.equal(direct({ shelfMode: "daily" }), false);
  assert.equal(
    subject_inbox_submit.schema.safeParse({
      ...move,
      proposal: { ...move.proposal, tool: "garden_act" },
    }).success,
    false,
  );
  assert.equal(
    subject_inbox_submit.schema.safeParse({
      ...move,
      proposal: {
        ...move.proposal,
        parameters: { ...move.proposal.parameters, requestId: "nested" },
      },
    }).success,
    false,
  );
  const id = "world:00000000-0000-4000-8000-000000000001";
  assert.deepEqual(subject_inbox_list.schema.parse({ id }), { id, offset: 0 });
  assert.deepEqual(subject_inbox_list.schema.parse({ offset: 12 }), {
    offset: 12,
  });
  assert.equal(
    subject_inbox_list.schema.safeParse({ id: "other:1" }).success,
    false,
  );
  const decision = { id, expectedRevision: 1 };
  for (const action of ["accept", "dismiss"]) {
    assert.deepEqual(
      subject_inbox_decide.schema.parse({ ...decision, action }),
      {
        ...decision,
        action,
      },
    );
    const reason = " 先把这件事收好。 ";
    assert.equal(
      subject_inbox_decide.schema.parse({ ...decision, action, reason }).reason,
      reason.trim(),
    );
    for (const invalid of [" ", "字".repeat(241)])
      assert.equal(
        subject_inbox_decide.schema.safeParse({
          ...decision,
          action,
          reason: invalid,
        }).success,
        false,
      );
  }
});

test("native and scoped room discovery teach the same v1 design and legacy photo behavior", async (t) => {
  const cfg = config(1);
  const names = ["room_scene_read", "room_scene_view", "room_scene_patch"];
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].home = { enabled: true, sceneView: { enabled: true } };
  cfg.agents[0].tools.push(...names);
  const { runtime, root } = fixture(t, { cfg });
  const owner = runtime.makeContext("agent-0", "@subject");
  const native = toolSpecs(names);
  assert.deepEqual(toolSpecs(names, desktopSessionSpecOptions), native);
  assert.deepEqual(scopedCatalog(runtime, owner, { names }).tools, native);
  for (const [index, pattern] of [
    [0, /designGuide:true.*墙面坐标.*纹样参数.*家具 skins.*preset/],
    [
      1,
      /墙面、纹样与家具 skins.*style=paper.*style=astral.*requestedStyle=paper.*公共场景照片仅供本轮看/,
    ],
    [2, /surface.*params.*固定渐变.*skins.*preset.*默认主题/],
  ])
    assert.match(native[index].description, pattern);
  const [read, view, patch] = native.map(({ inputSchema }) => inputSchema);
  assert.deepEqual(read.required ?? [], []);
  assert.match(read.properties.designGuide.description, /墙面挂画.*固定渐变/);
  assert.match(
    view.properties.style.description,
    /astral.*星屿主题.*paper.*临时兼容值.*requestedStyle=paper/,
  );
  assert.deepEqual(view.properties.style.enum, ["astral", "paper"]);
  assert.match(view.properties.page.description, /type=current.*仅支持第 1 页/);
  for (const style of ["astral", "paper"]) {
    const schema = registry.room_scene_view.schema;
    assert.equal(schema.safeParse({ type: "current", style }).success, true);
    assert.equal(
      schema.safeParse({ type: "current", style, page: 2 }).success,
      false,
    );
  }

  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token });
  const port = await server.listen();
  t.after(() => server.close());
  const relay = new Client({ name: "synthetic-dsh-discovery", version: "1" });
  await relay.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../src/mcp.mjs", import.meta.url))],
      env: {
        QQ_UNIFIED_URL: `http://127.0.0.1:${port}`,
        QQ_UNIFIED_RELAY_TOKEN_FILE: writeRelayToken(root, token),
      },
    }),
  );
  t.after(() => relay.close());
  const dshDiscovery = await relay.callTool({
    name: "bridge_tools",
    arguments: { context: owner.token, names },
  });
  assert.deepEqual(JSON.parse(dshDiscovery.content[0].text).tools, native);

  const codex = new CodexDesktopBridge();
  t.after(() => codex.close());
  codex.turn = { context: owner.token, tools: native, active: () => true };
  const client = new Client({ name: "synthetic-room-discovery", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(await codex.ready)),
  );
  t.after(() => client.close());
  const codexDiscovery = await client.callTool({
    name: "bridge_tools",
    arguments: { context: owner.token, names },
  });
  assert.deepEqual(JSON.parse(codexDiscovery.content[0].text).tools, native);

  let antigravityDiscovery;
  const antigravity = new AntigravityBackend(
    {
      id: "fixture",
      label: "Fixture",
      type: "antigravity",
      cliProtocol: "headless",
      model: "fixture-model",
      effort: "",
    },
    cfg.agents[0],
    {
      root,
      spawn(_command, args, options) {
        antigravityDiscovery = fetch(options.env.QQ_AGY_ENDPOINT + "/catalog", {
          headers: { authorization: "Bearer " + options.env.QQ_AGY_TOKEN },
        }).then((response) => response.json());
        return spawn(
          process.execPath,
          [
            fileURLToPath(
              new URL("./antigravity-fixture.mjs", import.meta.url),
            ),
            ...args,
          ],
          {
            ...options,
            env: { ...options.env, AGY_FIXTURE_MODE: "success-exit" },
          },
        );
      },
    },
  );
  t.after(() => antigravity.close());
  await antigravity.run({
    conversation: "private:synthetic",
    signal: owner.controller.signal,
    prompt: "合成发现测试",
    instructions: "合成角色",
    tools: native,
    saveSession() {},
  });
  assert.deepEqual((await antigravityDiscovery).tools, native);
  assert.deepEqual(antigravitySchemaContract(view).properties.style.enum, [
    "astral",
    "paper",
  ]);

  const blueprint = patch.properties.operations.items.oneOf.find(
    ({ properties }) => properties.action.const === "blueprint",
  );
  assert.match(
    blueprint.properties.value.description,
    /surface.*params.*preset.*null/,
  );
  assert.deepEqual(blueprint.required, ["action", "value"]);
  const ordinary = runtime.makeContext("agent-0", "group:20000");
  assert.deepEqual(
    scopedCatalog(runtime, ordinary, { names: names.slice(0, 2) }).tools,
    native.slice(0, 2),
  );
  assert.throws(
    () => scopedCatalog(runtime, ordinary, { names: ["room_scene_patch"] }),
    /TOOL_DISABLED/,
  );
});

test("discovery isolates action details to the current bridge scope", (t) => {
  const cfg = config(1);
  cfg.gaia = { avatarRoles: ["agent-0"] };
  const role = cfg.agents[0];
  role.home.enabled = true;
  role.subject.enabled = true;
  role.tools.push("gaia_act", "gaia_observe");
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  const subject = runtime.makeContext(role.id, "@subject");
  const read = (ctx, action) =>
    scopedCatalog(runtime, ctx, { names: ["gaia_act"], action }).tools[0];
  const full = read(subject);
  const one = read(subject, "template.create");
  assert.deepEqual(
    one.inputSchema.oneOf,
    full.inputSchema.oneOf.filter(
      (x) => x.properties.action.const === "template.create",
    ),
  );
  assert.equal(one.inputSchema.oneOf.length, 1);
  const menu = read(subject, "astral.post");
  assert.ok(!menu.actions.includes("astral.post"));
  assert.ok(menu.actions.includes("web.act"));
  subject.allowedTools = ["gaia_observe"];
  assert.throws(() => read(subject, "web.act"), /TOOL_DISABLED/);
});
