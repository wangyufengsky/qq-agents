import test from "node:test";
import assert from "node:assert/strict";
import { config, fixture, context } from "./helpers.mjs";
import { mergeProtection } from "../src/memory/protection.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { recallBoundary, recallPage } from "../src/core/recall-boundary.mjs";
import { restrictedSources } from "../src/core/protected-mind.mjs";
import {
  PEER_QZONE_NOTICE,
  peerQzoneMarker,
  peerQzoneSources,
} from "../src/core/peer-qzone-protection.mjs";
import { boardTool } from "../src/tools/board.mjs";
import { sourceClass } from "../src/core/outbound-policy.mjs";

const target = "30000";
const marker = peerQzoneMarker(target);
const scope = `private:${target}`;
function setup(t) {
  const cfg = config(1);
  cfg.agents[0].allow.users.push("30001");
  cfg.agents[0].network.autonomous = true;
  cfg.agents[0].subject.enabled = true;
  cfg.board.enabled = true;
  const f = fixture(t, { cfg });
  return { ...f, m: f.store.bind("agent-0") };
}
function source(f, conversation = scope) {
  return f.m.append({
    dedupe: "qzone-source",
    conversation,
    kind: "external.read",
    direction: "internal",
    body: "PEER_QZONE_PRIVATE_TEXT",
    payload: {
      protectedPeerQzoneTargets: [target],
      epistemic: "external-source-claim",
    },
  });
}

test("peer protection metadata is validated and merged monotonically", () => {
  assert.deepEqual(
    mergeProtection(
      { protectedPeerQzoneTargets: [target] },
      { protectedPeerQzoneTargets: ["30001", target] },
    ),
    { protectedPeerQzoneTargets: [target, "30001"] },
  );
  for (const value of ["30000", [30000], [""], ["invalid"], ["030000"]])
    assert.throws(
      () => mergeProtection({ protectedPeerQzoneTargets: value }),
      /INVALID_PROTECTION_METADATA/,
    );
});

test("legacy peer-qzone markers do not block disclosure, sends, mind writes, board posts or autonomous network", async (t) => {
  const f = setup(t);
  for (const conversation of [scope, "private:30001", "group:20000"]) {
    const ctx = context(f.runtime, "agent-0", conversation);
    ctx.privateRead.add(marker);
    assert.doesNotThrow(() => f.runtime.assertDisclosure(ctx));
    assert.doesNotThrow(() =>
      f.runtime.assertDisclosure(ctx, { external: true }),
    );
    assert.equal(
      f.runtime.authorizeExternal(ctx, {
        tool: "web_fetch",
        args: { url: "https://example.com/" },
      }).basis,
      "autonomous-network-permission",
    );
  }
  const group = context(f.runtime, "agent-0", "group:20000");
  group.privateRead.add(marker);
  const posted = boardTool(f.runtime, group, "board_post", {
    title: "普通分享",
    body: "今天天气不错",
  });
  assert.ok(posted.id);
  const sent = await f.runtime.send(group, {
    requestId: "peer-group-send",
    text: "群里照常说话",
  });
  assert.equal(sent.status, "sent");
});

test("archived peer-qzone records remain readable across ordinary contexts and surface a soft reminder", async (t) => {
  const f = setup(t),
    event = source(f, "group:20000");
  for (const conversation of ["group:20000", "private:30001", "@subject"]) {
    const ctx = context(f.runtime, "agent-0", conversation);
    const boundary = recallBoundary(f.runtime, ctx);
    assert.equal(boundary.allowed({ id: event.id }), true);
    const read = await f.runtime.callTool(ctx, "memory_read", { id: event.id });
    assert.match(read.notice || "", /不要到处说别人的 QQ 空间帖子/);
    const page = recallPage(f.runtime, ctx, {
      items: [{ id: event.id, body: event.body }],
    });
    assert.equal(page.items.length, 1);
    assert.ok(page.notice.includes(PEER_QZONE_NOTICE));
  }
  assert.deepEqual(
    peerQzoneSources(f.runtime, context(f.runtime, "agent-0", "group:20000"), [
      event.id,
    ]),
    [target],
  );
  assert.equal(
    sourceClass(f.runtime, { agentId: "agent-0" }, event.id),
    "peer-qzone",
  );
});

test("export and restore preserve archived peer-qzone provenance without imposing hard session locks", async (t) => {
  const f = setup(t),
    event = source(f);
  const exported = f.m.export();
  const restored = setup(t);
  for (const table of Object.keys(exported.tables)) {
    if (
      restored.m.db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some((column) => column.name === "agent_id")
    )
      restored.m.db
        .prepare(`DELETE FROM ${table} WHERE agent_id=?`)
        .run("agent-0");
  }
  restoreExport(restored.m, exported);
  const ctx = context(restored.runtime, "agent-0", "group:20000");
  const read = await restored.runtime.callTool(ctx, "memory_read", {
    id: event.id,
  });
  assert.match(read.notice || "", /不要到处说别人的 QQ 空间帖子/);
  assert.doesNotThrow(() => restored.runtime.assertDisclosure(ctx));
});

test("peer-qzone provenance never weakens operations or private repository protection on mixed sources", (t) => {
  const f = setup(t),
    ctx = context(f.runtime, "agent-0", scope);
  ctx.privateRead.add(marker);
  ctx.privateRead.add("operations:fixture");
  const state = restrictedSources(f.runtime, ctx);
  assert.equal(state.restricted, true);
  assert.equal(state.protectedOperations, true);
  assert.throws(
    () => f.runtime.assertDisclosure(ctx),
    /PRIVATE_RECOLLECTION_REQUIRES_DISCLOSURE_GRANT/,
  );
  const group = context(f.runtime, "agent-0", "group:20000");
  group.privateRead.add(marker);
  group.privateRead.add("github-private:org/repo");
  assert.throws(
    () => f.runtime.assertDisclosure(group),
    /PRIVATE_RECOLLECTION_REQUIRES_DISCLOSURE_GRANT/,
  );
});
