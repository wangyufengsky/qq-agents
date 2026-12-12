import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { pressure } from "../.githooks/cleanup.mjs";

const script = fileURLToPath(
  new URL("../.githooks/cleanup.mjs", import.meta.url),
);
function fixture(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "main"),
    tree = path.join(root, "extra checkout");
  fs.mkdirSync(cwd);
  const git = (...args) =>
    execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@users.noreply.github.com");
  git("config", "commit.gpgsign", "false");
  git("config", "core.hooksPath", path.join(root, "no-hooks"));
  fs.writeFileSync(path.join(cwd, ".gitignore"), "node_modules/\n*.db\n");
  git("add", ".gitignore");
  git("commit", "-m", "init");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("worktree", "add", "-b", "topic", tree);
  const cli = (...args) =>
    spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
  return { cwd, tree, root, git, cli };
}
test("free space warnings use binary units and both thresholds", () => {
  const gib = 1024 ** 3;
  assert.equal(pressure(30 * gib), "正常");
  assert.equal(pressure(30 * gib - 1), "空间提醒");
  assert.equal(pressure(20 * gib), "空间提醒");
  assert.equal(pressure(20 * gib - 1), "优先清理");
});
test("the read-only report protects locked, ignored, dirty and unmerged worktrees", (t) => {
  const { cli, tree, git, cwd } = fixture(t);
  assert.match(cli().stdout, /已合并/);
  const ignored = path.join(tree, "private.db");
  fs.writeFileSync(ignored, "fixture");
  assert.match(cli().stdout, /忽略文件/);
  assert.notEqual(cli("--summary", "--remove-worktree", tree).status, 0);
  assert.notEqual(cli("--remove-worktree", cwd).status, 0);
  assert.equal(fs.readFileSync(ignored, "utf8"), "fixture");
  fs.unlinkSync(ignored);
  fs.appendFileSync(path.join(tree, ".gitignore"), "temp\n");
  assert.match(cli().stdout, /有修改/);
  git("-C", tree, "commit", "-am", "topic");
  assert.match(cli().stdout, /未合并/);
  git("worktree", "lock", tree);
  assert.match(cli().stdout, /锁定/);
  assert.ok(fs.existsSync(tree));
});
test("summary hides paths, detailed report separates rollback, historical references and review items", (t) => {
  const { cli, git, root, tree } = fixture(t);
  const app = path.join(root, "app space");
  const info = {
    codeRoot: path.join(app, "releases", "running"),
    rollbackRoot: path.join(app, "releases", "prior"),
    backupRoot: path.join(app, "backups", "snapshot"),
    history: path.join(app, "releases", "history"),
  };
  for (const dir of [
    ...Object.values(info),
    path.join(app, "data"),
    path.join(app, "releases", "older"),
  ])
    fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(app, "releases", "legacy"));
  fs.writeFileSync(
    path.join(info.backupRoot, "deployment.json"),
    JSON.stringify({ oldVersion: "legacy" }),
  );
  const record = path.join(app, "data", "deployment.json");
  fs.writeFileSync(record, JSON.stringify(info));
  git("config", "--local", "qqagents.deploymentRoot", app);
  const summary = cli("--summary");
  assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stdout, /发布目录 5，备份 1/);
  assert.ok(!summary.stdout.includes("app space"));
  const report = cli().stdout;
  for (const name of ["running", "prior", "snapshot"])
    assert.match(report, new RegExp("保留 .*" + name));
  assert.match(report, /记录引用 .*history/);
  assert.match(report, /记录引用 .*legacy/);
  assert.match(report, /待复核.*older/);
  fs.writeFileSync(record, JSON.stringify({ ...info, rollbackRoot: tree }));
  assert.notEqual(cli("--remove-worktree", tree).status, 0);
  assert.ok(fs.existsSync(tree));
  fs.writeFileSync(record, "{");
  const invalid = cli();
  assert.notEqual(invalid.status, 0);
  assert.doesNotMatch(invalid.stdout, /待复核/);
  assert.ok(fs.existsSync(info.backupRoot));
});
test(
  "removal needs a successful process scan and rejects occupied and ignored files",
  { skip: process.platform === "win32" },
  (t) => {
    const { git, tree, cwd, root } = fixture(t);
    // Use a controlled process listing, independent of host processes and permissions.
    const stub = path.join(root, "lsof");
    const remove = () =>
      spawnSync(process.execPath, [script, "--remove-worktree", tree], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: root + path.delimiter + process.env.PATH,
          TEST_BUSY: tree,
        },
      });
    fs.writeFileSync(stub, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    assert.match(remove().stderr, /无法确认进程/);
    fs.writeFileSync(
      stub,
      '#!/bin/sh\nprintf "p1\\000n%s\\000n%s/file\\000" "$PWD" "$TEST_BUSY"\n',
    );
    assert.match(remove().stderr, /仍在使用/);
    fs.writeFileSync(stub, '#!/bin/sh\nprintf "p1\\000n%s\\000" "$PWD"\n');
    const app = path.join(root, "app");
    fs.mkdirSync(path.join(app, "data"), { recursive: true });
    fs.writeFileSync(
      path.join(app, "data", "deployment.json"),
      JSON.stringify({ codeRoot: app, rollbackRoot: tree, backupRoot: app }),
    );
    git("config", "--local", "qqagents.deploymentRoot", app);
    assert.match(remove().stderr, /部署目录重叠/);
    git("config", "--local", "--unset", "qqagents.deploymentRoot");
    const db = path.join(tree, "local.db");
    fs.writeFileSync(db, "fixture");
    assert.match(remove().stderr, /忽略文件/);
    fs.unlinkSync(db);
    fs.mkdirSync(path.join(tree, "node_modules"));
    fs.writeFileSync(path.join(tree, "node_modules", "fixture"), "fixture");
    const result = remove();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(tree), false);
    assert.equal(git("rev-parse", "topic"), git("rev-parse", "main"));
  },
);

test("minimal launcher records keep unclassified releases and backups without blocking inventory", (t) => {
  const { cli, root, git } = fixture(t);
  const app = path.join(root, "deploy");
  const codeRoot = path.join(app, "releases", "active");
  for (const dir of [
    codeRoot,
    path.join(app, "releases", "old"),
    path.join(app, "backups", "prior"),
    path.join(app, "data"),
  ])
    fs.mkdirSync(dir, { recursive: true });
  git("config", "--local", "qqagents.deploymentRoot", app);
  const file = path.join(app, "data", "deployment.json");
  fs.writeFileSync(file, JSON.stringify({ codeRoot, managedUpdates: true }));
  const summary = cli("--summary");
  assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stdout, /发布目录 2，备份 1/);
  assert.match(summary.stdout, /回滚和备份信息不完整/);
  const report = cli();
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /保留 .*active/);
  assert.match(report.stdout, /信息未知，保留 .*old/);
  assert.match(report.stdout, /信息未知，保留 .*prior/);
  assert.doesNotMatch(report.stdout, /待复核/);
  fs.writeFileSync(file, JSON.stringify({ codeRoot, backupRoot: "relative" }));
  assert.notEqual(cli("--summary").status, 0);
});
