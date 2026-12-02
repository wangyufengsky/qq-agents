import { readState, writeState } from "../src/core/state-file.mjs";
import { acquireProcessLock } from "../src/core/process-lifecycle.mjs";
import { realpathSync } from "node:fs";
import { seedGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import assert from "node:assert/strict";
import { execFile, fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RULES } from "../src/gaia/ecology-pot.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../src/gaia/cli.mjs", import.meta.url));
const backup = fileURLToPath(new URL("../scripts/backup.mjs", import.meta.url));
// --import resolves an ESM specifier, including when the checkout is on a Windows drive.
const disabled = new URL(
  "./fixtures/gaia-disabled-integrations.mjs",
  import.meta.url,
).href;
const commandWorker = fileURLToPath(
  new URL("./fixtures/gaia-command-worker.mjs", import.meta.url),
);

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "qq-agents-gaia-"));
  const cleanup = [];
  t.after(async () => {
    for (const dispose of cleanup) await dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { directory: dir, cleanup };
}

function fixture(t, options = {}) {
  const { directory, cleanup } = tempDir(t);
  const file = path.join(directory, "gaia.sqlite");
  const time = { now: 100 };
  const connections = new Set();
  function connect(name = file, create = false) {
    const world = new WorldKernel(name, {
      clock: () => time.now,
      create,
      ...options,
    });
    connections.add(world);
    return world;
  }
  function close(world) {
    world.close();
    connections.delete(world);
  }
  cleanup.push(() => {
    for (const world of connections) close(world);
  });
  const world = connect(file, true);
  world.initialize();
  writeState(path.join(directory, "standalone-world.json"), {
    format: 1,
    phase: "ready",
    directory: realpathSync(directory),
    worldId: world.clockState().worldId,
  });
  seedGenesisPlant(world);
  return { directory, cleanup, file, world, time, connect, close };
}

function plant(world) {
  return world.status().entities.find(({ id }) => id === "plant");
}

function moisture(expectedVersion, moist, requestId = randomUUID()) {
  return {
    type: "set-moisture",
    target: "plant",
    expectedVersion,
    moist,
    requestId,
  };
}

function control(world, type) {
  return world.command("admin", { type, requestId: randomUUID() });
}

function sqlite(file, operation) {
  const db = new DatabaseSync(file);
  try {
    return operation(db);
  } finally {
    db.close();
  }
}

function worldCounts(file) {
  return sqlite(file, (db) =>
    ["events", "receipts", "scheduled_rules"].map(
      (table) =>
        db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count,
    ),
  );
}

function trackedChild(cleanup, child) {
  const closed = once(child, "close");
  cleanup.unshift(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await closed;
  });
  return closed;
}

