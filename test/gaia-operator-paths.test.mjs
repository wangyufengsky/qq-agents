import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { acquireProcessLock } from "../src/core/process-lifecycle.mjs";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { generationRoot } from "../src/gaia/generation.mjs";
import { bindPersonalWorldGeneration } from "../src/gaia/host-identity.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { applyWorldDomainBatches } from "../src/gaia/migration-domains.mjs";
import { migrateInputBaselines } from "../src/memory/input-state.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { config, temp } from "./helpers.mjs";

function setup(t) {
  const root = temp(t);
  const binding = {
    cutId: "a".repeat(64),
    installationId: randomUUID(),
    worldId: randomUUID(),
  };
  const active = generationRoot(root, binding.cutId);
  fs.mkdirSync(path.join(active, "gaia"), { recursive: true });
  const policy = config(1);
  policy.globalPaused = false;
  const configFile = path.join(active, "config.json");
  fs.writeFileSync(configFile, JSON.stringify(policy));
  const personalFile = path.join(active, "memory.sqlite");
  const worldFile = path.join(active, "gaia", "gaia.sqlite");
  const memory = new MemoryStore(personalFile);
  const received = memory.bind("agent-0").append({
    dedupe: "fixture:operator-history",
    conversation: "group:20000",
    connectionId: "qq-0",
    kind: "message.received",
    direction: "in",
    senderId: "30000",
    body: "Fixture old input",
    payload: {
      trustedInput: true,
      accountId: "10000",
      messageNamespace: "onebot",
    },
  });
  migrateInputBaselines(memory.db, "agent-0", "import");
  withImmediateTransaction(memory.db, () =>
    bindPersonalWorldGeneration(memory.db, binding),
  );
  const world = new WorldKernel(worldFile, { create: true, clock: () => 100 });
  world.initialize(binding.worldId);
  applyWorldDomainBatches(memory.db, null, world.db, binding);
  world.close();
  memory.close();
  const marker = { format: 1, phase: "open", ...binding };
  fs.writeFileSync(
    path.join(active, "unification-state.json"),
    JSON.stringify(marker),
  );
  fs.writeFileSync(
    path.join(root, "unification-current.json"),
    JSON.stringify({
      ...marker,
      configPath: path.join(root, "old-external", "config.json"),
    }),
  );
  fs.mkdirSync(path.join(root, "gaia"));
  const cold = new Map([
    [path.join(root, "config.json"), "cold config"],
    [path.join(root, "old-external", "config.json"), "cold external config"],
    [path.join(root, "memory.sqlite"), "cold memory"],
    [path.join(root, "gaia", "gaia.sqlite"), "cold world"],
  ]);
  fs.mkdirSync(path.join(root, "old-external"));
  for (const [file, value] of cold) fs.writeFileSync(file, value);
  const assertCold = () => {
    for (const [file, value] of cold)
      assert.equal(fs.readFileSync(file, "utf8"), value);
  };
  const run = (script, args) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../scripts/" + script, import.meta.url)),
        ...args,
      ],
      { encoding: "utf8", timeout: 15000 },
    );
  const manifest = path.join(root, "manifest.json");
  const confirm = path.join(root, "approval.json");
  const input = (action, name = manifest) =>
    run("input-state-preflight.mjs", [
      action,
      "--data",
      root,
      "--manifest",
      name,
      ...(action === "apply" ? ["--confirm", confirm] : []),
    ]);
  return {
    root,
    active,
    binding,
    received,
    configFile,
    personalFile,
    worldFile,
    assertCold,
    input,
    manifest,
    confirm,
  };
}

test("online input preview and offline writers use the published generation under their control root", (t) => {
  const f = setup(t);
  const controlLock = acquireProcessLock(f.root);
  try {
    const preview = f.input("preview");
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(f.input("apply").stderr, /DATA_DIRECTORY_LOCKED/);
  } finally {
    controlLock.release();
  }
  const plan = JSON.parse(fs.readFileSync(f.manifest, "utf8"));
  assert.deepEqual(plan.generation, f.binding);
  assert.deepEqual(plan.scopes[0].scope, [
    "agent-0",
    "qq-0",
    "10000",
    "group:20000",
    "onebot",
  ]);
  fs.writeFileSync(
    f.confirm,
    JSON.stringify({
      manifestDigest: plan.digest,
      choices: [
        {
          scope: plan.scopes[0].scope,
          closedThrough: f.received.seq,
          reason: "Fixture review",
        },
      ],
    }),
  );
  const { generation: _generation, digest: _digest, ...plain } = plan;
  const plainDigest = createHash("sha256")
    .update(JSON.stringify(plain))
    .digest("hex");
  const legacyPlan = path.join(f.root, "legacy-manifest.json");
  fs.writeFileSync(
    legacyPlan,
    JSON.stringify({ ...plain, digest: plainDigest }),
  );
  const approval = JSON.parse(fs.readFileSync(f.confirm, "utf8"));
  fs.writeFileSync(
    f.confirm,
    JSON.stringify({ ...approval, manifestDigest: plainDigest }),
  );
  assert.match(
    f.input("apply", legacyPlan).stderr,
    /INPUT_BASELINE_MANIFEST_INVALID/,
  );
  fs.writeFileSync(f.confirm, JSON.stringify(approval));
  const applied = f.input("apply");
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).applied, 1);
  f.assertCold();
  assert.equal(fs.existsSync(path.join(f.root, "process.lock")), false);
});

test("the input operator CLI refuse a mismatched or lost published pair before changing policy", (t) => {
  const f = setup(t);
  const original = fs.readFileSync(f.configFile);
  const world = new DatabaseSync(f.worldFile);
  world.exec("UPDATE world_import_batches SET installation_id='foreign'");
  world.close();
  assert.match(f.input("preview").stderr, /GAIA_HABITAT_MIGRATION_CONFLICT/);
  assert.match(f.input("apply").stderr, /GAIA_HABITAT_MIGRATION_CONFLICT/);
  assert.equal(fs.existsSync(f.manifest), false);
  fs.renameSync(f.personalFile, f.personalFile + ".moved");
  assert.match(f.input("preview").stderr, /GAIA_HABITAT_MIGRATION_CONFLICT/);
  assert.match(f.input("apply").stderr, /GAIA_HABITAT_MIGRATION_CONFLICT/);
  assert.equal(fs.existsSync(f.personalFile), false);
  assert.deepEqual(fs.readFileSync(f.configFile), original);
  f.assertCold();
  assert.equal(fs.existsSync(path.join(f.root, "process.lock")), false);
});

test("operator preview and apply retain the personal database version boundary in the published generation", (t) => {
  const f = setup(t);
  const personal = new DatabaseSync(f.personalFile);
  personal.exec("PRAGMA user_version=999");
  personal.close();
  assert.match(
    f.input("preview").stderr,
    /INPUT_BASELINE_UPGRADED_COPY_REQUIRED/,
  );
  assert.match(
    f.input("apply").stderr,
    /INPUT_BASELINE_UPGRADED_COPY_REQUIRED/,
  );
  assert.equal(fs.existsSync(f.manifest), false);
  f.assertCold();
});
