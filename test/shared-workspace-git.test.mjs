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
  const repoDir = path.join(makeTempDir(t, "qq-ws-repo-"), "story space");
  fs.mkdirSync(repoDir);
  gitSync(bareDir, ["init", "--bare", "-b", "main"]);
  gitSync(repoDir, ["init", "-b", "main"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "# 初始故事\n");
  gitSync(repoDir, ["add", "README.md"]);
  gitSync(repoDir, ["commit", "-m", "initial commit"]);
  gitSync(repoDir, ["remote", "add", "origin", bareDir]);
  gitSync(repoDir, ["push", "-u", "origin", "main"]);

  const { roleCount = 2, ...fixtureOptions } = options;
  const cfg = config(roleCount);
  for (const agent of cfg.agents)
    agent.subject = { ...agent.subject, enabled: true };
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
  const f = fixture(t, { cfg, ...fixtureOptions });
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

async function reviewFixture(
  t,
  { run, legacy = false, peerReview = false, publish = {}, roleCount = 2 } = {},
) {
  let now = Date.parse("2026-06-01T04:00:00Z");
  const setup = makeGitFixture(
    t,
    { allowPeerReview: peerReview },
    {},
    { run, roleCount, clock: () => new Date(now) },
  );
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
      const data = JSON.parse(init.body);
      const { body } = data;
      if (endpoint === "pulls") {
        pr.body = body;
        return Response.json(pr, { status: 201 });
      }
      if (endpoint === "pulls/7/reviews") {
        posts.push({ endpoint, ...data });
        const review = {
          id: 2000 + posts.length,
          state: "COMMENTED",
          body,
          user: { login: "shared" },
        };
        discussion.reviews.push(review);
        for (const c of data.comments ?? [])
          discussion.inline.push({
            ...c,
            id: 3000 + discussion.inline.length,
            pull_request_review_id: review.id,
          });
        return Response.json(review, { status: 201 });
      }
      posts.push({ endpoint, body });
      const item = { id: 1000 + posts.length, user: { login: "shared" }, body };
      (endpoint.startsWith("issues")
        ? discussion.comments
        : discussion.inline
      ).push(item);
      return Response.json(item, { status: 201 });
    }
    if (endpoint === "pulls/7") return Response.json(pr);
    if (endpoint === "pulls") return Response.json([pr]);
    if (endpoint === "pulls/7/files")
      return Response.json([
        {
          filename: "稿件.md",
          status: "modified",
          sha: "b".repeat(40),
          patch: "@@ -1 +1,2 @@\n 夜航\n+灯火",
        },
        { filename: ".env", patch: "secret" },
        {
          filename: "renamed.md",
          previous_filename: ".env.local",
          patch: "private",
        },
      ]);
    if (endpoint === "git/blobs/" + "b".repeat(40))
      return Response.json({
        encoding: "base64",
        content: Buffer.from(
          "夜航\n灯火\n" + "海".repeat(8100) + "终章",
        ).toString("base64"),
      });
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
    await act({
      action: "pr_create",
      title: pr.title,
      requestId: "publish",
      ...publish,
    });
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

test("a local invitation is addressed once, can be left unanswered and survives restart without signing up the recipient", async (t) => {
  const seen = [];
  const publish = {
    body: "@角色1能看看结尾吗？",
    reviewers: ["agent-1"],
    requestId: "publish",
  };
  const {
    runtime,
    owner,
    peer,
    ws,
    pr,
    act,
    read,
    posts,
    poll,
    discussion,
    pending,
  } = await reviewFixture(t, {
    peerReview: true,
    publish,
    run: async (p) => {
      seen.push(p.prompt);
      await p.callTool("diary_write", {
        title: "雨天",
        body: "今天决定出门散步。",
      });
    },
  });
  const other = runtime.agent(peer.agentId);
  other.subject.inboxEnabled = true;
  const catalog = scopedCatalog(runtime, peer, {
    names: ["workspace_git_read", "workspace_git_contribute"],
  }).tools;
  assert.match(catalog[0].description, /pr_files.*headSha/);
  assert.match(catalog[1].description, /reviewers.*pr_review.*pr_follow/);
  assert.match(JSON.stringify(catalog[1].inputSchema), /comments/);
  const list = await dispatchTool(runtime, owner, "workspace_list", {});
  assert.deepEqual(list.workspaces[0].git.reviewers, [
    { id: "agent-1", name: "角色1" },
  ]);
  assert.match(pr.body, /`@角色1`能看看结尾/);
  const receipt = await act({
    action: "pr_create",
    title: pr.title,
    ...publish,
  });
  assert.equal(receipt.replayed, true);
  assert.deepEqual(receipt.invited, ["agent-1"]);
  assert.deepEqual(pending(), []);
  runtime.workspaces = new SharedWorkspaceService(runtime);
  const inbox = () => read({ kind: "pr_inbox" }, peer);
  assert.deepEqual(
    (await inbox()).items.map((e) => [e.type, e.by, e.pullNumber]),
    [["invitation", "角色0", 7]],
  );
  assert.equal(
    (await read({ kind: "pr_view", pullNumber: 7 }, peer)).following,
    false,
  );
  ws.git.allowPeerReview = false;
  assert.equal((await inbox()).items.length, 0);
  ws.git.allowPeerReview = true;
  assert.equal(runtime.subjectInbox.dispatch(other), true);
  await settle(runtime);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /invitation.*结尾/);
  assert.ok((await inbox()).items[0].receivedAt);
  assert.equal(posts.length, 0);
  discussion.comments.push({ id: 800, body: "一条新意见" });
  await poll();
  assert.deepEqual(runtime.workspaces.feedback.pending(other.id), []);
  assert.equal(pending()[0].id, 800);
  assert.equal(other.id, peer.agentId);
});

