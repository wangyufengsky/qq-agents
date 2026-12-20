// @ts-check
import {
  assertPersonalWorldBinding,
  generationBindingTable,
  registeredWorldId,
} from "./host-identity.mjs";
import { residentSpeechWasPublished } from "./resident-signals.mjs";
import { worldEventPage } from "./event-page.mjs";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { backupDatabase } from "../memory/backup.mjs";
import { importedWorldBinding } from "./generation.mjs";
import {
  sharedLayoutMigration,
  sharedLayoutPairMatches,
  sharedLayoutTarget,
} from "./habitat-layout.mjs";

const worldFile = "gaia.sqlite";
const memoryFile = "memory.sqlite";
const manifestFile = "checkpoint.json";
const gaiaApplication = 0x47414941;
const safeCounter = z.number().int().nonnegative();
const descriptor = z.strictObject({
  bytes: safeCounter.positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  schemaVersion: safeCounter,
  eventSeq: safeCounter,
});
const checkpoint = z.strictObject({
  format: z.literal(1),
  worldId: z.uuid(),
  world: descriptor,
  memory: descriptor,
});

const invalid = () => Error("BACKUP_INTEGRITY_FAILED");

/** @param {string} file */
function plainFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw invalid();
  return stat;
}

/** @param {string} file */
async function digest(file) {
  const sha = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) sha.update(chunk);
  return sha.digest("hex");
}

/** @param {DatabaseSync} db */
function schemaVersion(db) {
  return Number(db.prepare("PRAGMA user_version").get()?.user_version);
}

/** @param {DatabaseSync} db */
function integrity(db) {
  if (
    db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").all().length
  )
    throw invalid();
}

/**
 * @param {DatabaseSync} db
 * @param {{worldId:unknown,descriptor:{eventSeq:number}}} world
 */
function checkExperienceCut(db, world) {
  const matching = db.prepare(
    "SELECT payload FROM events WHERE kind='gaia.experience' AND json_extract(payload,'$.worldId')=?",
  );
  if (typeof world.worldId !== "string") throw invalid();
  for (const row of matching.iterate(world.worldId)) {
    const { eventSeq, facts } = JSON.parse(String(row.payload));
    const refs = [
      ...(eventSeq === undefined ? [] : [eventSeq]),
      ...(facts ?? []).map((/** @type {{seq:unknown}} */ fact) => fact.seq),
    ];
    for (const seq of refs)
      if (
        !Number.isSafeInteger(seq) ||
        seq < 1 ||
        seq > world.descriptor.eventSeq
      )
        throw invalid();
  }
}

/** @param {DatabaseSync} memory @param {string} worldPath @param {string} worldId */
function checkSpeechCut(memory, worldPath, worldId) {
  const speech =
    memory.prepare(`SELECT agent_id,kind,direction,origin,body,payload FROM events
    WHERE kind IN ('gaia.heard','gaia.spoke') AND conversation='@world'
      AND json_extract(payload,'$.worldId')=?`);
  const archive = speech.iterate(worldId);
  let row = archive.next();
  if (row.done) return;
  const world = new DatabaseSync(
    pathToFileURL(worldPath).href + "?mode=ro&immutable=1",
    { readOnly: true },
  );
  try {
    const presented = world.prepare(`SELECT 1 FROM resident_signals s
      JOIN resident_speech m USING(event_seq)
      WHERE s.event_seq=? AND s.listener_agent=? AND s.listener_generation=?
        AND s.state='presented'`);
    do {
      const source = JSON.parse(String(row.value.payload));
      if (row.value.kind === "gaia.spoke") {
        if (
          row.value.origin !== "gaia" ||
          row.value.direction !== "out" ||
          !residentSpeechWasPublished(
            world,
            String(row.value.agent_id),
            source,
            String(row.value.body),
          )
        )
          throw invalid();
        continue;
      }
      const { eventSeq, generation } = source;
      if (
        !Number.isSafeInteger(eventSeq) ||
        eventSeq < 1 ||
        typeof generation !== "string" ||
        !presented.get(eventSeq, row.value.agent_id, generation)
      )
        throw invalid();
    } while (!(row = archive.next()).done);
  } finally {
    archive.return?.();
    world.close();
  }
}

