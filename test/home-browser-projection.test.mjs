import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "../src/server.mjs";
import { config, context, fixture } from "./helpers.mjs";

test("world and paper validate conditional requests for the exact authorized reader", async (t) => {
  const cfg = config(2);
  cfg.gaia = { avatarRoles: ["agent-0", "agent-1"] };
  cfg.agents[0].subject.enabled = true;
  cfg.agents[0].home = { enabled: true, publishing: true, maxWritesPerDay: 20 };
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  const token = "test-admin-token-placeholder";
  const app = createServer({ runtime, token, allowLive: true });
  const base = `http://127.0.0.1:${await app.listen()}`;
  t.after(() => app.close());
  const read = (path, tag, headers = {}) =>
    fetch(base + path, {
      headers: {
        "x-admin-token": token,
        ...(tag && { "if-none-match": tag }),
        ...headers,
      },
    });
  const actor = context(runtime, "agent-0", "@subject");
  const change = async (operation, slot, data = {}) => {
    const view = await runtime.executeTool(actor, "room_read", {});
    const { itemRevision } = view.items.find((i) => i.slot === slot);
    return runtime.executeTool(actor, "room_" + operation, {
      identityGeneration: view.identityGeneration,
      slot,
      expectedItemRevision: itemRevision,
      requestId: operation + "-" + slot + "-" + itemRevision,
      ...data,
    });
  };
  await change("publish", "intro", {
    title: "约好一起看海",
    body: "合成验收正文",
    source: "original-text",
  });

  const scope = "?paperType=room&paperOwner=agent-0&paperReader=intro";
  const overview = "/api/home/overview";
  const world = "/api/gaia/astral-world";
  const content = "/api/home/content?agentId=agent-0&reader=intro";
  const body = await (await read(content)).json();
  assert.equal(body.reader, "intro");
  assert.deepEqual(
    body.items.map((item) => item.slot),
    ["intro", "tagline"],
  );
  assert.equal(
    body.items.find((item) => item.slot === "intro").body,
    "合成验收正文",
  );

  for (const endpoint of [overview, world]) {
    const initial = await read(endpoint + scope);
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get("cache-control"), "no-store");
    const tag = initial.headers.get("etag");
    const projection = await initial.json();
    const proof = projection.paperProjection.content;
    assert.equal(proof.revision, body.revision);
    assert.equal(proof.ownerAgentId, body.ownerAgentId);
    assert.equal(proof.identityGeneration, body.identityGeneration);
    assert.deepEqual(proof.slots, body.slots);
    assert.ok(!JSON.stringify(projection).includes("合成验收正文"));
    const unchanged = await read(endpoint + scope, tag);
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers.get("cache-control"), "no-store");
    assert.equal(unchanged.headers.get("etag"), tag);
    assert.equal(await unchanged.text(), "");
    const invalid = [
      await read(endpoint, tag),
      await read(endpoint + scope.replace("agent-0", "agent-1"), tag),
      await read(endpoint + scope.replace("Reader=intro", "Reader=works"), tag),
      await read(endpoint + scope, "*"),
    ];
    for (const response of invalid) {
      assert.equal(response.status, 200);
      await response.arrayBuffer();
    }
    const unauthorized = await read(endpoint + scope, tag, {
      "x-admin-token": "test-invalid-token",
    });
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get("cache-control"), "no-store");
    assert.equal(
      (await read(endpoint + scope, tag, { origin: "http://example.invalid" }))
        .status,
      403,
    );
  }

  const old = await read(overview + scope);
  const tag = old.headers.get("etag");
  const initial = await old.json();
  await change("publish", "work-1", {
    title: "另一张纸",
    body: "合成作品正文",
    source: "original-text",
  });
  assert.equal(
    (await read(overview + scope, tag)).status,
    304,
    "unread slots do not invalidate the current reader",
  );
  await change("retract", "intro");
  const changed = await read(overview + scope, tag);
  assert.equal(changed.status, 200);
  const current = await changed.json();
  assert.equal(
    current.paperProjection.scene.revision,
    initial.paperProjection.scene.revision,
  );
  assert.notEqual(current.paperProjection.content.revision, body.revision);
  assert.ok(
    !(await read(content).then((r) => r.text())).includes("合成验收正文"),
  );

  runtime.agent("agent-0").home.publishing = false;
  const privateView = await read(overview + scope, changed.headers.get("etag"));
  assert.equal(privateView.status, 200);
  const privateTag = privateView.headers.get("etag");
  const privateProof = (await privateView.json()).paperProjection.content;
  assert.notEqual(
    privateProof.revision,
    current.paperProjection.content.revision,
  );

  const study = world + "?paperType=study";
  const openedStudy = await read(study);
  assert.equal(
    (await openedStudy.json()).paperProjection.scene.capabilities.read,
    true,
  );
  runtime.gaia
    .layoutDatabase()
    .prepare("UPDATE places SET access='administrator' WHERE id='study'")
    .run();
  const unavailableStudy = await read(study, openedStudy.headers.get("etag"));
  assert.equal(unavailableStudy.status, 200);
  assert.equal((await unavailableStudy.json()).paperProjection.scene, null);
  const unavailableInOverview = await read(overview + "?paperType=study");
  assert.equal(unavailableInOverview.status, 200);
  const fallback = (await unavailableInOverview.json()).paperProjection;
  assert.equal(fallback.scene, null);
  assert.equal(typeof fallback.desktop.enabled, "boolean");

  const installed = runtime.config;
  await runtime.commitConfig(
    {
      ...installed,
      agents: installed.agents.filter(({ id }) => id !== "agent-0"),
      gaia: { ...installed.gaia, avatarRoles: ["agent-1"] },
    },
    runtime.configStore.revision,
  );
  const removed = await read(overview + scope, privateTag);
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).paperProjection.content, null);
  await runtime.commitConfig(installed, runtime.configStore.revision);
  const replacement = await read(overview + scope, privateTag);
  assert.equal(replacement.status, 200);
  assert.notEqual(
    (await replacement.json()).paperProjection.content.identityGeneration,
    body.identityGeneration,
  );
});
