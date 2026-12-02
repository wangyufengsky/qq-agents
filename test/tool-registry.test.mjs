import test from "node:test";
import assert from "node:assert/strict";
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
import { scopedCatalog } from "../src/tools/catalog.mjs";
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
  cfg.gaia = { enabled: true, avatarRoles: ["agent-0"] };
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
