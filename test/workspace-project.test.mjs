import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config, context, fixture, temp } from "./helpers.mjs";
import { ConfigStore, validateConfig } from "../src/core/config.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { dispatchTool } from "../src/tools/index.mjs";
import { SharedWorkspaceService } from "../src/workspace/service.mjs";

const create = {
  action: "create",
  workspaceId: "table-story",
  name: "桌上故事",
  description: "一起写故事",
  requestId: "start-story",
};
const repository = {
  private: true,
  full_name: "author/table-story",
  id: 58,
  default_branch: "main",
};
const tool = "workspace_project";
function setup(t, options = {}) {
  const cfg = config(4);
  const root = temp(t);
  const roles = cfg.agents.slice(0, 3).map((a) => a.id);
  cfg.workspaceCreation = { owner: "author", root, roles };
  cfg.desktopHome.enabled = true;
  cfg.gaia.avatarRoles = roles;
  for (const a of cfg.agents) a.subject.enabled = true;
  const { runtime, configStore } = fixture(t, { cfg });
  const ctx = context(runtime, roles[0], "@subject");
  const calls = [];
  const provision = () => {
    runtime.workspaces.git.projectCredential = async () => "fixture-admin";
    runtime.workspaces.git.cloneProject = async (ws, repo, token) => {
      assert.equal(repo, repository.full_name);
      assert.equal(token, "fixture-admin");
      if (options.failClone) throw Error("offline");
      fs.mkdirSync(ws.root);
      const git = (...args) =>
        execFileSync(
          "git",
          [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.com",
            ...args,
          ],
          { cwd: ws.root, stdio: "pipe" },
        );
      git("init", "-b", "main");
      fs.writeFileSync(path.join(ws.root, "README.md"), "# table-story\n");
      git("add", "README.md");
      git("commit", "-m", "fixture");
      git("remote", "add", "origin", "https://github.com/" + repo + ".git");
    };
  };
  provision();
  runtime.workspaceGithubFetch = async (url, init) => {
    const { pathname } = new URL(url);
    calls.push([init.method, pathname]);
    if (pathname === "/users/author/installation") {
      const { iss } = JSON.parse(
        Buffer.from(init.headers.Authorization.split(".")[1], "base64url"),
      );
      return Response.json({
        app_id: iss,
        id: iss + 100,
        app_slug: "role-" + iss,
        account: { login: "author" },
        repository_selection: iss === 2 ? "all" : "selected",
      });
    }
    assert.equal(init.headers.Authorization, "Bearer fixture-admin");
    if (pathname === "/user")
      return Response.json({ login: options.account ?? "author" });
    if (pathname === "/user/repos") {
      assert.deepEqual(JSON.parse(init.body), {
        name: "table-story",
        private: true,
        auto_init: true,
      });
      if (options.uncertain) throw Error("offline");
      return Response.json(options.response ?? repository, {
        status: options.status ?? 201,
      });
    }
    if (pathname === "/repos/author/table-story")
      return Response.json(options.response ?? repository);
    if (init.method === "PUT")
      return new Response(null, {
        status: pathname.includes("/103/") ? 403 : 204,
      });
    throw Error("unexpected API call");
  };
  return {
    runtime,
    ctx,
    root,
    roles,
    configStore,
    calls,
    provision,
    call: (input = create, actor = ctx) => runtime.callTool(actor, tool, input),
  };
}
function bindApps(runtime, roles) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const apps = path.join(runtime.installationRoot, "github-apps");
  fs.mkdirSync(apps);
  for (const [index, id] of roles.entries()) {
    const appId = index + 1;
    fs.writeFileSync(
      path.join(apps, id + ".json"),
      JSON.stringify({
        appId,
        slug: "role-" + appId,
        botId: appId + 200,
        privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
      }),
    );
  }
}