async function openWorker({ cleanup, file, time }, command, mode = "reply") {
  const child = fork(
    commandWorker,
    [
      file,
      String(time.now),
      command.type,
      command.requestId,
      String(command.expectedVersion),
      String(command.moist),
      mode,
    ],
    { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const closed = trackedChild(cleanup, child);
  assert.deepEqual(
    await Promise.race([
      once(child, "message").then(([message]) => message),
      closed.then(([code, signal]) =>
        assert.fail(`worker failed before ready: ${code} ${signal}`),
      ),
    ]),
    { ready: true },
  );
  return {
    async submit() {
      const reply =
        mode !== "reply"
          ? closed
          : Promise.race([
              once(child, "message").then(([message]) => message),
              closed.then(([code, signal]) =>
                assert.fail(`worker exited before receipt: ${code} ${signal}`),
              ),
            ]);
      child.send({ start: true });
      return reply;
    },
    child,
    closed,
  };
}

async function cliJson(directory, command, ...args) {
  const { stdout } = await exec(
    process.execPath,
    ["--import", disabled, cli, command, "--data", directory, ...args],
    { timeout: 15_000 },
  );
  return JSON.parse(stdout);
}

async function openRunner({ directory, cleanup }) {
  const child = spawn(
    process.execPath,
    ["--import", disabled, cli, "run", "--data", directory],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const closed = trackedChild(cleanup, child);
  const output = [];
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (text) => {
    stderr += text;
  });
  const reader = createInterface({ input: child.stdout });
  reader.on("line", (line) => output.push(line));
  const [line] = await Promise.race([
    once(reader, "line"),
    closed.then(([code, signal]) =>
      assert.fail(`runner failed before ready: ${code} ${signal} ${stderr}`),
    ),
  ]);
  const started = JSON.parse(line);
  assert.equal(started.event, "started");
  return { child, closed, started, output, diagnostics: () => stderr };
}

async function pollUntil(assertCondition) {
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    const result = await assertCondition();
    if (result) return result;
    await delay(30);
  }
  assert.fail("expected Gaia runner state did not arrive");
}

test("Genesis persists topology, ownership, entity versions and rule causality", (t) => {
  const f = fixture(t);
  const initialized = f.world.status();
  assert.ok(initialized.worldId);
  const independent = f.connect(path.join(f.directory, "another.sqlite"), true);
  const another = independent.initialize();
  assert.notEqual(another.worldId, initialized.worldId);
  assert.deepEqual(initialized.places.map(({ id }) => id).sort(), [
    "garden",
    "room",
  ]);
  assert.deepEqual(
    initialized.connections.map(({ fromId, toId }) => [fromId, toId]),
    [
      ["garden", "room"],
      ["room", "garden"],
    ],
  );
  assert.equal(
    initialized.places.find(({ id }) => id === "room").owner,
    "admin",
  );
  assert.equal(plant(f.world).owner, "admin");
  assert.equal(plant(f.world).placeId, "garden");
  assert.equal(plant(f.world).containerId, "pot");
  assert.equal(plant(f.world).version, 1);
  assert.deepEqual(plant(f.world).state, { stage: "seed", moist: true });
  assert.ok(initialized.entities.some(({ id }) => id === "pot"));

  f.time.now += 999;
  f.world.advance();
  assert.equal(plant(f.world).state.stage, "seed");
  f.time.now++;
  f.world.advance();
  assert.equal(plant(f.world).state.stage, "sprout");
  f.time.now += 1000;
  f.world.advance();
  assert.equal(plant(f.world).state.stage, "flower");
  assert.equal(plant(f.world).version, 3);

  const status = f.world.status();
  const events = f.world.events();
  const growth = events.filter(
    ({ entityId, rule }) => entityId === "plant" && rule,
  );
  assert.equal(growth.length, 2);
  assert.deepEqual(
    growth.map(({ atMs }) => atMs),
    [1000, 2000],
  );
  assert.ok(
    events.some(({ seq }) => seq === growth[0].causeSeq && seq < growth[0].seq),
  );
  assert.equal(growth[1].causeSeq, growth[0].seq);
  const page = f.world.events(0, 1);
  assert.deepEqual([...page, ...f.world.events(page[0].seq)], events);

  f.close(f.world);
  const reopened = f.connect();
  assert.deepEqual(reopened.status(), status);
  assert.deepEqual(reopened.events(), events);
  reopened.advance();
  assert.deepEqual(reopened.events(), events);
});

test("Genesis dry condition is recorded and rewetting resumes the causal chain", (t) => {
  const f = fixture(t);
  const dry = moisture(1, false);
  f.world.command("admin", dry);
  assert.equal(plant(f.world).state.moist, false);
  f.time.now += 1000;
  f.world.advance();
  assert.equal(plant(f.world).state.stage, "seed");

  const dryEvents = f.world.events();
  const observedDry = dryEvents.find(
    ({ entityId, rule }) => entityId === "plant" && rule,
  );
  assert.ok(observedDry);
  const dryEvent = dryEvents.find(
    ({ requestId }) => requestId === dry.requestId,
  );
  assert.equal(observedDry.causeSeq, dryEvent.seq);
  const wet = moisture(plant(f.world).version, true);
  f.world.command("admin", wet);
  f.time.now += 1000;
  f.world.advance();
  assert.equal(plant(f.world).state.stage, "sprout");
  const events = f.world.events();
  const wetEvent = events.find(({ requestId }) => requestId === wet.requestId);
  const growth = events.find(
    ({ causeSeq, rule }) => causeSeq === wetEvent.seq && rule,
  );
  assert.equal(wetEvent.causeSeq, observedDry.seq);
  assert.ok(growth);
  assert.ok(growth.seq > wetEvent.seq);
});

test("Genesis rejects spoofed principals and stale versions without changing state", (t) => {
  const f = fixture(t);
  f.world.command("admin", moisture(1, true));
  const before = f.world.status();
  const events = f.world.events();
  assert.throws(
    () => f.world.command("resident", moisture(1, false)),
    /DENIED|FORBIDDEN|UNAUTHORIZED/,
  );
  assert.throws(
    () => f.world.command("admin", moisture(1, false)),
    /GAIA_VERSION_CONFLICT/,
  );
  assert.throws(() =>
    f.world.command("admin", { ...moisture(2, false), moist: "false" }),
  );
  assert.throws(() =>
    f.world.command("admin", { ...moisture(2, false), target: "pot" }),
  );
  assert.deepEqual(f.world.status(), before);
  assert.deepEqual(f.world.events(), events);
});

test("Genesis independent processes serialize competing versions and retry the winner", async (t) => {
  const f = fixture(t);
  const commands = [moisture(1, false), moisture(1, false)];
  const [first, second] = await Promise.all(
    commands.map((command) => openWorker(f, command)),
  );
  const replies = await Promise.all([first.submit(), second.submit()]);
  await Promise.all([first.closed, second.closed]);
  const winner = replies.findIndex(({ receipt }) => receipt !== undefined);
  assert.notEqual(winner, -1);
  assert.match(replies[1 - winner].error, /VERSION|REVISION/);
  assert.equal(plant(f.world).version, 2);
  const events = f.world.events();
  assert.deepEqual(
    f.world.command("admin", commands[winner]),
    replies[winner].receipt,
  );
  assert.throws(
    () => f.world.command("admin", { ...commands[winner], moist: true }),
    /CONFLICT/,
  );
  assert.deepEqual(f.world.events(), events);

  const same = moisture(2, true);
  const duplicates = await Promise.all([
    openWorker(f, same),
    openWorker(f, same),
  ]);
  const [a, b] = await Promise.all(duplicates.map((worker) => worker.submit()));
  await Promise.all(duplicates.map((worker) => worker.closed));
  assert.equal(a.receipt.status, "applied");
  assert.deepEqual(a, b);
  assert.deepEqual(
    f.world
      .events()
      .filter(({ requestId }) => requestId === same.requestId)
      .map(({ seq }) => seq),
    [a.receipt.eventSeq],
  );
  assert.equal(plant(f.world).version, 3);
});

test("Genesis rolls back partial command and due-rule writes on SQLite failure", (t) => {
  const f = fixture(t);
  const before = f.world.status();
  const events = f.world.events();
  const counts = worldCounts(f.file);
  const input = moisture(1, false);
  sqlite(f.file, (db) =>
    db.exec(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'receipt failure'); END;",
    ),
  );
  assert.throws(() => f.world.command("admin", input));
  assert.deepEqual(f.world.status(), before);
  assert.deepEqual(f.world.events(), events);
  assert.deepEqual(worldCounts(f.file), counts);
  sqlite(f.file, (db) =>
    db.exec(
      "DROP TRIGGER fail_receipt; CREATE TRIGGER fail_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'event failure'); END;",
    ),
  );
  f.time.now += 1000;
  assert.throws(() => f.world.advance());
  f.close(f.world);
  const reopened = f.connect();
  assert.deepEqual(
    plant(reopened),
    before.entities.find(({ id }) => id === "plant"),
  );
  assert.equal(reopened.status().logicalMs, before.logicalMs);
  assert.deepEqual(reopened.events(), events);
  assert.deepEqual(worldCounts(f.file), counts);
  sqlite(f.file, (db) => db.exec("DROP TRIGGER fail_event"));
  reopened.advance();
  assert.equal(plant(reopened).state.stage, "sprout");
  assert.equal(
    reopened.events().filter(({ type }) => type === "plant.grew").length,
    1,
  );
});

