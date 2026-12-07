import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { exportToFile } from "../src/memory/export.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixture, context, config } from "./helpers.mjs";
import {
  mergeProtection,
  socialSafeExportRow,
} from "../src/memory/protection.mjs";
import {
  socialMarker,
  socialGrantMarker,
  socialInvitationMarker,
  parseSocialMarker,
  assertRoomItemShareable,
  socialSources,
} from "../src/core/social-protection.mjs";
import {
  contextProtection,
  trackMindRecords,
} from "../src/core/protected-mind.mjs";
import { recallBoundary } from "../src/core/recall-boundary.mjs";
import { sourceClass } from "../src/core/outbound-policy.mjs";
import { restoreExport } from "../src/memory/migrate.mjs";
import { withExportManifest } from "../src/memory/export-format.mjs";
import { MemoryStore } from "../src/memory/store.mjs";

function setup(t) {
  const cfg = config(2);
  cfg.agents[0].subject.enabled = true;
  const f = fixture(t, { cfg }),
    db = f.runtime.homeSocial.db;
  const visitId = randomUUID(),
    messageId = randomUUID();
  const host = f.runtime.home.generation("agent-0"),
    guest = f.runtime.home.generation("agent-1");
  const invitationId = randomUUID();
  db.prepare(
    "INSERT INTO habitat_social_invitations(id,host_agent_id,host_generation,guest_agent_id,guest_generation,initiator_generation,recipient_generation,room_id,audience,requested_scope,status,policy_revision,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,'accepted',0,?,?)",
  ).run(
    invitationId,
    "agent-0",
    host,
    "agent-1",
    guest,
    host,
    guest,
    "room:" + host,
    JSON.stringify([host, guest]),
    JSON.stringify({ scope: ["layout"], selectedItems: [] }),
    Date.now(),
    Date.now() + 60000,
  );
  db.prepare(
    "INSERT INTO habitat_social_visits(id,invitation_id,host_agent_id,host_generation,guest_agent_id,guest_generation,room_id,pair_key,status,policy_revision,started_at,expires_at) VALUES(?,?,?,?,?,?,?,?,'active',0,?,?)",
  ).run(
    visitId,
    invitationId,
    "agent-0",
    host,
    "agent-1",
    guest,
    "room:" + host,
    [host, guest].sort().join(":"),
    Date.now(),
    Date.now() + 60000,
  );
  db.prepare(
    "INSERT INTO habitat_social_messages(id,visit_id,author_agent_id,author_generation,sequence,source_labels,audience,created_at) VALUES(?,?,?,?,1,'[]',?,?)",
  ).run(
    messageId,
    visitId,
    "agent-0",
    host,
    JSON.stringify([host, guest]),
    Date.now(),
  );
  const marker = socialMarker(visitId, messageId),
    ctx = context(f.runtime, "agent-0", "@subject");
  return {
    ...f,
    db,
    ctx,
    marker,
    visitId,
    messageId,
    invitationId,
    host,
    guest,
  };
}

test("social labels merge monotonically and reject malformed values", () => {
  const marker = socialMarker(randomUUID(), randomUUID());
  assert.deepEqual(
    mergeProtection(
      { protectedSocialSources: [marker] },
      { protectedSocialSources: [] },
    ),
    { protectedSocialSources: [marker] },
  );
  for (const value of [marker, ["social:claimed:audience"], [1]])
    assert.throws(
      () => mergeProtection({ protectedSocialSources: value }),
      /INVALID_PROTECTION_METADATA/,
    );
});

