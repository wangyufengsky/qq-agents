import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import path from "node:path";
import { astralWorld, savePublicBlueprint } from "../src/gaia/astral-world.mjs";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { assertHomeSceneMedia } from "../src/home/scene-media.mjs";
import { homeSceneView } from "../src/home/scene-view.mjs";
import { homeDefinitions } from "../src/tools/home.mjs";
import { mediaLease } from "../src/tools/media-lease.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { astralDesignGuide } from "../public/home-space/astral-blueprint.mjs";
import { config, context, fixture } from "./helpers.mjs";

const move = (world, role, target) =>
  world.act(role, {
    action: "move",
    target,
    expectedVersion: world.observe(role).avatar.version,
    requestId: randomUUID(),
  });

test("community upgrade retains the legacy hall and opens real new routes without moving residents", (t) => {
  const world = new WorldKernel(":memory:", { create: true, clock: () => 100 });
  t.after(() => world.close());
  world.initialize();
  world.bindAvatar("owner");
  const ownerRoom = world
    .observe("owner")
    .exits.find(({ id }) => id.startsWith("room:")).id;
  world.bindAvatar("guest");
  assert.equal(
    world.status().places.some(({ id }) => id === "study"),
    false,
  );
  world.db.exec(`
    INSERT INTO places(id,access) VALUES
      ('hall','public'),('living','public'),('pack-space:old','public'),
      ('outbound-only','public'),('inbound-only','public');
    INSERT INTO connections(from_id,to_id) VALUES
      ('hall','garden'),('garden','hall'),('hall','living'),('living','hall'),
      ('hall','pack-space:old'),('pack-space:old','hall'),
      ('hall','outbound-only'),('inbound-only','hall');
  `);
  assert.equal(move(world, "owner", "hall").status, "succeeded");
  const oldEvent = world.events().find(({ type }) => type === "avatar.moved");
  world.setupCommunity();
  world.setupCommunity();
  assert.equal(world.observe("owner").place.id, "hall");
  const exists = world.db.prepare(
    "SELECT 1 FROM connections WHERE from_id=? AND to_id=?",
  );
  assert.ok(exists.get("hall", "outbound-only"));
  assert.ok(exists.get("inbound-only", "hall"));
  assert.ok(exists.get("living", "outbound-only"));
  assert.ok(exists.get("inbound-only", "living"));
  assert.equal(exists.get("outbound-only", "living"), undefined);
  assert.equal(exists.get("living", "inbound-only"), undefined);
  assert.deepEqual(
    world.events().find(({ seq }) => seq === oldEvent.seq),
    oldEvent,
  );
  assert.equal(
    world.events().filter(({ type }) => type === "habitat.study-opened").length,
    1,
  );
  assert.equal(move(world, "owner", "living").status, "succeeded");
  assert.equal(move(world, "owner", "pack-space:old").status, "succeeded");
  assert.equal(move(world, "owner", "living").status, "succeeded");
  assert.equal(move(world, "owner", "study").status, "succeeded");
  assert.equal(move(world, "owner", "living").status, "succeeded");
  assert.equal(move(world, "owner", ownerRoom).status, "succeeded");
  assert.equal(move(world, "owner", "living").status, "succeeded");
  assert.equal(move(world, "guest", "living").status, "succeeded");
  assert.equal(
    move(world, "guest", ownerRoom).reason,
    "GAIA_TARGET_UNAVAILABLE",
  );
  world.bindAvatar("newcomer");
  assert.equal(move(world, "newcomer", "living").status, "succeeded");
  const newRoom = world
    .observe("newcomer")
    .exits.find(({ id }) => id.startsWith("room:")).id;
  assert.equal(move(world, "newcomer", newRoom).status, "succeeded");
});

