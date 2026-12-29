import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { validateConfig } from "../src/core/config.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { configImpact } from "../src/core/config-impact.mjs";
import { subjectMaterials } from "../src/core/subject-materials.mjs";
import { createServer } from "../src/server.mjs";
import { dispatchTool } from "../src/tools/index.mjs";
import { safeToolFailure } from "../src/tools/errors.mjs";
import { toolAvailable } from "../src/tools/catalog.mjs";
import { WORKSPACE_TOOLS } from "../src/workspace/policy.mjs";
import { unifiedDiff } from "../src/workspace/diff.mjs";
import { FileStore } from "../src/tools/files.mjs";
import { config, fixture, temp } from "./helpers.mjs";

function makeWorkspaceDir(t, prefix = "qq-ws-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFixtureWithWorkspace(t, wsOverrides = {}) {
  const wsDir = makeWorkspaceDir(t);
  const cfg = config(2);
  cfg.gaia = { ...cfg.gaia, avatarRoles: ["agent-0"] };
  cfg.desktopHome = { ...cfg.desktopHome, enabled: true };
  cfg.agents[0].subject = { ...cfg.agents[0].subject, enabled: true };
  cfg.agents[0].files = {
    enabled: true,
    download: true,
    receive: true,
    send: true,
    create: true,
    delete: false,
    maxBytes: 1024 * 1024,
    maxTotalBytes: 5 * 1024 * 1024,
    maxFiles: 20,
    localRoots: [],
  };
  cfg.sharedWorkspaces = [
    {
      id: "studio",
      name: "共同创作室",
      description: "一起写短篇故事。",
      root: wsDir,
      enabled: true,
      roles: [],
      scopes: ["subject", "desktop", "world", "qq"],
      allowDelete: false,
      allowImportAsset: true,
      maxFileBytes: 1024 * 1024,
      ...wsOverrides,
    },
  ];
  const f = fixture(t, { cfg });
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  return { ...f, wsDir };
}

test("sharedWorkspaces config validation and default compatibility", (t) => {
  const wsDir = makeWorkspaceDir(t);
  const base = config(2);
  // Default omits sharedWorkspaces and validates to []
  assert.deepEqual(base.sharedWorkspaces, []);

  // Valid workspace
  const valid = validateConfig({
    ...base,
    sharedWorkspaces: [
      {
        id: "novel",
        name: "小说工坊",
        root: wsDir,
      },
    ],
  });
  assert.equal(valid.sharedWorkspaces.length, 1);
  assert.deepEqual(valid.sharedWorkspaces[0].scopes, [
    "subject",
    "desktop",
    "world",
    "qq",
  ]);
  assert.equal(valid.sharedWorkspaces[0].allowDelete, false);
  assert.equal(valid.sharedWorkspaces[0].allowImportAsset, true);

  // Duplicate ID rejected
  assert.throws(
    () =>
      validateConfig({
        ...base,
        sharedWorkspaces: [
          { id: "dup", name: "A", root: wsDir },
          { id: "dup", name: "B", root: wsDir },
        ],
      }),
    /DUPLICATE_ID/,
  );

  // Unknown role rejected
  assert.throws(
    () =>
      validateConfig({
        ...base,
        sharedWorkspaces: [
          { id: "w1", name: "A", root: wsDir, roles: ["ghost"] },
        ],
      }),
    /INVALID_REFERENCE/,
  );

  // Relative root rejected
  assert.throws(() =>
    validateConfig({
      ...base,
      sharedWorkspaces: [{ id: "w1", name: "A", root: "relative/dir" }],
    }),
  );

  // configImpact flags affected agents when workspace permission narrows
  const before = valid;
  const after = validateConfig({
    ...base,
    sharedWorkspaces: [
      { id: "novel", name: "小说工坊", root: wsDir, roles: ["agent-0"] },
    ],
  });
  const impact = configImpact(before, after);
  assert.ok(impact.agentIds.has("agent-0"));
  assert.ok(impact.agentIds.has("agent-1"));

  // Description-only change does not cancel turns
  const afterDesc = validateConfig({
    ...base,
    sharedWorkspaces: [
      { id: "novel", name: "新名字", description: "新说明", root: wsDir },
    ],
  });
  assert.equal(configImpact(before, afterDesc).agentIds.size, 0);
});