test("persisted social taint survives deleted sources and defeats ordinary grants", async (t) => {
  const f = setup(t),
    m = f.store.bind("agent-0");
  const event = m.append({
    dedupe: "social-derivative",
    conversation: "@subject",
    kind: "subject.log",
    direction: "internal",
    body: "private derivative",
    payload: { protectedSocialSources: [f.marker] },
  });
  f.ctx.privateRead.add(event.id);
  assert.deepEqual(socialSources(f.runtime, f.ctx), [f.marker]);
  assert.equal(sourceClass(f.runtime, f.ctx, event.id), "social-private");
  trackMindRecords(f.runtime, f.ctx, [
    { id: "frozen-note", protectedSocialSources: [f.marker] },
  ]);
  f.store.db.prepare("DELETE FROM events WHERE id=?").run(event.id);
  assert.deepEqual(contextProtection(f.runtime, f.ctx).protectedSocialSources, [
    f.marker,
  ]);
  f.ctx.grants.add(f.marker);
  assert.throws(
    () => f.runtime.assertDisclosure(f.ctx),
    /SOCIAL_SOURCE_DENIED/,
  );
  assert.throws(
    () =>
      f.runtime.authorizeExternal(
        f.ctx,
        { tool: "web_fetch", args: { url: "https://example.com/" } },
        { fixed: true },
      ),
    /SOCIAL_SOURCE_DENIED/,
  );
  assert.throws(
    () => f.runtime.home.rooms.assertNoProtectedSource(f.ctx),
    /HOME_SOURCE_DENIED/,
  );
  await assert.rejects(
    f.runtime.executeTool(f.ctx, "self_propose", {
      body: "private",
      reason: "private",
      evidence: [],
      counterEvidence: [],
      mode: "append",
      scope: "interest",
      expectedVersion: 1,
    }),
    /RESTRICTED_CONTEXT_MIND_WRITE_BLOCKED/,
  );
});

test("personal exports and imported snapshots strip text but retain durable social labels", (t) => {
  const f = setup(t),
    m = f.store.bind("agent-0");
  m.append({
    dedupe: "export-private",
    conversation: "@subject",
    kind: "subject.log",
    direction: "internal",
    body: "OTHER_ROLE_PRIVATE",
    payload: {
      summary: "OTHER_ROLE_PRIVATE",
      protectedSocialSources: [f.marker],
      evidenceSnapshot: { references: [{ body: "OTHER_ROLE_PRIVATE" }] },
    },
  });
  const exported = m.export();
  assert.equal(JSON.stringify(exported).includes("OTHER_ROLE_PRIVATE"), false);
  assert.equal(JSON.stringify(exported).includes(f.marker), true);
  const direct = socialSafeExportRow("diaries", {
    title: "OTHER_ROLE_PRIVATE",
    body: "OTHER_ROLE_PRIVATE",
    metadata: JSON.stringify({ protectedSocialSources: [f.marker] }),
  });
  assert.equal(direct.body, "");
  assert.equal(direct.title, "");
  const target = fixture(t, { cfg: config(2) });
  for (const table of Object.keys(exported.tables)) {
    if (
      target.store.db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some((column) => column.name === "agent_id")
    )
      target.store.db
        .prepare(`DELETE FROM ${table} WHERE agent_id=?`)
        .run("agent-0");
  }
  restoreExport(target.store.bind("agent-0"), exported);
  const imported = target.store.bind("agent-0").export();
  assert.equal(JSON.stringify(imported).includes("OTHER_ROLE_PRIVATE"), false);
  assert.equal(JSON.stringify(imported).includes(f.marker), true);
});