test("a peer reads the PR version and posts COMMENT on the reviewed revision, then follows only subsequent changes", async (t) => {
  const {
    runtime,
    peer,
    owner,
    pr,
    read,
    act,
    git,
    discussion,
    posts,
    poll,
    pending,
  } = await reviewFixture(t, { peerReview: true, legacy: true });
  const start = git("rev-parse", "HEAD"),
    branch = git("branch", "--show-current");
  const old = {
    id: 303,
    body: "之前的讨论",
    created_at: "2026-05-01T01:00:00Z",
  };
  discussion.comments.push(old);
  const peerPending = () => runtime.workspaces.feedback.pending(peer.agentId);
  const file = { kind: "pr_files", pullNumber: 7 };
  const files = await read(file, peer);
  assert.deepEqual(
    files.items.map((f) => f.path),
    ["稿件.md"],
  );
  assert.equal(files.headSha, start);
  const item = { ...file, path: "稿件.md" };
  assert.match((await read(item, peer)).text, /\+灯火/);
  const text = await read({ ...item, view: "text" }, peer);
  assert.match(text.text, /夜航\n灯火/);
  assert.equal(text.firstLine, 1);
  assert.ok(text.nextOffset > 0);
  assert.match(
    (await read({ ...item, view: "text", offset: text.nextOffset }, peer)).text,
    /终章/,
  );
  await assert.rejects(
    read({ ...file, path: ".env" }, peer),
    /WORKSPACE_PATH_DENIED/,
  );
  await assert.rejects(
    read({ ...file, path: "其他.md", view: "text" }, peer),
    /WORKSPACE_FILE_NOT_FOUND/,
  );
  const list = await read({ kind: "pr_list" }, peer);
  assert.equal(list.items[0].authorAgentId, owner.agentId);
  const review = {
    action: "pr_review",
    pullNumber: 7,
    body: "留一点余味",
    headSha: files.headSha,
    comments: [{ path: item.path, line: 2, body: "这行很美" }],
    requestId: "read-draft",
  };
  await assert.rejects(
    act({ ...review, headSha: "9".repeat(40) }, peer),
    /WORKSPACE_GIT_REVIEW_STALE/,
  );
  await assert.rejects(
    act({ ...review, headSha: undefined }, peer),
    /WORKSPACE_GIT_REVIEW_STALE/,
  );
  await assert.rejects(
    act(
      { ...review, comments: [{ ...review.comments[0], path: ".env" }] },
      peer,
    ),
    /WORKSPACE_PATH_DENIED/,
  );
  await assert.rejects(
    act(
      {
        ...review,
        comments: [
          { ...review.comments[0], body: "github_pat_" + "a".repeat(55) },
        ],
      },
      peer,
    ),
    /SENSITIVE_OUTPUT_BLOCKED/,
  );
  await assert.rejects(act({ ...review, event: "APPROVE" }, peer));
  await assert.rejects(act({ ...review, event: "REQUEST_CHANGES" }, peer));
  await assert.rejects(act(review));
  await assert.rejects(
    act({ action: "pr_sync", pullNumber: 7 }, peer),
    /WORKSPACE_GIT_PR_NOT_OWNED/,
  );
  assert.equal(posts.length, 0);
  const receipt = await act(review, peer);
  assert.equal(receipt.following, true);
  assert.equal((await act(review, peer)).replayed, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].endpoint, "pulls/7/reviews");
  assert.equal(posts[0].event, "COMMENT");
  assert.equal(posts[0].commit_id, start);
  assert.equal(posts[0].comments[0].side, "RIGHT");
  assert.equal(posts[0].comments[0].line, 2);
  assert.match(posts[0].comments[0].body, /这行很美/);
  assert.equal(git("rev-parse", "HEAD"), start);
  assert.equal(git("branch", "--show-current"), branch);
  runtime.workspaces = new SharedWorkspaceService(runtime);
  await poll();
  assert.deepEqual(peerPending(), []);
  assert.ok(pending().some((v) => v.id === receipt.reviewId));
  assert.ok(pending().some((v) => v.type === "inline" && v.line === 2));
  const response = await act({
    action: "pr_reply",
    pullNumber: 7,
    body: "结尾又收了两行",
    replyTo: discussion.inline[0].id,
  });
  pr.head.sha = "c".repeat(40);
  await poll();
  assert.equal(
    peerPending().find((v) => v.type === "inline").id,
    response.commentId,
  );
  assert.equal(
    peerPending().find((v) => v.type === "new_commits").headSha,
    pr.head.sha,
  );
  assert.ok(!pending().some((v) => v.id === response.commentId));
  await act({ action: "pr_reply", pullNumber: 7, body: "新稿读过了" }, peer);
  await poll();
  assert.equal(peerPending().length, 2);
  pr.state = "closed";
  pr.merged = true;
  await poll();
  assert.equal(peerPending().at(-1).type, "merged");
  assert.equal(pending().at(-1).type, "merged");
  assert.equal(
    (await read({ kind: "pr_view", pullNumber: 7 }, peer)).following,
    true,
  );
});

test("a co-reviewer receives the question and location of the line that invited them", async (t) => {
  const { runtime, act, peer, pr, poll } = await reviewFixture(t, {
    peerReview: true,
    roleCount: 3,
  });
  await act(
    {
      action: "pr_review",
      pullNumber: pr.number,
      headSha: pr.head.sha,
      body: "留一点余味。",
      comments: [
        { path: "稿件.md", line: 1, body: "这个开头很好。" },
        { path: "稿件.md", line: 2, body: "@角色2 这里的灯是谁点的？" },
      ],
      reviewers: ["agent-2"],
    },
    peer,
  );
  await poll();
  const inbox = runtime.workspaces.feedback.pending("agent-2");
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].type, "invitation");
  assert.match(inbox[0].body, /这里的灯是谁点的/);
  assert.equal(inbox[0].path, "稿件.md");
  assert.equal(inbox[0].line, 2);
  assert.equal(inbox[0].headSha, pr.head.sha);
});