test("security boundaries reject traversal, symlinks, hardlinks, .git, sensitive files, bad roots, and credentials", async (t) => {
  const { runtime, root, wsDir } = makeFixtureWithWorkspace(t);
  const ctx = runtime.makeContext("agent-0", "@subject");

  // Traversal & blocked names
  for (const badPath of [
    "../escape.txt",
    "/etc/passwd",
    "a\\b.txt",
    ".git/config",
    ".GIT/config",
    ".ssh/id_rsa",
    ".env",
    ".env.local",
    "sub/secrets.json",
    "admin-token",
    "keys/server.pem",
    "keys/private.key",
  ]) {
    await assert.rejects(
      dispatchTool(runtime, ctx, "workspace_write", {
        action: "create",
        workspaceId: "studio",
        path: badPath,
        text: "hello",
      }),
      /WORKSPACE_PATH_DENIED/,
      `expected ${badPath} to be rejected`,
    );
  }

  // Symlink escape rejected
  const outsideFile = path.join(temp(t), "outside.txt");
  fs.writeFileSync(outsideFile, "secret");
  fs.symlinkSync(outsideFile, path.join(wsDir, "link.txt"));
  await assert.rejects(
    dispatchTool(runtime, ctx, "workspace_read", {
      workspaceId: "studio",
      path: "link.txt",
    }),
    /WORKSPACE_PATH_DENIED/,
  );

  // Hardlink rejected
  const target = path.join(wsDir, "orig.txt");
  fs.writeFileSync(target, "original");
  fs.linkSync(target, path.join(wsDir, "hard.txt"));
  await assert.rejects(
    dispatchTool(runtime, ctx, "workspace_read", {
      workspaceId: "studio",
      path: "hard.txt",
    }),
    /WORKSPACE_PATH_DENIED/,
  );

  // Forbidden roots rejected
  assert.throws(
    () => runtime.workspaces.validateRoot(os.homedir()),
    /WORKSPACE_PATH_DENIED/,
  );
  assert.throws(
    () => runtime.workspaces.validateRoot(root),
    /WORKSPACE_PATH_DENIED/,
  );
  assert.throws(
    () => runtime.workspaces.validateRoot(runtime.files.root),
    /WORKSPACE_PATH_DENIED/,
  );

  // Credential filter blocks writing capability token into workspace
  await assert.rejects(
    dispatchTool(runtime, ctx, "workspace_write", {
      action: "create",
      workspaceId: "studio",
      path: "leak.md",
      text: `token=${ctx.token}`,
    }),
    /CAPABILITY_EXFILTRATION_BLOCKED/,
  );

  // Listing hides .git and sensitive entries and symlinks
  fs.mkdirSync(path.join(wsDir, ".git"));
  fs.writeFileSync(path.join(wsDir, ".git", "HEAD"), "ref: refs/heads/main");
  fs.writeFileSync(path.join(wsDir, ".env"), "SECRET=1");
  const listed = await dispatchTool(runtime, ctx, "workspace_list", {
    workspaceId: "studio",
  });
  const names = listed.items.map((x) => x.name);
  assert.ok(!names.includes(".git"));
  assert.ok(!names.includes(".env"));
  assert.ok(!names.includes("link.txt"));
  assert.ok(!names.includes("hard.txt"));
});