test("diary creation preserves archive protection and model revisions cannot read the protected diary", async (t) => {
  const f = setup(t);
  f.ctx.privateRead.add(f.marker);
  const diary = await f.runtime.executeTool(f.ctx, "diary_write", {
    title: "private diary",
    body: "private details",
    people: [],
    tags: [],
    evidence: [],
  });
  const m = f.store.bind("agent-0");
  assert.deepEqual(
    JSON.parse(
      m.db.prepare("SELECT metadata FROM diaries WHERE id=?").get(diary.id)
        .metadata,
    ).protectedSocialSources,
    [f.marker],
  );
  await assert.rejects(
    f.runtime.executeTool(f.ctx, "diary_revise", {
      id: diary.id,
      expectedRevision: 1,
      title: "edited",
      body: "edited",
      evidence: [],
    }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  const ordinary = context(f.runtime, "agent-0", "group:20000");
  assert.equal(
    recallBoundary(f.runtime, ordinary).allowed({ id: diary.id }),
    false,
  );
  assert.equal(
    m.export().tables.diaries.find((row) => row.id === diary.id).body,
    "",
  );
});

test("streamed worker export omits social private text and preserves protection", async (t) => {
  const f = setup(t),
    m = f.store.bind("agent-0");
  m.append({
    dedupe: "worker-private",
    conversation: "@subject",
    kind: "subject.log",
    direction: "internal",
    body: "OTHER_ROLE_PRIVATE_WORKER",
    payload: {
      protectedSocialSources: [f.marker],
      summary: "OTHER_ROLE_PRIVATE_WORKER",
    },
  });
  const output = path.join(f.root, "social-export.json");
  await exportToFile(f.store, "agent-0", output);
  const raw = await fs.readFile(output, "utf8");
  assert.equal(raw.includes("OTHER_ROLE_PRIVATE_WORKER"), false);
  assert.equal(raw.includes(f.marker), true);
});

test("inline and streamed role exports and offline restore redact a social evidence chain in any row order", async (t) => {
  const f = setup(t),
    memory = f.store.bind("agent-0");
  const root = randomUUID(),
    middle = randomUUID(),
    diaryId = randomUUID(),
    foreign = randomUUID(),
    secret = "SYNTHETIC_SOCIAL_CHAIN_PRIVATE",
    ordinary = "SYNTHETIC_ORDINARY_MEMORY";
  const append = (id, body, payload, target = memory) =>
    target.append(
      {
        dedupe: id,
        conversation: "@subject",
        kind: "subject.log",
        direction: "internal",
        body,
        payload,
      },
      id,
    );
  const leaf = append(randomUUID(), secret + "_leaf", {
    evidence: [diaryId],
    evidenceSnapshot: {
      references: [{ id: diaryId, body: secret + "_snapshot" }],
    },
  }).id;
  const plain = append(randomUUID(), ordinary, {
    evidence: [foreign],
    summary: ordinary,
  }).id;
  append(middle, secret + "_middle", {
    app: { source: { eventId: root }, summary: secret + "_app" },
  });
  append(root, secret + "_root", {
    protectedSocialSources: [f.marker],
    summary: secret + "_summary",
  });
  append(
    foreign,
    secret + "_foreign",
    { protectedSocialSources: [f.marker] },
    f.store.bind("agent-1"),
  );
  const diaryMetadata = JSON.stringify({ evidence: [middle] });
  memory.db
    .prepare("INSERT INTO diaries VALUES(?,?,?,?,?,?,?,?,?)")
    .run(
      diaryId,
      "agent-0",
      secret + "_title",
      secret + "_diary",
      1,
      new Date().toISOString(),
      new Date().toISOString(),
      diaryMetadata,
      "ai-diary",
    );
  memory.db
    .prepare(
      "INSERT INTO diary_revisions(id,revision,title,body,metadata,written_at) VALUES(?,?,?,?,?,?)",
    )
    .run(
      diaryId,
      1,
      secret + "_title",
      secret + "_diary",
      diaryMetadata,
      new Date().toISOString(),
    );

  const assertRedacted = ({ events, diaries, diary_revisions: revisions }) => {
    assert.equal(
      JSON.stringify({ events, diaries, revisions }).includes(secret),
      false,
    );
    const payload = (id) =>
      JSON.parse(events.find((row) => row.id === id).payload);
    for (const id of [root, middle, leaf]) {
      assert.deepEqual(payload(id).protectedSocialSources, [f.marker]);
      assert.equal(events.find((row) => row.id === id).body, "");
    }
    assert.deepEqual(payload(leaf).evidence, [diaryId]);
    assert.equal(payload(leaf).evidenceSnapshot.references[0].id, diaryId);
    assert.equal(payload(middle).app.source.eventId, root);
    for (const rows of [diaries, revisions]) {
      const row = rows.find(({ id }) => id === diaryId);
      assert.ok(row);
      assert.deepEqual(JSON.parse(row.metadata), {
        evidence: [middle],
        protectedSocialSources: [f.marker],
      });
      assert.equal(row.title, "");
      assert.equal(row.body, "");
    }
    assert.equal(events.find((row) => row.id === plain).body, ordinary);
    assert.deepEqual(payload(plain), {
      evidence: [foreign],
      summary: ordinary,
    });
  };
  const inline = memory.export();
  assertRedacted(inline.tables);
  const output = path.join(f.root, "role-export.json");
  await exportToFile(f.store, "agent-0", output);
  const streamed = JSON.parse(await fs.readFile(output, "utf8"));
  assertRedacted(streamed.tables);
  assert.deepEqual(streamed.tables.events, inline.tables.events);

  // Create an old but manifest-valid export carrying the original bodies and
  // evidence-only records to exercise the offline restore boundary directly.
  const legacyTables = { ...inline.tables };
  for (const table of ["events", "diaries", "diary_revisions"]) {
    const order = table === "events" ? "seq" : "rowid";
    legacyTables[table] =
      table === "diary_revisions"
        ? memory.db
            .prepare(
              "SELECT r.* FROM diary_revisions r JOIN diaries d ON d.id=r.id WHERE d.agent_id=? ORDER BY r.rowid",
            )
            .all("agent-0")
        : memory.db
            .prepare(
              `SELECT * FROM ${table} WHERE agent_id=? ORDER BY ${order}`,
            )
            .all("agent-0");
  }
  assert.ok(JSON.stringify(legacyTables).includes(secret));
  const legacy = path.join(f.root, "raw-role-export.json");
  const { tables: _tables, manifest: _manifest, ...header } = inline;
  await fs.writeFile(
    legacy,
    JSON.stringify(withExportManifest(header, legacyTables)),
    { mode: 0o600 },
  );
  const destination = path.join(f.root, "offline-restore");
  execFileSync(process.execPath, [
    fileURLToPath(new URL("../scripts/export.mjs", import.meta.url)),
    "--restore",
    "--data",
    destination,
    "--agent",
    "agent-0",
    "--file",
    legacy,
  ]);
  const restored = new MemoryStore(path.join(destination, "memory.sqlite"));
  try {
    assertRedacted(
      Object.fromEntries(
        ["events", "diaries", "diary_revisions"].map((table) => [
          table,
          restored.db.prepare(`SELECT * FROM ${table}`).all(),
        ]),
      ),
    );
  } finally {
    restored.close();
  }
});

test("person cards and items protect each revision in role export and offline restore", async (t) => {
  const { store, root, marker } = setup(t);
  const agentId = "agent-0",
    personId = "30000",
    memory = store.bind(agentId);
  const append = (body, payload = {}) =>
    memory.append({
      dedupe: randomUUID(),
      conversation: "private:" + personId,
      kind: "message.received",
      senderId: personId,
      body,
      payload,
    }).id;
  const ordinary = append("SYNTHETIC_PUBLIC_SOURCE");
  const source = append("SYNTHETIC_SOCIAL_SOURCE", {
    protectedSocialSources: [marker],
  });
  const intermediate = append("SYNTHETIC_INTERMEDIATE_SOURCE", {
    sourceEventId: source,
  });
  const derived = append("SYNTHETIC_DERIVED_SOURCE", {
    evidence: [intermediate],
  });

  const revisions = [
    { body: "SYNTHETIC_ORDINARY_HISTORY", evidence: [ordinary] },
    { body: "SYNTHETIC_PRIVATE_HISTORY", evidence: [derived] },
    { body: "SYNTHETIC_ORDINARY_CURRENT", evidence: [ordinary] },
  ];
  let card, item;
  for (const [expectedRevision, version] of revisions.entries()) {
    const input = { personId, expectedRevision, ...version };
    const options = { now: new Date().toISOString() };
    card = memory.identity.savePersonCard(
      { ...input, call: "Fixture" },
      options,
    );
    item = memory.identity.savePersonItem(
      { ...input, kind: "promise", id: item?.id },
      options,
    );
  }

  const current = { person_notes: card, person_items: item };
  const tables = Object.keys(current);
  const assertRedacted = (rows) => {
    const protectedRevisions = [];
    for (const table of tables) {
      assert.equal(rows[table].length, 1);
      const { history, ...record } = JSON.parse(rows[table][0].value);
      const { history: original, ...expected } = current[table];
      assert.deepEqual(record, expected, table + " current revision");
      assert.equal(history.length, original.length);
      assert.deepEqual(history[1], original[1], table + " ordinary history");
      assert.equal(history[0].revision, original[0].revision);
      const { body, evidence, protectedSocialSources } = history[0];
      protectedRevisions.push({
        table,
        body,
        evidence,
        protectedSocialSources,
      });
    }
    assert.deepEqual(
      protectedRevisions,
      tables.map((table) => ({
        table,
        body: "",
        evidence: [derived],
        protectedSocialSources: [marker],
      })),
    );
  };
  const inline = memory.export();
  await t.test("inline role export", () => assertRedacted(inline.tables));
  await t.test("streamed file export", async () => {
    const output = path.join(root, "person-revisions-export.json");
    await exportToFile(store, agentId, output);
    assertRedacted(JSON.parse(await fs.readFile(output, "utf8")).tables);
  });
  await t.test(
    "offline restore of an old export with original bodies",
    async () => {
      const load = (db, names) =>
        Object.fromEntries(
          names.map((table) => [
            table,
            db
              .prepare(
                `SELECT * FROM ${table} WHERE agent_id=?${table === "events" ? " ORDER BY seq" : ""}`,
              )
              .all(agentId),
          ]),
        );
      const { tables: exported, manifest: _manifest, ...header } = inline;
      const raw = load(memory.db, ["events", ...tables]);
      for (const table of tables)
        assert.equal(
          JSON.parse(raw[table][0].value).history[0].body,
          revisions[1].body,
        );
      const legacy = path.join(root, "raw-person-revisions-export.json");
      await fs.writeFile(
        legacy,
        JSON.stringify(withExportManifest(header, { ...exported, ...raw })),
        { mode: 0o600 },
      );
      const destination = path.join(root, "restored-person-revisions");
      execFileSync(process.execPath, [
        fileURLToPath(new URL("../scripts/export.mjs", import.meta.url)),
        "--restore",
        "--data",
        destination,
        "--agent",
        agentId,
        "--file",
        legacy,
      ]);
      const restored = new MemoryStore(path.join(destination, "memory.sqlite"));
      try {
        assertRedacted(load(restored.db, tables));
      } finally {
        restored.close();
      }
    },
  );
});

test("direct social labels stay with their person record revision", () => {
  const marker = socialMarker(randomUUID(), randomUUID());
  const ordinary = { body: "SYNTHETIC_PUBLIC_TEXT", evidence: [randomUUID()] };
  const protectedVersion = {
    body: "SYNTHETIC_PRIVATE_TEXT",
    evidence: [marker],
  };
  const redacted = {
    ...protectedVersion,
    body: "",
    protectedSocialSources: [marker],
  };
  for (const table of ["person_notes", "person_items"]) {
    const exportVersion = (current, previous) =>
      JSON.parse(
        socialSafeExportRow(table, {
          value: JSON.stringify({ ...current, history: [previous] }),
        }).value,
      );
    assert.deepEqual(exportVersion(ordinary, protectedVersion), {
      ...ordinary,
      history: [redacted],
    });
    assert.deepEqual(exportVersion(protectedVersion, ordinary), {
      ...redacted,
      history: [ordinary],
    });
  }
});

test("all social source families share validation, merge and export recognition", () => {
  const markers = [
    socialMarker(randomUUID(), randomUUID()),
    socialGrantMarker(randomUUID(), 3),
    socialInvitationMarker(randomUUID(), 2),
  ];
  assert.deepEqual(
    mergeProtection(
      ...markers.map((marker) => ({ protectedSocialSources: [marker] })),
    ).protectedSocialSources,
    [...markers].sort(),
  );
  for (const marker of markers) {
    assert.ok(parseSocialMarker(marker));
    const row = socialSafeExportRow("events", {
      body: "SECRET",
      payload: JSON.stringify({ protectedSocialSources: [marker] }),
    });
    assert.equal(row.body, "");
    assert.ok(row.payload.includes(marker));
  }
  assert.equal(
    parseSocialMarker(`social-grant:${randomUUID()}:9007199254740992`),
    null,
  );
});

test("new original attestation is exact, transactional and never inherited by legacy or retracted versions", async (t) => {
  const f = setup(t),
    author = context(f.runtime, "agent-0", "@subject");
  f.runtime.config.agents[0].home.enabled = true;
  f.runtime.config.agents[0].home.publishing = true;
  const call = (name, args = {}) => f.runtime.executeTool(author, name, args);
  let room = await call("room_read");
  const publish = (revision, requestId) =>
    call("room_publish", {
      identityGeneration: room.identityGeneration,
      slot: "intro",
      expectedItemRevision: revision,
      requestId,
      title: "original",
      body: "safe original",
      source: "original-text",
    });
  const first = await publish(0, "original-proof-first");
  const item = first.current.items.find((row) => row.slot === "intro");
  const selected = {
    hostGeneration: f.host,
    slot: item.slot,
    itemId: item.itemId,
    itemRevision: item.itemRevision,
  };
  assert.doesNotThrow(() =>
    assertRoomItemShareable(f.runtime, f.ctx, selected),
  );
  assert.equal(
    f.runtime.home.rooms.store.db
      .prepare("SELECT count(*) n FROM habitat_room_item_proofs")
      .get().n,
    1,
  );
  assert.equal(
    f.runtime.home.rooms.store.db
      .prepare("SELECT count(*) n FROM habitat_room_item_sources")
      .get().n,
    0,
  );
  const saved = f.runtime.home.rooms.store.db
    .prepare("SELECT * FROM habitat_room_item_proofs")
    .get();
  f.runtime.home.rooms.store.db.exec("DELETE FROM habitat_room_item_proofs");
  assert.throws(
    () => assertRoomItemShareable(f.runtime, f.ctx, selected),
    /SOCIAL_SOURCE_DENIED/,
  );
  f.runtime.home.rooms.store.db
    .prepare("INSERT INTO habitat_room_item_proofs VALUES(?,?,?,?,?,?,?,?)")
    .run(
      saved.generation,
      saved.slot,
      saved.item_id,
      saved.item_revision,
      saved.proof_version,
      saved.content_hash,
      saved.source_ids,
      saved.created_at,
    );
  await call("room_retract", {
    identityGeneration: room.identityGeneration,
    slot: "intro",
    expectedItemRevision: 1,
    requestId: "original-proof-retract",
  });
  assert.equal(
    f.runtime.home.rooms.store.db
      .prepare("SELECT count(*) n FROM habitat_room_item_proofs")
      .get().n,
    0,
  );
  await publish(2, "original-proof-republish");
  assert.doesNotThrow(() =>
    assertRoomItemShareable(f.runtime, f.ctx, { ...selected, itemRevision: 3 }),
  );
  f.runtime.home.rooms.store.db.exec(
    "CREATE TRIGGER original_proof_failure BEFORE INSERT ON habitat_room_item_proofs BEGIN SELECT RAISE(ABORT,'synthetic-proof'); END",
  );
  await assert.rejects(publish(3, "original-proof-failure"), /synthetic-proof/);
  assert.equal(
    f.runtime.home.rooms.store.db
      .prepare("SELECT revision FROM habitat_room_items WHERE slot='intro'")
      .get().revision,
    3,
  );
  assert.equal(
    f.runtime.home.rooms.store.db
      .prepare("SELECT item_revision FROM habitat_room_item_proofs")
      .get().item_revision,
    3,
  );
  f.runtime.home.rooms.store.db.exec("DROP TRIGGER original_proof_failure");
  author.privateRead.add("operations:fixture");
  await assert.rejects(
    publish(3, "original-proof-restricted"),
    /HOME_SOURCE_DENIED/,
  );
  assert.equal(
    f.runtime.home.rooms.store.db
      .prepare("SELECT item_revision FROM habitat_room_item_proofs")
      .get().item_revision,
    3,
  );
});

test("ordinary persisted taint above 1000 sources still executes tools and sends", async (t) => {
  const f = fixture(t),
    m = f.store.bind("agent-0"),
    ids = [];
  assert.equal(f.runtime.config.homeSocial?.enabled === true, false);
  for (let i = 0; i < 1002; i++)
    ids.push(
      m.append({
        dedupe: `ordinary-many-${i}`,
        conversation: "group:20000",
        kind: "message.received",
        body: "ordinary same-chat material",
      }).id,
    );
  m.setState("group:20000", {
    ...m.state("group:20000"),
    disclosureTaint: ids,
  });
  const ctx = context(f.runtime);
  assert.equal(ctx.privateRead.size, 1002);
  await f.runtime.executeTool(ctx, "diary_write", {
    title: "ordinary diary",
    body: "ordinary material",
    evidence: [],
    people: [],
    tags: [],
  });
  const receipt = await f.runtime.executeTool(ctx, "qq_send", {
    requestId: "ordinary-many-send",
    text: "ordinary reply",
  });
  assert.equal(receipt.status, "sent");
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 1);
  assert.ok(m.state("group:20000").disclosureTaint.length >= 1002);
});

test("complete cyclic evidence traversal finds social sources beyond 1000 records", async (t) => {
  const f = fixture(t),
    m = f.store.bind("agent-0"),
    marker = socialMarker(randomUUID(), randomUUID());
  let previous;
  for (let i = 0; i < 1002; i++)
    previous = m.append({
      dedupe: `deep-social-${i}`,
      conversation: "group:20000",
      kind: "message.received",
      body: "derived material",
      payload: previous
        ? { evidence: [previous.id] }
        : { protectedSocialSources: [marker] },
    });
  // A cycle must terminate without truncating the rest of the finite graph.
  const leaf = m.db
    .prepare("SELECT id FROM events WHERE dedupe='deep-social-0'")
    .get();
  m.db.prepare("UPDATE events SET payload=? WHERE id=?").run(
    JSON.stringify({
      protectedSocialSources: [marker],
      evidence: [previous.id],
    }),
    leaf.id,
  );
  const ctx = context(f.runtime);
  ctx.privateRead.add(previous.id);
  assert.deepEqual(socialSources(f.runtime, ctx), [marker]);
  ctx.persistTaint();
  assert.ok(ctx.privateRead.has(marker));
  await assert.rejects(
    f.runtime.executeTool(ctx, "qq_send", {
      requestId: "deep-social-denied",
      text: "must remain private",
    }),
    /SOCIAL_SOURCE_DENIED/,
  );
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 0);
});

