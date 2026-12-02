import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { assertDurableWorldResources } from "../src/gaia/migration-resource-links.mjs";
import { temp } from "./helpers.mjs";

const checksum = (data) => createHash("sha256").update(data).digest("hex");

function setup(t) {
  const root = temp(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE deliveries(agent_id, request_id, conversation, status);
    CREATE TABLE events(agent_id, dedupe, conversation, kind, direction, payload);
    CREATE TABLE image_generations(agent_id, value);
  `);
  const role = "agent-0";
  const payload = Buffer.from("synthetic file bytes");
  const id = checksum(payload);
  function save(name, data) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
    return { name, bytes: Buffer.byteLength(data), sha256: checksum(data) };
  }
  function persistAttempt(status, refs) {
    db.prepare(
      "INSERT INTO deliveries VALUES(?,'request','private:30000',?)",
    ).run(role, status);
    db.prepare(
      `INSERT INTO events VALUES(?,'send:request:pending','private:30000','message.send-attempt','out',?)`,
    ).run(role, JSON.stringify(refs));
  }
  return { root, db, role, payload, id, save, persistAttempt };
}

test("both missing members of an explicit in-flight attachment block the offline cut", (t) => {
  const { db, root, role, persistAttempt, id, payload, save } = setup(t);
  persistAttempt("unknown", { mediaId: id });
  db.exec("PRAGMA query_only=ON");
  const prefix = `resources/media/${role}/${id}`;
  const metadata = save(
    prefix + ".json",
    JSON.stringify({ id, bytes: payload.length }),
  );
  const broken = save(prefix + ".bin", Buffer.alloc(payload.length, 1));
  for (const inventory of [[], [metadata], [metadata, broken]]) {
    assert.throws(
      () => assertDurableWorldResources(db, root, inventory),
      /GAIA_HABITAT_MIGRATION_CONFLICT/,
    );
  }
  assertDurableWorldResources(db, root, [
    metadata,
    save(prefix + ".bin", payload),
  ]);
  assert.equal(
    db.prepare("SELECT status FROM deliveries").get().status,
    "unknown",
  );
});

test("a positively deleted local file remains a tombstone, but an incomplete removal blocks migration", (t) => {
  const { db, root, role, persistAttempt, id, payload, save } = setup(t);
  persistAttempt("pending", { fileId: id });
  const base = `resources/files/${role}/${id}`;
  const marker = save(
    base + ".blocked",
    JSON.stringify({ version: 1, deletedByAgent: true }, null, 2) + "\n",
  );
  assertDurableWorldResources(db, root, [marker]);
  const orphan = save(base + ".bin", payload);
  assert.throws(
    () => assertDurableWorldResources(db, root, [marker, orphan]),
    /GAIA_HABITAT_MIGRATION_CONFLICT/,
  );
  assert.equal(
    db.prepare("SELECT status FROM deliveries").get().status,
    "pending",
  );
});

test("a completed delivery can retain historical references while a ready generated image still needs its bytes", (t) => {
  const { db, root, role, persistAttempt, id, payload, save } = setup(t);
  persistAttempt("sent", { mediaId: id });
  assertDurableWorldResources(db, root, []);
  db.prepare("INSERT INTO image_generations VALUES(?,?)").run(
    role,
    JSON.stringify({ status: "ready", mediaId: id }),
  );
  assert.throws(
    () => assertDurableWorldResources(db, root, []),
    /GAIA_HABITAT_MIGRATION_CONFLICT/,
  );
  const base = `resources/world-media/${role}/${id}`;
  assertDurableWorldResources(db, root, [
    save(base + ".bin", payload),
    save(base + ".json", JSON.stringify({ id, bytes: payload.length })),
  ]);
});
