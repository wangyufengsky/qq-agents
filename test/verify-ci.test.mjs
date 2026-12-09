import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import {
  mkdirSync,
  writeFileSync,
  renameSync,
  rmSync,
  copyFileSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { temp } from "./helpers.mjs";

test("Verify tiers follow the checked-out PR merge and fail safe on unknown changes", (t) => {
  const root = temp(t);
  const cwd = path.join(root, "repo");
  mkdirSync(cwd);
  const selector = fileURLToPath(
    new URL("../scripts/verify-test-tier.mjs", import.meta.url),
  );
  const eventPath = path.join(root, "event.json");
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const file = (name, content) => {
    const target = path.join(cwd, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const tree = () => {
    git("add", "-A");
    return git("write-tree");
  };
  const check = (event, sha = git("rev-parse", "HEAD")) =>
    execFileSync(process.execPath, [selector], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: event,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_SHA: sha,
      },
    }).trim();

  git("init", "--quiet");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@users.noreply.github.com");
  git("config", "commit.gpgsign", "false");
  const paths = [
    ["src/core/conversations.mjs", "full"],
    ["src/core/policy.mjs", "full"],
    ["src/core/functional-contracts.mjs", "full"],
    ["src/core/functional-agents.mjs", "full"],
    ["src/gaia/ecology-rule-tables.mjs", "full"],
    ["src/home/astral-pet-assets.mjs", "full"],
    ["public/home-space/astral-map-view.mjs", "cross-platform"],
    ["public/style.css", "cross-platform"],
    ["src/gaia/astral-workshop-npcs.mjs", "cross-platform"],
  ];
  for (const [name] of paths) file(name, "before");
  file("src/core/scheduler.mjs", "scheduler");
  const base = git("commit-tree", tree(), "-m", "base");
  const prEvent = (mergeTree, draft = false) => {
    const head = git("commit-tree", mergeTree, "-p", base, "-m", "head");
    const merge = git(
      "commit-tree",
      mergeTree,
      "-p",
      base,
      "-p",
      head,
      "-m",
      "merge",
    );
    git("update-ref", "HEAD", merge);
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: { draft, base: { sha: base }, head: { sha: head } },
      }),
    );
  };

  for (const [name, tier] of paths) {
    file(name, "after");
    prEvent(tree());
    assert.equal(git("diff", "--name-only", base, "HEAD"), name);
    assert.equal(check("pull_request"), "tier=" + tier, name);
    file(name, "before");
  }

  file("public/home-space/astral-map-view.mjs", "map");
  file("src/gaia/astral-workshop-npcs.mjs", "workshop");
  for (let i = 0; i < 301; i++) file(`public/fixture-${i}.css`, "style");
  const ordinary = tree();
  prEvent(ordinary);
  assert.equal(check("pull_request"), "tier=cross-platform");
  for (const event of ["push", "schedule", "workflow_dispatch", "unknown"])
    assert.equal(check(event), "tier=full");
  assert.equal(check("pull_request", base), "tier=full");
  prEvent(ordinary, true);
  assert.equal(check("pull_request"), "tier=full");
  renameSync(
    path.join(cwd, "src/core/scheduler.mjs"),
    path.join(cwd, "public/scheduler.mjs"),
  );
  prEvent(tree());
  assert.equal(check("pull_request"), "tier=full");
  rmSync(path.join(cwd, "public/scheduler.mjs"));
  prEvent(tree());
  assert.equal(check("pull_request"), "tier=full");
  file("src/core/scheduler.mjs", "scheduler");
  file("src/memory/export.mjs", "restore");
  prEvent(tree());
  assert.equal(check("pull_request"), "tier=full");
  rmSync(eventPath);
  assert.equal(check("pull_request"), "tier=full");
});

test("Windows preflight requires the exact cleanup case to pass", (t) => {
  const cwd = temp(t);
  const preflight = "home-browser-cleanup-windows-preflight.browser.mjs";
  copyFileSync(new URL(preflight, import.meta.url), path.join(cwd, preflight));
  const name =
    "native owned browser tree cleans descendants on browser-exit-open-cdp";
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  for (const [fixture, expected] of [
    [`test(${JSON.stringify(name)}, () => {});`, 0],
    [`test(${JSON.stringify(name + " renamed")}, () => {});`, 1],
    [`test.skip(${JSON.stringify(name)}, () => {});`, 1],
    [`test.todo(${JSON.stringify(name)}, () => {});`, 1],
    [`test(${JSON.stringify(name)}, () => { throw Error("fixture"); });`, 1],
  ]) {
    writeFileSync(
      path.join(cwd, "home-browser-process.test.mjs"),
      `import test from "node:test";\n${fixture}\n`,
    );
    const result = spawnSync(process.execPath, [path.join(cwd, preflight)], {
      encoding: "utf8",
      env,
    });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    if (expected)
      assert.match(result.stderr, /Required browser cleanup case did not pass/);
  }
});