test("social export and restore preserve other protection identifiers for later revision", async (t) => {
  const f = setup(t),
    m = f.store.bind("agent-0");
  f.ctx.privateRead.add(f.marker);
  const diary = await f.runtime.executeTool(f.ctx, "diary_write", {
    title: "MIXED_PRIVATE_TEXT",
    body: "MIXED_PRIVATE_TEXT",
    evidence: [],
    people: [],
    tags: [],
  });
  const labels = {
    protectedSocialSources: [f.marker],
    protectedPeerQzoneTargets: ["30000"],
    protectedRepositories: ["example/private-project"],
    protectedOperations: true,
  };
  const metadata = JSON.parse(
    m.db.prepare("SELECT metadata FROM diaries WHERE id=?").get(diary.id)
      .metadata,
  );
  m.db.prepare("UPDATE diaries SET metadata=? WHERE id=?").run(
    JSON.stringify({
      ...metadata,
      ...labels,
      frozen: { ...labels, body: "MIXED_PRIVATE_TEXT" },
    }),
    diary.id,
  );
  const exported = m.export();
  const assertRedaction = (data) => {
    assert.equal(JSON.stringify(data).includes("MIXED_PRIVATE_TEXT"), false);
    const row = data.tables.diaries.find((item) => item.id === diary.id);
    const saved = JSON.parse(row.metadata);
    assert.deepEqual(mergeProtection(saved), labels);
    assert.deepEqual(mergeProtection(saved.frozen), labels);
    assert.equal(saved.frozen.body, "");
  };
  assertRedaction(exported);
  const output = path.join(f.root, "mixed-social-export.json");
  await exportToFile(f.store, "agent-0", output);
  assertRedaction(JSON.parse(await fs.readFile(output, "utf8")));
  const target = fixture(t, { cfg: config(2) });
  for (const table of Object.keys(exported.tables)) {
    if (
      target.store.db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .some((column) => column.name === "agent_id")
    )
      target.store.db
        .prepare(`DELETE FROM ${table} WHERE agent_id=?`)
        .run("agent-0");
  }
  const restored = target.store.bind("agent-0");
  restoreExport(restored, exported);
  assertRedaction(restored.export());
  assert.deepEqual(
    restored.diaryRevise({
      id: diary.id,
      expectedRevision: 1,
      title: "updated",
      body: "updated",
      evidence: [],
      people: [],
      tags: [],
    }),
    { id: diary.id, revision: 2 },
  );
  const revised = JSON.parse(
    restored.db.prepare("SELECT metadata FROM diaries WHERE id=?").get(diary.id)
      .metadata,
  );
  assert.deepEqual(mergeProtection(revised), labels);
  assert.equal(
    restored.export().tables.diaries.find((item) => item.id === diary.id).body,
    "",
  );
});