test("Genesis replays the command receipt and committed events after a caller exits", async (t) => {
  const f = fixture(t);
  const savedCursor = f.world.events().at(-1).seq;
  const input = moisture(1, false);
  const worker = await openWorker(f, input, "lose-receipt");
  assert.deepEqual(await worker.submit(), [72, null]);
  f.close(f.world);
  const reopened = f.connect();
  const [observed] = reopened.events(savedCursor, 1);
  assert.equal(observed.requestId, input.requestId);
  assert.equal(reopened.command("admin", input).eventSeq, observed.seq);
  assert.deepEqual(reopened.events(savedCursor), [observed]);
  assert.equal(plant(reopened).version, 2);
});

test("Genesis bounds offline catch-up and excludes paused and backwards wall time", (t) => {
  const f = fixture(t, { batchSize: 1 });
  const started = f.world.status();
  f.time.now += 500;
  f.world.advance();
  f.time.now -= 200;
  f.world.advance();
  assert.equal(f.world.status().targetMs, 500);
  assert.equal(f.world.status().wallHighMs, started.wallHighMs + 500);

  f.time.now = 850;
  control(f.world, "pause");
  assert.equal(f.world.status().targetMs, 750);
  f.close(f.world);
  f.time.now += 24 * 60 * 60 * 1000;
  const reopened = f.connect();
  assert.equal(reopened.status().paused, true);
  reopened.advance();
  assert.equal(reopened.status().targetMs, 750);
  control(reopened, "resume");
  assert.equal(reopened.status().targetMs, 750);
  f.close(reopened);

  f.time.now += 365 * 24 * 60 * 60 * 1000;
  const caughtUp = f.connect();
  caughtUp.advance();
  assert.equal(caughtUp.status().logicalMs, 1000);
  assert.ok(caughtUp.status().backlogMs > 300 * 24 * 60 * 60 * 1000);
  assert.equal(plant(caughtUp).state.stage, "sprout");
  caughtUp.advance();
  assert.equal(plant(caughtUp).state.stage, "flower");
  if (caughtUp.status().backlogMs) caughtUp.advance();
  assert.equal(caughtUp.status().backlogMs, 0);
  const events = caughtUp.events();
  assert.deepEqual(
    events.filter(({ type }) => type === "plant.grew").map(({ atMs }) => atMs),
    [1000, 2000],
  );
  caughtUp.advance();
  assert.deepEqual(caughtUp.events(), events);
});