test("a reviewer can invite by alias, follow without posting and opt out even after replying again", async (t) => {
  const { runtime, act, peer, pr, ws, posts, poll, discussion, read } =
    await reviewFixture(t);
  const watch = { action: "pr_follow", pullNumber: 7, follow: true };
  const review = { action: "pr_review", pullNumber: 7, body: "建议多留一行。" };
  const invite = {
    action: "pr_reply",
    pullNumber: 7,
    body: "@小雨，想听听你的看法。",
  };
  await assert.rejects(act(watch, peer), /WORKSPACE_GIT_PEER_DISABLED/);
  await assert.rejects(act(review, peer), /WORKSPACE_GIT_PEER_DISABLED/);
  await assert.rejects(
    act({ ...invite, reviewers: [peer.agentId] }),
    /WORKSPACE_GIT_PEER_DISABLED/,
  );
  await assert.rejects(
    read({ kind: "pr_files", pullNumber: 7 }, peer),
    /WORKSPACE_GIT_PEER_DISABLED/,
  );
  ws.git.allowPeerReview = true;
  runtime.agent(peer.agentId).aliases = ["小雨"];
  ws.roles = ["agent-0"];
  await assert.rejects(
    act({ ...invite, reviewers: [peer.agentId] }),
    /WORKSPACE_GIT_REVIEWER_UNKNOWN/,
  );
  ws.roles = [];
  assert.equal(posts.length, 0);
  const sent = await act(invite);
  assert.deepEqual(sent.invited, [peer.agentId]);
  assert.equal(posts.length, 1);
  assert.match(posts[0].body, /`@角色1`/);
  const peerInbox = () => runtime.workspaces.feedback.pending(peer.agentId);
  assert.equal(peerInbox().length, 1);
  const f = runtime.workspaces.feedback;
  const turn = {
    ...peer,
    allowedTools: runtime.toolsFor(
      runtime.agent(peer.agentId),
      peer.conversation,
    ),
  };
  assert.match(f.opening(turn), /invitation/);
  f.acknowledge(turn);
  assert.equal(peerInbox().length, 0);
  assert.equal((await act(watch, peer)).following, true);
  assert.equal(posts.length, 1);
  discussion.comments[0].created_at = "2026-05-01T01:00:00Z";
  await poll();
  await act(invite);
  await poll();
  assert.deepEqual(
    peerInbox().map((row) => row.type),
    ["comment"],
  );
  const off = await act({ ...watch, follow: false }, peer);
  assert.equal(off.following, false);
  assert.equal((await act(review, peer)).following, false);
  runtime.workspaces = new SharedWorkspaceService(runtime);
  discussion.comments.push({ id: 929, body: "稍后再讨论" });
  pr.head.sha = "d".repeat(40);
  await poll();
  assert.equal(peerInbox().length, 1);
  assert.equal((await act({ ...review, follow: true }, peer)).following, true);
  const github = runtime.workspaceGithubFetch;
  runtime.workspaceGithubFetch = (url, init) =>
    init.method === "POST"
      ? new Response(null, { status: 502 })
      : github(url, init);
  await assert.rejects(act(review, peer), /WORKSPACE_GIT_REPLY_UNCONFIRMED/);
  ws.git.allowPushAndPr = false;
  await assert.rejects(act(review, peer), /WORKSPACE_GIT_PUSH_DISABLED/);
});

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

test("role worktrees isolate simultaneous edits, branches and commits from a staged local manuscript across restart", async (t) => {
  const { runtime, repoDir, bareDir } = makeGitFixture(
    t,
    { roleWorktrees: true },
    { allowDelete: true },
  );
  const git = (...args) => gitSync(repoDir, args);
  const local = path.join(repoDir, "README.md");
  const start = git("rev-parse", "HEAD");
  fs.writeFileSync(local, "本机暂存");
  git("add", "README.md");
  fs.writeFileSync(local, "本机继续写");
  const call = (id, name, input) =>
    dispatchTool(
      runtime,
      runtime.makeContext(id, "@subject"),
      "workspace_" + name,
      { workspaceId: "story-git", ...input },
    );
  const authors = ["agent-0", "agent-1"];
  const read = (id) => call(id, "read", { path: "README.md" });
  const contribute = (id, action, extra = {}) =>
    call(id, "git_contribute", { action, ...extra });
  const owner = {
    type: "administrator",
    id: null,
    name: "管理员",
    conversation: "@local",
  };
  const adminRead = () =>
    runtime.workspaces.readFile(owner, "story-git", "README.md");
  assert.equal((await adminRead()).text, "本机继续写");
  await Promise.all(
    authors.map(async (id) => {
      const { branch } = await contribute(id, "branch", { slug: "draft" });
      assert.equal(branch, "collab/" + id + "/draft");
      const initial = await read(id);
      assert.match(initial.text, /初始故事/);
      await call(id, "write", {
        action: "edit",
        path: "README.md",
        text: "稿件 " + id,
        baseEtag: initial.etag,
      });
    }),
  );
  runtime.workspaces = new SharedWorkspaceService(runtime);
  for (const id of authors) {
    const draft = await read(id);
    assert.equal(draft.text, "稿件 " + id);
    assert.equal(draft.lastActor.id, id);
    const state = await call(id, "git_read", { kind: "status" });
    assert.equal(state.roleWorktree, true);
    assert.equal(state.branch, "collab/" + id + "/draft");
    assert.deepEqual(
      state.changes.map((c) => c.path),
      ["README.md"],
    );
    assert.equal(JSON.stringify(state).includes(repoDir), false);
    const listing = await call(id, "list", {});
    assert.deepEqual(
      listing.items.map((i) => i.etag),
      [draft.etag],
    );
  }
  const [a, b] = authors;
  await contribute(a, "commit", { message: "first draft" });
  await contribute(a, "push");
  assert.equal(
    gitSync(bareDir, ["show", "collab/agent-0/draft:README.md"]),
    "稿件 " + a,
  );
  await call(b, "write", {
    action: "rename",
    path: "README.md",
    toPath: "notes/new.md",
  });
  const moved = await call(b, "read", { path: "notes/new.md" });
  assert.equal(moved.lastActor.id, b);
  await call(b, "delete", { path: "notes/new.md", baseEtag: moved.etag });
  assert.equal((await read(a)).text, "稿件 " + a);
  assert.equal((await adminRead()).text, "本机继续写");
  const edits = (await call(a, "history", {})).items;
  assert.deepEqual(
    edits
      .filter((e) => e.action === "edit")
      .map((e) => e.actor.id)
      .sort(),
    authors,
  );
  assert.deepEqual(
    edits.filter((e) => e.actor.type === "administrator").map((e) => e.action),
    ["external_create"],
  );
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(git("rev-parse", "HEAD"), start);
  assert.equal(git("show", ":README.md"), "本机暂存");
  assert.equal(fs.readFileSync(local, "utf8"), "本机继续写");
});

test("turning Git off restores ordinary file operations and preserves the separate draft for later", async (t) => {
  const { runtime, repoDir } = makeGitFixture(
    t,
    { roleWorktrees: true },
    { allowDelete: true },
  );
  const ws = runtime.config.sharedWorkspaces[0];
  const ctx = runtime.makeContext("agent-0", "@subject");
  const call = (kind, args = {}) =>
    dispatchTool(runtime, ctx, "workspace_" + kind, {
      workspaceId: ws.id,
      ...args,
    });
  const file = "draft.md";
  const create = (text) =>
    call("write", { action: "create", path: file, text });
  const read = () => call("read", { path: file });
  await create("独立草稿");
  ws.git.enabled = false;
  assert.deepEqual(
    (await call("list")).items.map((i) => i.path),
    ["README.md"],
  );
  const { workspaces } = await dispatchTool(runtime, ctx, "workspace_list", {});
  assert.equal(workspaces[0].git.roleWorktrees, undefined);
  await create("共享稿件");
  const shared = await read();
  assert.equal(shared.text, "共享稿件");
  assert.equal(fs.readFileSync(path.join(repoDir, file), "utf8"), shared.text);
  await call("delete", { path: file, baseEtag: shared.etag });
  ws.git.enabled = true;
  assert.equal((await read()).text, "独立草稿");
  assert.equal(gitSync(repoDir, ["status", "--porcelain"]), "");
});