test("a role creates a private project once and keeps working as Maintainer without acquiring merge rights", async (t) => {
  const { runtime, ctx, roles, root, calls, configStore, call } = setup(t);
  bindApps(runtime, roles);
  const catalog = scopedCatalog(runtime, ctx, { names: [tool] });
  assert.match(catalog.tools[0].description, /Maintainer/);
  assert.match(JSON.stringify(catalog.tools[0].inputSchema), /requestId/);
  assert.deepEqual(
    (await runtime.callTool(ctx, "workspace_list", {})).creation,
    { private: true, roles },
  );
  const [created, replay] = await Promise.all([call(), call()]);
  assert.deepEqual(created, {
    status: "created",
    private: true,
    roles,
    workspaceId: create.workspaceId,
    repository: repository.full_name,
    maintainerId: roles[0],
    pendingApps: [roles[2]],
  });
  assert.deepEqual(replay, { ...created, replayed: true });
  assert.deepEqual(
    calls.filter((c) => c[0] === "POST"),
    [["POST", "/user/repos"]],
  );
  assert.deepEqual(
    calls
      .filter((c) => c[0] === "PUT")
      .map((c) => c[1])
      .sort(),
    [
      "/user/installations/101/repositories/58",
      "/user/installations/103/repositories/58",
    ],
  );
  assert.equal(runtime.assertActive(ctx).id, roles[0]);
  const [ws] = new ConfigStore(configStore.file).value.sharedWorkspaces;
  assert.deepEqual(ws.roles, roles);
  assert.deepEqual(ws.scopes, ["subject", "desktop", "world"]);
  assert.equal(ws.maintainerId, roles[0]);
  assert.equal(
    ws.root,
    path.join(fs.realpathSync(root), create.workspaceId, "repo"),
  );
  for (const feature of [
    "useRoleApps",
    "roleWorktrees",
    "allowPeerReview",
    "autoSyncBase",
    "allowPushAndPr",
    "allowCommit",
  ])
    assert.equal(ws.git[feature], true);
  assert.equal(ws.allowDelete, false);
  const other = context(runtime, roles[1], "@subject");
  const listed = await runtime.callTool(other, "workspace_list", {});
  assert.equal(listed.workspaces[0].maintainerId, roles[0]);
  assert.ok(!JSON.stringify(listed).includes(root));
  const status = await runtime.callTool(other, "workspace_git_read", {
    workspaceId: ws.id,
    kind: "status",
  });
  assert.equal(status.githubLogin, "role-2[bot]");
  assert.equal(status.roleWorktree, true);
  await runtime.callTool(other, "workspace_write", {
    workspaceId: ws.id,
    action: "create",
    path: "chapter.md",
    text: "第一幕",
  });
  assert.equal(fs.existsSync(path.join(ws.root, "chapter.md")), false);
  const update = {
    ...create,
    action: "update",
    requestId: "update-story",
    name: "新名字",
    description: "第二版",
  };
  await assert.rejects(call(update, other), /WORKSPACE_ACCESS_DENIED/);
  assert.equal((await call(update)).status, "updated");
  assert.equal((await call(update)).replayed, true);
  assert.equal(
    runtime.config.sharedWorkspaces[0].description,
    update.description,
  );
  assert.equal(runtime.config.sharedWorkspaces[0].name, update.name);
  await assert.rejects(
    call({ ...create, workspaceId: "other" }),
    /WORKSPACE_REQUEST_CONFLICT/,
  );
  await assert.rejects(
    call({ ...create, requestId: "second" }),
    /WORKSPACE_PROJECT_EXISTS/,
  );
  assert.ok(
    !runtime.toolsFor(runtime.agent(roles[0]), "group:20000").includes(tool),
  );
  assert.equal(
    runtime.workspaces.store
      .listEdits(ws.id)
      .items.filter((row) => row.action === "project_create").length,
    1,
  );
});
test("a failed checkout resumes only the original private repository, including after service restart", async (t) => {
  const options = { failClone: true };
  const { runtime, call, provision, calls } = setup(t, options);
  await assert.rejects(call(), /WORKSPACE_PROJECT_INCOMPLETE/);
  assert.equal(runtime.config.sharedWorkspaces.length, 0);
  runtime.workspaces = new SharedWorkspaceService(runtime);
  provision();
  options.failClone = false;
  options.response = { ...repository, id: 99 };
  await assert.rejects(call(), /WORKSPACE_PROJECT_UNCONFIRMED/);
  options.response = repository;
  const created = await call();
  assert.equal(created.status, "created");
  assert.deepEqual(created.pendingApps, created.roles);
  assert.equal(calls.filter((c) => c[0] === "POST").length, 1);
});
test("a saved project missing its receipt recovers exactly once without rewriting config or reauthorizing Apps", async (t) => {
  const options = {};
  const { runtime, call, provision, calls, configStore, root, roles } = setup(
    t,
    options,
  );
  bindApps(runtime, roles);
  const { store } = runtime.workspaces;
  const commit = store.commitEdit.bind(store);
  store.commitEdit = (edit) => {
    if (edit.action === "project_create") throw Error("receipt offline");
    return commit(edit);
  };
  await assert.rejects(call(), /WORKSPACE_PROJECT_INCOMPLETE/);
  const [ws] = new ConfigStore(configStore.file).value.sharedWorkspaces;
  assert.equal(ws.id, create.workspaceId);
  assert.equal(store.listEdits(ws.id).items.length, 0);
  const revision = configStore.revision;
  const before = calls.length;
  runtime.workspaces = new SharedWorkspaceService(runtime);
  provision();
  runtime.changeConfig = () => assert.fail("must not save the workspace twice");
  options.response = { ...repository, private: false };
  await assert.rejects(call(), /WORKSPACE_PROJECT_UNCONFIRMED/);
  options.response = repository;
  const original = runtime.config.sharedWorkspaces[0];
  runtime.config.sharedWorkspaces[0] = { ...original, maintainerId: roles[1] };
  await assert.rejects(call(), /WORKSPACE_PROJECT_EXISTS/);
  runtime.config.sharedWorkspaces[0] = original;
  const repo = path.join(root, ws.id, "repo");
  fs.renameSync(repo, repo + ".old");
  fs.mkdirSync(repo);
  await assert.rejects(call(), /WORKSPACE_PROJECT_INCOMPLETE/);
  fs.rmdirSync(repo);
  fs.renameSync(repo + ".old", repo);
  assert.equal(store.listEdits(ws.id).items.length, 0);
  const recovered = await call();
  assert.equal(recovered.status, "created");
  assert.deepEqual(recovered.pendingApps, [roles[2]]);
  assert.deepEqual(await call(), { ...recovered, replayed: true });
  assert.equal(configStore.revision, revision);
  assert.equal(runtime.config.sharedWorkspaces.length, 1);
  assert.ok(calls.slice(before).every(([method]) => method === "GET"));
  assert.equal(store.listEdits(ws.id).items.length, 1);
  assert.equal(store.listEdits(ws.id).items[0].action, "project_create");
});

