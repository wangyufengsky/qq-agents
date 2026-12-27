import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateConfig } from "../src/core/config.mjs";
import { configImpact } from "../src/core/config-impact.mjs";
import { createServer } from "../src/server.mjs";
import { toolAvailable } from "../src/tools/catalog.mjs";
import { dispatchTool } from "../src/tools/index.mjs";
import { config, fixture } from "./helpers.mjs";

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

function makeGitFixture(t, gitOverrides = {}, wsOverrides = {}) {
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
  const f = fixture(t, { cfg });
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
