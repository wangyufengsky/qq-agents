import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { homeSceneView } from "../src/home/scene-view.mjs";
import { stageWorldMedia } from "../src/gaia/world-media-import.mjs";
import { randomUUID } from "node:crypto";
import { fixture, config, context } from "./helpers.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { mediaLease } from "../src/tools/media-lease.mjs";
import { homeTemplate } from "../src/home/layout.mjs";
import {
  saveHomeSceneMedia,
  assertHomeSceneMedia,
} from "../src/home/scene-media.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
function setup(t) {
  const cfg = config(2);
  for (const a of cfg.agents) {
    a.subject.enabled = true;
    a.home = { enabled: true, publishing: true, sceneView: { enabled: true } };
    a.tools.push("media_list", "sticker_read");
  }
  const f = fixture(t, { cfg });
  f.runtime.media = new MediaAssetStore(path.join(f.root, "media"));
  return { ...f, ctx: context(f.runtime) };
}
function snapshot(f) {
  const h = f.runtime.home;
  return {
    type: "room",
    view: h.read("room", f.ctx.agentId),
    template: homeTemplate("room"),
    identityGeneration: h.generation(f.ctx.agentId),
    residents: h
      .overview(f.ctx.agentId)
      .residents.filter((r) => r.id === f.ctx.agentId),
    roomContent: h.rooms.display(f.ctx.agentId),
  };
}
function save(f, value = snapshot(f), buffer = png) {
  return saveHomeSceneMedia(
    f.runtime,
    f.ctx,
    value,
    buffer,
    new Date().toISOString(),
  );
}
async function publish(f) {
  const ctx = context(f.runtime, f.ctx.agentId, "@subject");
  const v = await f.runtime.executeTool(ctx, "room_read", {});
  await f.runtime.executeTool(ctx, "room_publish", {
    identityGeneration: v.identityGeneration,
    requestId: "publish-tagline",
    slot: "tagline",
    expectedItemRevision: v.items.find((i) => i.slot === "tagline")
      .itemRevision,
    title: "门牌",
    body: "欢迎来坐坐",
    source: "original-text",
  });
  return ctx;
}
async function retract(f, ctx) {
  const v = await f.runtime.executeTool(ctx, "room_read", {});
  return f.runtime.executeTool(ctx, "room_retract", {
    identityGeneration: v.identityGeneration,
    requestId: "retract-tagline",
    slot: "tagline",
    expectedItemRevision: v.items.find((i) => i.slot === "tagline")
      .itemRevision,
  });
}

test("room photos survive media reload and are readable and sendable in another own chat without file permission", async (t) => {
  const f = setup(t),
    image = save(f);
  f.runtime.media = new MediaAssetStore(path.join(f.root, "media"));
  const ctx = context(f.runtime, "agent-0", "private:30000");
  const page = await f.runtime.callTool(ctx, "media_list", {
    query: "我的小窝",
  });
  assert.equal(page.items[0].mediaId, image.mediaId);
  const meta = f.runtime.media.metadata(ctx.agentId, image.mediaId);
  assert.equal(meta.title, "我的小窝");
  assert.equal(meta.conversation, undefined);
  assert.deepEqual(meta.sources, []);
  assert.equal(f.runtime.agent(ctx.agentId).files.enabled, false);
  const result = await f.runtime.callTool(ctx, "sticker_read", {
    mediaId: image.mediaId,
  });
  assert(result.content.some((c) => c.type === "image"));
  assert.equal(result[mediaLease](), true);
  assert.equal(
    (
      await f.runtime.callTool(ctx, "qq_send", {
        requestId: "photo-1",
        mediaId: image.mediaId,
      })
    ).status,
    "sent",
  );
  assert.equal(
    (
      await f.runtime.callTool(ctx, "qq_send", {
        requestId: "photo-1",
        mediaId: image.mediaId,
      })
    ).duplicate,
    true,
  );
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 1);
  const other = context(f.runtime, "agent-1");
  assert.equal(
    (await f.runtime.callTool(other, "media_list", {})).items.length,
    0,
  );
  await assert.rejects(
    f.runtime.callTool(other, "sticker_read", { mediaId: image.mediaId }),
    /MEDIA_NOT_FOUND/,
  );
  assert.throws(
    () => assertHomeSceneMedia(f.runtime, other, meta),
    /HOME_SOURCE_DENIED/,
  );
  assert.throws(
    () => save(f, { ...snapshot(f), type: "hall" }),
    /HOME_SOURCE_DENIED/,
  );
});

