// @ts-check
import { groupCognitionReferences } from "../dream/library.mjs";
import { parseSocialMarker } from "./social-protection.mjs";
import { restrictedSources } from "./protected-mind.mjs";
import { githubMarker } from "../github/policy.mjs";
import { createHash } from "node:crypto";
import { currentHumanRequest, presentedHumanInput } from "./input-progress.mjs";
import { publicUrl } from "../apps/urls.mjs";
import { isGroupConversation } from "../home/desktop-archive.mjs";
import { DESKTOP_BROWSER_CONTROL } from "../tools/names.mjs";
import { WORLD } from "./world-scope.mjs";

/** @param {any} v */
const stable = (v) => JSON.stringify(sort(v));
/** @param {any} v @returns {any} */
function sort(v) {
  if (Array.isArray(v)) return v.map(sort);
  return v && typeof v === "object"
    ? Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, sort(v[k])]),
      )
    : v;
}
/** @param {string} value */
export function publicRequestUrl(value) {
  const u = publicUrl(value);
  u.hash = "";
  return u.href;
}
/** @param {any} runtime @param {any} ctx @param {string} id */
export function sourceClass(runtime, ctx, id) {
  if (id.startsWith("@project-work:")) return "project-work";
  if (parseSocialMarker(id)) return "social-private";
  if (id.startsWith("peer-qzone:")) return "peer-qzone";
  if (id.startsWith("github-private:")) return "private-repository";
  if (/^(operations|operations-result):/.test(id)) return "operations";
  if (id.startsWith("context:"))
    return id.startsWith("context:private:")
      ? "private-conversation"
      : isGroupConversation(id.slice("context:".length))
        ? "group-conversation"
        : "internal";
  const m = runtime.memory.bind(ctx.agentId);
  const row = m.db
    .prepare(
      "SELECT conversation,kind,payload FROM events WHERE agent_id=? AND id=?",
    )
    .get(ctx.agentId, id);
  if (row) {
    if (row.conversation.startsWith("@project-work:")) return "project-work";
    if (row.conversation.startsWith("@work:")) return "operations";
    // Records derived from operations material (e.g. a subject log) stay operations.
    if (JSON.parse(row.payload).protectedOperations === true)
      return "operations";
    if (JSON.parse(row.payload).protectedRepositories?.length)
      return "private-repository";
    if (JSON.parse(row.payload).protectedSocialSources?.length)
      return "social-private";
    if (JSON.parse(row.payload).protectedPeerQzoneTargets?.length)
      return "peer-qzone";
    const app = JSON.parse(row.payload).app;
    if (app?.origin === "app-browser" && !app.source) return "public-platform";
    const source = app?.source?.conversation || row.conversation;
    return source.startsWith("private:")
      ? "private-conversation"
      : isGroupConversation(source)
        ? "group-conversation"
        : "internal";
  }
  const diary = m.db
    .prepare("SELECT metadata FROM diaries WHERE agent_id=? AND id=?")
    .get(ctx.agentId, id);
  if (diary) {
    if (JSON.parse(diary.metadata).protectedRepositories?.length)
      return "private-repository";
    if (JSON.parse(diary.metadata).protectedOperations) return "operations";
    if (JSON.parse(diary.metadata).protectedSocialSources?.length)
      return "social-private";
    if (JSON.parse(diary.metadata).protectedPeerQzoneTargets?.length)
      return "peer-qzone";
    return "personal-diary";
  }
  // Deleted legacy records and frozen handoffs retain their protection.
  const note = m.db
    .prepare(
      "SELECT value FROM work_notes WHERE agent_id=? AND id=? UNION ALL SELECT value FROM intentions WHERE agent_id=? AND id=?",
    )
    .get(ctx.agentId, id, ctx.agentId, id);
  if (note) {
    const value = JSON.parse(note.value);
    if (value.protectedRepositories?.length) return "private-repository";
    if (value.protectedOperations) return "operations";
    if (value.protectedSocialSources?.length) return "social-private";
    if (value.protectedPeerQzoneTargets?.length) return "peer-qzone";
    return "personal-mind-record";
  }
  return "unknown-legacy";
}
// Only a verified story belonging to this role is an authored fiction receipt.
// Unknown handles and the other records in the input keep their own policy.
/** @param {any} runtime @param {any} ctx @param {string} id */
export function ownedStoryReceipt(runtime, ctx, id) {
  return (
    id.startsWith("story:") &&
    Boolean(
      runtime.memory.db
        .prepare(
          "SELECT 1 FROM imaginative_dreams WHERE agent_id=? AND dream_id=? AND fictional=1",
        )
        .get(ctx.agentId, id.slice(6)),
    )
  );
}
// Cache only within one authorization decision: sources and direct reads can change between calls.
/** @param {any} runtime @param {any} ctx */
export function groupCognitionCitationCheck(runtime, ctx) {
  const groups = new Map();
  return (/** @type {string} */ id) => {
    const refs = ctx.privateRead.cognitionCitations?.get(id);
    return (
      !!refs?.length &&
      refs.every((/** @type {any} */ ref) => {
        if (!groups.has(ref))
          groups.set(ref, groupCognitionReferences(runtime, ctx, ref));
        return groups.get(ref)?.has(id);
      })
    );
  };
}
/** @param {any} runtime @param {any} ctx */
export function sourceCounts(runtime, ctx) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const id of ctx.privateRead) {
    const type = sourceClass(runtime, ctx, id);
    counts[type] = (counts[type] || 0) + 1;
  }
  return counts;
}
/** @param {any} runtime @param {any} ctx @param {any} request */
export function assertCredentials(runtime, ctx, request) {
  const raw = stable(request);
  let decoded = raw;
  for (let i = 0; i < 3; i++) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      break;
    }
  }
  runtime.assertSafeOutput(ctx, decoded);
  // An arbitrary MCP server controls its own DNS and redirects. Do not delegate URL fetches
  // on the strength of a preflight lookup; use bridge web_fetch with pinned/hop checks.
  if (
    request.tool === "external_tool" &&
    /(?:https?|ftp|sftp|file|gopher|ws|wss|data):|\/\/|\\\\/i.test(decoded)
  )
    throw Error("EXTERNAL_URL_REQUIRES_WEB_FETCH");
  if (
    /"(?:authorization|cookie|password|passwd|api_key|apikey|access_token|secret)"\s*:/i.test(
      decoded,
    )
  )
    throw Error("SENSITIVE_OUTPUT_BLOCKED");
  const envs = runtime.config.connections.flatMap((/** @type {any} */ c) => [
    c.tokenEnv,
    c.satori?.tokenEnv,
    ...Object.values(c.process?.env || {}),
  ]);
  for (const b of runtime.config.backends) {
    envs.push(...Object.values(b.env || {}));
    if (b.apiKeyEnv) envs.push(b.apiKeyEnv);
    for (const s of b.toolServers || [])
      envs.push(...Object.values(s.env), ...Object.values(s.headers));
  }
  for (const a of runtime.config.agents) {
    if (a.operations?.totpEnv) envs.push(a.operations.totpEnv);
    if (a.github?.tokenEnv) envs.push(a.github.tokenEnv);
  }
  for (const key of envs.filter(Boolean)) {
    const value = process.env[key];
    if (!value || value.length < 6) continue;
    if (
      [
        value,
        encodeURIComponent(value),
        Buffer.from(value).toString("base64"),
        Buffer.from(value).toString("hex"),
      ].some((s) => raw.includes(s) || decoded.includes(s))
    )
      throw Error("SENSITIVE_OUTPUT_BLOCKED");
  }
  for (const url of raw.match(/https?:\/\/[^\s"<>]+/g) || [])
    publicRequestUrl(url);
}
/** @param {any} runtime @param {any} ctx @param {string} tool */
function publicUrlRequest(runtime, ctx, tool) {
  return (
    tool === "web_fetch" ||
    (tool === DESKTOP_BROWSER_CONTROL &&
      (ctx.runtimeKind === "desktop" ||
        (Boolean(ctx.worldTurn) &&
          ctx.conversation === WORLD &&
          !ctx.worldRestrictedRead &&
          runtime.worldResidents?.desktopCurrent?.(ctx) === true)))
  );
}
/** @param {any} request */
function isReadOnlyPublicUrlRequest(request) {
  if (request.tool !== DESKTOP_BROWSER_CONTROL) return true;
  const args = request.args || {};
  // Exact network.publicUrls and pasted URLs authorize read-only navigation or
  // observation only; body-carrying writes (fill text, POST body) and page
  // mutations require network.autonomous or an exact per-request grant.
  if (
    args.text !== undefined ||
    args.body !== undefined ||
    args.method !== undefined
  )
    return false;
  return (
    args.action === undefined ||
    args.action === "navigate" ||
    args.action === "observe"
  );
}

// Authority comes from a visible transport-authenticated human message, never a model flag.
/**
 * @param {any} runtime
 * @param {any} ctx
 * @param {any} request
 * @param {any} [eventId]
 * @param {((row: any, args: any) => boolean) | undefined} [matchesHumanInput]
 */
export function requestedByHuman(
  runtime,
  ctx,
  request,
  eventId,
  matchesHumanInput,
) {
  const row =
    eventId &&
    (currentHumanRequest(runtime, ctx, eventId) ||
      (request.tool === "video_read" &&
        presentedHumanInput(runtime, ctx, eventId)));
  const desktopText =
    !row &&
    typeof eventId === "string" &&
    request.tool === DESKTOP_BROWSER_CONTROL &&
    publicUrlRequest(runtime, ctx, request.tool) &&
    isReadOnlyPublicUrlRequest(request)
      ? ctx.desktopHumanMessages?.get(eventId)
      : undefined;
  if (!row && typeof desktopText !== "string") return false;
  const text = (row ? row.body : desktopText).trim();
  const { tool, args } = request;
  if (tool === "video_read")
    return row ? matchesHumanInput?.(row, args) === true : false;
  if (
    (publicUrlRequest(runtime, ctx, tool) &&
      isReadOnlyPublicUrlRequest(request)) ||
    tool === "app_read" ||
    tool === "app_comments"
  ) {
    const urls = text.match(/https?:\/\/[^\s<>"'，。！？、）]+/g) || [];
    return urls.some((/** @type {string} */ url) => {
      try {
        return publicRequestUrl(url) === publicRequestUrl(args.url);
      } catch {
        return false;
      }
    });
  }
  if (!row) return false;
  /** @type {Record<string, [string, string]>} */
  const platforms = {
    B站: ["bilibili", "hot"],
    哔哩哔哩: ["bilibili", "hot"],
    知乎: ["zhihu", "recommend"],
    小红书: ["xiaohongshu", "recommend"],
    贴吧: ["tieba", "hot"],
    小黑盒: ["heybox", "recommend"],
  };
  if (tool === "app_search") {
    const natural = text.match(
      /^(?:请)?在(B站|哔哩哔哩|知乎|小红书|贴吧|小黑盒)搜索[「“"]([^」”"]+)[」”"][。！!]?$/,
    );
    return (
      text === `/search ${args.platform} ${args.query}` ||
      !!(
        natural &&
        platforms[natural[1]][0] === args.platform &&
        natural[2] === args.query
      )
    );
  }
  if (tool === "app_browse") {
    const natural = text.match(
      /^(?:请)?(?:帮我)?(?:测试|浏览|打开)(?:一下)?\s*(B站|哔哩哔哩|知乎|小红书|贴吧|小黑盒|所有平台)\s*(?:能不能浏览|是否能浏览|能否浏览)?[。？?！!]?$/,
    );
    const targets =
      natural?.[1] === "所有平台"
        ? Object.values(platforms)
        : natural
          ? [platforms[natural[1]]]
          : [];
    return (
      text ===
        `/browse ${args.platform} ${args.entry}${args.board ? " " + args.board : ""}` ||
      (!args.board &&
        targets.some(
          ([platform, entry]) =>
            platform === args.platform && entry === args.entry,
        ))
    );
  }
  if (tool === "app_boards") return text === `/boards ${args.platform}`;
  if (tool === "external_tool") {
    const prefix = `/mcp ${args.serverId} ${args.tool} `;
    if (!text.startsWith(prefix) || args.audioInput) return false;
    try {
      return (
        stable(JSON.parse(text.slice(prefix.length))) === stable(args.arguments)
      );
    } catch {
      return false;
    }
  }
  return false;
}
/** @param {any} runtime @param {any} ctx @param {any} request */
function autonomouslyAllowed(runtime, ctx, request) {
  const agent = runtime.agent(ctx.agentId);
  if (agent.network?.autonomous !== true) return false;
  if (request.tool.startsWith("github_")) return agent.github?.enabled === true;
  if (publicUrlRequest(runtime, ctx, request.tool)) {
    publicRequestUrl(request.args.url);
    return true;
  }
  if (
    [
      "app_browse",
      "app_search",
      "app_boards",
      "app_read",
      "app_comments",
    ].includes(request.tool)
  )
    return (
      agent.apps.enabled && agent.apps.platforms.includes(request.args.platform)
    );
  if (request.tool === "video_read" && ctx.conversation === "@subject")
    return agent.apps.enabled && agent.apps.platforms.includes("bilibili");
  if (request.tool !== "external_tool" || request.args.audioInput) return false;
  const backend = runtime.config.backends.find(
    (/** @type {any} */ b) => b.id === agent.backendId,
  );
  return !!backend?.toolServers.some(
    (/** @type {any} */ server) =>
      server.id === request.args.serverId &&
      server.allowedTools.includes(request.args.tool),
  );
}

/**
 * @param {any} runtime
 * @param {any} ctx
 * @param {any} request
 * @param {{ requestEventId?: any, fixed?: boolean, privateRepository?: string, matchesHumanInput?: (row: any, args: any) => boolean }} [options]
 */
export function authorizeExternal(
  runtime,
  ctx,
  request,
  { requestEventId, fixed = false, privateRepository, matchesHumanInput } = {},
) {
  runtime.assertActive(ctx);
  if (runtime.protectedWork?.context(ctx))
    throw Error("PROTECTED_WORK_OUTBOUND_DENIED");
  const restricted = restrictedSources(runtime, ctx);
  if (restricted.protectedSocialSources.length) {
    for (const marker of restricted.protectedSocialSources)
      ctx.privateRead.add(marker);
    ctx.persistTaint?.();
    throw Error("SOCIAL_SOURCE_DENIED");
  }
  assertCredentials(runtime, ctx, request);
  // App readers prove this from a fixed feed selector or a stored platform
  // response. No query, arbitrary URL or recalled text is sent. Keep this
  // exemption separate from general URLs, MCP calls and disclosure grants.
  if (
    fixed &&
    ["app_browse", "app_boards", "app_read", "app_comments"].includes(
      request.tool,
    )
  )
    return {
      requested: requestedByHuman(runtime, ctx, request, requestEventId),
      basis: "fixed-public-read",
    };
  const githubSources = restricted.protectedRepositories;
  // Public-URL and autonomous grants never authorize exporting private source code.
  // Only a server-validated read back to the same allowlisted repository is exempt.
  const githubRestricted =
    githubSources.length > 0 &&
    !(
      request.tool.startsWith("github_") &&
      privateRepository &&
      githubSources.every((repo) => repo === privateRepository)
    );
  const requested = requestedByHuman(
    runtime,
    ctx,
    request,
    requestEventId,
    matchesHumanInput,
  );
  const configured =
    publicUrlRequest(runtime, ctx, request.tool) &&
    isReadOnlyPublicUrlRequest(request) &&
    (runtime.agent(ctx.agentId).network?.publicUrls || []).some(
      (/** @type {string} */ url) => {
        try {
          return publicRequestUrl(url) === publicRequestUrl(request.args.url);
        } catch {
          return false;
        }
      },
    );
  // Fixed reads have no model-controlled outbound text/URLs; only caller-owned provenance may set this flag.
  if (!githubRestricted && (fixed || requested || configured))
    return {
      requested,
      basis: fixed
        ? "fixed-public-read"
        : requested
          ? "human-input"
          : "configured-url",
    };
  // Stage 1: genuinely protected sources (operations / private repositories)
  // always require an exact console disclosure grant, even with autonomous network on.
  const protectedRecords = [
    ...(githubRestricted ? githubSources.map(githubMarker) : []),
    ...(restricted.protectedOperations ? restricted.operationIds : []),
  ].sort();
  if (protectedRecords.length) {
    const requestId = createHash("sha256")
      .update(stable({ request, records: protectedRecords }))
      .digest("hex");
    if (ctx.externalGrants?.has(requestId))
      return { requested: false, basis: "exact-request-grant" };
    runtime.requestDisclosure(ctx, {
      reason: "external-service",
      records: protectedRecords,
      requestId,
      request,
    });
    throw Error("PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED");
  }
  // Stage 2: autonomous network permission policy (independent of ordinary chat
  // history, personal diaries, unknown-legacy markers or context:<conversation>).
  if (autonomouslyAllowed(runtime, ctx, request))
    return { requested: false, basis: "autonomous-network-permission" };
  const mediaRecords =
    request.tool === "external_tool" && request.args?.audioInput?.audioId
      ? ["audio:" + request.args.audioInput.audioId]
      : [];
  const requestId = createHash("sha256")
    .update(stable({ request, records: mediaRecords }))
    .digest("hex");
  if (ctx.externalGrants?.has(requestId))
    return { requested: false, basis: "exact-request-grant" };
  runtime.requestDisclosure(ctx, {
    reason: "autonomous-network-disabled",
    records: mediaRecords,
    requestId,
    request,
  });
  throw Error("AUTONOMOUS_NETWORK_REQUIRED");
}
/** @param {any} ctx @param {string[]} ids @param {string} requestId */
export function grantExternal(ctx, ids, requestId) {
  const pending = ctx.disclosureRequest;
  if (
    !requestId ||
    pending?.requestId !== requestId ||
    stable([...ids].sort()) !== stable([...pending.records].sort())
  )
    throw Error("EXACT_EXTERNAL_REQUEST_GRANT_REQUIRED");
  (ctx.externalGrants ??= new Map()).set(requestId, true);
  return {
    granted: ids,
    requestId,
    conversation: ctx.conversation,
    scope: "exact-request-and-sources-this-turn",
  };
}