test("multi-agent collaboration, optimistic locking, patch, rename, idempotency, import_asset, and delete gating", async (t) => {
  const { runtime } = makeFixtureWithWorkspace(t, { allowDelete: false });
  const ctxA = runtime.makeContext("agent-0", "@subject");
  const ctxB = runtime.makeContext("agent-1", "group:20000");

  // Agent A lists workspaces and creates a story
  const wsList = await dispatchTool(runtime, ctxA, "workspace_list", {});
  assert.equal(wsList.workspaces.length, 1);
  assert.equal(wsList.workspaces[0].id, "studio");
  assert.ok(wsList.notice);

  const created = await dispatchTool(runtime, ctxA, "workspace_write", {
    action: "create",
    workspaceId: "studio",
    path: "stories/ch1.md",
    text: "# 第一章\n\n夜雨敲窗，灯火微亮。\n",
    summary: "起笔第一章",
    requestId: "req-create-1",
  });
  assert.equal(created.action, "create");
  assert.equal(created.actor.name, "角色0");

  // Idempotent replay with same requestId
  const replayed = await dispatchTool(runtime, ctxA, "workspace_write", {
    action: "create",
    workspaceId: "studio",
    path: "stories/ch1.md",
    text: "# 第一章\n\n夜雨敲窗，灯火微亮。\n",
    summary: "起笔第一章",
    requestId: "req-create-1",
  });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.etag, created.etag);
  assert.equal(replayed.editId, created.editId);

  // Conflicting payload with same requestId
  await assert.rejects(
    dispatchTool(runtime, ctxA, "workspace_write", {
      action: "create",
      workspaceId: "studio",
      path: "stories/other.md",
      text: "different",
      requestId: "req-create-1",
    }),
    /WORKSPACE_REQUEST_CONFLICT/,
  );

  // Agent B reads and searches
  const readB = await dispatchTool(runtime, ctxB, "workspace_read", {
    workspaceId: "studio",
    path: "stories/ch1.md",
  });
  assert.equal(readB.etag, created.etag);
  assert.equal(readB.lastActor.name, "角色0");
  assert.equal(readB.contentRead, true);
  assert.equal(readB.nextOffset, null);

  const searchB = await dispatchTool(runtime, ctxB, "workspace_read", {
    workspaceId: "studio",
    path: "stories/ch1.md",
    query: "夜雨",
  });
  assert.equal(searchB.matchCount, 1);
  assert.equal(searchB.matches[0].line, 3);

  // Agent B patches using current etag
  const patched = await dispatchTool(runtime, ctxB, "workspace_write", {
    action: "patch",
    workspaceId: "studio",
    path: "stories/ch1.md",
    baseEtag: readB.etag,
    oldText: "灯火微亮。",
    newText: "灯火微亮，桌上摊着旧地图。",
    summary: "补充旧地图线索",
  });
  assert.equal(patched.actor.name, "角色1");
  assert.notEqual(patched.etag, readB.etag);

  // Agent A attempts stale edit and receives structured conflict metadata
  let conflictErr;
  try {
    await dispatchTool(runtime, ctxA, "workspace_write", {
      action: "edit",
      workspaceId: "studio",
      path: "stories/ch1.md",
      baseEtag: created.etag,
      text: "# stale overwrite",
    });
  } catch (err) {
    conflictErr = err;
  }
  assert.ok(conflictErr);
  const safe = safeToolFailure(conflictErr);
  assert.equal(safe.code, "WORKSPACE_REVISION_CONFLICT");
  assert.equal(safe.latestEtag, patched.etag);
  assert.equal(safe.lastActor.name, "角色1");

  // Patch ambiguity / missing
  await assert.rejects(
    dispatchTool(runtime, ctxA, "workspace_write", {
      action: "patch",
      workspaceId: "studio",
      path: "stories/ch1.md",
      baseEtag: patched.etag,
      oldText: "不存在的句子",
      newText: "替换",
    }),
    /WORKSPACE_PATCH_NOT_FOUND/,
  );

  // mkdir & rename
  await dispatchTool(runtime, ctxA, "workspace_write", {
    action: "mkdir",
    workspaceId: "studio",
    path: "drafts",
  });
  const renamed = await dispatchTool(runtime, ctxA, "workspace_write", {
    action: "rename",
    workspaceId: "studio",
    path: "stories/ch1.md",
    toPath: "drafts/ch1.md",
    baseEtag: patched.etag,
    summary: "移入草稿箱",
  });
  assert.equal(renamed.toPath, "drafts/ch1.md");

  // History queried at the new path includes the rename entry
  const renamedHist = await dispatchTool(runtime, ctxA, "workspace_history", {
    workspaceId: "studio",
    path: "drafts/ch1.md",
  });
  assert.ok(renamedHist.items.some((e) => e.action === "rename"));

  // import_asset: public file allowed, protected file denied
  const publicMeta = runtime.files.put(
    "agent-0",
    Buffer.from("setting: lighthouse"),
    "world.txt",
    runtime.config.agents[0].files,
    { kind: "generated-text", conversation: "@subject" },
  );
  const imported = await dispatchTool(runtime, ctxA, "workspace_write", {
    action: "import_asset",
    workspaceId: "studio",
    path: "assets/world.txt",
    fileId: publicMeta.fileId,
    summary: "导入设定稿",
  });
  assert.equal(imported.action, "import_asset");

  const protectedMeta = runtime.files.put(
    "agent-0",
    Buffer.from("ops secret"),
    "ops.txt",
    runtime.config.agents[0].files,
    { kind: "generated-text", conversation: "@work:t1" },
    true,
  );
  await assert.rejects(
    dispatchTool(runtime, ctxA, "workspace_write", {
      action: "import_asset",
      workspaceId: "studio",
      path: "assets/ops.txt",
      fileId: protectedMeta.fileId,
    }),
    /(?:WORKSPACE_SOURCE_DENIED|RECALL_SOURCE_NOT_ALLOWED)/,
  );

  // Delete disabled when allowDelete=false
  assert.equal(
    toolAvailable(
      runtime.config.agents[0],
      "workspace_delete",
      "@subject",
      runtime.config,
    ),
    false,
  );
  await assert.rejects(
    dispatchTool(runtime, ctxA, "workspace_delete", {
      workspaceId: "studio",
      path: "drafts/ch1.md",
      baseEtag: patched.etag,
    }),
    /TOOL_DISABLED|WORKSPACE_DELETE_DISABLED/,
  );

  // History contains edits in reverse order with diffs
  const hist = await dispatchTool(runtime, ctxA, "workspace_history", {
    workspaceId: "studio",
    includeDiff: true,
  });
  assert.ok(hist.total >= 4);
  assert.ok(
    hist.items.some((e) => e.action === "patch" && e.diff?.includes("+")),
  );
  assert.ok(hist.items.some((e) => e.actor.name === "角色0"));
  assert.ok(hist.items.some((e) => e.actor.name === "角色1"));
});

