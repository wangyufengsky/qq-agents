import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { config, fixture, context, disclosureApproval } from "./helpers.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { FileStore } from "../src/tools/files.mjs";
import { TOOL_NAMES } from "../src/tools/names.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
function setup(t) {
  const cfg = config(1);
  cfg.agents[0].ownerIds = ["30000"];
  cfg.agents[0].tools = TOOL_NAMES;
  cfg.agents[0].files.enabled = true;
  const f = fixture(t, { cfg });
  f.runtime.media = new MediaAssetStore(path.join(f.root, "media"));
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  return { ...f, ctx: context(f.runtime, "agent-0", "private:30000") };
}

test("peer-qzone marks stay non-blocking on sticker collection", async (t) => {
  const f = setup(t);
  const image = f.runtime.media.put("agent-0", png, "image/png", {
    sticker: true,
    title: "ordinary",
  });
  f.ctx.privateRead.add("peer-qzone:30000");
  await f.runtime.callTool(f.ctx, "sticker_collect", {
    mediaId: image.id,
    title: "ORDINARY_TITLE",
    tags: ["ORDINARY_TAG"],
  });
  assert.equal(
    f.runtime.media.metadata("agent-0", image.id).title,
    "ORDINARY_TITLE",
  );
});

test("saving a protected-repository file as an image is rejected in ordinary chats while peer-qzone files remain usable", async (t) => {
  const f = setup(t);
  const protectedFile = f.runtime.files.put(
    "agent-0",
    png,
    "private.png",
    f.runtime.agent("agent-0").files,
    {},
    false,
    ["fixture/repo"],
  );
  await assert.rejects(
    f.runtime.callTool(f.ctx, "image_save", {
      fileId: protectedFile.fileId,
      title: "PRIVATE_REPO_IMAGE_TITLE",
    }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  const peerFile = f.runtime.files.put(
    "agent-0",
    png,
    "peer.png",
    f.runtime.agent("agent-0").files,
    {},
    false,
    [],
    ["30000"],
  );
  // Use distinct bytes so content-addressed fileId does not collide with protectedFile.
  const otherPng = Buffer.concat([png, Buffer.from("0")]);
  const ordinaryPeerFile = f.runtime.files.put(
    "agent-0",
    otherPng,
    "peer-only.png",
    f.runtime.agent("agent-0").files,
    {},
    false,
    [],
    ["30000"],
  );
  assert.ok(peerFile.fileId);
  const image = await f.runtime.callTool(f.ctx, "image_save", {
    fileId: ordinaryPeerFile.fileId,
    title: "PEER_QZONE_IMAGE_TITLE",
  });
  assert.deepEqual(
    f.runtime.media.metadata("agent-0", image.mediaId)
      .protectedPeerQzoneTargets,
    ["30000"],
  );
  const listed = await f.runtime.callTool(context(f.runtime), "media_list", {});
  assert.match(JSON.stringify(listed), /PEER_QZONE_IMAGE_TITLE/);
});

test("official sticker collect and remark allow peer-qzone marks while enforcing operations disclosure grants", async (t) => {
  const f = setup(t),
    calls = [];
  f.runtime.transports.get("qq-0").call = async (action) => {
    calls.push(action);
    return {};
  };
  f.store.bind("agent-0").setState("@official-stickers", {
    entries: [{ id: "face1", url: "https://example.invalid/face.png" }],
  });
  const image = f.runtime.media.put("agent-0", png, "image/png");
  f.ctx.privateRead.add("peer-qzone:30000");
  f.runtime.assertDisclosure(f.ctx);
  f.runtime.assertDisclosure(f.ctx, { external: true });
  f.ctx.privateRead.add("operations:fixture");
  await assert.rejects(
    f.runtime.callTool(f.ctx, "qq_official_sticker_collect", {
      requestId: "collect-ops",
      mediaId: image.id,
    }),
    /PRIVATE_RECOLLECTION_REQUIRES_DISCLOSURE_GRANT/,
  );
  assert.ok(disclosureApproval(f.ctx));
  assert.deepEqual(calls, []);
});

test("official sticker reads enforce retained private-repository protection while allowing peer-qzone metadata", async (t) => {
  const f = setup(t);
  f.runtime.media.put("agent-0", png, "image/png", {
    protectedRepositories: ["fixture/repo"],
  });
  f.runtime.fetchOfficialStickerImage = async () => png;
  f.store.bind("agent-0").setState("@official-stickers", {
    entries: [{ id: "face1", url: "https://example.invalid/face.png" }],
  });
  await assert.rejects(
    f.runtime.callTool(context(f.runtime), "qq_official_sticker_read", {
      id: "face1",
    }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  await assert.rejects(
    f.runtime.callTool(f.ctx, "qq_official_sticker_read", {
      id: "face1",
    }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  const f2 = setup(t);
  f2.runtime.media.put("agent-0", png, "image/png", {
    protectedPeerQzoneTargets: ["30000"],
  });
  f2.runtime.fetchOfficialStickerImage = async () => png;
  f2.store.bind("agent-0").setState("@official-stickers", {
    entries: [{ id: "face1", url: "https://example.invalid/face.png" }],
  });
  const result = await f2.runtime.callTool(
    context(f2.runtime),
    "qq_official_sticker_read",
    { id: "face1" },
  );
  assert(result.content.length);
  assert(!f2.ctx.privateRead.has("peer-qzone:30000"));
});