test("social export prefilter still checks escaped keys and marker text", () => {
  const marker = socialMarker(randomUUID(), randomUUID());
  for (const payload of [
    JSON.stringify({ protectedSocialSources: [marker] }),
    JSON.stringify({ protectedSocialSources: [marker] }).replaceAll(
      "s",
      "\\u0073",
    ),
    JSON.stringify({ evidence: [marker] }).replaceAll("s", "\\u0073"),
    JSON.stringify({ evidence: [marker.toUpperCase()] }),
  ]) {
    const result = socialSafeExportRow("events", { body: "private", payload });
    assert.equal(result.body, "");
    assert.ok(
      JSON.stringify(JSON.parse(result.payload))
        .toLowerCase()
        .includes("social:"),
    );
  }
  const mixed = {
    protectedSocialSources: [marker],
    protectedRepositories: ["owner/private"],
    protectedPeerQzoneTargets: ["30000"],
    protectedOperations: true,
  };
  const nested = socialSafeExportRow("events", {
    body: "private",
    payload: JSON.stringify({ frozen: { ...mixed, body: "nested private" } })
      .replaceAll("S", "\\u0053")
      .replaceAll("s", "\\u0073"),
  });
  assert.equal(nested.body, "");
  const frozen = JSON.parse(nested.payload).frozen;
  assert.equal(frozen.body, "");
  assert.deepEqual(mergeProtection(frozen), mixed);
  const ordinary = {
    body: "ordinary",
    payload: JSON.stringify({ text: "plain" }),
  };
  assert.deepEqual(socialSafeExportRow("events", ordinary), ordinary);
});

test("social export labels in one field redact all sibling JSON fields", () => {
  const marker = socialMarker(randomUUID(), randomUUID());
  for (const protectedField of ["metadata", "payload", "value"]) {
    const original = {
      body: "private body",
      payload: JSON.stringify({ text: "private payload" }),
      metadata: JSON.stringify({ text: "private metadata" }),
      value: JSON.stringify({ text: "private value" }),
      [protectedField]: JSON.stringify({ protectedSocialSources: [marker] }),
    };
    const row = socialSafeExportRow("events", original);
    assert.equal(row.body, "");
    for (const field of ["metadata", "payload", "value"])
      if (field === protectedField)
        assert.deepEqual(JSON.parse(row[field]).protectedSocialSources, [
          marker,
        ]);
      else assert.equal(JSON.parse(row[field]).text, "");
  }
});