test("external disk changes are auto-attributed to administrator with diff and block stale agent edits", async (t) => {
  const { runtime, wsDir } = makeFixtureWithWorkspace(t, { allowDelete: true });
  const ctxA = runtime.makeContext("agent-0", "@subject");

  // External file created before any tool saw it
  const extPath = path.join(wsDir, "outline.md");
  fs.writeFileSync(extPath, "第一幕：海边\n第二幕：灯塔\n");

  const read1 = await dispatchTool(runtime, ctxA, "workspace_read", {
    workspaceId: "studio",
    path: "outline.md",
  });
  assert.equal(read1.lastActor.type, "administrator");
  assert.equal(read1.lastActor.name, "管理员");

  // Agent edits once
  const edited = await dispatchTool(runtime, ctxA, "workspace_write", {
    action: "edit",
    workspaceId: "studio",
    path: "outline.md",
    baseEtag: read1.etag,
    text: "第一幕：海边\n第二幕：旧灯塔\n",
  });
  assert.equal(edited.actor.name, "角色0");

  // External edit directly on disk
  fs.writeFileSync(extPath, "第一幕：港口\n第二幕：旧灯塔\n第三幕：归航\n");

  // Agent tries stale edit -> rejected with conflict pointing to 管理员
  let err;
  try {
    await dispatchTool(runtime, ctxA, "workspace_write", {
      action: "edit",
      workspaceId: "studio",
      path: "outline.md",
      baseEtag: edited.etag,
      text: "should conflict",
    });
  } catch (e) {
    err = e;
  }
  const safe = safeToolFailure(err);
  assert.equal(safe.code, "WORKSPACE_REVISION_CONFLICT");
  assert.equal(safe.lastActor.name, "管理员");

  // Verify external_edit diff captured properly
  const hist = await dispatchTool(runtime, ctxA, "workspace_history", {
    workspaceId: "studio",
    path: "outline.md",
  });
  const extEdit = hist.items.find((i) => i.action === "external_edit");
  assert.ok(extEdit);
  assert.equal(extEdit.actor.name, "管理员");
  assert.match(extEdit.diff, /-第一幕：海边/);
  assert.match(extEdit.diff, /\+第一幕：港口/);
  assert.match(extEdit.diff, /\+第三幕：归航/);

  // External delete detected on listDir
  fs.unlinkSync(extPath);
  await dispatchTool(runtime, ctxA, "workspace_list", {
    workspaceId: "studio",
  });
  const histAfterDel = await dispatchTool(runtime, ctxA, "workspace_history", {
    workspaceId: "studio",
    path: "outline.md",
  });
  assert.equal(histAfterDel.items[0].action, "external_delete");
  assert.equal(histAfterDel.items[0].actor.name, "管理员");

  // Agent delete works when allowDelete=true
  const c2 = await dispatchTool(runtime, ctxA, "workspace_write", {
    action: "create",
    workspaceId: "studio",
    path: "temp.txt",
    text: "bye",
  });
  const deleted = await dispatchTool(runtime, ctxA, "workspace_delete", {
    workspaceId: "studio",
    path: "temp.txt",
    baseEtag: c2.etag,
  });
  assert.equal(deleted.removed, true);
});