test("current home and scene permissions and identity fence stored photos and delayed native reads", async (t) => {
  const f = setup(t),
    image = save(f),
    a = f.runtime.agent(f.ctx.agentId);
  const result = await f.runtime.callTool(f.ctx, "sticker_read", {
    mediaId: image.mediaId,
  });
  for (const permission of [a.home, a.home.sceneView]) {
    permission.enabled = false;
    assert.equal(result[mediaLease](), false);
    assert.equal(
      (await f.runtime.callTool(f.ctx, "media_list", {})).items.length,
      0,
    );
    await assert.rejects(
      f.runtime.callTool(f.ctx, "sticker_read", { mediaId: image.mediaId }),
      /RECALL_SOURCE_NOT_ALLOWED/,
    );
    await assert.rejects(
      f.runtime.callTool(f.ctx, "qq_send", {
        requestId: "disabled",
        mediaId: image.mediaId,
      }),
      /RECALL_SOURCE_NOT_ALLOWED/,
    );
    permission.enabled = true;
  }
  f.runtime.homeSocial.db
    .prepare("UPDATE habitat_residents SET generation=? WHERE agent_id=?")
    .run(randomUUID(), f.ctx.agentId);
  assert.equal(result[mediaLease](), false);
  assert.equal(
    (await f.runtime.callTool(f.ctx, "media_list", {})).items.length,
    0,
  );
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 0);
});

test("ordinary furniture changes keep old photos; only visible rendered taglines require sharing proof", async (t) => {
  const f = setup(t),
    subject = await publish(f),
    image = save(f);
  const before = await f.runtime.executeTool(subject, "room_scene_read", {});
  await f.runtime.executeTool(subject, "room_scene_patch", {
    identityGeneration: before.identityGeneration,
    requestId: "change-palette",
    expectedLayoutRevision: before.layoutRevision,
    operations: [{ action: "palette", palette: "rose" }],
  });
  assert.equal(
    (
      await f.runtime.callTool(f.ctx, "qq_send", {
        requestId: "old-photo",
        mediaId: image.mediaId,
      })
    ).status,
    "sent",
  );
  f.runtime.home.rooms.store.db
    .prepare("DELETE FROM habitat_room_item_proofs")
    .run();
  assert(
    (
      await f.runtime.callTool(f.ctx, "sticker_read", {
        mediaId: image.mediaId,
      })
    ).content.some((c) => c.type === "image"),
  );
  await assert.rejects(
    f.runtime.callTool(f.ctx, "qq_send", {
      requestId: "legacy-no-proof",
      mediaId: image.mediaId,
    }),
    /HOME_SOURCE_DENIED/,
  );
  const hidden = snapshot(f);
  hidden.view.layout.objects.nameplate = { hidden: true };
  const hiddenImage = save(
    f,
    hidden,
    Buffer.concat([png, Buffer.from("hidden")]),
  );
  assert.equal(
    f.runtime.media.metadata(f.ctx.agentId, hiddenImage.mediaId).homeScene
      .tagline,
    null,
  );
  assert.equal(
    (
      await f.runtime.callTool(f.ctx, "qq_send", {
        requestId: "hidden-nameplate",
        mediaId: hiddenImage.mediaId,
      })
    ).status,
    "sent",
  );
  await retract(f, subject);
  assert.equal(
    (
      await f.runtime.callTool(f.ctx, "sticker_read", {
        mediaId: hiddenImage.mediaId,
      })
    )[mediaLease](),
    true,
  );
});

test("tagline withdrawal revokes delayed reads and a queued photo before the gateway starts it", async (t) => {
  const f = setup(t),
    subject = await publish(f),
    image = save(f);
  const read = await f.runtime.callTool(f.ctx, "sticker_read", {
    mediaId: image.mediaId,
  });
  const transport = f.runtime.transports.get("qq-0");
  let release, entered;
  const gate = new Promise((r) => {
    release = r;
  });
  const started = new Promise((r) => {
    entered = r;
  });
  const originalSend = transport.send.bind(transport);
  transport.send = async (...args) => {
    entered();
    await gate;
    return originalSend(...args);
  };
  const first = f.runtime.callTool(context(f.runtime), "qq_send", {
    requestId: "blocking-send",
    text: "稍等片刻",
  });
  await started;
  const queuedCtx = context(f.runtime, "agent-0", "private:30000");
  const second = f.runtime.callTool(queuedCtx, "qq_send", {
    requestId: "queued-photo",
    mediaId: image.mediaId,
  });
  const rejected = assert.rejects(second, /HOME_SOURCE_DENIED/);
  assert.equal(queuedCtx.pendingDeliveries, 1);
  await retract(f, subject);
  assert.equal(read[mediaLease](), false);
  release();
  await first;
  await rejected;
  assert.equal(transport.sent.length, 1);
  assert.equal(f.store.bind(f.ctx.agentId).delivery("queued-photo"), undefined);
});

