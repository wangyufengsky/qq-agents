import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fixture, config, context, disclosureApproval } from "./helpers.mjs";
import { FileStore } from "../src/tools/files.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

test("legacy peer-space marker does not block screenshots while protected operations still require exact approval and propagate protection", async (t) => {
  const cfg = config(1),
    a = cfg.agents[0];
  Object.assign(a.files, {
    enabled: true,
    create: true,
    download: true,
    send: true,
  });
  a.network.autonomous = true;
  a.tools.push(
    "web_screenshot",
    "file_list",
    "file_read",
    "qq_send_file",
    "image_save",
    "media_list",
    "sticker_read",
  );
  const f = fixture(t, { cfg }),
    ctx = context(f.runtime, "agent-0", "private:30000");
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  f.runtime.media = new MediaAssetStore(path.join(f.root, "media"));
  let captures = 0;
  f.runtime.capturePublicPage = async (url) => {
    captures++;
    return { buffer: png, url, scope: "public-page-viewport" };
  };
  ctx.privateRead.add("peer-qzone:30000");
  ctx.persistTaint();
  const peerAllowed = await f.runtime.callTool(ctx, "web_screenshot", {
    url: "https://example.org/peer-ok",
  });
  assert.ok(peerAllowed.mediaId);
  assert.equal(captures, 1);

  ctx.privateRead.add("operations:fixture");
  ctx.persistTaint();
  const args = { url: "https://example.org/page" };
  await assert.rejects(
    f.runtime.callTool(ctx, "web_screenshot", args),
    /PRIVATE_RECOLLECTION_REQUIRES_DISCLOSURE_GRANT/,
  );
  assert.equal(captures, 1);
  f.runtime.grant(disclosureApproval(ctx));
  await assert.rejects(
    f.runtime.callTool(ctx, "web_screenshot", args),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  f.runtime.grant(disclosureApproval(ctx));
  await assert.rejects(
    f.runtime.callTool(ctx, "web_screenshot", args),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(captures, 2);
  // The saved file carries protectedOperations=true and cannot be read or sent in another chat.
  assert.equal(
    f.runtime.files.metadata("agent-0", peerAllowed.fileId).protectedOperations,
    true,
  );
  const other = context(f.runtime, "agent-0", "group:20000");
  assert.equal(
    (await f.runtime.callTool(other, "file_list", {})).items.length,
    0,
  );
  assert.equal(
    (await f.runtime.callTool(other, "media_list", {})).items.length,
    1,
  );
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 0);
});
