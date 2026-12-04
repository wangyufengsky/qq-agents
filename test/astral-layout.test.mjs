import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { config, context, fixture } from "./helpers.mjs";
import {
  astralWorld,
  savePublicBlueprint,
  astralHomePlace,
} from "../src/gaia/astral-world.mjs";
import {
  astralDesignGuide,
  checkAstralBlueprintSize,
  validateAstralBlueprint,
} from "../public/home-space/astral-blueprint.mjs";
import {
  roomPresets,
  resolveRoomBlueprint,
} from "../public/home-space/room-presets.mjs";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { eventPool } from "../src/home/garden-event-rules.mjs";
import { projectWorldProposalGeometry } from "../src/home/world-proposal-geometry.mjs";

function setup(t) {
  const cfg = config(2);
  cfg.gaia = { avatarRoles: ["agent-0", "agent-1"] };
  for (const a of cfg.agents) {
    a.subject.enabled = true;
    a.home = { enabled: true, sceneView: { enabled: true } };
  }
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  const ctx = context(runtime, "agent-0", "@subject");
  return {
    runtime,
    ctx,
    call: (name, args) => runtime.executeTool(ctx, name, args),
  };
}
test("a resident can discover a design, preview, persist, replay and undo it through their existing layout permission", async (t) => {
  const { runtime, call } = setup(t);
  const initial = await call("room_scene_read", {
    type: "room",
    designGuide: true,
  });
  assert.deepEqual(initial.designGuide.example, astralDesignGuide.example);
  const request = {
    identityGeneration: initial.identityGeneration,
    requestId: randomUUID(),
    expectedLayoutRevision: initial.layoutRevision,
    operations: [{ action: "blueprint", value: initial.designGuide.example }],
  };
  const dry = await call("room_scene_patch", { ...request, dryRun: true });
  assert.equal(dry.committed, false);
  assert.equal(
    astralHomePlace(runtime, "room", "agent-0").blueprint,
    undefined,
  );
  const saved = await call("room_scene_patch", request);
  assert.equal(saved.layoutRevision, 1);
  await call("room_scene_patch", request);
  const places = astralWorld(runtime).places;
  assert.deepEqual(
    places.find((p) => p.ownerAgentId === "agent-0").blueprint,
    initial.designGuide.example,
  );
  assert.equal(
    places.find((p) => p.ownerAgentId === "agent-1").blueprint,
    undefined,
  );
  const photo = astralHomePlace(runtime, "room", "agent-0");
  assert.deepEqual(photo.blueprint, initial.designGuide.example);
  assert.ok(photo.sceneObjects.some((o) => o.id === "bed"));
  const next = await call("room_scene_read", { type: "room" });
  await call("room_scene_undo", {
    identityGeneration: next.identityGeneration,
    expectedLayoutRevision: next.layoutRevision,
    undoRevision: 0,
    requestId: randomUUID(),
  });
  assert.equal(
    astralHomePlace(runtime, "room", "agent-0").blueprint,
    undefined,
  );
});
test("public island designs have one revision and receipt per place, with no private writes", (t) => {
  const { runtime } = setup(t);
  const world = astralWorld(runtime);
  const request = {
    placeId: "garden",
    expectedRevision: 0,
    requestId: randomUUID(),
    blueprint: astralDesignGuide.example,
  };
  assert.equal(savePublicBlueprint(runtime, request).blueprintRevision, 1);
  assert.equal(savePublicBlueprint(runtime, request).blueprintRevision, 1);
  assert.throws(
    () => savePublicBlueprint(runtime, { ...request, blueprint: null }),
    /HOME_REQUEST_CONFLICT/,
  );
  assert.throws(
    () => savePublicBlueprint(runtime, { ...request, requestId: randomUUID() }),
    /HOME_REVISION_CONFLICT/,
  );
  assert.throws(
    () =>
      savePublicBlueprint(runtime, {
        ...request,
        placeId: world.places.find((p) => p.ownerAgentId).id,
      }),
    /HOME_WRITE_DENIED/,
  );
  assert.throws(
    () =>
      savePublicBlueprint(runtime, {
        ...request,
        expectedRevision: 1,
        requestId: randomUUID(),
        blueprint: { version: 2 },
      }),
    /HOME_SCENE_INVALID/,
  );
  const updated = astralWorld(runtime).places.find((p) => p.id === "garden");
  assert.deepEqual(updated.blueprint, request.blueprint);
  assert.equal(updated.blueprintRevision, 1);
});

