import { acquireProcessLock } from "../src/core/process-lifecycle.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  renameSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function cli(...args) {
  return spawnSync(process.execPath, args, {
    encoding: "utf8",
    timeout: 30000,
  });
}

test("the pack CLI validates offline, installs in an existing isolated world and retains a retired version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gaia-pack-cli-"));
  t.after(() =>
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    }),
  );
  const pack = (...args) => cli("scripts/gaia-packs.mjs", ...args);
  const manifest = "src/gaia/packs/rose.json";
  const verify = pack("verify", "--manifest", manifest);
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(existsSync(join(dir, "gaia.sqlite")), false);
  const install = () => pack("install", "--data", dir, "--manifest", manifest);
  assert.notEqual(install().status, 0);
  assert.equal(existsSync(join(dir, "gaia.sqlite")), false);
  const init = cli("src/gaia/cli.mjs", "init", "--data", dir);
  assert.equal(init.status, 0, init.stderr);
  const result = install();
  assert.equal(result.status, 0, result.stderr);
  const list = () => pack("list", "--data", dir);
  const enabled = list();
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.match(enabled.stdout, /rose/);
  assert.equal(install().status, 0);
  assert.deepEqual(JSON.parse(list().stdout), JSON.parse(enabled.stdout));
  const source = JSON.parse(readFileSync(manifest, "utf8"));
  const retired = pack(
    "retire",
    "--pack",
    source.packId,
    "--version",
    String(source.version),
    "--data",
    dir,
  );
  assert.equal(retired.status, 0, retired.stderr);
  assert.notDeepEqual(JSON.parse(list().stdout), JSON.parse(enabled.stdout));
  assert.match(list().stdout, /rose/);
  const malformed = join(dir, "broken.json");
  writeFileSync(malformed, "{invalid");
  const invalid = pack("verify", "--manifest", malformed);
  assert.notEqual(invalid.status, 0);
  assert.equal(JSON.parse(invalid.stderr).code, "GAIA_INVALID_ARGUMENTS");
});

test("a registered independent authority cannot regenerate a lost database", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gaia-solo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const initialize = () => cli("src/gaia/cli.mjs", "init", "--data", dir);
  assert.equal(initialize().status, 0);
  const live = acquireProcessLock(dir);
  try {
    const denied = cli(
      "src/gaia/cli.mjs",
      "pause",
      "--data",
      dir,
      "--request-id",
      "test-lock",
    );
    assert.match(denied.stderr, /DATA_DIRECTORY_LOCKED/);
  } finally {
    live.release();
  }
  renameSync(join(dir, "gaia.sqlite"), join(dir, "preserved.sqlite"));
  assert.notEqual(initialize().status, 0);
  assert.equal(existsSync(join(dir, "gaia.sqlite")), false);
  writeFileSync(join(dir, "gaia.sqlite"), "");
  assert.notEqual(initialize().status, 0);
  assert.equal(readFileSync(join(dir, "gaia.sqlite")).length, 0);
});
