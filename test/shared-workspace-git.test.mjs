import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { bindRoleApp } from "../src/workspace/github-app.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateConfig } from "../src/core/config.mjs";
import { configImpact } from "../src/core/config-impact.mjs";
import { createServer } from "../src/server.mjs";
import { SharedWorkspaceService } from "../src/workspace/service.mjs";
import { scopedCatalog, toolAvailable } from "../src/tools/catalog.mjs";
import { dispatchTool } from "../src/tools/index.mjs";
import { config, fixture, settle } from "./helpers.mjs";

function gitSync(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Admin",
      GIT_AUTHOR_EMAIL: "admin@example.com",
      GIT_COMMITTER_NAME: "Admin",
      GIT_COMMITTER_EMAIL: "admin@example.com",
    },
  }).trim();
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeGitFixture(t, gitOverrides = {}, wsOverrides = {}, options = {}) {
  const bareDir = makeTempDir(t, "qq-ws-bare-");
  const repoDir = makeTempDir(t, "qq-ws-repo-");
  gitSync(bareDir, ["init", "--bare", "-b", "main"]);
  gitSync(repoDir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# 初始故事\n");
  gitSync(repoDir, ["add", "README.md"]);
  gitSync(repoDir, ["commit", "-m", "initial commit"]);
  gitSync(repoDir, ["remote", "add", "origin", bareDir]);
  gitSync(repoDir, ["push", "-u", "origin", "main"]);

  const cfg = config(2);
  cfg.agents[0].subject = { ...cfg.agents[0].subject, enabled: true };
  cfg.agents[1].subject = { ...cfg.agents[1].subject, enabled: true };
  cfg.sharedWorkspaces = [
    {
      id: "story-git",
      name: "Git 创作室",
      description: "通过分支和 PR 协作。",
      root: repoDir,
      enabled: true,
      roles: [],
      scopes: ["subject", "desktop", "world", "qq"],
      allowDelete: false,
      allowImportAsset: true,
      maxFileBytes: 1024 * 1024,
      git: {
        enabled: true,
        allowCommit: true,
        allowPushAndPr: true,
        branchPrefix: "collab/",
        remote: "origin",
        auth: "token",
        tokenEnv: "QQ_GITHUB_WORKSPACE_TEST_TOKEN",
        ...gitOverrides,
      },
      ...wsOverrides,
    },
  ];
  const f = fixture(t, { cfg, ...options });
  return { ...f, repoDir, bareDir };
}

test("git config validation, tool gating, and configImpact", (t) => {
  const dir = makeTempDir(t, "qq-ws-cfg-");
  const base = config(1);
  const valid = validateConfig({
    ...base,
    sharedWorkspaces: [
      {
        id: "repo",
        name: "Repo",
        root: dir,
        git: { enabled: true, allowCommit: true, allowPushAndPr: false },
      },
    ],
  });
  assert.equal(valid.sharedWorkspaces[0].git.enabled, true);
  assert.equal(valid.sharedWorkspaces[0].git.branchPrefix, "collab/");
  assert.equal(
    toolAvailable(valid.agents[0], "workspace_git_read", "@subject", valid),
    true,
  );
  assert.equal(
    toolAvailable(
      valid.agents[0],
      "workspace_git_contribute",
      "@subject",
      valid,
    ),
    true,
  );
  assert.equal(
    toolAvailable(
      valid.agents[0],
      "workspace_git_read",
      "@work:00000000-0000-0000-0000-000000000000",
      valid,
    ),
    false,
  );

  // Prefix must end with /
  assert.throws(() =>
    validateConfig({
      ...base,
      sharedWorkspaces: [
        { id: "r2", name: "R2", root: dir, git: { branchPrefix: "collab" } },
      ],
    }),
  );

  // configImpact triggers when git settings change
  const changed = validateConfig({
    ...base,
    sharedWorkspaces: [
      {
        id: "repo",
        name: "Repo",
        root: dir,
        git: { enabled: true, allowCommit: false, allowPushAndPr: false },
      },
    ],
  });
  assert.ok(configImpact(valid, changed).agentIds.has("agent-0"));
  assert.equal(
    toolAvailable(
      changed.agents[0],
      "workspace_git_contribute",
      "@subject",
      changed,
    ),
    false,
  );
});

test("security: rejects parent-repo subdir, default branch commit/push, other agent branch, hooks, sensitive files, and credentials", async (t) => {
  const { runtime, repoDir } = makeGitFixture(t);
  const ctxA = runtime.makeContext("agent-0", "@subject");
  const ctxB = runtime.makeContext("agent-1", "@subject");

  // Subdirectory of a parent Git repo is rejected
  const subDir = path.join(repoDir, "nested");
  fs.mkdirSync(subDir);
  const subCfg = config(1);
  subCfg.agents[0].subject = { ...subCfg.agents[0].subject, enabled: true };
  subCfg.sharedWorkspaces = [
    {
      id: "sub",
      name: "Sub",
      root: subDir,
      git: { enabled: true, allowCommit: true, allowPushAndPr: true },
    },
  ];
  const subFix = fixture(t, { cfg: subCfg });
  const subCtx = subFix.runtime.makeContext("agent-0", "@subject");
  await assert.rejects(
    dispatchTool(subFix.runtime, subCtx, "workspace_git_read", {
      kind: "status",
      workspaceId: "sub",
    }),
    /WORKSPACE_GIT_NOT_REPO/,
  );

  // Direct commit or push on main is rejected
  fs.writeFileSync(path.join(repoDir, "README.md"), "# 篡改主分支\n");
  await assert.rejects(
    dispatchTool(runtime, ctxA, "workspace_git_contribute", {
      action: "commit",
      workspaceId: "story-git",
      message: "bad direct commit",
    }),
    /WORKSPACE_GIT_DEFAULT_BRANCH_PROTECTED/,
  );
  await assert.rejects(
    dispatchTool(runtime, ctxA, "workspace_git_contribute", {
      action: "push",
      workspaceId: "story-git",
    }),
    /WORKSPACE_GIT_DEFAULT_BRANCH_PROTECTED/,
  );

  // Agent A creates branch; Agent B cannot commit on Agent A's branch
  await dispatchTool(runtime, ctxA, "workspace_git_contribute", {
    action: "branch",
    workspaceId: "story-git",
    slug: "chapter-one",
  });
  await assert.rejects(
    dispatchTool(runtime, ctxB, "workspace_git_contribute", {
      action: "commit",
      workspaceId: "story-git",
      message: "hijack",
    }),
    /WORKSPACE_GIT_BRANCH_DENIED/,
  );

  // Repo pre-commit hook must NEVER execute
  const hookPath = path.join(repoDir, ".git", "hooks", "pre-commit");
  const markerPath = path.join(repoDir, ".hook-ran");
  fs.writeFileSync(hookPath, `#!/bin/sh\ntouch "${markerPath}"\nexit 1\n`, {
    mode: 0o755,
  });

  // Sensitive .env is excluded from staging/status/commit
  fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=supersecret\n");
  fs.writeFileSync(path.join(repoDir, "ch1.md"), "第一回\n");

  const status = await dispatchTool(runtime, ctxA, "workspace_git_read", {
    kind: "status",
    workspaceId: "story-git",
  });
  assert.ok(!status.changes.some((c) => c.path === ".env"));

  // Explicit .env commit rejected
  await assert.rejects(
    dispatchTool(runtime, ctxA, "workspace_git_contribute", {
      action: "commit",
      workspaceId: "story-git",
      paths: [".env"],
      message: "oops env",
    }),
    /WORKSPACE_PATH_DENIED/,
  );

  // Capability token in commit diff is rejected and unstaged
  fs.writeFileSync(path.join(repoDir, "leak.txt"), `tok=${ctxA.token}\n`);
  await assert.rejects(
    dispatchTool(runtime, ctxA, "workspace_git_contribute", {
      action: "commit",
      workspaceId: "story-git",
      paths: ["leak.txt"],
      message: "leak attempt",
    }),
    /(?:SENSITIVE_OUTPUT_BLOCKED|CAPABILITY_EXFILTRATION_BLOCKED)/,
  );
  fs.unlinkSync(path.join(repoDir, "leak.txt"));

  // Valid commit succeeds WITHOUT running pre-commit hook and ignores pre-staged .env
  gitSync(repoDir, ["add", "-f", ".env"]);
  const committed = await dispatchTool(
    runtime,
    ctxA,
    "workspace_git_contribute",
    {
      action: "commit",
      workspaceId: "story-git",
      message: "add chapter one",
    },
  );
  assert.equal(committed.branch, "collab/agent-0/chapter-one");
  assert.deepEqual(committed.paths, ["README.md", "ch1.md"]);
  assert.equal(fs.existsSync(markerPath), false);
  const committedFiles = gitSync(repoDir, [
    "show",
    "--name-only",
    "--format=",
    "HEAD",
  ])
    .split("\n")
    .filter(Boolean);
  assert.ok(!committedFiles.includes(".env"));
  gitSync(repoDir, ["reset", "-q", "HEAD", "--", ".env"]);

  // Forbidden local bare remote path (e.g. home directory) is rejected
  const prevOrigin = gitSync(repoDir, ["remote", "get-url", "origin"]);
  gitSync(repoDir, ["remote", "set-url", "origin", os.homedir()]);
  try {
    await assert.rejects(
      dispatchTool(runtime, ctxA, "workspace_git_contribute", {
        action: "push",
        workspaceId: "story-git",
      }),
      /WORKSPACE_GIT_REMOTE_UNSUPPORTED/,
    );
  } finally {
    gitSync(repoDir, ["remote", "set-url", "origin", prevOrigin]);
  }
});

test("end-to-end branch, commit, push to bare remote, private GitHub PR read/create, and timeline", async (t) => {
  const { runtime, repoDir, bareDir } = makeGitFixture(t);
  const ctxA = runtime.makeContext("agent-0", "@subject");

  // Branch, edit, commit, and push to local bare remote
  const br = await dispatchTool(runtime, ctxA, "workspace_git_contribute", {
    action: "branch",
    workspaceId: "story-git",
    slug: "lighthouse",
  });
  assert.equal(br.branch, "collab/agent-0/lighthouse");

  fs.writeFileSync(path.join(repoDir, "lighthouse.md"), "# 灯塔\n\n夜航。\n");
  const commit = await dispatchTool(runtime, ctxA, "workspace_git_contribute", {
    action: "commit",
    workspaceId: "story-git",
    message: "write lighthouse draft",
    requestId: "git-commit-1",
  });
  assert.match(commit.commit, /^[a-f0-9]{40}$/);

  const beforePushStatus = await dispatchTool(
    runtime,
    ctxA,
    "workspace_git_read",
    {
      kind: "status",
      workspaceId: "story-git",
    },
  );
  assert.equal(beforePushStatus.hasUpstream, false);
  assert.equal(beforePushStatus.ahead, null);
  assert.equal(beforePushStatus.behind, null);

  const push = await dispatchTool(runtime, ctxA, "workspace_git_contribute", {
    action: "push",
    workspaceId: "story-git",
    requestId: "git-push-1",
  });
  assert.equal(push.branch, "collab/agent-0/lighthouse");
  const remoteHeads = gitSync(bareDir, ["branch", "--list"]);
  assert.match(remoteHeads, /collab\/agent-0\/lighthouse/);

  const afterPushStatus = await dispatchTool(
    runtime,
    ctxA,
    "workspace_git_read",
    {
      kind: "status",
      workspaceId: "story-git",
    },
  );
  assert.equal(afterPushStatus.hasUpstream, true);
  assert.equal(afterPushStatus.ahead, 0);
  assert.equal(afterPushStatus.behind, 0);

  // Staged rename auto-commit must include both origPath and destination path
  fs.writeFileSync(path.join(repoDir, "old-doc.md"), "旧文档\n");
  await dispatchTool(runtime, ctxA, "workspace_git_contribute", {
    action: "commit",
    workspaceId: "story-git",
    message: "add old-doc",
  });
  const aheadStatus = await dispatchTool(runtime, ctxA, "workspace_git_read", {
    kind: "status",
    workspaceId: "story-git",
  });
  assert.equal(aheadStatus.hasUpstream, true);
  assert.equal(aheadStatus.ahead, 1);
  assert.equal(aheadStatus.behind, 0);

  gitSync(repoDir, ["mv", "old-doc.md", "new-doc.md"]);
  await dispatchTool(runtime, ctxA, "workspace_git_contribute", {
    action: "commit",
    workspaceId: "story-git",
    message: "commit staged rename",
  });
  const treeFiles = gitSync(repoDir, ["ls-tree", "-r", "--name-only", "HEAD"])
    .split("\n")
    .filter(Boolean);
  assert.ok(!treeFiles.includes("old-doc.md"));
  assert.ok(treeFiles.includes("new-doc.md"));
  const postRenameStatus = await dispatchTool(
    runtime,
    ctxA,
    "workspace_git_read",
    {
      kind: "status",
      workspaceId: "story-git",
    },
  );
  assert.equal(postRenameStatus.clean, true);

  // Inspect log, show, branches, and diff
  const log = await dispatchTool(runtime, ctxA, "workspace_git_read", {
    kind: "log",
    workspaceId: "story-git",
  });
  assert.equal(log.items[0].author.type, "agent");
  assert.equal(log.items[0].author.name, "角色0");
  assert.equal(log.items.at(-1).author.type, "administrator");

  const show = await dispatchTool(runtime, ctxA, "workspace_git_read", {
    kind: "show",
    workspaceId: "story-git",
    ref: commit.commit.slice(0, 8),
  });
  assert.match(show.diff, /\+夜航/);

  const branches = await dispatchTool(runtime, ctxA, "workspace_git_read", {
    kind: "branches",
    workspaceId: "story-git",
  });
  assert.ok(branches.branches.includes("main"));
  assert.ok(branches.branches.includes("collab/agent-0/lighthouse"));

  // Switch remote URL to GitHub private repo and mock REST API
  gitSync(repoDir, [
    "remote",
    "set-url",
    "origin",
    "https://github.com/example-org/private-story.git",
  ]);
  const prevToken = process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN;
  process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN = "github_pat_" + "a".repeat(50);
  t.after(() => {
    if (prevToken === undefined)
      delete process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN;
    else process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN = prevToken;
  });

  let createdPrCalls = 0;
  let duplicateNext = false;
  runtime.workspaceGithubFetch = async (url, init) => {
    assert.ok(
      url.startsWith(
        "https://api.github.com/repos/example-org/private-story/pulls",
      ),
    );
    assert.equal(init.redirect, "error");
    if (init.method === "POST") {
      createdPrCalls++;
      if (duplicateNext) {
        return new Response(
          JSON.stringify({ message: "A pull request already exists" }),
          { status: 422 },
        );
      }
      const body = JSON.parse(init.body);
      assert.equal(body.head, "collab/agent-0/lighthouse");
      assert.equal(body.base, "main");
      assert.match(body.body, /角色0/);
      return new Response(
        JSON.stringify({
          number: 7,
          html_url: "https://github.com/example-org/private-story/pull/7",
          title: body.title,
          state: "open",
          draft: false,
          head: { ref: body.head, repo: { private: true } },
          base: { ref: body.base },
          user: { login: "collab-bot" },
          updated_at: "2026-12-27T00:00:00Z",
        }),
        { status: 201 },
      );
    }
    if (url.endsWith("/pulls/7")) {
      return new Response(
        JSON.stringify({
          number: 7,
          title: "Add lighthouse draft",
          body: "Draft text",
          state: "open",
          merged: false,
          draft: false,
          html_url: "https://github.com/example-org/private-story/pull/7",
          head: { ref: "collab/agent-0/lighthouse" },
          base: { ref: "main" },
          user: { login: "collab-bot" },
          created_at: "2026-12-27T00:00:00Z",
          updated_at: "2026-12-27T00:00:00Z",
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify([
        {
          number: 7,
          title: "Add lighthouse draft",
          state: "open",
          draft: false,
          html_url: "https://github.com/example-org/private-story/pull/7",
          head: { ref: "collab/agent-0/lighthouse" },
          base: { ref: "main" },
          user: { login: "collab-bot" },
          updated_at: "2026-12-27T00:00:00Z",
        },
      ]),
      { status: 200 },
    );
  };

  const pr = await dispatchTool(runtime, ctxA, "workspace_git_contribute", {
    action: "pr_create",
    workspaceId: "story-git",
    title: "Add lighthouse draft",
    body: "Please review.",
    requestId: "git-pr-1",
  });
  assert.equal(pr.number, 7);
  assert.equal(pr.private, true);
  assert.match(pr.notice, /管理员审阅和合并/);

  // Idempotent replay does NOT call GitHub API a second time
  const prReplay = await dispatchTool(
    runtime,
    ctxA,
    "workspace_git_contribute",
    {
      action: "pr_create",
      workspaceId: "story-git",
      title: "Add lighthouse draft",
      body: "Please review.",
      requestId: "git-pr-1",
    },
  );
  assert.equal(prReplay.replayed, true);
  assert.equal(prReplay.editId, pr.editId);
  assert.equal(createdPrCalls, 1);

  // Duplicate PR maps to WORKSPACE_GIT_PR_EXISTS
  duplicateNext = true;
  await assert.rejects(
    dispatchTool(runtime, ctxA, "workspace_git_contribute", {
      action: "pr_create",
      workspaceId: "story-git",
      title: "Add lighthouse draft",
      body: "Again.",
    }),
    /WORKSPACE_GIT_PR_EXISTS/,
  );

  // Read PR list & view
  const prList = await dispatchTool(runtime, ctxA, "workspace_git_read", {
    kind: "pr_list",
    workspaceId: "story-git",
  });
  assert.equal(prList.items.length, 1);
  assert.equal(prList.items[0].number, 7);
  const prView = await dispatchTool(runtime, ctxA, "workspace_git_read", {
    kind: "pr_view",
    workspaceId: "story-git",
    pullNumber: 7,
  });
  assert.equal(prView.merged, false);

  // Shared workspace history recorded Git actions
  const hist = await dispatchTool(runtime, ctxA, "workspace_history", {
    workspaceId: "story-git",
  });
  const actions = new Set(hist.items.map((x) => x.action));
  assert.ok(actions.has("git_branch"));
  assert.ok(actions.has("git_commit"));
  assert.ok(actions.has("git_push"));
  assert.ok(actions.has("git_pr_create"));
});

test("role Apps sign each role's own GitHub requests, commit as the bot and cannot fall back to the administrator", async (t) => {
  const { runtime, repoDir } = makeGitFixture(
    t,
    { useRoleApps: true },
    {},
    { splitInstallation: true },
  );
  const id = "story-git",
    repo = "sample/chapters";
  const a = runtime.makeContext("agent-0", "@subject"),
    b = runtime.makeContext("agent-1", "@subject");
  const read = (ctx, kind) =>
    dispatchTool(runtime, ctx, "workspace_git_read", { workspaceId: id, kind });
  const act = (ctx, action, more) =>
    dispatchTool(runtime, ctx, "workspace_git_contribute", {
      workspaceId: id,
      action,
      ...more,
    });
  gitSync(repoDir, [
    "remote",
    "set-url",
    "origin",
    "https://github.com/" + repo + ".git",
  ]);
  const keys = new Map(),
    calls = [],
    sent = [];
  for (const n of [41, 42])
    keys.set(n, generateKeyPairSync("rsa", { modulusLength: 2048 }));
  const api = async (url, init) => {
    const { pathname } = new URL(url);
    const auth = init.headers.Authorization.slice(7);
    if (
      pathname.endsWith("/installation") ||
      pathname.endsWith("/access_tokens")
    ) {
      const [h, p, s] = auth.split(".");
      const { iss, iat, exp } = JSON.parse(Buffer.from(p, "base64url"));
      assert.ok(
        verify(
          "RSA-SHA256",
          Buffer.from(h + "." + p),
          keys.get(iss).publicKey,
          Buffer.from(s, "base64url"),
        ),
      );
      assert.equal(exp - iat, 600);
      if (pathname.endsWith("/installation")) {
        assert.equal(pathname, "/repos/" + repo + "/installation");
        return Response.json({
          id: iss + 50,
          app_id: iss,
          app_slug: "story-" + iss,
        });
      }
      assert.equal(
        pathname,
        "/app/installations/" + (iss + 50) + "/access_tokens",
      );
      assert.deepEqual(JSON.parse(init.body), {
        repositories: ["chapters"],
        permissions: { contents: "write", pull_requests: "write" },
      });
      calls.push(iss);
      return Response.json({
        token: "temp-" + iss,
        expires_at: new Date(Date.now() + 3550000).toISOString(),
      });
    }
    const app = Number(auth.slice(5));
    if (pathname.startsWith("/users/")) {
      assert.equal(
        decodeURIComponent(pathname),
        "/users/story-" + app + "[bot]",
      );
      return Response.json({
        login: "story-" + app + "[bot]",
        type: "Bot",
        id: 100 + app,
      });
    }
    sent.push([init.method, pathname, auth]);
    if (init.method === "GET" && pathname.endsWith("/pulls"))
      return Response.json([]);
    if (pathname.endsWith("/comments"))
      return Response.json({
        id: 39,
        html_url: "https://github.com/" + repo + "/pull/5#issuecomment-39",
      });
    return Response.json({
      number: 5,
      state: "open",
      title: "Chapter",
      head: { ref: "collab/agent-0/draft", repo: { full_name: repo } },
      base: { ref: "main" },
      html_url: "https://github.com/" + repo + "/pull/5",
    });
  };
  runtime.workspaceGithubFetch = api;
  const bind = async (n) =>
    bindRoleApp(
      runtime.installationRoot,
      "agent-" + (n - 41),
      repo,
      {
        appId: n,
        privateKey: keys
          .get(n)
          .privateKey.export({ type: "pkcs8", format: "pem" }),
      },
      api,
    );
  await bind(41);
  assert.equal((await read(a, "status")).githubLogin, "story-41[bot]");
  assert.equal((await read(b, "status")).githubLogin, null);
  await assert.rejects(read(b, "pr_list"), /WORKSPACE_GIT_AUTH_UNAVAILABLE/);
  assert.throws(
    () =>
      runtime.workspaces.validateRoot(
        path.join(runtime.installationRoot, "github-apps"),
      ),
    /WORKSPACE_PATH_DENIED/,
  );
  await act(b, "branch", { slug: "pending" });
  const pendingFile = path.join(repoDir, "unbound.md");
  fs.writeFileSync(pendingFile, "uncommitted");
  await assert.rejects(
    act(b, "commit", { message: "Needs a binding" }),
    /WORKSPACE_GIT_AUTH_UNAVAILABLE/,
  );
  assert.equal(gitSync(repoDir, ["diff", "--cached", "--name-only"]), "");
  fs.unlinkSync(pendingFile);
  await bind(42);
  await act(a, "branch", { slug: "draft" });
  fs.writeFileSync(path.join(repoDir, "draft.md"), "Chapter");
  await act(a, "commit", { message: "Add chapter" });
  const email = "141+story-41[bot]@users.noreply.github.com";
  assert.equal(
    gitSync(repoDir, ["log", "-1", "--format=%ae %ce"]),
    email + " " + email,
  );
  assert.equal((await read(b, "log")).items[0].author.type, "agent");
  await read(b, "pr_list");
  await act(a, "pr_create", { title: "Chapter" });
  await act(a, "pr_reply", { pullNumber: 5, body: "Thanks" });
  assert.deepEqual(calls, [41, 42, 42, 41]);
  assert.deepEqual(sent, [
    ["GET", "/repos/" + repo + "/pulls", "temp-42"],
    ["POST", "/repos/" + repo + "/pulls", "temp-41"],
    ["GET", "/repos/" + repo + "/pulls/5", "temp-41"],
    ["POST", "/repos/" + repo + "/issues/5/comments", "temp-41"],
  ]);
  const catalog = scopedCatalog(runtime, a, {
    names: ["workspace_git_read", "workspace_git_contribute"],
  }).tools;
  assert.match(catalog[0].description, /githubLogin/);
  assert.match(catalog[1].description, /GitHub App/);
  assert.doesNotMatch(
    JSON.stringify([
      catalog,
      await read(b, "status"),
      runtime.config.sharedWorkspaces,
    ]),
    /PRIVATE KEY|temp-4[12]/,
  );
});

test("admin HTTP API supports /api/workspaces/git and /api/workspaces/git/credential", async (t) => {
  const { runtime, root } = makeGitFixture(t);
  const adminToken = "test-admin-token-0123456789abcdef";
  const secretFile = path.join(root, "github-secrets.json");
  const prevEnv = process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN;
  t.after(() => {
    if (prevEnv === undefined)
      delete process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN;
    else process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN = prevEnv;
  });

  const http = createServer({
    runtime,
    token: adminToken,
    githubSecretFile: secretFile,
  });
  const port = await http.listen();
  t.after(() => http.close());
  const base = `http://127.0.0.1:${port}`;
  const headers = {
    "x-admin-token": adminToken,
    "content-type": "application/json",
  };

  // Status endpoint requires auth
  const unauth = await fetch(`${base}/api/workspaces/git?id=story-git`);
  assert.equal(unauth.status, 401);

  const stRes = await fetch(
    `${base}/api/workspaces/git?id=story-git&kind=status`,
    { headers },
  );
  assert.equal(stRes.status, 200);
  const st = await stRes.json();
  assert.equal(st.branch, "main");
  assert.equal(st.clean, true);

  // Save fine-grained token securely without echoing it
  const sampleToken = "github_pat_" + "b".repeat(50);
  const credRes = await fetch(`${base}/api/workspaces/git/credential`, {
    method: "POST",
    headers,
    body: JSON.stringify({ workspaceId: "story-git", token: sampleToken }),
  });
  assert.equal(credRes.status, 200);
  const credText = await credRes.text();
  assert.ok(!credText.includes(sampleToken));
  assert.equal(JSON.parse(credText).configured, true);
  assert.ok(fs.existsSync(secretFile));
});

async function reviewFixture(t, { run, legacy = false } = {}) {
  let now = Date.parse("2026-06-01T04:00:00Z");
  const setup = makeGitFixture(t, {}, {}, { run, clock: () => new Date(now) });
  const { runtime, repoDir } = setup;
  const ws = runtime.config.sharedWorkspaces[0];
  const agent = runtime.agent("agent-0");
  agent.subject.inboxEnabled = true;
  const prev = process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN;
  process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN = "fixture";
  t.after(() => {
    if (prev == null) delete process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN;
    else process.env.QQ_GITHUB_WORKSPACE_TEST_TOKEN = prev;
  });
  const repository = "example-org/private-story";
  const git = (...args) => gitSync(repoDir, args);
  git("remote", "set-url", "origin", `https://github.com/${repository}.git`);
  const owner = runtime.makeContext(agent.id, "@subject");
  const peer = runtime.makeContext("agent-1", "@subject");
  const read = (input, ctx = owner) =>
    dispatchTool(runtime, ctx, "workspace_git_read", {
      workspaceId: ws.id,
      ...input,
    });
  const act = (input, ctx = owner) =>
    dispatchTool(runtime, ctx, "workspace_git_contribute", {
      workspaceId: ws.id,
      ...input,
    });
  const { branch } = await act({ action: "branch", slug: "draft" });
  const pr = {
    number: 7,
    title: "灯塔",
    body: "初稿",
    head: {
      ref: branch,
      sha: git("rev-parse", "HEAD"),
      repo: { full_name: repository },
    },
    base: { ref: "main", sha: git("rev-parse", "main") },
    state: "open",
    merged: false,
    mergeable: true,
  };
  const discussion = { comments: [], reviews: [], inline: [] };
  const requests = [],
    posts = [];
  runtime.workspaceGithubFetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const endpoint = pathname.slice(`/repos/${repository}/`.length);
    requests.push(endpoint);
    if (init.method === "POST") {
      const { body } = JSON.parse(init.body);
      if (endpoint === "pulls") return Response.json(pr, { status: 201 });
      posts.push({ endpoint, body });
      const item = { id: 1000 + posts.length, user: { login: "shared" }, body };
      (endpoint.startsWith("issues")
        ? discussion.comments
        : discussion.inline
      ).push(item);
      return Response.json(item, { status: 201 });
    }
    if (endpoint === "pulls/7") return Response.json(pr);
    if (endpoint === "branches/main")
      return Response.json({ commit: { sha: git("rev-parse", "main") } });
    const rows = {
      "issues/7/comments": discussion.comments,
      "pulls/7/reviews": discussion.reviews,
      "pulls/7/comments": discussion.inline,
    }[endpoint];
    if (!rows) return Response.json({}, { status: 403 });
    const offset = (Number(searchParams.get("page")) - 1) * 100;
    return Response.json(rows.slice(offset, offset + 100));
  };
  if (legacy)
    runtime.workspaces.store.commitEdit({
      workspaceId: ws.id,
      relPath: "PR#7",
      action: "git_pr_create",
      actor: { type: "agent", id: agent.id, name: agent.name },
      summary: "创建 PR #7",
      createdAt: new Date(now).toISOString(),
    });
  else
    await act({ action: "pr_create", title: pr.title, requestId: "publish" });
  const poll = async (ms = 180000) => {
    now += ms;
    runtime.workspaces.feedback.tick();
    await settle(runtime);
  };
  const pending = () => runtime.workspaces.feedback.pending(agent.id);
  return {
    ...setup,
    agent,
    ws,
    git,
    owner,
    peer,
    read,
    act,
    pr,
    discussion,
    requests,
    posts,
    poll,
    pending,
  };
}

test("PR feedback reaches just the original author on submitted subject input and survives restart without replay", async (t) => {
  const seen = [];
  let diary;
  const {
    runtime,
    agent,
    discussion,
    pr,
    read,
    peer,
    owner,
    posts,
    poll,
    pending,
  } = await reviewFixture(t, {
    legacy: true,
    run: async (p) => {
      seen.push(p.prompt);
      diary = await p.callTool("diary_write", {
        title: "散步",
        body: "傍晚在河边遇见一只白鹭。",
      });
    },
  });
  discussion.comments.push({
    id: 1,
    body: "保留这一段",
    user: { login: "shared" },
  });
  discussion.inline.push({
    id: 2,
    body: "结尾留白",
    path: "story.md",
    start_line: 4,
    line: 6,
    user: { login: "reviewer" },
  });
  discussion.reviews.push(
    {
      id: 3,
      state: "CHANGES_REQUESTED",
      body: "请调整",
      user: { login: "editor" },
    },
    { id: 4, state: "PENDING", body: "未提交" },
  );
  pr.mergeable = false;
  await poll();
  assert.deepEqual(
    pending().map((v) => v.type),
    ["comment", "inline", "review", "conflict"],
  );
  assert.deepEqual(
    await read({ kind: "pr_inbox" }, peer).then((r) => r.items),
    [],
  );
  assert.deepEqual(runtime.workspaces.feedback.pending(peer.agentId), []);
  assert.equal(
    runtime.workspaces.feedback.opening({
      ...owner,
      conversation: "group:20000",
      allowedTools: ["workspace_git_read"],
    }),
    "",
  );
  const viewer = await read({ kind: "pr_view", pullNumber: 7 });
  assert.equal(viewer.conflict, true);
  assert.equal(viewer.feedback.length, 3);
  assert.equal(viewer.feedback.find((v) => v.type === "inline").replyTo, 2);
  const tools = scopedCatalog(runtime, owner, {
    names: ["workspace_git_read", "workspace_git_contribute"],
  }).tools;
  assert.match(tools[0].description, /pr_inbox/);
  assert.match(tools[1].description, /pr_reply.*pr_sync/);
  assert.match(JSON.stringify(tools[1].inputSchema), /resolutions/);
  assert.equal(pending().length, 4);
  const backend = runtime.backendConnections.adapter(agent);
  const original = backend.run;
  backend.run = async (p) => {
    seen.push(p.appendPrompt());
    throw Error("BACKEND_TURN_FAILED");
  };
  assert.equal(runtime.subjectInbox.dispatch(agent), true);
  await settle(runtime);
  assert.equal(pending().length, 4);
  backend.run = original;
  runtime.workspaces = new SharedWorkspaceService(runtime);
  await poll();
  assert.equal(pending().length, 4);
  assert.equal(runtime.subjectInbox.dispatch(agent), true);
  await settle(runtime);
  assert.equal(seen.length, 2);
  assert.match(seen[1], /结尾留白/);
  assert.match(seen[1], /CHANGES_REQUESTED/);
  assert.match(seen[1], /conflict/);
  assert.doesNotMatch(seen[1], /未提交/);
  assert.equal(pending().length, 0);
  await poll();
  assert.equal(runtime.subjectInbox.dispatch(agent), false);
  assert.equal(posts.length, 0);
  const inbox = await read({ kind: "pr_inbox" });
  assert.equal(inbox.items.length, 4);
  assert.ok(inbox.items.every((v) => v.receivedAt));
  assert.equal(diary?.revision, 1);
  assert.equal(owner.privateRead.size, 0);
});

test("review decisions, edited comments, unknown mergeability, close, reopen and merge are separate changes", async (t) => {
  const { discussion, pr, poll, pending, runtime, ws, requests } =
    await reviewFixture(t);
  pr.mergeable = null;
  discussion.reviews.push({ id: 1, state: "COMMENTED", body: "再看看" });
  await poll();
  assert.equal(pending().length, 1);
  assert.equal(pending()[0].state, "COMMENTED");
  pr.mergeable = false;
  await poll(30000);
  pr.mergeable = null;
  await poll();
  pr.mergeable = false;
  await poll(30000);
  assert.equal(pending().length, 2);
  discussion.reviews[0].body = "修改意见";
  discussion.reviews.push({ id: 2, state: "APPROVED" });
  pr.mergeable = true;
  await poll();
  assert.deepEqual(
    pending()
      .slice(-3)
      .map((x) => x.state ?? x.type),
    ["COMMENTED", "APPROVED", "conflict_resolved"],
  );
  pr.state = "closed";
  await poll();
  assert.equal(pending().at(-1).type, "closed");
  pr.state = "open";
  await poll(3600000);
  assert.equal(pending().at(-1).type, "reopened");
  pr.state = "closed";
  pr.merged = true;
  pr.merged_by = { login: "maintainer" };
  await poll();
  assert.equal(pending().at(-1).type, "merged");
  assert.equal(pending().at(-1).by, "maintainer");
  const count = requests.length;
  ws.scopes = ["qq"];
  await poll(3600000);
  assert.equal(requests.length, count);
  assert.equal(pending().length, 0);
  ws.scopes = ["subject"];
  runtime.config.globalPaused = true;
  await poll();
  assert.equal(requests.length, count);
  runtime.config.globalPaused = false;
  assert.equal(pending().length, 8);
});

test("moving the same repository preserves unread feedback without replaying delivered comments", async (t) => {
  const { runtime, ws, owner, repoDir, discussion, pr, poll, pending, read } =
    await reviewFixture(t, { legacy: true });
  discussion.comments.push({ id: 8, body: "第一版" });
  await poll();
  const feedback = runtime.workspaces.feedback;
  const ctx = { ...owner, allowedTools: ["workspace_git_read"] };
  feedback.opening(ctx);
  feedback.acknowledge(ctx);
  discussion.comments.push({ id: 9, body: "第二版" });
  Object.assign(pr, { state: "closed", merged: true });
  await poll();
  const ids = () => pending().map((v) => v.id ?? v.type);
  assert.deepEqual(ids(), [9, "merged"]);
  const moved = makeTempDir(t, "qq-moved-pr-");
  fs.cpSync(repoDir, moved, { recursive: true });
  ws.root = moved;
  assert.deepEqual(ids(), []);
  await poll(3600000);
  assert.deepEqual(ids(), [9, "merged"]);
  const history = await read({ kind: "pr_inbox" });
  assert.equal(history.items.length, 3);
  assert.ok(history.items.at(-1).receivedAt);
});

test("a previously merged PR is backfilled even if one comment channel needs a retry", async (t) => {
  const { pr, discussion, poll, pending, read } = await reviewFixture(t);
  Object.assign(pr, { state: "closed", merged: true });
  discussion.inline = null;
  discussion.reviews.push({ id: 10, state: "APPROVED" });
  await poll();
  assert.deepEqual(
    pending().map((v) => v.state ?? v.type),
    ["APPROVED", "merged"],
  );
  const view = await read({ kind: "pr_view", pullNumber: 7 });
  assert.deepEqual(view.unavailable, ["inline"]);
  discussion.inline = [{ id: 21, body: "下次可以再展开。" }];
  await poll();
  assert.deepEqual(
    pending().map((v) => v.type),
    ["review", "merged", "inline"],
  );
});

test("PR replies follow the original thread, ignore only receipted self replies and cannot merge or act for a peer", async (t) => {
  const { act, pr, discussion, posts, poll, pending, peer, ws, runtime } =
    await reviewFixture(t);
  discussion.inline.push(
    { id: 20, body: "开头很好" },
    { id: 21, in_reply_to_id: 20, body: "这里再精简些" },
  );
  const reply = {
    action: "pr_reply",
    pullNumber: 7,
    body: "谢谢，我再斟酌。",
    requestId: "response",
  };
  await assert.rejects(act(reply, peer), /WORKSPACE_GIT_PR_NOT_OWNED/);
  await assert.rejects(act({ ...reply, replyTo: 99 }), /RECORD_NOT_FOUND/);
  await assert.rejects(act({ ...reply, action: "merge" }));
  ws.git.allowPushAndPr = false;
  await assert.rejects(act(reply), /WORKSPACE_GIT_PUSH_DISABLED/);
  ws.git.allowPushAndPr = true;
  const { full_name } = pr.head.repo;
  pr.head.repo.full_name = "elsewhere/story";
  await assert.rejects(act(reply), /WORKSPACE_GIT_PR_NOT_OWNED/);
  pr.head.repo.full_name = full_name;
  const receipt = await act(reply);
  assert.equal((await act(reply)).replayed, true);
  assert.equal(receipt.type, "comment");
  await assert.rejects(
    act({ ...reply, body: "changed" }),
    /WORKSPACE_REQUEST_CONFLICT/,
  );
  await act({ ...reply, replyTo: 21, requestId: undefined });
  assert.deepEqual(
    posts.map((p) => p.endpoint),
    ["issues/7/comments", "pulls/7/comments/20/replies"],
  );
  assert.match(posts[0].body, /角色0.*agent-0/);
  // An inline reply can also appear as a submitted review without a separate message.
  discussion.reviews.push({ id: 25, state: "COMMENTED", body: "" });
  discussion.comments.push({
    id: 56,
    body: "管理员的意见",
    user: { login: "shared" },
  });
  await poll();
  assert.deepEqual(
    pending().map((v) => v.id),
    [20, 21, 56],
  );
  const github = runtime.workspaceGithubFetch;
  runtime.workspaceGithubFetch = (url, init) =>
    init.method === "POST"
      ? new Response(null, { status: 502 })
      : github(url, init);
  await assert.rejects(
    act({ ...reply, requestId: "uncertain" }),
    /WORKSPACE_GIT_REPLY_UNCONFIRMED/,
  );
});

test("a conflicting PR can be resolved on its own branch without modifying main or leaving an unfinished merge", async (t) => {
  const { git, repoDir, act, pr, peer, ws, bareDir } = await reviewFixture(t);
  const file = path.join(repoDir, "README.md");
  const revise = (text) => {
    fs.writeFileSync(file, text);
    git("add", "README.md");
    git("commit", "-m", text.trim());
    return git("rev-parse", "HEAD");
  };
  pr.head.sha = revise("海上\n");
  git("checkout", "-q", "main");
  // The pull predates a concurrent change to main. Its original base SHA is stale.
  const latest = revise("岸边\n");
  assert.notEqual(pr.base.sha, latest);
  const action = { action: "pr_sync", pullNumber: 7 };
  await assert.rejects(act(action, peer), /WORKSPACE_GIT_PR_NOT_OWNED/);
  assert.equal((await act(action)).status, "switch_branch");
  git("checkout", "-q", pr.head.ref);
  ws.git.allowCommit = false;
  await assert.rejects(act(action), /WORKSPACE_GIT_CONTRIBUTE_DISABLED/);
  ws.git.allowCommit = true;
  // Preserve Git's checked-out line endings, including CRLF on Windows.
  const clean = fs.readFileSync(file);
  fs.writeFileSync(file, "uncommitted");
  assert.equal((await act(action)).status, "dirty");
  assert.equal(fs.readFileSync(file, "utf8"), "uncommitted");
  fs.writeFileSync(file, clean);
  assert.equal(git("status", "--porcelain"), "");
  const { status, conflicts, preview } = await act(action);
  assert.equal(status, "conflict");
  assert.equal(conflicts[0].path, "README.md");
  assert.match(conflicts[0].text, /海上[\s\S]*岸边/);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("rev-parse", "HEAD"), pr.head.sha);
  assert.equal(fs.existsSync(path.join(repoDir, ".git", "MERGE_HEAD")), false);
  const text = "海上与岸边\n";
  const resolve = {
    ...action,
    preview,
    resolutions: [{ path: "README.md", text }],
    requestId: "sync",
  };
  await assert.rejects(
    act({ ...resolve, preview: "c".repeat(64) }),
    /WORKSPACE_GIT_SYNC_REQUIRED/,
  );
  await assert.rejects(
    act({ ...resolve, resolutions: [{ path: "other.md", text }] }),
    /WORKSPACE_GIT_SYNC_REQUIRED/,
  );
  const receipt = await act(resolve);
  assert.equal(receipt.status, "synced");
  assert.equal((await act(resolve)).replayed, true);
  assert.equal(git("rev-parse", "main"), latest);
  assert.equal(git("rev-parse", "HEAD^1"), pr.head.sha);
  assert.equal(git("rev-parse", "HEAD^2"), latest);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n"), text);
  assert.equal((await act(action)).status, "up_to_date");
  git("remote", "set-url", "origin", bareDir);
  await act({ action: "push" });
  assert.equal(gitSync(bareDir, ["rev-parse", pr.head.ref]), receipt.commit);
  assert.notEqual(gitSync(bareDir, ["rev-parse", "main"]), receipt.commit);
});

test("all discussion pages are checked, long comments and grouped deliveries can be continued", async (t) => {
  const { discussion, read, poll, runtime, owner, pending } =
    await reviewFixture(t);
  discussion.comments = Array.from({ length: 101 }, (_, i) => ({
    id: i + 1,
    body: `评语${i + 1}`,
  }));
  discussion.comments.at(-1).body = "星".repeat(32000) + "尾段";
  await poll();
  const first = await read({ kind: "pr_view", pullNumber: 7 });
  assert.equal(first.nextOffset, 8);
  assert.equal(first.feedback[0].id, 101);
  assert.equal(
    (await read({ kind: "pr_view", pullNumber: 7, offset: first.nextOffset }))
      .feedback[0].body,
    "尾段",
  );
  assert.equal(pending().length, 8);
  const ctx = { ...owner, allowedTools: ["workspace_git_read"] };
  const feedback = runtime.workspaces.feedback;
  feedback.opening(ctx);
  const before = pending().at(-1).seq;
  feedback.acknowledge(ctx);
  assert.ok(pending()[0].seq > before);
  const inbox = await read({ kind: "pr_inbox" });
  assert.equal(inbox.items[0].truncated, true);
  assert.equal(inbox.items[0].id, 101);
  assert.equal(inbox.nextOffset, 8);
});