/**
 * @param {string} file
 * @param {"world"|"memory"} kind
 * @param {{worldId:unknown,descriptor:{eventSeq:number},file:string,layoutTarget:ReturnType<typeof sharedLayoutTarget>,binding:ReturnType<typeof importedWorldBinding>}} [world]
 */
async function describe(file, kind, world) {
  const bytes = plainFile(file).size;
  const sha256 = await digest(file);
  const db = new DatabaseSync(
    pathToFileURL(file).href + "?mode=ro&immutable=1",
    { readOnly: true },
  );
  try {
    integrity(db);
    const version = schemaVersion(db);
    const eventSeq = Number(
      db.prepare("SELECT coalesce(max(seq),0) AS seq FROM events").get()?.seq,
    );
    let worldId, layoutTarget, binding;
    if (kind === "world") {
      if (
        db.prepare("PRAGMA application_id").get()?.application_id !==
        gaiaApplication
      )
        throw invalid();
      const rows = db.prepare("SELECT id FROM world LIMIT 2").all();
      if (rows.length !== 1) throw invalid();
      worldId = rows[0].id;
      layoutTarget = sharedLayoutTarget(db);
      binding = importedWorldBinding(db);
    } else {
      // A memory store has role-bound events. A world or an arbitrary SQLite
      // database with an events table is not a valid substitute.
      db.prepare(
        "SELECT agent_id,dedupe,conversation,payload FROM events LIMIT 0",
      );
      if (world) {
        const expected = registeredWorldId(db);
        if (expected && expected !== world.worldId) throw invalid();
        if (world.binding) assertPersonalWorldBinding(db, world.binding);
        else if (
          db
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'",
            )
            .get(generationBindingTable)
        )
          throw invalid();
        checkExperienceCut(db, world);
        checkSpeechCut(db, world.file, String(world.worldId));
        if (
          !sharedLayoutPairMatches(
            sharedLayoutMigration(db),
            world.layoutTarget,
            world.worldId,
          )
        )
          throw invalid();
      }
    }
    return {
      worldId,
      file,
      layoutTarget,
      binding,
      descriptor: { bytes, sha256, schemaVersion: version, eventSeq },
    };
  } catch (error) {
    throw Error("BACKUP_INTEGRITY_FAILED", { cause: error });
  } finally {
    db.close();
  }
}

/** @param {string} directory */
async function describePair(directory) {
  const world = await describe(path.join(directory, worldFile), "world");
  const memory = await describe(
    path.join(directory, memoryFile),
    "memory",
    world,
  );
  const result = checkpoint.safeParse({
    format: 1,
    worldId: world.worldId,
    world: world.descriptor,
    memory: memory.descriptor,
  });
  if (!result.success) throw invalid();
  return result.data;
}

/** @template T @param {string} directory @param {()=>Promise<T>} create */
async function inNewDirectory(directory, create) {
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === "EEXIST")
      throw Error("GAIA_CHECKPOINT_EXISTS", { cause: error });
    throw error;
  }
  try {
    return await create();
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    throw error;
  }
}

/** @param {string} directory @param {z.infer<typeof checkpoint>} manifest */
function complete(directory, manifest) {
  fs.writeFileSync(
    path.join(directory, manifestFile),
    JSON.stringify(manifest, null, 2) + "\n",
    { flag: "wx", mode: 0o600, flush: true },
  );
  return manifest;
}

/** @param {string} file */
function closeBackupJournal(file) {
  // The backup verifier can leave empty WAL sidecars even when all data was
  // copied into the main file. Bundle copies are standalone immutable files.
  const db = new DatabaseSync(pathToFileURL(file).href + "?mode=rw");
  try {
    if (
      db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete"
    )
      throw invalid();
  } finally {
    db.close();
  }
}