test("role discovery recognizes a Git worktree registered through a directory alias", async (t) => {
  const { runtime, repoDir } = makeGitFixture(t, { roleWorktrees: true });
  const parent = repoDir + "-worktrees";
  const target = path.join(parent, "agent-0");
  gitSync(repoDir, [
    "worktree",
    "add",
    "-q",
    "-b",
    "collab/agent-0/notes",
    target,
    "main",
  ]);
  // Reproduce two spellings of the same directory, e.g. a Windows 8.3 path.
  const alias = repoDir + "-alias";
  fs.symlinkSync(parent, alias, "junction");
  const admin = gitSync(target, ["rev-parse", "--absolute-git-dir"]);
  fs.writeFileSync(
    path.join(admin, "gitdir"),
    path.join(alias, "agent-0", ".git").split(path.sep).join("/") + "\n",
  );
  const result = await dispatchTool(
    runtime,
    runtime.makeContext("agent-0", "@subject"),
    "workspace_git_read",
    { workspaceId: "story-git", kind: "status" },
  );
  assert.equal(result.branch, "collab/agent-0/notes");
  assert.equal(result.clean, true);
});

test("a pre-existing directory or another checkout cannot be taken over as a role worktree", async (t) => {
  const { runtime, repoDir } = makeGitFixture(t, { roleWorktrees: true });
  const target = path.join(repoDir + "-worktrees", "agent-0");
  fs.mkdirSync(target, { recursive: true });
  const note = path.join(target, "notes.md");
  fs.writeFileSync(note, "keep");
  const ctx = runtime.makeContext("agent-0", "@subject");
  const write = () =>
    dispatchTool(runtime, ctx, "workspace_write", {
      workspaceId: "story-git",
      action: "create",
      path: "new.md",
      text: "a",
    });
  await assert.rejects(write(), /WORKSPACE_GIT_NOT_REPO/);
  assert.equal(fs.readFileSync(note, "utf8"), "keep");
  fs.renameSync(target, target + "-old");
  gitSync(repoDir, [
    "worktree",
    "add",
    "-q",
    "-b",
    "collab/agent-1/notes",
    target,
    "main",
  ]);
  await assert.rejects(write(), /WORKSPACE_GIT_BRANCH_DENIED/);
  assert.equal(fs.existsSync(path.join(target, "new.md")), false);
  assert.equal(gitSync(repoDir, ["status", "--porcelain"]), "");
});

test("pre-existing PR feedback and review work after enabling role worktrees without switching the owner's branch", async (t) => {
  const { ws, git, repoDir, pr, discussion, poll, pending, act, read, peer } =
    await reviewFixture(t, { peerReview: true });
  ws.git.roleWorktrees = true;
  discussion.comments.push({ id: 9, body: "请再核对结尾" });
  await poll();
  assert.deepEqual(
    pending().map((x) => x.id),
    [9],
  );
  assert.equal((await read({ kind: "pr_inbox" })).items.length, 1);
  assert.equal(
    (await read({ kind: "pr_files", pullNumber: 7 }, peer)).items.length,
    1,
  );
  assert.equal(fs.existsSync(repoDir + "-worktrees"), false);
  assert.equal(
    (await act({ action: "branch", slug: "draft" })).status,
    "in_use",
  );
  assert.equal(git("branch", "--show-current"), pr.head.ref);
  git("checkout", "-q", "main");
  assert.equal(
    (await act({ action: "branch", slug: "draft" })).branch,
    pr.head.ref,
  );
  assert.equal(
    (await act({ action: "pr_sync", pullNumber: 7 })).status,
    "up_to_date",
  );
  assert.equal(git("branch", "--show-current"), "main");
});

test("one base fetch fast-forwards eligible role trees, leaves drafts and local main alone, and supports an immediate refresh", async (t) => {
  const { runtime, repoDir, git, tick, advance, branch, status, ctx } =
    syncFixture(t, { roleWorktrees: true });
  const mine = path.join(repoDir + "-worktrees", "agent-0");
  const theirs = path.join(repoDir + "-worktrees", "agent-1");
  const peer = runtime.makeContext("agent-1", "@subject");
  const start = git("rev-parse", "HEAD");
  let now = Date.now();
  runtime.now = () => now;
  const write = (role, text) =>
    dispatchTool(runtime, role, "workspace_write", {
      workspaceId: "story-git",
      action: "create",
      path: "draft.md",
      text,
    });
  const contribute = (role, action, extra) =>
    dispatchTool(runtime, role, "workspace_git_contribute", {
      workspaceId: "story-git",
      action,
      ...extra,
    });
  assert.equal((await status()).branch, null);
  await write(peer, "未取分支名的草稿");
  const first = advance("first.md");
  await tick();
  assert.equal(git("rev-parse", "origin/main"), first);
  assert.equal(git("rev-parse", "main"), start);
  assert.equal(gitSync(mine, ["rev-parse", "HEAD"]), first);
  assert.equal(gitSync(theirs, ["rev-parse", "HEAD"]), start);
  assert.equal((await status()).baseIncluded, true);
  const [notice] = runtime.workspaces.feedback.pending(peer.agentId);
  assert.equal(notice.baseSha, first);
  assert.deepEqual(notice.overlapFiles, []);
  const own = await contribute(peer, "branch", { slug: "first" });
  assert.equal(own.keptDraft, true);
  assert.equal(gitSync(theirs, ["rev-parse", "HEAD"]), start);
  assert.equal(
    fs.readFileSync(path.join(theirs, "draft.md"), "utf8"),
    "未取分支名的草稿",
  );
  const { commit } = await contribute(peer, "commit", {
    message: "peer draft",
  });
  await branch("polish");
  const second = advance("second.md");
  now += 180000;
  await tick();
  assert.equal(gitSync(mine, ["rev-parse", "HEAD"]), second);
  assert.equal(gitSync(theirs, ["rev-parse", "HEAD"]), commit);
  const latest = advance("merged.md");
  assert.equal((await branch("polish")).fastForwarded, true);
  assert.equal(gitSync(mine, ["rev-parse", "HEAD"]), latest);
  const diff = await dispatchTool(runtime, ctx, "workspace_git_read", {
    workspaceId: "story-git",
    kind: "diff",
    againstBase: true,
  });
  assert.equal(diff.diff, "");
  await write(ctx, "继续修改");
  const last = advance("later.md");
  assert.equal((await branch("next")).status, "dirty");
  assert.equal((await status()).baseIncluded, false);
  assert.equal(gitSync(mine, ["rev-parse", "HEAD"]), latest);
  assert.equal(
    fs.readFileSync(path.join(mine, "draft.md"), "utf8"),
    "继续修改",
  );
  assert.equal(git("rev-parse", "origin/main"), last);
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(git("rev-parse", "main"), start);
  assert.equal(fs.existsSync(path.join(repoDir, "first.md")), false);
  const tools = scopedCatalog(runtime, ctx, {
    names: ["workspace_git_read", "workspace_git_contribute"],
  }).tools;
  assert.match(tools[0].description, /baseIncluded/);
  assert.match(tools[1].description, /keptDraft/);
});