test("Genesis restores a consistent online backup with pending rules and receipts", async (t) => {
  const f = fixture(t);
  const destination = path.join(f.directory, "backup.sqlite");
  const dry = moisture(1, false);
  const receipt = f.world.command("admin", dry);
  const status = f.world.status();
  const events = f.world.events();
  await exec(
    process.execPath,
    [backup, "--source", f.file, "--destination", destination],
    { timeout: 15_000 },
  );
  const restored = f.connect(destination);
  assert.deepEqual(restored.status(), status);
  assert.deepEqual(restored.events(), events);
  assert.deepEqual(restored.command("admin", dry), receipt);
  f.world.command("admin", moisture(2, true));
  f.time.now += 1000;
  restored.advance();
  assert.equal(plant(restored).state.stage, "seed");
  assert.ok(
    restored.events().some(({ type }) => type === "plant.growth-blocked"),
  );
  assert.equal(plant(f.world).state.moist, true);
  assert.equal(plant(restored).state.moist, false);
});

test("Genesis retries standalone initialization after a hard exit before descriptor publication", async (t) => {
  const { directory } = tempDir(t);
  const marker = path.join(directory, "standalone-world.json");
  const lockFile = path.join(directory, "process.lock");
  const live = acquireProcessLock(directory);
  try {
    const before = readState(lockFile);
    await assert.rejects(cliJson(directory, "init"), (error) =>
      /DATA_DIRECTORY_LOCKED/.test(error.stderr),
    );
    assert.deepEqual(readState(lockFile), before);
    assert.equal(existsSync(marker), false);
  } finally {
    live.release();
  }
  await assert.rejects(
    exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import fs from "node:fs";
         import path from "node:path";
         import { fileURLToPath } from "node:url";
         const [directory, cliUrl] = process.argv.slice(1);
         const rename = fs.renameSync;
         fs.renameSync = (source, target) => {
           if (path.basename(target) === "standalone-world.json") process.exit(79);
           rename(source, target);
         };
         process.argv = [process.execPath, fileURLToPath(cliUrl), "init", "--data", directory];
         await import(cliUrl);`,
        directory,
        new URL("../src/gaia/cli.mjs", import.meta.url).href,
      ],
      { timeout: 30_000 },
    ),
    { code: 79 },
  );
  assert.ok(existsSync(lockFile));
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(path.join(directory, "gaia.sqlite")), false);

  const recovered = await cliJson(directory, "init");
  assert.ok(recovered.worldId);
  assert.deepEqual(readState(marker), {
    format: 1,
    phase: "ready",
    directory: realpathSync(directory),
    worldId: recovered.worldId,
  });
  assert.equal(existsSync(lockFile), false);
  assert.deepEqual(await cliJson(directory, "init"), recovered);
});

test("Genesis resumes standalone initialization after a hard exit and honors a live lock", async (t) => {
  const { directory } = tempDir(t);
  const marker = path.join(directory, "standalone-world.json");
  const lockFile = path.join(directory, "process.lock");
  await assert.rejects(
    exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import fs from "node:fs";
       import path from "node:path";
       import { fileURLToPath } from "node:url";
       const [directory, cliUrl] = process.argv.slice(1);
       const rename = fs.renameSync;
       fs.renameSync = (source, target) => {
         rename(source, target);
         if (path.basename(target) === "standalone-world.json") process.exit(79);
       };
       process.argv = [process.execPath, fileURLToPath(cliUrl), "init", "--data", directory];
       await import(cliUrl);`,
        directory,
        new URL("../src/gaia/cli.mjs", import.meta.url).href,
      ],
      { timeout: 30_000 },
    ),
    { code: 79 },
  );
  const interrupted = readState(marker);
  assert.equal(interrupted.phase, "initializing");
  assert.ok(existsSync(lockFile));
  assert.equal(existsSync(path.join(directory, "gaia.sqlite")), false);

  const recovered = await cliJson(directory, "init");
  assert.equal(recovered.worldId, interrupted.worldId);
  assert.equal(readState(marker).phase, "ready");
  assert.equal(existsSync(lockFile), false);

  const live = acquireProcessLock(directory);
  try {
    const before = readState(lockFile);
    await assert.rejects(cliJson(directory, "init"), (error) =>
      /DATA_DIRECTORY_LOCKED/.test(error.stderr),
    );
    assert.deepEqual(readState(lockFile), before);
  } finally {
    live.release();
  }
  assert.deepEqual(await cliJson(directory, "init"), recovered);
});