test("scopes, empty config, @work isolation, personhood contract, and subjectMaterials", async (t) => {
  // Empty config exposes zero workspace tools
  const emptyCfg = config(1);
  const emptyFix = fixture(t, { cfg: emptyCfg });
  for (const name of WORKSPACE_TOOLS) {
    assert.ok(
      !emptyFix.runtime.toolsFor(emptyCfg.agents[0], "@subject").includes(name),
    );
  }

  // Configured workspace restricts roles and scopes
  const { runtime } = makeFixtureWithWorkspace(t, {
    roles: ["agent-0"],
    scopes: ["subject", "world", "desktop"],
  });
  assert.ok(
    runtime
      .toolsFor(runtime.config.agents[0], "@subject")
      .includes("workspace_read"),
  );
  assert.ok(
    runtime
      .toolsFor(runtime.config.agents[0], "@world")
      .includes("workspace_read"),
  );
  assert.ok(
    runtime
      .toolsFor(runtime.config.agents[0], "@desktop")
      .includes("workspace_read"),
  );
  // QQ scope excluded for agent-0
  assert.ok(
    !runtime
      .toolsFor(runtime.config.agents[0], "group:20000")
      .includes("workspace_read"),
  );
  // agent-1 excluded from roles
  assert.ok(
    !runtime
      .toolsFor(runtime.config.agents[1], "@subject")
      .includes("workspace_read"),
  );
  // Protected work never gets workspace tools
  assert.equal(
    toolAvailable(
      runtime.config.agents[0],
      "workspace_read",
      "@work:00000000-0000-0000-0000-000000000000",
      runtime.config,
    ),
    false,
  );

  // Reading workspace adds NO privateRead taint (personhood contract)
  const ctx = runtime.makeContext("agent-0", "@subject");
  await dispatchTool(runtime, ctx, "workspace_write", {
    action: "create",
    workspaceId: "studio",
    path: "poem.txt",
    text: "风起青萍之末",
  });
  await dispatchTool(runtime, ctx, "workspace_read", {
    workspaceId: "studio",
    path: "poem.txt",
  });
  assert.equal(ctx.privateRead.size, 0);

  // subjectMaterials exposes compact sharedWorkspaces summary
  const materials = subjectMaterials(runtime, ctx);
  assert.equal(materials.sharedWorkspaces.length, 1);
  assert.equal(materials.sharedWorkspaces[0].id, "studio");
  assert.equal(materials.sharedWorkspaces[0].recentEdits[0].path, "poem.txt");
});