/** @template T @param {string[]} sources @param {()=>Promise<T>} capture */
export async function withSourceWriteLocks(sources, capture) {
  const locks = [];
  try {
    for (const source of [...sources].sort()) {
      // Read-only backup connections see the same committed cut while writers wait.
      const db = new DatabaseSync(pathToFileURL(source).href + "?mode=rw");
      locks.push(db);
      db.exec("PRAGMA busy_timeout=1500; BEGIN IMMEDIATE");
    }
    return await capture();
  } finally {
    for (const db of locks.reverse()) db.close();
  }
}

/** @param {{world:string,memory:string,destination:string,captureCut?:()=>Promise<void>}} options */
export async function createGaiaCheckpoint({
  world,
  memory,
  destination,
  captureCut,
}) {
  plainFile(world);
  plainFile(memory);
  world = fs.realpathSync(world);
  memory = fs.realpathSync(memory);
  if (world === memory) throw Error("BACKUP_SAME_PATH");

  return inNewDirectory(destination, async () => {
    await withSourceWriteLocks([world, memory], async () => {
      await backupDatabase(world, path.join(destination, worldFile));
      await backupDatabase(memory, path.join(destination, memoryFile));
      await captureCut?.();
    });
    for (const name of [worldFile, memoryFile])
      closeBackupJournal(path.join(destination, name));
    return complete(destination, await describePair(destination));
  });
}

/** @param {string} source */
function readCheckpoint(source) {
  if (
    !isDeepStrictEqual(
      fs.readdirSync(source).sort(),
      [worldFile, manifestFile, memoryFile].sort(),
    )
  )
    throw invalid();
  const manifestPath = path.join(source, manifestFile);
  if (plainFile(manifestPath).size > 16_384) throw invalid();
  let manifest;
  try {
    manifest = checkpoint.parse(
      JSON.parse(fs.readFileSync(manifestPath, "utf8")),
    );
  } catch {
    throw invalid();
  }

  return manifest;
}

/** @param {string} source */
export async function verifyGaiaCheckpoint(source) {
  const expected = readCheckpoint(source);
  if (!isDeepStrictEqual(await describePair(source), expected)) throw invalid();
  return expected;
}

/** A sealed restore has a flat layout and no writable control root. Verify
 * both halves and open only its immutable world for the requested projection.
 * @param {string} directory @param {"status"|"events"} command @param {number} after @param {number} limit */
export async function inspectGaiaCheckpoint(directory, command, after, limit) {
  const manifest = await verifyGaiaCheckpoint(directory);
  const db = new DatabaseSync(
    pathToFileURL(path.join(directory, worldFile)).href +
      "?mode=ro&immutable=1",
    { readOnly: true },
  );
  try {
    const row = db
      .prepare(
        "SELECT id AS worldId,logical_ms AS logicalMs,target_ms AS targetMs,wall_high_ms AS wallHighMs,paused,rule_version AS ruleVersion FROM world",
      )
      .get();
    if (row?.worldId !== manifest.worldId) throw invalid();
    if (command === "events") return worldEventPage(db, after, limit);
    return {
      ...row,
      paused: Boolean(row.paused),
      eventSeq: manifest.world.eventSeq,
    };
  } finally {
    db.close();
  }
}

/** @param {string} directory */
export function isGaiaCheckpoint(directory) {
  return Boolean(
    fs.lstatSync(path.join(directory, manifestFile), { throwIfNoEntry: false }),
  );
}

/** @param {{source:string,destination:string}} options */
export async function restoreGaiaCheckpoint({ source, destination }) {
  const manifest = readCheckpoint(source);
  return inNewDirectory(destination, async () => {
    for (const name of [worldFile, memoryFile]) {
      const file = path.join(source, name);
      plainFile(file);
      const target = path.join(destination, name);
      fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(target, 0o600);
    }
    const actual = await describePair(destination);
    if (!isDeepStrictEqual(actual, manifest)) throw invalid();
    return complete(destination, actual);
  });
}