test("public garden designs accept configured crops and facilities and flag an unknown skin key", (t) => {
  const { runtime } = setup(t);
  const settings = defaultGardenSettings();
  settings.crops["custom-clover"] = {
    ...settings.crops.clover,
    name: "自定义三叶草",
  };
  runtime.home.garden.initialize(runtime.now(), settings);
  const blueprint = {
    ...astralDesignGuide.example,
    skins: { "custom-clover": "bed-soil", bird_bath: "birdbath" },
  };
  const request = {
    placeId: "garden",
    expectedRevision: 0,
    requestId: randomUUID(),
    blueprint,
  };
  assert.equal(savePublicBlueprint(runtime, request).blueprintRevision, 1);
  const garden = astralWorld(runtime).places.find(({ id }) => id === "garden");
  assert.ok(garden.cropIds.includes("custom-clover"));
  assert.deepEqual(garden.blueprint, blueprint);
  const invalid = {
    ...blueprint,
    skins: { ...blueprint.skins, bird_bat: "birdbath" },
  };
  assert.throws(
    () =>
      savePublicBlueprint(runtime, {
        ...request,
        expectedRevision: 1,
        requestId: randomUUID(),
        blueprint: invalid,
      }),
    (error) =>
      error.message === "HOME_SCENE_INVALID" &&
      error.cause.message ===
        "skins.bird_bat · 未知的家具 ID、作物 ID 或设施种类",
  );
  // A historical v1 design can still render with an unused key.
  assert.equal(validateAstralBlueprint(invalid), invalid);
});

test("the garden event rules accept thresholds for a garden with twelve plots", () => {
  const { events } = defaultGardenSettings();
  Object.values(events.entries)[0].conditions = [
    { field: "sheltered", op: "gte", value: 12 },
  ];
  assert.equal(eventPool.safeParse(events).success, true);
});

test("the shared design size limit counts original JSON's UTF-8 bytes", () => {
  assert.doesNotThrow(() =>
    checkAstralBlueprintSize(JSON.stringify("a".repeat(63998))),
  );
  assert.throws(
    () => checkAstralBlueprintSize(JSON.stringify("字".repeat(22000))),
    /64,000 字节/,
  );
});

test("bounded wall and pattern fields preserve complete v1 drawings and reject unsafe paint", () => {
  const blueprint = structuredClone(astralDesignGuide.example);
  const picture = astralDesignGuide.wallExample;
  const wallpaper = {
    id: "stripes",
    name: "条纹墙纸",
    ref: "wallpaper-stripes",
    surface: "wall-right",
    at: [1, 46],
    params: {
      width: 140,
      height: 40,
      count: 12,
      color: "$paper",
      accent: "$amber",
    },
  };
  blueprint.objects.push(picture, wallpaper, {
    ...wallpaper,
    id: "light",
    ref: "window-light",
    params: { color: "$glow-cool" },
  });
  blueprint.definitions[0].parts[0].fill = "$glow-warm";
  assert.equal(validateAstralBlueprint(blueprint), blueprint);
  // Old v1 artists may already use new built-in names or paint keys.
  const legacy = structuredClone(astralDesignGuide.example);
  legacy.definitions[0].id = "hammock";
  legacy.objects[0].ref = "hammock";
  legacy.palette["glow-warm"] = "#123456";
  legacy.definitions[0].parts[0].fill = "$glow-warm";
  assert.equal(validateAstralBlueprint(legacy), legacy);
  legacy.definitions[0].id = "wallpaper-stripes";
  legacy.objects[0].ref = "wallpaper-stripes";
  assert.equal(validateAstralBlueprint(legacy), legacy);
  assert.throws(
    () =>
      validateAstralBlueprint({
        ...legacy,
        objects: [{ ...legacy.objects[0], params: { width: 30 } }],
      }),
    /仅内置纹样/,
  );
  for (const [object, error] of [
    [{ ...picture, surface: "ceiling" }, /surface/],
    [{ ...picture, at: [1.01, 10] }, /t 须在/],
    [{ ...picture, at: [0.5, 46.01] }, /高度/],
    [{ ...wallpaper, params: null }, /需要对象/],
    [{ ...wallpaper, params: { count: 24.1 } }, /整数/],
    [{ ...wallpaper, params: { height: 101 } }, /高度范围/],
    [{ ...wallpaper, params: { width: 3 } }, /宽度范围/],
    [{ ...wallpaper, params: { href: "https://example.invalid" } }, /未定义/],
    [{ ...wallpaper, params: { color: "url(#anything)" } }, /色板/],
    [{ ...wallpaper, params: { accent: "$glow-cool" } }, /色板/],
  ])
    assert.throws(
      () => validateAstralBlueprint({ ...blueprint, objects: [object] }),
      error,
    );
});