test("admin HTTP API requires auth and supports tree, read, write, conflict, delete, and history", async (t) => {
  const { runtime } = makeFixtureWithWorkspace(t);
  const adminToken = "test-admin-token-0123456789abcdef";
  const http = createServer({ runtime, token: adminToken });
  const port = await http.listen();
  t.after(() => http.close());
  const base = `http://127.0.0.1:${port}`;
  const headers = {
    "x-admin-token": adminToken,
    "content-type": "application/json",
  };

  // Unauthorized rejected
  const unauth = await fetch(`${base}/api/workspaces`);
  assert.equal(unauth.status, 401);

  // List workspaces
  const listRes = await fetch(`${base}/api/workspaces`, { headers });
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.workspaces.length, 1);

  // Admin creates file
  const createRes = await fetch(`${base}/api/workspaces/write`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      workspaceId: "studio",
      action: "create",
      path: "readme.md",
      text: "Hello shared world\n",
      summary: "初始化说明",
    }),
  });
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  assert.equal(created.actor.name, "管理员");

  // Tree & read
  const treeRes = await fetch(`${base}/api/workspaces/tree?id=studio`, {
    headers,
  });
  assert.equal(treeRes.status, 200);
  const tree = await treeRes.json();
  assert.equal(tree.items.length, 1);
  assert.equal(tree.items[0].lastActor.name, "管理员");

  const readRes = await fetch(
    `${base}/api/workspaces/read?id=studio&path=readme.md`,
    { headers },
  );
  assert.equal(readRes.status, 200);
  const read = await readRes.json();
  assert.equal(read.text, "Hello shared world\n");

  // Stale edit returns 409 with conflict metadata
  const conflictRes = await fetch(`${base}/api/workspaces/write`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      workspaceId: "studio",
      action: "edit",
      path: "readme.md",
      baseEtag: "0".repeat(64),
      text: "bad overwrite",
    }),
  });
  assert.equal(conflictRes.status, 409);
  const conflict = await conflictRes.json();
  assert.equal(conflict.error, "WORKSPACE_REVISION_CONFLICT");
  assert.equal(conflict.latestEtag, created.etag);
  assert.equal(conflict.lastActor.name, "管理员");

  // History
  const histRes = await fetch(
    `${base}/api/workspaces/history?id=studio&includeDiff=1`,
    { headers },
  );
  assert.equal(histRes.status, 200);
  const hist = await histRes.json();
  assert.equal(hist.total, 1);
  assert.match(hist.items[0].diff, /\+Hello shared world/);

  // Admin can delete even when allowDelete=false for agents
  const delRes = await fetch(`${base}/api/workspaces/delete`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      workspaceId: "studio",
      path: "readme.md",
      baseEtag: created.etag,
    }),
  });
  assert.equal(delRes.status, 200);
  const del = await delRes.json();
  assert.equal(del.removed, true);
});

test("unifiedDiff handles >130k lines without argument overflow and create persists history", async (t) => {
  const manyNewlines = "\n".repeat(135000);
  const diff = unifiedDiff("", manyNewlines, { maxChars: 4000 });
  assert.ok(diff.length > 0 && diff.length <= 4000);

  const { runtime } = makeFixtureWithWorkspace(t);
  const ctx = runtime.makeContext("agent-0", "@subject");
  const created = await dispatchTool(runtime, ctx, "workspace_write", {
    action: "create",
    workspaceId: "studio",
    path: "many-lines.txt",
    text: manyNewlines,
    requestId: "many-lines-1",
  });
  assert.equal(created.bytes, manyNewlines.length);
  const hist = await dispatchTool(runtime, ctx, "workspace_history", {
    workspaceId: "studio",
    path: "many-lines.txt",
  });
  assert.equal(hist.total, 1);
  assert.equal(hist.items[0].action, "create");
});