function syncFixture(t, options = {}, fixtureOptions = {}) {
  const f = makeGitFixture(
    t,
    { autoSyncBase: true, ...options },
    {},
    fixtureOptions,
  );
  const { runtime, repoDir, bareDir } = f;
  const git = (...args) => gitSync(repoDir, args);
  const other = makeTempDir(t, "qq-ws-owner-");
  gitSync(other, ["clone", "-q", bareDir, "."]);
  const advance = (file, text = "新稿\n") => {
    fs.writeFileSync(path.join(other, file), text);
    gitSync(other, ["add", file]);
    gitSync(other, ["commit", "-qm", "merge story"]);
    gitSync(other, ["push", "-q", "origin", "main"]);
    return gitSync(other, ["rev-parse", "HEAD"]);
  };
  const ctx = runtime.makeContext("agent-0", "@subject");
  const branch = (slug) =>
    dispatchTool(runtime, ctx, "workspace_git_contribute", {
      workspaceId: "story-git",
      action: "branch",
      slug,
    });
  const status = () =>
    dispatchTool(runtime, ctx, "workspace_git_read", {
      workspaceId: "story-git",
      kind: "status",
    });
  const tick = async () => {
    runtime.workspaces.git.tick();
    await settle(runtime);
  };
  return { ...f, git, advance, branch, status, tick, ctx, other };
}

test("base updates reach just the blocked author once, even without a branch or PR", async (t) => {
  const prompts = [];
  const { runtime, repoDir, advance, status, ctx, tick, git } = syncFixture(
    t,
    { roleWorktrees: true, allowPushAndPr: false },
    { run: async ({ prompt }) => prompts.push(prompt) },
  );
  const agent = runtime.agent("agent-0");
  agent.subject.inboxEnabled = true;
  const ws = runtime.config.sharedWorkspaces[0];
  const mine = path.join(repoDir + "-worktrees", agent.id);
  const draft = path.join(mine, "README.md");
  const pending = () => runtime.workspaces.feedback.pending(agent.id);
  const read = (input, role = ctx) =>
    dispatchTool(runtime, role, "workspace_git_read", {
      workspaceId: ws.id,
      ...input,
    });
  const peer = runtime.makeContext("agent-1", "@subject");
  let now = Date.parse("2026-06-01T04:00:00Z");
  runtime.now = () => now;
  const start = git("rev-parse", "HEAD");
  assert.equal((await status()).branch, null);
  await read({ kind: "status" }, peer);
  fs.writeFileSync(draft, "我的未提交稿件");
  const first = advance("README.md");
  await tick();
  assert.equal((await status()).baseIncluded, false);
  assert.equal((await read({ kind: "status" }, peer)).baseIncluded, true);
  assert.deepEqual(runtime.workspaces.feedback.pending(peer.agentId), []);
  assert.equal(pending().length, 1);
  const [notice] = pending();
  assert.equal(notice.type, "base_update");
  assert.equal(notice.reason, "dirty");
  assert.equal(notice.baseBranch, "main");
  assert.equal(notice.baseSha, first);
  assert.deepEqual(notice.overlapFiles, ["README.md"]);
  assert.deepEqual((await read({ kind: "pr_inbox" }, peer)).items, []);
  assert.match((await read({ kind: "show", ref: first })).diff, /新稿/);
  const [tool] = scopedCatalog(runtime, ctx, {
    names: ["workspace_git_read"],
  }).tools;
  assert.match(tool.description, /base_update.*overlapFiles/);
  ws.roles = [peer.agentId];
  assert.deepEqual(pending(), []);
  ws.roles = [];
  ws.git.autoSyncBase = false;
  assert.deepEqual(pending(), []);
  ws.git.autoSyncBase = true;
  runtime.workspaces = new SharedWorkspaceService(runtime);
  await tick();
  assert.deepEqual(pending(), [notice]);
  assert.equal(runtime.subjectInbox.dispatch(agent), true);
  await settle(runtime);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /同一文件/);
  assert.match(prompts[0], /README\.md/);
  assert.doesNotMatch(prompts[0], /我的未提交稿件/);
  assert.deepEqual(pending(), []);
  now += 180000;
  await tick();
  assert.equal(runtime.subjectInbox.dispatch(agent), false);
  const history = await read({ kind: "pr_inbox" });
  assert.equal(history.items.length, 1);
  assert.ok(history.items[0].receivedAt);
  const next = advance("next.md");
  now += 180000;
  await tick();
  assert.deepEqual(
    pending().map((m) => m.baseSha),
    [next],
  );
  assert.equal(gitSync(mine, ["rev-parse", "HEAD"]), start);
  assert.equal(fs.readFileSync(draft, "utf8"), "我的未提交稿件");
  assert.equal(git("rev-parse", "HEAD"), start);
});

