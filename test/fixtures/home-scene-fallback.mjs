import assert from "node:assert/strict";
import { mediaLease } from "../../src/tools/media-lease.mjs";

export function assertRoomSceneFallback(result, ownerAgentId) {
  assert.equal(result[mediaLease](), true);
  assert.equal(result.imageAvailable, false);
  assert.equal(result.reason, "HOME_SCENE_RENDER_FAILED");
  assert.equal(result.view.ownerAgentId, ownerAgentId);
  assert.equal(result.view.layoutRevision, 0);
  assert.equal(result.view.layout, undefined);
  assert.equal(result.effectiveScene.objects.length, 13);
  assert.equal(result.effectiveScene.visibleObjectCount, 13);
  assert.match(result.notice, /仅为结构化文字描述.*不能声称已看见图片/);
  for (const field of [
    "content",
    "mediaId",
    "mimeType",
    "bytes",
    "photoId",
    "modelImageAttached",
  ])
    assert.equal(result[field], undefined, field);
}
