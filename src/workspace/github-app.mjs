// @ts-check
import { sign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readState, writeState } from "../core/state-file.mjs";

/**
 * @param {typeof fetch} fetchFn
 * @param {string} token
 * @param {"GET" | "POST" | "PUT"} method
 * @param {string} endpoint
 * @param {unknown} [body]
 */
export async function requestGithub(fetchFn, token, method, endpoint, body) {
  const url = new URL(endpoint, "https://api.github.com");
  if (url.origin !== "https://api.github.com")
    throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
  // A lost response or a failed gateway cannot rule out an already published reply.
  const uncertain =
    endpoint === "/user/repos"
      ? "WORKSPACE_PROJECT_UNCONFIRMED"
      : method === "POST" && /\/(comments|replies|reviews)$/.test(endpoint)
        ? "WORKSPACE_GIT_REPLY_UNCONFIRMED"
        : "WORKSPACE_GIT_PR_FAILED";
  let response;
  try {
    response = await fetchFn(url.href, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "qq-agents-shared-workspace",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (error) {
    throw Error(uncertain, { cause: error });
  }
  /** @type {any} */
  let payload;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    if (response.status >= 500) throw Error(uncertain);
    if (endpoint === "/user/repos" && response.status === 422)
      throw Error("WORKSPACE_PROJECT_REJECTED");
    if (response.status === 401 || response.status === 403) {
      throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
    }
    if (
      method === "POST" &&
      response.status === 422 &&
      typeof payload?.message === "string" &&
      /pull request already exists/i.test(payload.message)
    ) {
      throw Error("WORKSPACE_GIT_PR_EXISTS");
    }
    if (
      method === "POST" &&
      response.status === 422 &&
      Array.isArray(payload?.errors) &&
      payload.errors.some(
        (/** @type {any} */ e) =>
          typeof e?.message === "string" &&
          /pull request already exists/i.test(e.message),
      )
    ) {
      throw Error("WORKSPACE_GIT_PR_EXISTS");
    }
    throw Error("WORKSPACE_GIT_PR_FAILED");
  }
  if (method === "PUT" && response.status !== 204)
    throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
  if (endpoint === "/user/repos" && response.status !== 201)
    throw Error(uncertain);
  return payload;
}

const binding = z.strictObject({
  appId: z.number().int().positive(),
  slug: z.string().regex(/^[a-z0-9-]+$/i),
  botId: z.number().int().positive(),
  privateKey: z.string().min(1),
});
/** @typedef {z.infer<typeof binding>} Binding */

/** @param {string} root @param {string} agentId */
function file(root, agentId) {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(agentId))
    throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
  return path.join(root, "github-apps", agentId + ".json");
}

/** @param {string} root @param {string} agentId */
export function roleApp(root, agentId) {
  try {
    return binding.parse(readState(file(root, agentId)));
  } catch {
    throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
  }
}

/** @param {Binding} app */
export const botEmail = (app) =>
  `${app.botId}+${app.slug}[bot]@users.noreply.github.com`;

/** @param {{appId:number,privateKey:string}} app */
function jwt(app) {
  const now = Math.floor(Date.now() / 1000);
  /** @param {object} data */
  const encode = (data) =>
    Buffer.from(JSON.stringify(data)).toString("base64url");
  const input =
    encode({ alg: "RS256", typ: "JWT" }) +
    "." +
    encode({ iss: app.appId, iat: now - 60, exp: now + 540 });
  return (
    input +
    "." +
    sign("RSA-SHA256", Buffer.from(input), app.privateKey).toString("base64url")
  );
}

/** @param {typeof fetch} fetchFn @param {Binding} app @param {string} owner */
export async function userInstallation(fetchFn, app, owner) {
  const install = await requestGithub(
    fetchFn,
    jwt(app),
    "GET",
    `/users/${encodeURIComponent(owner)}/installation`,
  );
  if (
    install?.app_id !== app.appId ||
    install.app_slug !== app.slug ||
    install.account?.login?.toLowerCase() !== owner.toLowerCase() ||
    !Number.isSafeInteger(install.id) ||
    install.suspended_at ||
    !["all", "selected"].includes(install.repository_selection)
  )
    throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
  return {
    id: install.id,
    selected: install.repository_selection === "selected",
  };
}

/** Only install already bound Apps on the just-created private repository.
 * @param {typeof fetch} fetchFn @param {string} token @param {Binding} app
 * @param {string} owner @param {number} repoId @param {()=>void} current */
export async function addProjectApp(
  fetchFn,
  token,
  app,
  owner,
  repoId,
  current,
) {
  const install = await userInstallation(fetchFn, app, owner);
  if (install.selected) {
    current();
    await requestGithub(
      fetchFn,
      token,
      "PUT",
      `/user/installations/${install.id}/repositories/${repoId}`,
    );
  }
}

/** Bind every token to the actual GitHub remote, including when an app serves multiple workspaces.
 * @param {typeof fetch} fetchFn
 * @param {{appId:number,privateKey:string}} app
 * @param {string} repository
 */
async function issue(fetchFn, app, repository) {
  const auth = jwt(app);
  const install = await requestGithub(
    fetchFn,
    auth,
    "GET",
    `/repos/${repository}/installation`,
  );
  if (
    install?.app_id !== app.appId ||
    !Number.isSafeInteger(install.id) ||
    !install.app_slug
  )
    throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
  const result = await requestGithub(
    fetchFn,
    auth,
    "POST",
    `/app/installations/${install.id}/access_tokens`,
    {
      repositories: [repository.split("/")[1]],
      permissions: { contents: "write", pull_requests: "write" },
    },
  );
  const expires = Date.parse(result?.expires_at);
  if (!result?.token || !Number.isFinite(expires))
    throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
  return {
    slug: String(install.app_slug),
    token: String(result.token),
    expires,
  };
}

/** Resolve the bot from its authenticated installation instead of typing in an author email.
 * @param {string} root @param {string} agentId @param {string} repository
 * @param {{appId:number,privateKey:string}} app @param {typeof fetch} [fetchFn]
 */
export async function bindRoleApp(
  root,
  agentId,
  repository,
  app,
  fetchFn = fetch,
) {
  const target = file(root, agentId);
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repository))
    throw Error("WORKSPACE_GIT_REMOTE_UNSUPPORTED");
  const { slug, token } = await issue(fetchFn, app, repository);
  const login = slug + "[bot]";
  const bot = await requestGithub(
    fetchFn,
    token,
    "GET",
    "/users/" + encodeURIComponent(login),
  );
  if (bot?.login !== login || bot?.type !== "Bot")
    throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
  const item = binding.parse({ ...app, slug, botId: bot.id });
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  writeState(target, item);
  return { agentId, login };
}

export class RoleAppTokens {
  /** @type {Map<string,{token:string,expires:number}>} */
  #tokens = new Map();
  /** @param {typeof fetch} fetchFn @param {Binding} app @param {string} repository */
  async get(fetchFn, app, repository) {
    const key = [app.appId, app.slug, repository].join(":");
    let entry = this.#tokens.get(key);
    if (!entry || entry.expires < Date.now() + 60000) {
      try {
        const next = await issue(fetchFn, app, repository);
        if (next.slug !== app.slug)
          throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
        this.#tokens.set(key, next);
        entry = next;
      } catch {
        throw Error("WORKSPACE_GIT_AUTH_UNAVAILABLE");
      }
    }
    return entry.token;
  }
}
