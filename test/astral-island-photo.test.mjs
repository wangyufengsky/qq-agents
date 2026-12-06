import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { savePublicBlueprint } from "../src/gaia/astral-world.mjs";
import { homeSceneView } from "../src/home/scene-view.mjs";
import { assertHomeSceneMedia } from "../src/home/scene-media.mjs";
import { homeDefinitions } from "../src/tools/home.mjs";
import { mediaLease } from "../src/tools/media-lease.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { context, config, fixture } from "./helpers.mjs";
import { astralDesignGuide } from "../public/home-space/astral-blueprint.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

function setup(t) {
  const cfg = config(2);
  cfg.gaia = { avatarRoles: ["agent-0", "agent-1"] };
  for (const a of cfg.agents) {
    a.home.enabled = true;
    a.home.publishing = true;
    a.home.sceneView.enabled = true;
    a.subject.enabled = true;
    a.tools.push(
      ...GAIA_TOOLS,
      "room_scene_view",
      "media_list",
      "sticker_read",
    );
  }
  const f = fixture(t, { cfg });
  f.runtime.media = new MediaAssetStore(path.join(f.root, "media"));
  f.runtime.initializeRuntime();
  const world = f.runtime.gaia.worldFor("agent-0");
  f.runtime.gaia.worldFor("agent-1");
  const ctx = context(f.runtime, "agent-0");
  return { ...f, world, ctx };
}

async function act({ runtime, ctx }, action, target) {
  const view = await runtime.callTool(ctx, "gaia_observe", {});
  const command = view.availableActions.find(
    (entry) => entry.action === action && (!target || entry.target === target),
  );
  assert.ok(command, action + " " + (target ?? ""));
  const result = await runtime.callTool(ctx, "gaia_act", {
    ...command,
    requestId: randomUUID(),
  });
  assert.equal(result.status, "succeeded");
  return result;
}

function newIsland(runtime, name) {
  return saveAstralTopology(runtime, {
    action: "create-island",
    from: "garden",
    name,
    requestId: randomUUID(),
  }).placeId;
}

const args = { type: "current", style: "astral" };
const image = (result) => JSON.parse(result.content[0].text);