test("after a save failure only the original verified checkout can be registered", async (t) => {
  const { runtime, call, calls, configStore, root } = setup(t);
  const save = configStore.save;
  configStore.save = () => {
    throw Error("disk full");
  };
  await assert.rejects(call(), /WORKSPACE_PROJECT_INCOMPLETE/);
  configStore.save = save;
  const repo = path.join(root, create.workspaceId, "repo");
  const moved = repo + ".moved";
  fs.renameSync(repo, moved);
  fs.mkdirSync(repo);
  await assert.rejects(call(), /WORKSPACE_PROJECT_INCOMPLETE/);
  assert.equal(runtime.config.sharedWorkspaces.length, 0);
  fs.rmdirSync(repo);
  fs.renameSync(moved, repo);
  assert.equal((await call()).status, "created");
  assert.equal(calls.filter((c) => c[0] === "POST").length, 1);
});

test("project tools require an explicit creator, a usable directory and a matching admin account", async (t) => {
  const { runtime, call, ctx, calls, root, roles } = setup(t, {
    account: "other",
  });
  const cfg = runtime.config;
  assert.equal(config(1).workspaceCreation, null);
  for (const scope of ["@subject", "@desktop", "@world"])
    assert.ok(
      runtime.toolsFor(runtime.agent(roles[0]), scope).includes(tool),
      scope,
    );
  for (const scope of ["group:20000", "private:30000", "@work:example"])
    assert.ok(!runtime.toolsFor(runtime.agent(roles[0]), scope).includes(tool));
  assert.throws(() =>
    validateConfig({
      ...cfg,
      workspaceCreation: { owner: "author", root, roles: [] },
    }),
  );
  assert.throws(
    () =>
      validateConfig({
        ...cfg,
        workspaceCreation: { owner: "author", root, roles: ["unknown"] },
      }),
    /INVALID_REFERENCE/,
  );
  const other = context(runtime, "agent-3", "@subject");
  assert.ok(
    !runtime.toolsFor(runtime.agent("agent-3"), "@subject").includes(tool),
  );
  await assert.rejects(
    dispatchTool(runtime, other, tool, create),
    /WORKSPACE_ACCESS_DENIED/,
  );
  for (const invalid of [
    { workspaceId: "../other" },
    { owner: "other" },
    { root },
    { private: false },
    { maintainerId: "agent-3" },
    { requestId: undefined },
  ])
    await assert.rejects(
      dispatchTool(runtime, ctx, tool, { ...create, ...invalid }),
      { name: "ZodError" },
    );
  fs.mkdirSync(path.join(root, "taken"));
  await assert.rejects(
    call({ ...create, workspaceId: "taken" }),
    /WORKSPACE_PROJECT_EXISTS/,
  );
  assert.deepEqual(calls, []);
  await assert.rejects(call(), /WORKSPACE_PROJECT_ACCOUNT_MISMATCH/);
  assert.deepEqual(calls, [["GET", "/user"]]);
  runtime.config.mode = "isolated";
  await assert.rejects(
    dispatchTool(runtime, ctx, tool, create),
    /WORKSPACE_ACCESS_DENIED|AGENT_PAUSED_OR_EXPIRED/,
  );
});
test("a lost response, a public result or a name collision cannot attach a repository or repeat a POST", async (t) => {
  for (const options of [
    { uncertain: true },
    { response: { ...repository, private: false } },
    { status: 422 },
  ]) {
    const { call, runtime, calls } = setup(t, options);
    for (let i = 0; i < 2; i++)
      await assert.rejects(
        call(),
        options.status === 422
          ? /WORKSPACE_PROJECT_REJECTED/
          : /WORKSPACE_PROJECT_UNCONFIRMED/,
      );
    assert.equal(runtime.config.sharedWorkspaces.length, 0);
    assert.equal(calls.filter((c) => c[0] === "POST").length, 1);
  }
});
