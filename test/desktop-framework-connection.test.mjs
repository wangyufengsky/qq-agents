import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createFrameworkConnection } from "../desktop/home/framework-connection.mjs";

const initialToken = "a".repeat(64);
const replacementToken = "b".repeat(64);

async function setup(t, listenPort) {
  const root = await mkdtemp(join(tmpdir(), "desktop-connection-"));
  const connection = createFrameworkConnection(root, listenPort);
  t.after(async () => {
    connection.close();
    await rm(root, { recursive: true, force: true });
  });
  const replace = async (name, data) => {
    const path = join(root, name);
    await writeFile(path + ".next", data);
    await rename(path + ".next", path);
  };
  return { connection, replace, root };
}

async function waitForConnection(connection, predicate) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const credentials = await connection.get();
    if (predicate(credentials)) return credentials;
    if (Date.now() >= deadline) throw Error("DESKTOP_TEST_WATCH_TIMEOUT");
    await delay(20);
  }
}

test("desktop connection shares asynchronous reads and reloads atomic replacements", async (t) => {
  const { connection, replace } = await setup(t);
  await replace("config.json", JSON.stringify({ port: 4123 }));
  await replace("desktop-home-token", initialToken);
  const [first, concurrent] = await Promise.all([
    connection.get(),
    connection.get(),
  ]);
  assert.deepEqual(first, { port: 4123, token: initialToken });
  assert.equal(concurrent, first);
  assert.equal(await connection.get(), first);

  await replace("desktop-home-token", replacementToken + "\n");
  const rotated = await waitForConnection(
    connection,
    (value) => value.token === replacementToken,
  );
  assert.equal(rotated.port, 4123);
  await replace("config.json", JSON.stringify({ port: 4321 }));
  const moved = await waitForConnection(
    connection,
    (value) => value.port === 4321,
  );
  assert.equal(moved.token, replacementToken);

  connection.invalidate(first);
  assert.equal(await connection.get(), moved);
  connection.invalidate(moved);
  const reloaded = await connection.get();
  assert.deepEqual(reloaded, moved);
  assert.notEqual(reloaded, moved);
});

test("desktop connection recovers from missing credentials with an explicit port", async (t) => {
  const { connection, replace } = await setup(t, 4123);
  await assert.rejects(connection.get(), {
    message: "DESKTOP_CONNECTION_INVALID",
  });
  await replace("desktop-home-token", initialToken);
  assert.deepEqual(await connection.get(), {
    port: 4123,
    token: initialToken,
  });
  connection.close();
  await assert.rejects(connection.get(), {
    message: "DESKTOP_CONNECTION_FAILED",
  });
});

test("manual desktop launch discovers the active generation and tracks its configuration", async (t) => {
  const { connection, replace, root } = await setup(t);
  const state = {
    format: 1,
    cutId: "c".repeat(64),
    installationId: "00000000-0000-4000-8000-000000000001",
    worldId: "00000000-0000-4000-8000-000000000002",
    phase: "open",
  };
  const relative = join("world-generations", state.cutId);
  await mkdir(join(root, relative, "gaia"), { recursive: true });
  await replace(
    join(relative, "unification-state.json"),
    JSON.stringify(state),
  );
  await replace(join(relative, "memory.sqlite"), "");
  await replace(join(relative, "gaia", "gaia.sqlite"), "");
  await replace(join(relative, "config.json"), JSON.stringify({ port: 4321 }));
  await replace("config.json", JSON.stringify({ port: 4123 }));
  await replace("desktop-home-token", initialToken);
  await replace(
    "unification-current.json",
    JSON.stringify({ ...state, configPath: null }),
  );
  assert.equal((await connection.get()).port, 4321);
  await replace(join(relative, "config.json"), JSON.stringify({ port: 5432 }));
  await waitForConnection(connection, (value) => value.port === 5432);
  await rm(join(root, "unification-current.json"));
  connection.invalidate();
  await assert.rejects(connection.get(), {
    message: "DESKTOP_CONNECTION_INVALID",
  });
});