test("room presets retain raw overrides and current room identity and revision checks", async (t) => {
  const { runtime, call } = setup(t);
  for (const [preset, { blueprint }] of Object.entries(roomPresets)) {
    const choice = { version: 1, preset };
    assert.equal(validateAstralBlueprint(choice), choice);
    assert.equal(validateAstralBlueprint(blueprint), blueprint);
    assert.ok(Buffer.byteLength(JSON.stringify(blueprint)) <= 8000);
  }
  const before = await call("room_scene_read", { designGuide: true });
  assert.deepEqual(before.designGuide.presets.toSorted(), [
    "star",
    "sun",
    "tide",
  ]);
  const { objects } = roomPresets.tide.blueprint;
  const override = { ...objects[0], name: "房主自己微调的纹样" };
  const raw = {
    version: 1,
    preset: "tide",
    palette: { amber: "#f0c871" },
    objects: [override, astralDesignGuide.wallExample],
    skins: { bed: "hammock", shelf: "open-shelf" },
  };
  assert.equal(validateAstralBlueprint(raw), raw);
  const shown = resolveRoomBlueprint(raw);
  assert.equal(
    shown.objects.find(({ id }) => id === override.id).name,
    override.name,
  );
  assert.equal(shown.objects.length, objects.length + 1);
  assert.equal(shown.skins.bed, "hammock");
  assert.throws(
    () => validateAstralBlueprint({ ...raw, objects: [override, override] }),
    /重复的预设覆盖项/,
  );
  assert.throws(
    () => validateAstralBlueprint({ version: 1, preset: "missing" }),
    /请选择/,
  );
  const payload = {
    identityGeneration: before.identityGeneration,
    expectedLayoutRevision: before.layoutRevision,
    requestId: randomUUID(),
    operations: [{ action: "blueprint", value: raw }],
  };
  await assert.rejects(
    call("room_scene_patch", {
      ...payload,
      requestId: randomUUID(),
      dryRun: true,
      operations: [
        {
          action: "blueprint",
          value: { ...raw, objects: [{ ...override, params: { count: 25 } }] },
        },
      ],
    }),
    { message: "HOME_SCENE_INVALID" },
  );
  const preview = await call("room_scene_patch", { ...payload, dryRun: true });
  assert.equal(preview.committed, false);
  assert.deepEqual(preview.layout.astralBlueprint, raw);
  assert.equal(
    astralHomePlace(runtime, "room", "agent-0").blueprint,
    undefined,
  );
  const stale = context(runtime, "agent-0", "@subject");
  await runtime.executeTool(stale, "room_scene_read", {});
  await call("room_scene_patch", payload);
  assert.deepEqual(astralHomePlace(runtime, "room", "agent-0").blueprint, raw);
  assert.equal(
    astralHomePlace(runtime, "room", "agent-1").blueprint,
    undefined,
  );
  await assert.rejects(
    runtime.executeTool(stale, "room_scene_patch", {
      ...payload,
      requestId: randomUUID(),
    }),
    /HOME_REVISION_CONFLICT/,
  );
  assert.throws(
    () =>
      savePublicBlueprint(runtime, {
        placeId: "garden",
        expectedRevision: 0,
        requestId: randomUUID(),
        blueprint: raw,
      }),
    /HOME_SCENE_INVALID/,
  );
  const saved = await call("room_scene_read", {});
  await call("room_scene_patch", {
    ...payload,
    expectedLayoutRevision: saved.layoutRevision,
    requestId: randomUUID(),
    operations: [{ action: "blueprint", value: null }],
  });
  assert.equal(
    astralHomePlace(runtime, "room", "agent-0").blueprint,
    undefined,
  );
});

test("world geometry proposals sanitize the palette references in pattern parameters", () => {
  const blueprint = structuredClone(astralDesignGuide.example);
  blueprint.palette["private-paint-name"] = "#487983";
  blueprint.objects.push({
    id: "wall-stripes",
    name: "条纹",
    ref: "wallpaper-stripes",
    surface: "wall-left",
    at: [0.4, 21],
    params: { color: "$private-paint-name", accent: "$amber" },
  });
  const output = projectWorldProposalGeometry([
    { action: "blueprint", value: blueprint },
  ]);
  const projected = output[0].value;
  assert.ok(!JSON.stringify(projected).includes("private-paint-name"));
  assert.deepEqual(projected.objects[1].params, {
    color: "$wc-2",
    accent: "$wc-1",
  });
  assert.deepEqual(projectWorldProposalGeometry(output), output);
  for (const value of [
    { version: 1, preset: "tide" },
    { ...blueprint, skins: { bed: "hammock" } },
  ])
    assert.throws(
      () => projectWorldProposalGeometry([{ action: "blueprint", value }]),
      /HOME_SCENE_INVALID/,
    );
});
