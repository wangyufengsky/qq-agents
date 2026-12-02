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
} from "../public/home-space/astral-blueprint.mjs";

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

test("the shared design size limit counts original JSON's UTF-8 bytes", () => {
  assert.doesNotThrow(() =>
    checkAstralBlueprintSize(JSON.stringify("a".repeat(63998))),
  );
  assert.throws(
    () => checkAstralBlueprintSize(JSON.stringify("字".repeat(22000))),
    /64,000 字节/,
  );
});