test("base updates distinguish ahead and diverged drafts and compare both sides from their common commit", async (t) => {
  const { runtime, repoDir, advance, branch, tick } = syncFixture(t, {
    roleWorktrees: true,
  });
  const mine = path.join(repoDir + "-worktrees", "agent-0");
  const pending = () => runtime.workspaces.feedback.pending("agent-0");
  let now = Date.now();
  runtime.now = () => now;
  await branch("draft");
  fs.writeFileSync(path.join(mine, "README.md"), "已提交的修改");
  fs.writeFileSync(path.join(mine, "local.md"), "只有本地修改");
  gitSync(mine, ["add", "."]);
  gitSync(mine, ["commit", "-qm", "draft"]);
  await tick();
  assert.deepEqual(pending(), []);
  advance("README.md");
  now += 180000;
  await tick();
  assert.equal(pending().length, 1);
  assert.equal(pending()[0].reason, "diverged");
  assert.deepEqual(pending()[0].overlapFiles, ["README.md"]);
  assert.equal(pending()[0].branch, "collab/agent-0/draft");
  assert.equal(
    fs.existsSync(path.join(repoDir + "-worktrees", "agent-1")),
    false,
  );
});

test("base updates include safe overlaps in staged renames and new drafts and let the author inspect a merge", async (t) => {
  const { runtime, repoDir, other, branch, tick, ctx } = syncFixture(t, {
    roleWorktrees: true,
  });
  const mine = path.join(repoDir + "-worktrees", "agent-0");
  await branch("draft");
  gitSync(mine, ["mv", "README.md", "renamed.md"]);
  gitSync(other, ["checkout", "-qb", "revision"]);
  fs.writeFileSync(path.join(other, "README.md"), "主线修订");
  for (const file of ["new.md", ".env"]) {
    fs.writeFileSync(path.join(mine, file), "草稿");
    fs.writeFileSync(path.join(other, file), "主线新文件");
  }
  gitSync(other, ["add", "-f", "README.md", "new.md", ".env"]);
  gitSync(other, ["commit", "-qm", "revision"]);
  gitSync(other, ["checkout", "-q", "main"]);
  gitSync(other, ["merge", "--no-ff", "-qm", "merge revision", "revision"]);
  gitSync(other, ["push", "-q", "origin", "main"]);
  const before = gitSync(mine, ["status", "--porcelain"]);
  assert.equal((await branch("draft")).status, "dirty");
  await tick();
  const [notice] = runtime.workspaces.feedback.pending("agent-0");
  assert.deepEqual(notice.overlapFiles, ["README.md", "new.md"]);
  assert.equal(notice.overlapCount, 2);
  const { diff } = await dispatchTool(runtime, ctx, "workspace_git_read", {
    workspaceId: "story-git",
    kind: "show",
    ref: notice.baseSha,
  });
  assert.match(diff, /主线修订/);
  assert.doesNotMatch(diff, /\.env/);
  assert.equal(gitSync(mine, ["status", "--porcelain"]), before);
});

function localSyncFixture(t, options = {}) {
  const f = syncFixture(t, {
    roleWorktrees: true,
    allowPushAndPr: false,
    ...options,
  });
  const mine = path.join(f.repoDir + "-worktrees", "agent-0");
  const local = (...args) => gitSync(mine, args);
  const write = (name, text) => fs.writeFileSync(path.join(mine, name), text);
  const read = (name) =>
    fs.readFileSync(path.join(mine, name), "utf8").replaceAll("\r\n", "\n");
  const contribute = (action, extra = {}) =>
    dispatchTool(f.runtime, f.ctx, "workspace_git_contribute", {
      workspaceId: "story-git",
      action,
      ...extra,
    });
  const sync = (extra) => contribute("sync_base", extra);
  return { ...f, mine, local, write, read, contribute, sync };
}

test("sync_base keeps a first draft unpublished and untouched until the author resolves the latest preview", async (t) => {
  const {
    runtime,
    ctx,
    git,
    local,
    repoDir,
    bareDir,
    status,
    advance,
    tick,
    branch,
    sync,
    write,
    read,
  } = localSyncFixture(t);
  const file = "README.md";
  const before = git("rev-parse", "HEAD");
  assert.equal((await status()).branch, null);
  write(file, "我的稿子\n");
  write("notes.md", "未跟踪");
  const first = advance(file);
  await tick();
  const preview = await sync();
  assert.equal(preview.status, "conflict");
  assert.equal(preview.baseSha, first);
  assert.match(preview.conflicts[0].text, /我的稿子[\s\S]*新稿/);
  assert.equal(local("rev-parse", "HEAD"), before);
  assert.equal(read(file), "我的稿子\n");
  assert.equal(local("diff", "--cached"), "");
  const resolution = (p) => ({
    preview: p.preview,
    resolutions: [{ path: file, text: "取两稿之长\n" }],
  });
  write(file, "继续改的稿子\n");
  await assert.rejects(
    sync(resolution(preview)),
    /WORKSPACE_GIT_SYNC_REQUIRED/,
  );
  assert.equal(read(file), "继续改的稿子\n");
  const second = await sync();
  assert.notEqual(second.preview, preview.preview);
  const latest = advance("later.md");
  await assert.rejects(sync(resolution(second)), /WORKSPACE_GIT_SYNC_REQUIRED/);
  assert.equal(local("rev-parse", "HEAD"), before);
  const current = await sync();
  assert.match(current.conflicts[0].text, /继续改的稿子/);
  const args = { ...resolution(current), requestId: "keep-both" };
  const receipt = await sync(args);
  assert.equal(receipt.status, "synced");
  assert.equal(receipt.commit, latest);
  assert.equal((await sync(args)).replayed, true);
  assert.equal(read(file), "取两稿之长\n");
  assert.equal(read("notes.md"), "未跟踪");
  assert.equal(read("later.md"), "新稿\n");
  assert.equal(local("show", "HEAD:README.md"), "新稿");
  assert.equal(local("diff", "--cached"), "");
  assert.equal((await status()).baseIncluded, true);
  assert.equal((await status()).clean, false);
  assert.equal((await sync()).status, "up_to_date");
  assert.equal((await branch("my-story")).keptDraft, true);
  assert.equal(read(file), "取两稿之长\n");
  assert.equal(git("rev-parse", "HEAD"), before);
  assert.equal(fs.existsSync(path.join(repoDir, "later.md")), false);
  assert.equal(
    gitSync(bareDir, ["branch", "--format=%(refname:short)"]),
    "main",
  );
  const [tool] = scopedCatalog(runtime, ctx, {
    names: ["workspace_git_contribute"],
  }).tools;
  assert.match(tool.description, /sync_base.*preview.*resolutions/);
  assert.match(JSON.stringify(tool.inputSchema), /sync_base/);
  const prompt = runtime.workspaces.feedback.opening({
    ...ctx,
    allowedTools: ["workspace_git_read", "workspace_git_contribute"],
  });
  assert.match(prompt, /sync_base/);
  runtime.config.sharedWorkspaces[0].git.allowCommit = false;
  assert.doesNotMatch(
    runtime.workspaces.feedback.opening({
      ...ctx,
      allowedTools: ["workspace_git_read", "workspace_git_contribute"],
    }),
    /sync_base/,
  );
});