test("rename reconciles stale destination DB state after out-of-band file or directory removal", async (t) => {
  const { runtime, wsDir } = makeFixtureWithWorkspace(t);
  const ctx = runtime.makeContext("agent-0", "@subject");

  await dispatchTool(runtime, ctx, "workspace_write", {
    action: "create",
    workspaceId: "studio",
    path: "old-a.txt",
    text: "alpha",
  });
  await dispatchTool(runtime, ctx, "workspace_write", {
    action: "create",
    workspaceId: "studio",
    path: "old-b.txt",
    text: "beta",
  });
  fs.unlinkSync(path.join(wsDir, "old-b.txt"));

  const renamed = await dispatchTool(runtime, ctx, "workspace_write", {
    action: "rename",
    workspaceId: "studio",
    path: "old-a.txt",
    toPath: "old-b.txt",
    requestId: "rename-stale-file-1",
  });
  assert.equal(renamed.toPath, "old-b.txt");
  const replayed = await dispatchTool(runtime, ctx, "workspace_write", {
    action: "rename",
    workspaceId: "studio",
    path: "old-a.txt",
    toPath: "old-b.txt",
    requestId: "rename-stale-file-1",
  });
  assert.equal(replayed.replayed, true);
  assert.equal(fs.readFileSync(path.join(wsDir, "old-b.txt"), "utf8"), "alpha");

  const bHist = await dispatchTool(runtime, ctx, "workspace_history", {
    workspaceId: "studio",
    path: "old-b.txt",
  });
  assert.ok(bHist.items.some((item) => item.action === "external_delete"));
  assert.ok(bHist.items.some((item) => item.action === "rename"));

  // Directory rename over an out-of-band removed destination subtree
  await dispatchTool(runtime, ctx, "workspace_write", {
    action: "create",
    workspaceId: "studio",
    path: "dir-a/f.txt",
    text: "from-a",
  });
  await dispatchTool(runtime, ctx, "workspace_write", {
    action: "create",
    workspaceId: "studio",
    path: "dir-b/g.txt",
    text: "from-b",
  });
  fs.rmSync(path.join(wsDir, "dir-b"), { recursive: true, force: true });

  const dirRenamed = await dispatchTool(runtime, ctx, "workspace_write", {
    action: "rename",
    workspaceId: "studio",
    path: "dir-a",
    toPath: "dir-b",
    requestId: "rename-stale-dir-1",
  });
  assert.equal(dirRenamed.toPath, "dir-b");
  assert.equal(
    fs.readFileSync(path.join(wsDir, "dir-b/f.txt"), "utf8"),
    "from-a",
  );
  const gHist = await dispatchTool(runtime, ctx, "workspace_history", {
    workspaceId: "studio",
    path: "dir-b/g.txt",
  });
  assert.ok(gHist.items.some((item) => item.action === "external_delete"));
});

test("console index.html static assets (including workspaces-ui.js and workspaces.css) are served with HTTP 200 without auth", async (t) => {
  const { runtime } = makeFixtureWithWorkspace(t);
  const http = createServer({
    runtime,
    token: "test-admin-token-0123456789abcdef",
  });
  const port = await http.listen();
  t.after(() => http.close());
  const base = `http://127.0.0.1:${port}`;

  const html = fs.readFileSync(
    new URL("../public/index.html", import.meta.url),
    "utf8",
  );
  const refs = new Set();
  for (const m of html.matchAll(
    /<(?:script[^>]+src|link[^>]+rel="stylesheet"[^>]+href|link[^>]+href)="(\/[^"]+)"/g,
  )) {
    const raw = m[1];
    if (raw.startsWith("//")) continue;
    refs.add(raw);
  }
  assert.ok(refs.has("/workspaces-ui.js"));
  assert.ok(refs.has("/workspaces.css"));

  for (const assetPath of refs) {
    const res = await fetch(`${base}${assetPath}`);
    assert.equal(
      res.status,
      200,
      `expected 200 without auth for ${assetPath}, got ${res.status}`,
    );
    const body = await res.text();
    if (assetPath === "/workspaces-ui.js") {
      assert.match(body, /function renderWorkspaces\b/);
    }
    if (assetPath === "/workspaces.css") {
      assert.match(body, /\.ws-/);
    }
  }
});

