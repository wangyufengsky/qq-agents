// @ts-check
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { addProjectApp, requestGithub, roleApp } from "./github-app.mjs";
import {
  canCreateWorkspace,
  sharedWorkspaceSchema,
  workspaceAllows,
} from "./policy.mjs";

/** @typedef {import("./service.mjs").SharedWorkspaceService} Service */
/** @typedef {Extract<Parameters<Service["listWorkspaces"]>[0],{type:"agent"}>} Actor */
/** @typedef {{action:"create"|"update",workspaceId:string,requestId:string,name:string,description:string}} Input */
/** @typedef {import("./policy.mjs").SharedWorkspaceConfig} Workspace */

/** @param {any} response @param {string} repo @param {number} [id] */
function privateRepository(response, repo, id) {
  if (
    response?.private !== true ||
    !Number.isSafeInteger(response.id) ||
    response.id <= 0 ||
    response.full_name?.toLowerCase() !== repo.toLowerCase() ||
    (id && response.id !== id)
  )
    throw Error("WORKSPACE_PROJECT_UNCONFIRMED");
  return Number(response.id);
}

/** @param {Service} service @param {Actor} actor @param {Input} input */
export async function workspaceProject(service, actor, input) {
  const { runtime, store, git } = service;
  const { workspaceId, requestId, name, description, action } = input;
  const config = runtime.config;
  const policy = config.workspaceCreation;
  const current = () => {
    runtime.assertActive(actor.ctx);
    if (runtime.config !== config || runtime.configChanging)
      throw Error("CONFIG_CONFLICT");
    if (
      !canCreateWorkspace(config, actor.id, actor.conversation) ||
      actor.ctx.intentOnly ||
      actor.ctx.scheduleRunId ||
      actor.ctx.runtimeKind === "functional-agent"
    )
      throw Error("WORKSPACE_ACCESS_DENIED");
  };
  current();
  runtime.assertSafeOutput(actor.ctx, workspaceId);
  runtime.assertSafeOutput(actor.ctx, name);
  runtime.assertSafeOutput(actor.ctx, description);
  const actorKey = "agent:" + actor.id;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ input, policy }))
    .digest("hex");
  /** @type {Workspace[]} */
  const workspaces = config.sharedWorkspaces;
  const existing = workspaces.find((ws) => ws.id === workspaceId);
  const previous = store.getReceipt(workspaceId, actorKey, requestId);
  if (previous) {
    if (previous.fingerprint !== fingerprint)
      throw Error("WORKSPACE_REQUEST_CONFLICT");
    if (!workspaceAllows(existing, actor.id, actor.conversation))
      throw Error("WORKSPACE_ACCESS_DENIED");
    return { ...JSON.parse(previous.result_json), replayed: true };
  }
  /** @param {Workspace[] | null} next @param {object} result */
  async function finish(next, result) {
    current();
    if (next)
      await runtime.changeConfig(
        { ...config, sharedWorkspaces: next },
        runtime.configStore.revision,
      );
    store.commitEdit({
      workspaceId,
      actor,
      action: "project_" + action,
      relPath: "",
      summary: name,
      conversation: actor.conversation,
      requestId,
      createdAt: service.nowIso(),
      receipt: { actorKey, requestId, fingerprint, result },
    });
    return result;
  }
  if (action === "update") {
    const ws = service.resolveWorkspace(actor, workspaceId);
    if (ws.maintainerId !== actor.id) throw Error("WORKSPACE_ACCESS_DENIED");
    return finish(
      workspaces.map((w) => (w === ws ? { ...ws, name, description } : w)),
      { status: "updated", workspaceId, maintainerId: actor.id },
    );
  }
  const checkpoint = store.getReceipt("@projects", actorKey, requestId);
  if (checkpoint && checkpoint.fingerprint !== fingerprint)
    throw Error("WORKSPACE_REQUEST_CONFLICT");
  const saved = checkpoint && JSON.parse(checkpoint.result_json);
  if (saved?.error) throw Error(saved.error);
  if (existing && !saved?.result) throw Error("WORKSPACE_PROJECT_EXISTS");
  if (!existing && workspaces.length >= 32)
    throw Error("WORKSPACE_PROJECT_LIMIT");
  const parent = existing
    ? service.validateRoot(policy.root)
    : service.projectRoot(policy.root, workspaceId);
  const folder = path.join(parent.realPath, workspaceId);
  const ws = sharedWorkspaceSchema.parse({
    id: workspaceId,
    name,
    description,
    maintainerId: actor.id,
    root: path.join(folder, "repo"),
    roles: policy.roles,
    scopes: ["subject", "desktop", "world"],
    git: {
      enabled: true,
      allowCommit: true,
      allowPushAndPr: true,
      allowPeerReview: true,
      auth: "gh",
      useRoleApps: true,
      roleWorktrees: true,
      autoSyncBase: true,
    },
  });
  if (existing && !isDeepStrictEqual(existing, ws))
    throw Error("WORKSPACE_PROJECT_EXISTS");
  const folderExists = () => fs.lstatSync(folder, { throwIfNoEntry: false });
  if (!saved?.folder && folderExists()) throw Error("WORKSPACE_PROJECT_EXISTS");
  const repository = policy.owner + "/" + workspaceId;
  const token = await git.projectCredential(ws);
  const account = await requestGithub(git.fetchGithub, token, "GET", "/user");
  if (account?.login?.toLowerCase() !== policy.owner.toLowerCase())
    throw Error("WORKSPACE_PROJECT_ACCOUNT_MISMATCH");
  current();
  service.validateRoot(policy.root, parent);
  /** @param {object} value */
  const save = (value) =>
    store.projectCheckpoint(
      actorKey,
      requestId,
      fingerprint,
      value,
      service.nowIso(),
    );
  let repoId;
  if (saved) {
    const response = await requestGithub(
      git.fetchGithub,
      token,
      "GET",
      "/repos/" + repository,
    );
    repoId = privateRepository(response, repository, saved.repoId);
  } else {
    // Never retry a POST whose response could have been lost, or attach an existing repository by name.
    save({ error: "WORKSPACE_PROJECT_UNCONFIRMED" });
    try {
      const response = await requestGithub(
        git.fetchGithub,
        token,
        "POST",
        "/user/repos",
        { name: workspaceId, private: true, auto_init: true },
      );
      repoId = privateRepository(response, repository);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "WORKSPACE_PROJECT_REJECTED"
      )
        save({ error: error.message });
      throw error;
    }
    save({ repoId });
  }
  try {
    current();
    service.validateRoot(policy.root, parent);
    if (!saved?.folder) fs.mkdirSync(folder, { mode: 0o700 });
    const snap = service.validateRoot(folder);
    const identity = [snap.dev, snap.ino].join(":");
    if (saved?.folder && saved.folder !== identity)
      throw Error("WORKSPACE_PATH_DENIED");
    if (!saved?.cloned) {
      save({ repoId, folder: identity });
      if (fs.lstatSync(ws.root, { throwIfNoEntry: false }))
        throw Error("WORKSPACE_PATH_DENIED");
      await git.cloneProject(ws, repository, token);
    }
    const checkout = service.validateRoot(ws.root);
    const cloned = [checkout.dev, checkout.ino].join(":");
    if (saved?.cloned && saved.cloned !== cloned)
      throw Error("WORKSPACE_PATH_DENIED");
    // Config and the edit receipt live in different stores. Repair only a matching
    // registration, preserving its original App results without repeating grants.
    if (saved?.result)
      return await finish(existing ? null : [...workspaces, ws], saved.result);
    save({ repoId, folder: identity, cloned });
    current();
    // App access is scoped by the numeric id returned by the creation call.
    // A missing binding never switches a contributor to administrator credentials.
    const pendingApps = (
      await Promise.all(
        ws.roles.map(async (id) => {
          try {
            const app = roleApp(runtime.installationRoot, id);
            await addProjectApp(
              git.fetchGithub,
              token,
              app,
              policy.owner,
              repoId,
              current,
            );
            return [];
          } catch {
            return [id];
          }
        }),
      )
    ).flat();
    current();
    service.validateRoot(folder, snap);
    service.validateRoot(ws.root, checkout);
    const result = {
      status: "created",
      workspaceId,
      maintainerId: actor.id,
      repository,
      private: true,
      roles: ws.roles,
      pendingApps,
    };
    save({ repoId, folder: identity, cloned, result });
    return await finish([...workspaces, ws], result);
  } catch (cause) {
    throw Error("WORKSPACE_PROJECT_INCOMPLETE", { cause });
  }
}