test("sync_base integrates a divergent branch and keeps staged and unstaged work separate from its merge commit", async (t) => {
  const { git, local, contribute, branch, advance, sync, write, read } =
    localSyncFixture(t);
  await branch("story");
  write("story.md", "第一稿");
  const saved = await contribute("commit", { message: "first draft" });
  write("story.md", "暂存稿");
  local("add", "story.md");
  write("story.md", "继续改稿");
  write("idea.md", "灵感");
  const latest = advance("index.md");
  const result = await sync();
  assert.equal(result.status, "synced");
  assert.equal(result.branch, "collab/agent-0/story");
  assert.equal(local("rev-parse", "HEAD^1"), saved.commit);
  assert.equal(local("rev-parse", "HEAD^2"), latest);
  assert.equal(local("show", "HEAD:story.md"), "第一稿");
  assert.equal(local("show", ":story.md"), "暂存稿");
  assert.equal(read("story.md"), "继续改稿");
  assert.equal(read("idea.md"), "灵感");
  assert.equal(read("index.md"), "新稿\n");
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(local("log", "-1", "--format=%ae"), "agent-0@workspace.local");
});

test("sync_base combines distant edits in one file and restores both drafts if the branch cannot move", async (t) => {
  const { mine, local, branch, advance, sync, write, read } =
    localSyncFixture(t);
  const story = "稿件 1.md";
  const start = advance(story, "第一行\n中间段\n最后一行\n");
  const { branch: name } = await branch("revision");
  write(story, "暂存开头\n中间段\n最后一行\n");
  local("add", story);
  write(story, "新的开头\n中间段\n最后一行\n");
  write("note.md", "手记");
  const latest = advance(story, "第一行\n中间段\n新的结尾\n");
  const lock = path.resolve(
    mine,
    local("rev-parse", "--git-path", "refs/heads/" + name) + ".lock",
  );
  fs.writeFileSync(lock, "", { flag: "wx" });
  await assert.rejects(sync(), /WORKSPACE_GIT_COMMAND_FAILED/);
  assert.equal(local("rev-parse", "HEAD"), start);
  assert.equal(
    local("show", ":" + story).replaceAll("\r\n", "\n"),
    "暂存开头\n中间段\n最后一行",
  );
  assert.equal(read(story), "新的开头\n中间段\n最后一行\n");
  assert.equal(read("note.md"), "手记");
  fs.unlinkSync(lock);
  assert.equal((await sync()).commit, latest);
  assert.equal(
    local("show", ":" + story).replaceAll("\r\n", "\n"),
    "暂存开头\n中间段\n新的结尾",
  );
  assert.equal(read(story), "新的开头\n中间段\n新的结尾\n");
  assert.equal(read("note.md"), "手记");
});

test("sync_base lets an author resolve different versions of one file separately", async (t) => {
  const { local, branch, advance, sync, write, read, contribute } =
    localSyncFixture(t);
  const file = "README.md";
  await branch("versions");
  write(file, "已提交\n");
  const { commit } = await contribute("commit", { message: "story" });
  write(file, "暂存\n");
  local("add", file);
  write(file, "草稿\n");
  advance(file);
  const { status, preview, conflicts } = await sync();
  assert.equal(status, "conflict");
  assert.deepEqual(
    conflicts.map((c) => c.layer),
    ["branch", "staged", "draft"],
  );
  const resolutions = conflicts.map(({ path, layer }) => ({
    path,
    layer,
    text: layer + " + 主线\n",
  }));
  await assert.rejects(
    sync({
      preview,
      resolutions: resolutions.map(({ path, text }) => ({ path, text })),
    }),
    /WORKSPACE_GIT_SYNC_REQUIRED/,
  );
  assert.equal(local("rev-parse", "HEAD"), commit);
  assert.equal(read(file), "草稿\n");
  const resolved = await sync({ preview, resolutions: resolutions.reverse() });
  assert.equal(resolved.status, "synced");
  assert.equal(local("show", "HEAD:README.md"), "branch + 主线");
  assert.equal(local("show", ":README.md"), "staged + 主线");
  assert.equal(read(file), "draft + 主线\n");
});

test("sync_base asks once for the same staged conflict even when another file is new", async (t) => {
  const { status, local, advance, sync, write, read } = localSyncFixture(t);
  await status();
  write("README.md", "我的暂存稿\n");
  local("add", "README.md");
  write("new.md", "新文件");
  advance("README.md");
  const { preview, conflicts } = await sync();
  assert.equal(conflicts.length, 1);
  const result = await sync({
    preview,
    resolutions: [{ path: "README.md", text: "我的修订稿\n" }],
  });
  assert.equal(result.status, "synced");
  assert.equal(local("show", ":README.md"), "我的修订稿");
  assert.equal(read("README.md"), "我的修订稿\n");
  assert.equal(read("new.md"), "新文件");
});

test("sync_base does not overwrite an ignored local draft when main adds the same path", async (t) => {
  const { status, local, advance, sync, write, read } = localSyncFixture(t);
  await status();
  const before = local("rev-parse", "HEAD");
  write(".gitignore", "notes.md\n");
  write("notes.md", "仅在本地\n");
  advance("notes.md");
  assert.equal((await sync()).status, "needs_admin");
  assert.equal(read("notes.md"), "仅在本地\n");
  assert.equal(local("rev-parse", "HEAD"), before);
  assert.equal(local("diff", "--cached"), "");
});

test("sync_base requires an authorized role tree and a fresh fetch, never a PR or push grant", async (t) => {
  const { runtime, repoDir, git, status, advance, sync, write, read } =
    localSyncFixture(t);
  const ws = runtime.config.sharedWorkspaces[0];
  for (const key of ["roleWorktrees", "autoSyncBase", "allowCommit"]) {
    ws.git[key] = false;
    await assert.rejects(
      sync(),
      /WORKSPACE_GIT_CONTRIBUTE_DISABLED|TOOL_DISABLED/,
    );
    ws.git[key] = true;
  }
  assert.equal(fs.existsSync(repoDir + "-worktrees"), false);
  await status();
  write("draft.md", "保留草稿");
  const latest = advance("story.md");
  assert.equal((await sync()).commit, latest);
  assert.equal(read("draft.md"), "保留草稿");
  ws.git.useRoleApps = true;
  git("remote", "set-url", "origin", "https://github.com/sample/story.git");
  await assert.rejects(sync(), /WORKSPACE_GIT_AUTH_UNAVAILABLE/);
  assert.equal(read("draft.md"), "保留草稿");
  assert.equal((await status()).baseSync.status, "failed");
});