test("console shared workspace page renders and allows adding a workspace without errors in Chromium", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    return t.skip("local Chromium unavailable");
  }
  const cfg = config(1);
  cfg.mode = "isolated";
  cfg.sharedWorkspaces = [];
  const { runtime } = fixture(t, { cfg });
  const adminToken = "test-admin-token-0123456789abcdef";
  const http = createServer({ runtime, token: adminToken });
  const port = await http.listen();
  t.after(() => http.close());
  const base = `http://127.0.0.1:${port}`;

  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  const badResponses = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("response", (res) => {
    if (res.status() >= 400) badResponses.push(`${res.status()} ${res.url()}`);
  });
  await page.addInitScript((tok) => {
    if (globalThis.window === globalThis.window.top)
      globalThis.sessionStorage.setItem("qq-unified-token", tok);
  }, adminToken);

  await page.goto(`${base}/?view=workspaces`);
  await page.getByText("工作区配置", { exact: true }).waitFor();
  const addBtn = page.getByRole("button", { name: "+ 新增工作区" });
  await addBtn.waitFor();
  await addBtn.click();
  await page.getByText("工作区 #1").waitFor();
  const creator = page.getByRole("checkbox", { name: /允许建仓和参与/ });
  assert.equal(await creator.isChecked(), false);
  await creator.check();
  const projects = makeWorkspaceDir(t);
  await page.getByPlaceholder("与 gh 登录名一致").fill("author");
  await page.getByPlaceholder("已有的独立目录绝对路径").fill(projects);
  const check = (name) => page.getByRole("checkbox", { name });
  const separate = check(/每个角色使用独立工作树/);
  assert.equal(await separate.isDisabled(), true);
  const sync = check(/自动同步默认分支/);
  assert.equal(await sync.isDisabled(), true);
  const peer = check(/允许角色互审/);
  assert.equal(await peer.isDisabled(), true);
  await page
    .getByPlaceholder("/path/to/shared-workspace")
    .fill(makeWorkspaceDir(t));
  await check("启用 Git 协作").click();
  assert.equal(await sync.isChecked(), false);
  await sync.check();
  assert.equal(await separate.isChecked(), false);
  await separate.check();
  await check("启用 Git 协作").uncheck();
  assert.equal(await separate.isChecked(), false);
  await check("启用 Git 协作").check();
  assert.equal(await separate.isChecked(), true);
  await check(/允许角色推送/).click();
  assert.equal(await peer.isEnabled(), true);
  assert.equal(await peer.isChecked(), false);
  await peer.check();
  await check(/角色使用各自的 GitHub App/).click();
  assert.equal(await peer.isChecked(), true);
  const saved = page.waitForRequest(
    (req) =>
      req.method() === "PUT" && new URL(req.url()).pathname === "/api/config",
  );
  await page.getByRole("button", { name: "保存工作区配置" }).click();
  const request = await saved;
  assert.deepEqual(request.postDataJSON().config.workspaceCreation, {
    owner: "author",
    root: projects,
    roles: ["agent-0"],
  });
  const git = request.postDataJSON().config.sharedWorkspaces[0].git;
  assert.equal(git.useRoleApps, true);
  assert.equal(git.allowPeerReview, true);
  assert.equal(git.autoSyncBase, true);
  assert.equal(git.roleWorktrees, true);
  assert.equal((await request.response()).status(), 200);
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(badResponses, []);
});