test("public study projection, habitat furniture and protected photos follow the same live location and blueprint", async (t) => {
  const cfg = config(2);
  cfg.gaia = { avatarRoles: ["agent-0", "agent-1"] };
  for (const a of cfg.agents) {
    a.home.enabled = true;
    a.home.sceneView.enabled = true;
    a.subject.enabled = true;
  }
  const { runtime, root } = fixture(t, { cfg });
  runtime.media = new MediaAssetStore(path.join(root, "media"));
  runtime.syncGaia();
  const first = runtime.gaia.worldFor("agent-0");
  runtime.gaia.worldFor("agent-1");
  assert.equal(move(first, "agent-0", "living").status, "succeeded");
  assert.equal(move(first, "agent-0", "study").status, "succeeded");
  assert.equal(move(first, "agent-1", "hall").status, "succeeded");
  const observed = runtime.gaia.observeFor("agent-0");
  assert.equal(observed.place.label, "公共书房");
  assert.ok(
    observed.entities.some(
      ({ instanceId, state }) =>
        instanceId === "shelf" || state?.instanceId === "shelf",
    ),
  );
  const expansion = saveAstralTopology(runtime, {
    action: "create-island",
    from: "hall",
    name: "合成扩建岛",
    requestId: randomUUID(),
  }).placeId;
  savePublicBlueprint(runtime, {
    placeId: "study",
    expectedRevision: 0,
    requestId: randomUUID(),
    blueprint: astralDesignGuide.example,
  });
  const map = astralWorld(runtime);
  assert.equal(map.entryPlaceId, "living");
  const hall = map.places.find(({ id }) => id === "hall");
  const study = map.places.find(({ id }) => id === "study");
  assert.equal(hall.parentPlaceId, "living");
  assert.deepEqual(
    hall.residents.map(({ id }) => id),
    ["agent-1"],
  );
  assert.deepEqual(
    study.residents.map(({ id }) => id),
    ["agent-0"],
  );
  assert.equal(study.kind, "study");
  assert.deepEqual(study.blueprint, astralDesignGuide.example);
  assert.ok(
    map.edges.some(({ from, to }) => from === "living" && to === expansion),
  );
  assert.ok(
    map.edges.some(({ from, to }) => from === expansion && to === "living"),
  );

  const ctx = context(runtime, "agent-0");
  const args = homeDefinitions.room_scene_view[1].parse({ type: "study" });
  const rendered = await homeSceneView(runtime, ctx, args, async (scene) => {
    assert.equal(scene.place.kind, "study");
    assert.deepEqual(scene.place.residents, study.residents);
    assert.deepEqual(scene.place.blueprint, study.blueprint);
    assert.deepEqual(scene.place.sceneObjects, study.sceneObjects);
    return Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
      "base64",
    );
  });
  const photo = rendered.content
    ? JSON.parse(rendered.content[0].text)
    : rendered;
  assert.equal(photo.placePath, "/home-space/#place/study");
  assert.equal(photo.imageAvailable, true);
  assert.equal(photo.style, "astral");
  assert.equal(photo.requestedStyle, undefined);
  const source = runtime.media.metadata(ctx.agentId, photo.mediaId);
  assert.equal(source.homeScene.placeType, "study");
  assert.equal(source.homeScene.layoutRevision, 1);
  assert.equal(source.homeScene.islandSource.placeId, "study");
  assert.equal(rendered[mediaLease](), true);
  assert.doesNotThrow(() =>
    assertHomeSceneMedia(runtime, ctx, source, { sharing: true }),
  );
  first.db.prepare("UPDATE places SET access='private' WHERE id='study'").run();
  assert.equal(rendered[mediaLease](), false);
  assert.throws(() => runtime.home.read("study"), /HOME_SOURCE_DENIED/);
  await assert.rejects(
    homeSceneView(runtime, ctx, { ...args, style: "paper" }),
    /HOME_SOURCE_DENIED/,
  );
  assert.throws(
    () => assertHomeSceneMedia(runtime, ctx, source, { sharing: true }),
    /HOME_SOURCE_DENIED/,
  );
});