test("auto sync refreshes a stale follow-up and a new branch immediately after a merge", async (t) => {
  const { git, advance, branch, status, runtime, ctx, repoDir } =
    syncFixture(t);
  git("branch", "collab/agent-0/polish");
  const merged = advance("story.md");
  const result = await branch("polish");
  assert.equal(git("rev-parse", "HEAD"), merged);
  assert.equal(result.fastForwarded, true);
  assert.equal(git("rev-parse", "main"), merged);
  assert.equal(
    fs.readFileSync(path.join(repoDir, "story.md"), "utf8").trim(),
    "新稿",
  );
  git("commit", "--allow-empty", "-qm", "own changes");
  const draft = git("rev-parse", "HEAD");
  const next = advance("second.md");
  assert.equal((await branch("next")).existed, false);
  assert.equal(git("rev-parse", "HEAD"), next);
  assert.equal(git("rev-parse", "main"), next);
  assert.equal((await branch("polish")).fastForwarded, false);
  assert.equal(git("rev-parse", "HEAD"), draft);
  assert.equal((await status()).baseSync.commit, next);
  const tools = scopedCatalog(runtime, ctx, {
    names: ["workspace_git_read", "workspace_git_contribute"],
  }).tools;
  assert.match(tools[0].description, /baseSync/);
  assert.match(tools[1].description, /已合并.*新.*分支/);
});

test("background sync respects the schedule, the pause switch and uncommitted work on main", async (t) => {
  const { git, advance, runtime, tick, status, repoDir } = syncFixture(t);
  const start = git("rev-parse", "HEAD");
  const latest = advance("merged.md");
  let now = Date.now();
  runtime.now = () => now;
  runtime.config.globalPaused = true;
  await tick();
  runtime.config.globalPaused = false;
  runtime.config.mode = "isolated";
  await tick();
  assert.equal(git("rev-parse", "origin/main"), start);
  runtime.config.mode = "live";
  const note = path.join(repoDir, "notes.md");
  fs.writeFileSync(note, "unsaved");
  await tick();
  assert.equal(git("rev-parse", "origin/main"), latest);
  assert.equal(git("rev-parse", "main"), start);
  assert.equal((await status()).baseSync.status, "dirty");
  assert.equal(fs.readFileSync(note, "utf8"), "unsaved");
  fs.unlinkSync(note);
  now += 60000;
  await tick();
  assert.equal(git("rev-parse", "HEAD"), start);
  now += 120000;
  await tick();
  assert.equal(git("rev-parse", "HEAD"), latest);
  assert.equal((await status()).baseSync.status, "updated");
});

test("background sync never switches an active draft or overwrites a separate checkout", async (t) => {
  const { git, advance, tick, repoDir, runtime, status } = syncFixture(t);
  let now = Date.now();
  runtime.now = () => now;
  git("checkout", "-qb", "collab/agent-1/draft");
  const draft = git("rev-parse", "HEAD");
  const text = path.join(repoDir, "README.md");
  fs.writeFileSync(text, "pending");
  git("add", "README.md");
  const merged = advance("merged.md");
  await tick();
  assert.equal(git("rev-parse", "main"), merged);
  assert.equal(git("branch", "--show-current"), "collab/agent-1/draft");
  assert.equal(git("rev-parse", "HEAD"), draft);
  assert.equal(git("show", ":README.md"), "pending");
  assert.equal(fs.existsSync(path.join(repoDir, "merged.md")), false);
  const other = makeTempDir(t, "qq-main-checkout-");
  git("worktree", "add", "-q", other, "main");
  advance("later.md");
  now += 180000;
  await tick();
  assert.equal(git("rev-parse", "main"), merged);
  assert.equal((await status()).baseSync.status, "in_use");
});

test("a divergent main stays intact and a new branch starts at the remote commit", async (t) => {
  const { git, advance, branch, status } = syncFixture(t);
  git("commit", "--allow-empty", "-qm", "private changes");
  const local = git("rev-parse", "HEAD");
  const remote = advance("merged.md");
  await branch("new");
  assert.equal(git("rev-parse", "main"), local);
  assert.equal(git("rev-parse", "HEAD"), remote);
  assert.equal((await status()).baseSync.status, "diverged");
});

test("a failed fetch does not silently start from a stale base and is retried on the next branch request", async (t) => {
  const { git, advance, branch, status, bareDir, tick } = syncFixture(t);
  const latest = advance("chapter.md");
  git("remote", "set-url", "origin", "https://example.invalid/sample/story");
  await tick();
  assert.equal((await status()).baseSync.status, "failed");
  await assert.rejects(branch("fresh"), /WORKSPACE_GIT_REMOTE_UNSUPPORTED/);
  assert.equal(git("branch", "--show-current"), "main");
  git("remote", "set-url", "origin", bareDir);
  await branch("fresh");
  assert.equal(git("rev-parse", "HEAD"), latest);
});

test("branch preserves staged work and never falls back to admin authentication", async (t) => {
  const { git, advance, branch, repoDir, runtime } = syncFixture(t);
  const head = git("rev-parse", "HEAD");
  advance("new.md");
  fs.writeFileSync(path.join(repoDir, "README.md"), "pending");
  git("add", "README.md");
  assert.equal((await branch("polish")).status, "dirty");
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("show", ":README.md"), "pending");
  runtime.config.sharedWorkspaces[0].git.useRoleApps = true;
  git("remote", "set-url", "origin", "https://github.com/sample/story.git");
  await assert.rejects(branch("polish"), /WORKSPACE_GIT_AUTH_UNAVAILABLE/);
  assert.equal(git("branch", "--list", "collab/*"), "");
});

test("opted-out workspaces keep offline branch behavior", async (t) => {
  const { git, advance, branch, status, tick } = syncFixture(t, {
    autoSyncBase: false,
  });
  const start = git("rev-parse", "HEAD");
  advance("later.md");
  await tick();
  await branch("offline");
  assert.equal(git("rev-parse", "HEAD"), start);
  assert.equal((await status()).baseSync, undefined);
});