test("Genesis recovers an initializing database left empty by WAL setup", async (t) => {
  const { directory } = tempDir(t);
  const marker = path.join(directory, "standalone-world.json");
  const file = path.join(directory, "gaia.sqlite");
  await assert.rejects(
    exec(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { DatabaseSync } from "node:sqlite";
         import { fileURLToPath } from "node:url";
         const [directory, cliUrl] = process.argv.slice(1);
         const exec = DatabaseSync.prototype.exec;
         DatabaseSync.prototype.exec = function (sql) {
           exec.call(this, sql);
           if (sql === "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL") process.exit(79);
         };
         process.argv = [process.execPath, fileURLToPath(cliUrl), "init", "--data", directory];
         await import(cliUrl);`,
        directory,
        new URL("../src/gaia/cli.mjs", import.meta.url).href,
      ],
      { timeout: 30_000 },
    ),
    { code: 79 },
  );
  const interrupted = readState(marker);
  assert.equal(interrupted.phase, "initializing");
  assert.ok(readFileSync(file).length > 0);
  const empty = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(
      empty.prepare("PRAGMA application_id").get().application_id,
      0,
    );
    assert.equal(empty.prepare("PRAGMA user_version").get().user_version, 0);
    assert.deepEqual(empty.prepare("SELECT name FROM sqlite_schema").all(), []);
  } finally {
    empty.close();
  }
  const recovered = await cliJson(directory, "init");
  assert.equal(recovered.worldId, interrupted.worldId);
  assert.equal(readState(marker).phase, "ready");
  assert.deepEqual(await cliJson(directory, "init"), recovered);
});

test("Genesis refuses to adopt a populated database during standalone initialization", async (t) => {
  const { directory } = tempDir(t);
  const file = path.join(directory, "gaia.sqlite");
  const marker = path.join(directory, "standalone-world.json");
  const record = {
    format: 1,
    phase: "initializing",
    directory: realpathSync(directory),
    worldId: randomUUID(),
  };
  writeState(marker, record);
  const foreign = new DatabaseSync(file);
  foreign.exec(
    "CREATE TABLE fixture(id INTEGER); INSERT INTO fixture VALUES(1)",
  );
  foreign.close();
  const original = readFileSync(file);
  await assert.rejects(cliJson(directory, "init"), (error) =>
    /GAIA_DATABASE_INCOMPATIBLE/.test(error.stderr),
  );
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(readState(marker), record);
});

test("Genesis refuses an empty replacement at a ready standalone authority", async (t) => {
  const { directory } = tempDir(t);
  const file = path.join(directory, "gaia.sqlite");
  const marker = path.join(directory, "standalone-world.json");
  const record = {
    format: 1,
    phase: "ready",
    directory: realpathSync(directory),
    worldId: randomUUID(),
  };
  writeState(marker, record);
  const replacement = new DatabaseSync(file);
  replacement.exec("PRAGMA journal_mode=WAL");
  replacement.close();
  const original = readFileSync(file);
  assert.ok(original.length > 0);
  await assert.rejects(cliJson(directory, "init"), (error) =>
    /GAIA_DATABASE_INCOMPATIBLE/.test(error.stderr),
  );
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(readState(marker), record);
});

test("Genesis runs in a standalone process and survives a forced process exit", async (t) => {
  const temporary = tempDir(t);
  const { directory } = temporary;
  await assert.rejects(cliJson(directory, "status"));
  assert.equal(existsSync(path.join(directory, "gaia.sqlite")), false);
  const fresh = await cliJson(directory, "init");
  assert.deepEqual(fresh.entities, []);
  assert.deepEqual(fresh.pendingRules, []);
  const kernel = new WorldKernel(path.join(directory, "gaia.sqlite"));
  seedGenesisPlant(kernel);
  kernel.close();
  const pause = randomUUID();
  await cliJson(directory, "pause", "--request-id", pause);
  const first = await openRunner(temporary);
  assert.equal(first.started.status.paused, true);
  assert.equal(first.child.kill("SIGKILL"), true);
  const [code, signal] = await first.closed;
  assert.ok(signal === "SIGKILL" || (Number.isInteger(code) && code !== 0));

  const restarted = await openRunner(temporary);
  assert.equal(restarted.started.status.paused, true);
  assert.equal(
    restarted.started.status.logicalMs,
    first.started.status.logicalMs,
  );
  await cliJson(directory, "resume", "--request-id", randomUUID());
  const flower = await pollUntil(async () => {
    const status = await cliJson(directory, "status");
    return status.entities.some(
      ({ id, state }) => id === "plant" && state.stage === "flower",
    )
      ? status
      : null;
  });
  assert.equal(flower.paused, false);
  assert.equal(flower.pendingRules.length, 0);
  const firstPage = await cliJson(
    directory,
    "events",
    "--after",
    "0",
    "--limit",
    "1",
  );
  const later = await cliJson(
    directory,
    "events",
    "--after",
    String(firstPage[0].seq),
  );
  assert.ok(later.some(({ type }) => type === "world.resumed"));
  assert.equal(later.filter(({ type }) => type === "plant.grew").length, 2);
  if (process.platform !== "win32") {
    assert.equal(restarted.child.kill("SIGTERM"), true);
    assert.deepEqual(await restarted.closed, [0, null]);
    assert.ok(
      restarted.output
        .map((line) => JSON.parse(line))
        .some(({ event }) => event === "stopped"),
    );
  }
});

test("Genesis preserves the outstanding deadline when its rule version is unknown", (t) => {
  const f = fixture(t);
  sqlite(f.file, (db) =>
    db.prepare("UPDATE scheduled_rules SET rule=?").run("plant.grow@999"),
  );
  const initial = f.world.status();
  const events = f.world.events();
  f.time.now += 2000;
  assert.throws(() => f.world.advance(), /GAIA_RULE_VERSION_UNSUPPORTED/);
  assert.deepEqual(f.world.status(), initial);
  assert.deepEqual(f.world.events(), events);

  control(f.world, "pause");
  assert.equal(f.world.status().paused, true);
  assert.deepEqual(f.world.status().pendingRules, initial.pendingRules);
  sqlite(f.file, (db) =>
    db.prepare("UPDATE scheduled_rules SET rule=?").run("plant.grow@1"),
  );
  control(f.world, "resume");
  f.world.advance();
  assert.equal(plant(f.world).state.stage, "flower");
  assert.deepEqual(
    f.world
      .events()
      .filter(({ type }) => type === "plant.grew")
      .map(({ atMs }) => atMs),
    [1000, 2000],
  );
});

test("Genesis rejects a foreign SQLite database without writing its schema", (t) => {
  const { directory } = tempDir(t);
  const file = path.join(directory, "foreign.sqlite");
  sqlite(file, (db) =>
    db.exec(
      "CREATE TABLE existing (value TEXT); INSERT INTO existing VALUES ('kept')",
    ),
  );
  assert.throws(
    () => new WorldKernel(file, { create: true }),
    /GAIA_DATABASE_INCOMPATIBLE/,
  );
  sqlite(file, (db) => {
    assert.deepEqual(
      db
        .prepare("SELECT name FROM sqlite_schema")
        .all()
        .map(({ name }) => name),
      ["existing"],
    );
    assert.equal(db.prepare("SELECT value FROM existing").get().value, "kept");
  });
});

test("Genesis records terminal version conflicts under the original request ID", (t) => {
  const f = fixture(t);
  const conflicted = moisture(2, false);
  const initial = f.world.status();
  const originalEvents = f.world.events();
  assert.throws(
    () => f.world.command("admin", conflicted),
    /GAIA_VERSION_CONFLICT/,
  );
  assert.deepEqual(f.world.status(), initial);
  assert.deepEqual(f.world.events(), originalEvents);

  f.world.command("admin", moisture(1, true));
  assert.equal(plant(f.world).version, 2);
  f.close(f.world);
  const reopened = f.connect();
  const before = reopened.events();
  assert.throws(
    () => reopened.command("admin", conflicted),
    /GAIA_VERSION_CONFLICT/,
  );
  assert.throws(
    () => reopened.command("admin", { ...conflicted, moist: true }),
    /GAIA_REQUEST_CONFLICT/,
  );
  assert.deepEqual(reopened.events(), before);
  assert.equal(plant(reopened).version, 2);
  assert.equal(plant(reopened).state.moist, true);
});

test("Genesis permits the same request after a temporary rule backlog", (t) => {
  const f = fixture(t, { batchSize: 1 });
  f.time.now += 5000;
  const input = moisture(3, false);
  assert.throws(() => f.world.command("admin", input), /GAIA_BACKLOG_PENDING/);
  assert.equal(plant(f.world).state.stage, "sprout");
  assert.ok(f.world.status().backlogMs > 0);
  const receipt = f.world.command("admin", input);
  assert.equal(receipt.status, "applied");
  assert.equal(plant(f.world).state.stage, "flower");
  assert.equal(plant(f.world).state.moist, false);
  assert.equal(f.world.status().backlogMs, 0);
  const events = f.world.events();
  assert.equal(
    events.filter(({ requestId }) => requestId === input.requestId).length,
    1,
  );
  assert.deepEqual(f.world.command("admin", input), receipt);
  assert.deepEqual(f.world.events(), events);
});

test("Genesis recovers after a process is killed inside its SQLite transaction", async (t) => {
  const f = fixture(t);
  const input = moisture(1, false);
  const status = f.world.status();
  const events = f.world.events();
  const worker = await openWorker(f, input, "before-commit");
  const exited = worker.submit();
  await pollUntil(() => existsSync(f.file + ".before-commit"));
  assert.deepEqual(f.world.status(), status);
  assert.deepEqual(f.world.events(), events);
  assert.equal(worker.child.kill("SIGKILL"), true);
  const [code, signal] = await exited;
  assert.ok(signal === "SIGKILL" || (Number.isInteger(code) && code !== 0));

  f.close(f.world);
  const reopened = f.connect();
  assert.deepEqual(reopened.status(), status);
  assert.deepEqual(reopened.events(), events);
  const receipt = reopened.command("admin", input);
  assert.equal(receipt.status, "applied");
  assert.equal(plant(reopened).version, 2);
});

test("Genesis growth rule is deterministic and leaves its input untouched", () => {
  const grow = RULES.get("plant.grow@1");
  const seed = Object.freeze({
    id: "plant",
    kind: "plant",
    version: 1,
    state: Object.freeze({ stage: "seed", moist: true }),
  });
  const first = grow(seed, 1000);
  assert.deepEqual(first, grow(structuredClone(seed), 1000));
  assert.deepEqual(first.state, { stage: "sprout", moist: true });
  assert.equal(first.next.dueMs, 2000);
  assert.deepEqual(seed.state, { stage: "seed", moist: true });

  const sprout = { ...seed, version: 2, state: first.state };
  const flower = grow(sprout, 2000);
  assert.deepEqual(flower.state, { stage: "flower", moist: true });
  assert.equal(flower.next, undefined);
  assert.deepEqual(
    grow({ ...sprout, state: { ...sprout.state, moist: false } }, 2000),
    { type: "plant.growth-blocked", payload: { reason: "dry" } },
  );
  assert.throws(
    () => grow({ ...sprout, state: flower.state }, 3000),
    /GAIA_RULE_STATE_INVALID/,
  );
});

test("Genesis runner reports a safe rule failure and resumes after repair", async (t) => {
  const f = fixture(t);
  const badRule = "invalid-rule-with-private-parameters";
  sqlite(f.file, (db) =>
    db.prepare("UPDATE scheduled_rules SET rule=?").run(badRule),
  );
  const runner = await openRunner(f);
  const diagnosticLine = await pollUntil(() =>
    runner
      .diagnostics()
      .split("\n")
      .find((line) => line.includes('"code":"GAIA_RULE_VERSION_UNSUPPORTED"')),
  );
  const diagnostic = JSON.parse(diagnosticLine);
  assert.equal(diagnostic.component, "gaia");
  assert.equal(diagnostic.code, "GAIA_RULE_VERSION_UNSUPPORTED");
  assert.equal(runner.diagnostics().includes(badRule), false);
  assert.equal(runner.diagnostics().includes(f.directory), false);
  assert.equal(runner.diagnostics().includes("kernel.mjs"), false);

  const failed = await cliJson(f.directory, "status");
  assert.equal(failed.logicalMs, 0);
  assert.equal(failed.pendingRules[0].dueMs, 1000);
  await cliJson(f.directory, "pause", "--request-id", randomUUID());
  const paused = await cliJson(f.directory, "status");
  assert.equal(paused.paused, true);
  await pollUntil(() => f.world.status().wallHighMs > paused.wallHighMs);
  assert.equal(
    runner.output.some((line) => JSON.parse(line).event === "recovered"),
    false,
  );
  sqlite(f.file, (db) =>
    db.prepare("UPDATE scheduled_rules SET rule=?").run("plant.grow@1"),
  );
  await cliJson(f.directory, "resume", "--request-id", randomUUID());
  await pollUntil(() =>
    runner.output.some((line) => JSON.parse(line).event === "recovered"),
  );
  const recovered = await cliJson(f.directory, "status");
  assert.equal(recovered.paused, false);
  assert.equal(
    recovered.entities.find(({ id }) => id === "plant").state.stage,
    "flower",
  );
  const events = await cliJson(f.directory, "events");
  const grew = events.filter(({ type }) => type === "plant.grew");
  assert.deepEqual(
    grew.map(({ atMs }) => atMs),
    [1000, 2000],
  );
});