test("current island photos are local at capture and remain shareable as historical photos", async (t) => {
  const f = setup(t);
  const placeId = newIsland(f.runtime, "星砂岛");
  newIsland(f.runtime, "不在本地的岛");
  savePublicBlueprint(f.runtime, {
    placeId,
    expectedRevision: 0,
    requestId: randomUUID(),
    blueprint: astralDesignGuide.example,
  });
  await assert.rejects(
    homeSceneView(f.runtime, f.ctx, args),
    /HOME_SOURCE_DENIED/,
  );
  await act(f, "move", placeId);

  const capture = await homeSceneView(
    f.runtime,
    f.ctx,
    args,
    async (snapshot) => {
      assert.deepEqual(
        snapshot.place.residents.map(({ id }) => id),
        ["agent-0"],
      );
      assert.deepEqual(snapshot.place.blueprint, astralDesignGuide.example);
      assert.equal(snapshot.place.facilities.length, 0);
      assert.doesNotMatch(JSON.stringify(snapshot), /不在本地的岛|roomContent/);
      return png;
    },
  );
  const authorized = image(capture);
  assert.equal(authorized.place.id, placeId);
  assert.equal(
    authorized.placePath,
    "/home-space/#place/" + encodeURIComponent(placeId),
  );
  assert.equal(capture[mediaLease](), true);
  const meta = f.runtime.media.metadata(f.ctx.agentId, authorized.mediaId);
  assert.equal(meta.homeScene.placeType, "current");
  assert.equal(meta.homeScene.islandSource.placeId, placeId);
  assert.equal(meta.homeScene.layoutRevision, 1);
  assert.equal(meta.homeScene.tagline, null);
  assert.throws(
    () =>
      assertHomeSceneMedia(
        f.runtime,
        { ...f.ctx, runtimeKind: "subject-social" },
        meta,
      ),
    /HOME_SOURCE_DENIED/,
  );

  await act(f, "move", "garden");
  assert.equal(capture[mediaLease](), false);
  const read = await f.runtime.callTool(f.ctx, "sticker_read", {
    mediaId: authorized.mediaId,
  });
  assert.equal(read[mediaLease](), true);
  assert.equal(
    (
      await f.runtime.callTool(f.ctx, "qq_send", {
        requestId: "island-photo",
        mediaId: authorized.mediaId,
      })
    ).status,
    "sent",
  );
  f.world.db
    .prepare("UPDATE places SET access='private' WHERE id=?")
    .run(placeId);
  assert.equal(read[mediaLease](), false);
  await assert.rejects(
    f.runtime.callTool(f.ctx, "sticker_read", { mediaId: authorized.mediaId }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(
    (
      await f.runtime.callTool(f.ctx, "qq_send", {
        requestId: "ordinary-after-island",
        text: "收到",
      })
    ).status,
    "sent",
  );
});

test("current island selection normalizes the legacy style while keeping local authorization", async (t) => {
  const f = setup(t);
  const schema = homeDefinitions.room_scene_view[1];
  assert.equal(schema.safeParse({ ...args, placeId: "garden" }).success, false);
  assert.equal(schema.safeParse({ ...args, style: "paper" }).success, true);
  assert.equal(
    schema.safeParse({ ...args, style: "paper", page: 2 }).success,
    false,
  );
  assert.equal(schema.safeParse({ ...args, page: 2 }).success, false);
  const placeId = newIsland(f.runtime, "星砂岛");
  await act(f, "move", placeId);
  const originalKind = f.ctx.runtimeKind;
  f.ctx.runtimeKind = "subject-social";
  await assert.rejects(
    homeSceneView(f.runtime, f.ctx, args),
    /HOME_SOURCE_DENIED/,
  );
  f.ctx.runtimeKind = originalKind;
  const result = await homeSceneView(
    f.runtime,
    f.ctx,
    { ...args, style: "paper" },
    async (scene) => {
      assert.equal(scene.style, "astral");
      assert.equal(scene.place.id, placeId);
      return png;
    },
  );
  const photo = result.content ? JSON.parse(result.content[0].text) : result;
  assert.equal(photo.imageAvailable, true);
  assert.equal(photo.style, "astral");
  assert.equal(photo.requestedStyle, "paper");
  assert.match(photo.notice, /style=paper.*星屿/);
  assert.equal(photo.mediaId, undefined);
});

test("leaving and returning to the same island while the renderer runs invalidates the capture", async (t) => {
  const f = setup(t);
  const placeId = newIsland(f.runtime, "星砂岛");
  await act(f, "move", placeId);
  await assert.rejects(
    homeSceneView(f.runtime, f.ctx, args, async () => {
      await act(f, "move", "garden");
      await act(f, "move", placeId);
      return png;
    }),
    /HOME_REVISION_CONFLICT/,
  );
});

test("a world-pack-built public venue has the same local capture path", async (t) => {
  const f = setup(t);
  const pack = JSON.parse(
    await readFile(new URL("../src/gaia/packs/rose.json", import.meta.url)),
  );
  installWorldPack(f.world, pack);
  const proposed = await act(f, "construct.propose");
  const peer = { ...f, ctx: context(f.runtime, "agent-1") };
  await act(f, "construct.vote", proposed.target);
  await act(peer, "construct.vote", proposed.target);
  const view = await f.runtime.callTool(f.ctx, "gaia_observe", {});
  const venue = view.exits.find(({ id }) => id.startsWith("pack-space:"));
  assert.ok(venue);
  await act(f, "move", venue.id);
  const result = image(
    await homeSceneView(f.runtime, f.ctx, args, async () => png),
  );
  assert.equal(result.place.id, venue.id);
  assert.equal(result.place.name, venue.label);
});

test("putting identical PNG bytes retains every island restriction even with a common room photo", async (t) => {
  const f = setup(t);
  let now = f.runtime.now();
  f.runtime.clock = () => new Date(now);
  const first = newIsland(f.runtime, "第一岛");
  const second = newIsland(f.runtime, "第二岛");
  await act(f, "move", first);
  const atFirst = image(
    await homeSceneView(f.runtime, f.ctx, args, async () => png),
  );
  await act(f, "move", "garden");
  await act(f, "move", second);
  now += 6000;
  const atSecond = image(
    await homeSceneView(f.runtime, f.ctx, args, async () => png),
  );
  now += 6000;
  const hall = image(
    await homeSceneView(f.runtime, f.ctx, { type: "hall" }, async () => png),
  );
  assert.equal(atFirst.mediaId, atSecond.mediaId);
  assert.equal(atFirst.mediaId, hall.mediaId);
  const meta = f.runtime.media.metadata(f.ctx.agentId, hall.mediaId);
  assert.equal(meta.homeScene.placeType, "hall");
  const subject = context(f.runtime, f.ctx.agentId, "@subject");
  const initial = await f.runtime.executeTool(subject, "room_read", {});
  const generation = initial.identityGeneration;
  await f.runtime.executeTool(subject, "room_publish", {
    identityGeneration: generation,
    requestId: "island-metadata-door-sign",
    slot: "tagline",
    expectedItemRevision: 0,
    title: "门牌",
    body: "星屿合成门牌",
    source: "original-text",
  });
  now += 6000;
  const own = image(
    await homeSceneView(f.runtime, f.ctx, { type: "room" }, async () => png),
  );
  assert.equal(own.mediaId, hall.mediaId);
  const merged = f.runtime.media.metadata(f.ctx.agentId, own.mediaId);
  assert.ok(merged.homeScene.tagline);
  assert.deepEqual(
    merged.homeScene.islandSources,
    meta.homeScene.islandSources,
  );

  assert.deepEqual(
    meta.homeScene.islandSources.map(({ placeId }) => placeId),
    [first, second],
  );
  const read = await f.runtime.callTool(f.ctx, "sticker_read", {
    mediaId: hall.mediaId,
  });
  assert.equal(read[mediaLease](), true);
  f.world.db
    .prepare("UPDATE places SET access='private' WHERE id=?")
    .run(first);
  assert.equal(read[mediaLease](), false);
  assert.throws(
    () => assertHomeSceneMedia(f.runtime, f.ctx, merged, { sharing: true }),
    /HOME_SOURCE_DENIED/,
  );
  f.world.db.prepare("UPDATE places SET access='public' WHERE id=?").run(first);
  assert.equal(read[mediaLease](), true);
  await f.runtime.executeTool(subject, "room_read", {});
  await f.runtime.executeTool(subject, "room_retract", {
    identityGeneration: generation,
    requestId: "island-metadata-withdraw-sign",
    slot: "tagline",
    expectedItemRevision: 1,
  });
  assert.equal(read[mediaLease](), false);
});