test("photo saves neither inherit caller taint nor erase existing protections for identical bytes", async (t) => {
  const f = setup(t);
  f.ctx.privateRead.add("operations:synthetic");
  const clean = save(f);
  assert(f.ctx.privateRead.has("operations:synthetic"));
  assert.equal(
    f.runtime.media.metadata(f.ctx.agentId, clean.mediaId).protectedOperations,
    false,
  );
  f.runtime.media.put(f.ctx.agentId, png, "image/png", {
    protectedOperations: true,
    sources: [
      {
        conversation: "@work:fixture",
        eventId: "source-fixture",
        type: "image",
        index: 0,
      },
    ],
  });
  save(f);
  const meta = f.runtime.media.metadata(f.ctx.agentId, clean.mediaId);
  assert.equal(meta.protectedOperations, true);
  assert.equal(meta.sources[0].eventId, "source-fixture");
  const ctx = context(f.runtime);
  assert.equal(
    (await f.runtime.callTool(ctx, "media_list", {})).items.length,
    0,
  );
  await assert.rejects(
    f.runtime.callTool(ctx, "sticker_read", { mediaId: clean.mediaId }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  await assert.rejects(
    f.runtime.callTool(ctx, "qq_send", {
      requestId: "protected-photo",
      mediaId: clean.mediaId,
    }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 0);
});

test("unknown photo deliveries remain fenced and ordinary media keeps a current-turn lease", async (t) => {
  const f = setup(t),
    image = save(f),
    transport = f.runtime.transports.get("qq-0");
  transport.failure = "TIMEOUT";
  await assert.rejects(
    f.runtime.callTool(f.ctx, "qq_send", {
      requestId: "unknown-photo",
      mediaId: image.mediaId,
    }),
    /DELIVERY_UNKNOWN/,
  );
  transport.failure = null;
  await assert.rejects(
    f.runtime.callTool(f.ctx, "qq_send", {
      requestId: "unknown-photo",
      mediaId: image.mediaId,
    }),
    /DELIVERY_ALREADY_ATTEMPTED_UNKNOWN/,
  );
  assert.equal(transport.sent.length, 1);
  const ordinary = f.runtime.media.put(
    f.ctx.agentId,
    Buffer.concat([png, Buffer.from("other")]),
    "image/png",
  );
  const result = await f.runtime.callTool(f.ctx, "sticker_read", {
    mediaId: ordinary.id,
  });
  assert.equal(result[mediaLease](), true);
  f.ctx.controller.abort();
  assert.equal(result[mediaLease](), false);
});

test("a real room screenshot survives a staged move without an old directory or QQ send", async (t) => {
  const f = setup(t);
  const author = await publish(f);
  const picture = await homeSceneView(f.runtime, f.ctx, {
    type: "room",
    viewport: "desktop",
  });
  const image = picture.content ? JSON.parse(picture.content[0].text) : picture;
  assert.equal(image.imageAvailable, true, image.reason);
  const id = image.mediaId;
  assert.match(id, /^[a-f0-9]{64}$/);
  const owner = f.ctx.agentId;
  const nativeRoom = path.join(f.root, "world-media", owner);
  const source = path.join(f.root, "legacy-cut", "media");
  const data = path.join(f.root, "candidate");
  const ordinary = path.join(data, "media");
  const world = path.join(data, "world-media");
  fs.mkdirSync(source, { recursive: true });
  fs.cpSync(nativeRoom, path.join(source, owner), { recursive: true });
  fs.cpSync(source, ordinary, { recursive: true });
  const report = stageWorldMedia({
    sourceMedia: source,
    targetMedia: ordinary,
    worldMedia: world,
  });
  assert.deepEqual(report, { resources: 1, mixed: 0 });
  assert.deepEqual(
    stageWorldMedia({
      sourceMedia: source,
      targetMedia: ordinary,
      worldMedia: world,
    }),
    report,
  );
  assert.equal(fs.existsSync(path.join(ordinary, owner, id + ".json")), false);
  f.runtime.media = new MediaAssetStore(ordinary);
  fs.renameSync(source, source + "-blocked");
  fs.renameSync(ordinary, ordinary + "-blocked");
  const ctx = context(f.runtime, owner, "private:30000");
  const read = await f.runtime.callTool(ctx, "sticker_read", { mediaId: id });
  assert.equal(read[mediaLease](), true);
  const segment = f.runtime.media.segment(owner, id);
  const operation = {
    requestId: "fixture-authorization-only",
    intent: [segment],
    metadata: { mediaId: id },
  };
  assert.doesNotThrow(() =>
    f.runtime.delivery.checkDelivery(ctx, operation, { beforeQueue: true }),
  );
  await retract(f, author);
  assert.equal(read[mediaLease](), false);
  await assert.rejects(
    f.runtime.callTool(ctx, "sticker_read", { mediaId: id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.throws(
    () =>
      f.runtime.delivery.checkDelivery(ctx, operation, { beforeQueue: true }),
    /HOME_SOURCE_DENIED/,
  );
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 0);
});

test("world media joins both preserved sources while invalid pairs block import", (t) => {
  const f = setup(t);
  const image = save(f);
  const owner = f.ctx.agentId;
  const id = image.mediaId;
  const native = path.join(f.root, "world-media");
  const source = path.join(f.root, "legacy-media");
  const data = path.join(f.root, "candidate");
  const ordinary = path.join(data, "media");
  const world = path.join(data, "world-media");
  // Different source labels can exist in snapshots with old and world roots.
  const oldStore = new MediaAssetStore(source, {
    worldRoot: path.join(f.root, "separate-world"),
  });
  oldStore.put(owner, png, "image/png", {
    sourceEventId: "fixture-source",
    sourceType: "image",
    sourceIndex: 0,
    conversation: "@work:fixture",
    protectedOperations: true,
    protectedRepositories: ["sample/fixture"],
  });
  fs.mkdirSync(data);
  fs.cpSync(source, ordinary, { recursive: true });
  assert.deepEqual(
    stageWorldMedia({
      sourceMedia: source,
      sourceWorldMedia: native,
      targetMedia: ordinary,
      worldMedia: world,
    }),
    { resources: 1, mixed: 1 },
  );
  const before = new MediaAssetStore(ordinary).metadata(owner, id);
  assert.equal(before.homeScene.ownerAgentId, owner);
  assert.equal(before.protectedOperations, true);
  assert.deepEqual(before.protectedRepositories, ["sample/fixture"]);
  assert.equal(before.sources[0].eventId, "fixture-source");
  fs.unlinkSync(path.join(native, owner, id + ".bin"));
  assert.throws(
    () =>
      stageWorldMedia({
        sourceMedia: source,
        sourceWorldMedia: native,
        targetMedia: ordinary,
        worldMedia: world,
      }),
    /GAIA_WORLD_MEDIA_INVALID/,
  );
});

test("astral common rooms preserve their source with no private resident text", async (t) => {
  for (const type of ["hall", "living"]) {
    const f = setup(t);
    await publish(f);
    const result = await homeSceneView(
      f.runtime,
      f.ctx,
      { type },
      async (snapshot) => {
        assert.equal(snapshot.style, "astral");
        assert.equal(snapshot.place.kind, type);
        assert.doesNotMatch(JSON.stringify(snapshot), /欢迎来坐坐/);
        assert.equal(snapshot.roomContent, null);
        return png;
      },
    );
    const image = result.content ? JSON.parse(result.content[0].text) : result;
    const owner = f.ctx.agentId;
    const meta = f.runtime.media.metadata(owner, image.mediaId);
    assert.equal(meta.homeScene.placeType, type);
    assert.equal(
      meta.homeScene.identityGeneration,
      f.runtime.home.generation(owner),
    );
    assert.equal(meta.homeScene.tagline, null);
    const read = await f.runtime.callTool(f.ctx, "sticker_read", {
      mediaId: image.mediaId,
    });
    assert.equal(read[mediaLease](), true);
    assert.equal(
      (
        await f.runtime.callTool(f.ctx, "qq_send", {
          requestId: "common-photo",
          mediaId: image.mediaId,
        })
      ).status,
      "sent",
    );
    f.runtime.agent(owner).home.sceneView.enabled = false;
    assert.equal(read[mediaLease](), false);
    await assert.rejects(
      f.runtime.callTool(f.ctx, "sticker_read", { mediaId: image.mediaId }),
      /RECALL_SOURCE_NOT_ALLOWED/,
    );
    // Reading and revoking an image does not change unrelated send authority.
    assert.equal(
      (
        await f.runtime.callTool(f.ctx, "qq_send", {
          requestId: "ordinary-after-photo",
          text: "收到",
        })
      ).status,
      "sent",
    );
  }
});

test("a common-room capture with the same bytes cannot erase a photo's protected words", async (t) => {
  const f = setup(t);
  const subject = await publish(f);
  const previous = save(f);
  const next = await homeSceneView(
    f.runtime,
    f.ctx,
    { type: "hall" },
    async () => png,
  );
  const photo = next.content ? JSON.parse(next.content[0].text) : next;
  assert.equal(photo.mediaId, previous.mediaId);
  const meta = f.runtime.media.metadata(f.ctx.agentId, photo.mediaId);
  assert.ok(meta.homeScene.tagline);
  await retract(f, subject);
  await assert.rejects(
    f.runtime.callTool(f.ctx, "sticker_read", { mediaId: photo.mediaId }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
});
