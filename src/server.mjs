import {
  ProjectWorkPreview,
  projectPreviewPrefix,
} from "./core/project-work-preview.mjs";
import { WORLD } from "./core/world-scope.mjs";
import { reconcileBoardWithdrawals } from "./dream/board-history.mjs";
import { WorkspaceConflictError } from "./workspace/service.mjs";
import { actionCount } from "./core/stamina.mjs";
import { residentLifeMode } from "./gaia/life-policy.mjs";
import { worldMembership, updateWorldMembership } from "./gaia/membership.mjs";
import {
  astralAdminNpcDialogues,
  astralChatDirectory,
  astralWorld,
  chatResident,
  savePrivateRoomDoor,
  savePublicBlueprint,
  adminAstralDiy,
  adminUsePiece,
  adminWebPlay,
} from "./gaia/astral-world.mjs";
import { worldRequestIdPattern } from "./gaia/request-id.mjs";
import { saveAstralTopology } from "./gaia/astral-topology.mjs";
import { residentWorkshop } from "./gaia/pavilion.mjs";
import { loadAstralContent } from "./gaia/astral-content.mjs";
import {
  listWorkshopTemplates,
  readWorkshopTemplate,
  saveWorkshopTemplate,
  workshopCatalog,
} from "./gaia/astral-workshop.mjs";
import {
  readWorkshopNpc,
  saveWorkshopNpc,
  workshopNpcCatalog,
} from "./gaia/astral-workshop-npcs.mjs";
import { adminHallGame } from "./gaia/hall-games.mjs";
import { adminAstralPost } from "./gaia/astral-post.mjs";
import {
  astralToday,
  todayQuery,
  astralSeries,
  seriesQuery,
} from "./gaia/astral-today.mjs";
import { astralChronicle } from "./gaia/astral-town.mjs";
import {
  astralAdminAction,
  createAstralAdminNpcVisits,
} from "./gaia/astral-npcs.mjs";
import {
  AstralRouteAnchorError,
  AstralTileLayoutError,
} from "../public/home-space/astral-tiles.mjs";
import { dreamAdmin } from "./dream/admin.mjs";
import { DESKTOP_SCREEN_VIEW } from "./tools/names.mjs";
import { MAX_DESKTOP_CAPTURE_WIRE_BYTES } from "./home/desktop-capture-protocol.mjs";
import { MAX_DESKTOP_ATTACHMENT_BODY } from "./home/desktop-attachments.mjs";
import { MAX_DESKTOP_SCREEN_BODY } from "./home/desktop-screen.mjs";
import { MAX_DESKTOP_NATIVE_BODY } from "./home/desktop-native.mjs";
import {
  MAX_VIDEO_RELAY_FRAME,
  VIDEO_READ,
} from "./multimodal/video-policy.mjs";
import { desktopToken } from "./home/desktop-auth.mjs";
import { deriveRelayToken } from "./core/relay-auth.mjs";
import { finalizeMcpOutput, toolOutputText } from "./backends/tool-output.mjs";
import { disabledMessageTimingSnapshot } from "./core/message-timing.mjs";
import { operatorGardenJournal } from "./home/garden-journal-console.mjs";
import { desktopHabitatView, habitatClientView } from "./gaia/client-view.mjs";
import { desktopGarden } from "./home/desktop-garden.mjs";
import {
  homeContentProjection,
  homeOverview,
  homeProjection,
  projectionTag,
} from "./home/browser-projection.mjs";
import { defaultGarden } from "../public/garden-art/garden.js";
import { isGardenArtResource } from "../public/garden-art/art.js";
import { adminGardenView, adminGardenWrite } from "./home/garden-console.mjs";
import { homeModeration } from "./tools/home.mjs";
import { containsCredential } from "./core/secrets.mjs";
import { storyAdmin, storyInput } from "./home/story-circle.mjs";
import { astralGazette } from "./home/astral-gazette.mjs";
import { contactItems } from "./core/subject-inbox-sources.mjs";
import { residentArt } from "./home/resident-art.mjs";
import { roleRest, subjectInboxEnabled } from "./core/role-rest.mjs";
import { serveHomePreview, servePackagedFile } from "./home/static.mjs";
import { assetQuery } from "./home/static-response.mjs";
import { serveAstralPetAssets } from "./home/astral-pet-assets.mjs";
import { withInteraction } from "./core/closeness.mjs";
import { readFileText } from "./tools/file-text.mjs";
import { fileProjects, projectFiles } from "./core/project-files.mjs";
import {
  listConsoleProjects,
  listConsoleCreativeIntentions,
  compareConsoleProjects,
} from "./core/projects-console.mjs";
import { participateInProject } from "./core/project-participation.mjs";
import { readProjects, projectReadSchema } from "./tools/activities.mjs";
import { readConversationState } from "./memory/conversation-state.mjs";
import { scopedCatalog } from "./tools/catalog.mjs";
import { createHash, randomUUID } from "node:crypto";
import { saveGithubCredential } from "./github/credentials.mjs";
import { shareList, cancelShare } from "./apps/sharing.mjs";
import { appService } from "./apps/tools.mjs";
import { safeToolFailure } from "./tools/errors.mjs";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { withExport, streamExport } from "./memory/export.mjs";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { gatewayPreview } from "./core/gateway-migration.mjs";
import { qqAccountId, configSchema, validateConfig } from "./core/config.mjs";
import { mcpResult, TOOL_NAMES } from "./tools/index.mjs";
import { readiness } from "./core/readiness.mjs";
import {
  DESKTOP_PUBLIC_CADENCES,
  DESKTOP_PUBLIC_FIELDS,
} from "./home/desktop-home-policy.mjs";
import { defaultAgentCapabilities } from "./core/default-config.mjs";
import { activityPage, homeSummary } from "./core/activity.mjs";
import {
  listSessionTranscripts,
  sessionTranscript,
} from "./core/session-transcripts.mjs";
import {
  ADMIN_AUTHOR,
  Board,
  BOARD_LIMITS,
  BOARD_REACTIONS,
  BOARD_SORTS,
  boardDay,
} from "./core/board.mjs";
import { readBoardPhoto, boardPhotoSource } from "./home/board-photo.mjs";
import { boardAuthors } from "./tools/board.mjs";
const publicDir = fileURLToPath(new URL("../public/", import.meta.url));
// The running release, shown in the console's sidebar.
const packageVersion = JSON.parse(
  fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;
// Free-time log and 24-hour activity for the console; no message bodies.
function subjectLogs(
  m,
  agentId,
  { query = "", did = "", offset = 0, limit = 20 } = {},
) {
  const filters = [
    "agent_id=?",
    "conversation='@subject'",
    "kind='subject.log'",
  ];
  const args = [agentId];
  if (did) {
    filters.push("json_extract(payload,'$.did')=?");
    args.push(did);
  }
  if (query) {
    filters.push(
      "instr(lower(coalesce(json_extract(payload,'$.summary'),'') || ' ' || coalesce(json_extract(payload,'$.next'),'') || ' ' || coalesce(json_extract(payload,'$.found'),'') ),lower(?))>0",
    );
    args.push(query);
  }
  const where = filters.join(" AND ");

  const logs = m.db
    .prepare(
      `SELECT id,observed_at AS at,payload FROM events WHERE ${where} ORDER BY seq DESC LIMIT ? OFFSET ?`,
    )
    .all(...args, limit + 1, offset)
    .map((row) => {
      const p = JSON.parse(row.payload);
      return {
        id: row.id,
        at: row.at,
        did: p.did,
        summary: p.summary,
        found: (p.found || []).map((f) => f.title),
        next: p.next || "",
        restReason: p.restReason || null,
        protected: !!(p.protectedRepositories?.length || p.protectedOperations),
        turnId: p.turnId || null,
      };
    });
  // Each log's own turn, however many came after it: the tools it used
  // (null when the turn predates tool tracing). A turn still running has
  // not recorded them yet and adds nothing.
  const turnIds = [...new Set(logs.map((l) => l.turnId).filter(Boolean))];
  const ofLog = new Map(
    turnIds.length
      ? m.db
          .prepare(
            `SELECT id,value FROM model_turns WHERE agent_id=? AND id IN (${turnIds.map(() => "?").join(",")})`,
          )
          .all(agentId, ...turnIds)
          .map((row) => [row.id, JSON.parse(row.value)])
      : [],
  );
  for (const log of logs) {
    const turn = ofLog.get(log.turnId);
    if (turn && turn.status !== "running")
      log.toolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : null;
  }
  return { logs: logs.slice(0, limit), hasMore: logs.length > limit };
}
function subjectActivity(m, agentId, now) {
  const turns = m.db
    .prepare(
      "SELECT value FROM model_turns WHERE agent_id=? AND json_extract(value,'$.conversation')='@subject' AND json_extract(value,'$.startedAt')>?",
    )
    .all(agentId, now - 86400000)
    .map((row) => JSON.parse(row.value))
    .filter((t) => t.status !== "running");
  const work = (t) =>
    (t.toolCalls || []).filter((c) => c.name !== "subject_log").length;
  return {
    ...subjectLogs(m, agentId),
    stats24h: {
      turns: turns.length,
      active: turns.filter((t) => actionCount(t.toolCalls ?? []) > 0).length,
      logged: turns.filter((t) =>
        (t.toolCalls || []).some((c) => c.name === "subject_log" && c.ok),
      ).length,
      toolCalls: turns.reduce((n, t) => n + work(t), 0),
      traced: turns.filter((t) => Array.isArray(t.toolCalls)).length,
    },
  };
}
function subjectConsoleState(runtime, a) {
  if (!subjectInboxEnabled(a))
    return { inbox: [], rest: roleRest(runtime, a), focus: null };
  const inbox = runtime.subjectInbox;
  const state = inbox.state(a.id);
  // Project only the list fields the console renders; viewing does not consume a proposal.
  const rows = new Map(
    (state.items || [])
      .filter((i) => inbox.sourceAllowed(a, i.source, i.desktopUnified))
      .map((i) => [i.id, i]),
  );
  for (const item of contactItems(runtime, a, runtime.now()))
    rows.set(item.id, item);
  return {
    rest: roleRest(runtime, a),
    focus: inbox.focus(a),
    inbox: [...rows.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((i) => ({
        kind: i.proposal.kind,
        summary: i.proposal.note || i.proposal.topic || i.proposal.reason || "",
        source: i.source,
        status:
          i.decision === "defer" && i.status === "pending"
            ? "deferred"
            : i.status,
        createdAt: i.createdAt,
        reviewAt: i.reviewAt,
      })),
  };
}
const fileRecoveryRequest = z
  .object({
    agentId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    fileId: z.string().regex(/^[a-f0-9]{64}$/),
    action: z.enum(["repair", "remove"]),
    name: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine((value) => value.action !== "repair" || !!value.name);
const deliveryReconciliation = z
  .object({
    agentId: z.string(),
    requestId: z.string().min(1).max(200),
    resolution: z.enum(["sent", "failed"]),
  })
  .strict();
const equal = (a, b) =>
  typeof a === "string" &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
async function body(req, maxBytes = 1024 * 1024, form = false) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Error("BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  try {
    const text = Buffer.concat(chunks).toString("utf8");
    return form
      ? Object.fromEntries(new URLSearchParams(text))
      : JSON.parse(text || "{}");
  } catch (cause) {
    throw Error("INVALID_JSON_BODY", { cause });
  }
}
const chatPlaceId = z.string().min(1).max(128);
const astralChatPage = z.strictObject({
  placeId: chatPlaceId,
  after: z.coerce.number().int().nonnegative().optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(50),
});
const astralChatSend = z.strictObject({
  requestId: z.string().regex(worldRequestIdPattern),
  placeId: chatPlaceId,
  text: z
    .string()
    .max(4000)
    .refine((value) => Boolean(value.trim())),
  mentions: z.array(z.string().min(1).max(64)).optional(),
});

export function createServer({
  runtime,
  token,
  allowLive = false,
  githubSecretFile,
  exportOptions,
  publicPort,
  desktopLauncher,
}) {
  const relayToken = deriveRelayToken(token);
  const desktopKey = desktopToken(token);
  const buildQuery = assetQuery(runtime.framework?.version.buildDigest);
  let stopping = false,
    closing;
  const requests = new Set();
  const npcVisits = createAstralAdminNpcVisits(runtime);
  const exportTickets = new Map();
  const projectPreview = new ProjectWorkPreview(runtime);
  const expireTickets = () => {
    for (const [ticket, value] of exportTickets)
      if (value.expiresAt <= runtime.now()) exportTickets.delete(ticket);
  };
  const handle = async (req, res) => {
    const requestId = randomUUID(),
      startedAt = Date.now();
    const send = (data, status = 200, headers = {}) => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (status >= 400)
        data = { ...data, requestId, retryable: data.retryable ?? false };
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-request-id": requestId,
        ...headers,
      });
      res.end(status === 304 ? undefined : JSON.stringify(data));
    };
    const sendProjection = (data, scope) => {
      const etag = projectionTag(scope ? [scope, data] : data);
      // Only the concrete representation validator authorizes reusing an
      // in-memory projection. A wildcard cannot renew a reader's lease.
      return send(data, req.headers["if-none-match"] === etag ? 304 : 200, {
        etag,
      });
    };
    // Proxied consoles may save the policy. Window launch is loopback-only.
    const desktopStatus = () => {
      const launcher = localDesktop() ? desktopLauncher : undefined;
      const desktop = runtime.desktopVisits;
      return {
        enabled: desktop.configured(),
        canLaunch: Boolean(launcher),
        window: desktop.connected() ? "open" : (launcher?.state ?? "idle"),
        ...(desktop.worldDoor.enabled && {
          worldDoor: desktop.worldDoor.snapshot(),
          room: desktop.worldRoomState(),
        }),
      };
    };
    const localDesktop = () =>
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
        req.socket.remoteAddress,
      );
    let socialReadAudited = false;
    const socialReadRequest =
      req.url?.split("?")[0] === "/api/home-social/read";
    const auditSocialRejection = (code) => {
      if (!socialReadRequest || socialReadAudited) return;
      socialReadAudited = true;
      runtime.homeSocial?.auditAdminAccess({
        principal: equal(req.headers["x-admin-token"], token)
          ? "instance-administrator"
          : "unauthenticated",
        targetKind: "unknown",
        targetId: "unknown",
        action: "read",
        authorized: false,
        outcome: "denied",
        safeError: code,
      });
    };
    const deny = (code, status) => {
      auditSocialRejection(code);
      return send({ error: code }, status);
    };
    // The console is only served under a loopback name, even when the socket
    // listens on 0.0.0.0 inside a container: a host port mapping such as
    // 127.0.0.1:8080:3210 is admitted through publicPort, and any other name
    // (a LAN address, a rebinding domain) is refused before authentication.
    const expectedHosts = new Set(
      [server.address()?.port, publicPort]
        .filter((port) => port !== undefined)
        .flatMap((port) => [
          `127.0.0.1:${port}`,
          `localhost:${port}`,
          `[::1]:${port}`,
        ]),
    );
    if (!expectedHosts.has(req.headers.host)) return deny("INVALID_HOST", 403);
    const readBody = async (limit, ctx) => {
      const data = await body(req, limit);
      if (stopping || runtime.closed) throw Error("RUNTIME_CLOSING");
      if (runtime.updateMaintenance && !runtime.maintenance.allows(ctx))
        throw Error("UPDATE_IN_PROGRESS");
      return data;
    };
    try {
      if (stopping || runtime.closed) throw Error("RUNTIME_CLOSING");
      const url = new URL(req.url, "http://" + req.headers.host);
      if (url.pathname.startsWith(projectPreviewPrefix)) {
        if (
          req.method !== "GET" ||
          url.origin !== "http://" + req.headers.host ||
          (req.headers.origin &&
            !["null", url.origin].includes(req.headers.origin))
        )
          return deny("NOT_FOUND", 404);
        return projectPreview.serve(res, url);
      }
      if (
        req.headers.origin &&
        req.headers.origin !== `http://${req.headers.host}`
      )
        return deny("CROSS_ORIGIN", 403);
      if (req.headers["sec-fetch-site"] === "cross-site")
        return deny("CROSS_SITE", 403);

      if (await serveAstralPetAssets(req, res, url, buildQuery)) return;
      if (await serveHomePreview(req, res, url, buildQuery)) return;
      const gardenResource =
        url.pathname.startsWith("/garden-art/") &&
        isGardenArtResource(url.pathname.slice("/garden-art/".length));
      if (
        ["GET", "HEAD"].includes(req.method) &&
        (gardenResource ||
          [
            "/",
            "/app.js",
            "/role-atlas.css",
            "/role-atlas.js",
            "/role-art/fish.webp",
            "/role-art/dragon.webp",
            "/role-art/cat.webp",
            "/visits-ui.js",
            "/parity.js",
            "/agent-form.js",
            "/files-ui.js",
            "/document-reader.js",
            "/apps-ui.js",
            "/mind-ui.js",
            "/dream-ui.js",
            "/dream.css",
            "/dream-art/moon-lake.webp",
            "/dream-art/paper-boat.webp",
            "/dream-art/shore.webp",
            "/session-transcripts-ui.js",
            "/session-transcripts.css",
            "/projects-ui.js",
            "/project-participation.js",
            "/mood-ui.js",
            "/people-ui.js",
            "/onboarding-ui.js",
            "/updates-ui.js",
            "/activity-ui.js",
            "/board-ui.js",
            "/workspaces-ui.js",
            "/garden-ui.js",
            "/garden-weather-ui.js",
            "/garden.css",
            "/board.css",
            "/workspaces.css",
            "/style.css",
            "/agent-form.css",
          ].includes(url.pathname))
      ) {
        const file =
          url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        const resource = path.join(publicDir, file);
        if (!fs.existsSync(resource)) return deny("NOT_FOUND", 404);
        await servePackagedFile(
          req,
          res,
          url,
          file,
          {
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            "x-content-type-options": "nosniff",
            "content-security-policy":
              "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
          },
          buildQuery,
        );
        return;
      }
      if (url.pathname === "/api/desktop-home/events") {
        if (req.method !== "GET") return deny("METHOD", 405);
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
          req.socket.remoteAddress,
        );
        if (!local || !equal(req.headers["x-desktop-home-token"], desktopKey))
          return deny("UNAUTHORIZED", 401);
        if (stopping || runtime.closed) throw Error("RUNTIME_CLOSING");
        const client = url.searchParams.get("client");
        const host = runtime.desktopVisits;
        const epoch = url.searchParams.get("roomEpoch");
        let started = false;
        const subscriber = (payload, close) => {
          if (!started) {
            started = true;
            res.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            });
          }
          if (!res.destroyed) {
            if (res.writableLength > 256 * 1024) {
              res.destroy();
              return;
            }
            res.write(`data: ${payload}\n\n`);
            if (close) res.end();
          }
        };
        if (!host.subscribe(client, epoch, subscriber))
          return deny("DESKTOP_CONNECTION_FAILED", 409);
        res.on("close", () => host.unsubscribe(client, epoch, subscriber));
        return;
      }
      if (url.pathname === "/api/desktop-home/heartbeat") {
        if (req.method !== "POST") return deny("METHOD", 405);
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
          req.socket.remoteAddress,
        );
        if (!local || !equal(req.headers["x-desktop-home-token"], desktopKey))
          return deny("UNAUTHORIZED", 401);
        const input = await body(req, 48 * 1024);
        if (input.action !== "sync") throw Error("INVALID_REQUEST");
        if (stopping || runtime.closed) throw Error("RUNTIME_CLOSING");
        return send(
          runtime.desktopVisits.command(input, {
            heartbeat: true,
            epoch: req.headers["x-desktop-room-epoch"],
          }),
        );
      }
      if (url.pathname === "/api/desktop-home/client") {
        if (req.method !== "POST") return deny("METHOD", 405);
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
          req.socket.remoteAddress,
        );
        if (!local || !equal(req.headers["x-desktop-home-token"], desktopKey))
          return deny("UNAUTHORIZED", 401);
        // An existing desktop client can renew its lease while turns drain.
        // The desktop host closes admission until maintenance ends.
        const input = await body(req, 48 * 1024);
        if (stopping || runtime.closed) throw Error("RUNTIME_CLOSING");
        const state = runtime.desktopVisits.command(input, {
          instance: req.headers["x-desktop-instance"],
          worldDoorProtocol:
            req.headers["x-desktop-world-door"] === "1" ? 1 : undefined,
        });
        if (state.room && !state.desktopUpgradeRequired)
          desktopLauncher?.connected();
        return send(state);
      }
      if (
        url.pathname === "/api/desktop-home/habitat" ||
        url.pathname === "/api/desktop-home/garden" ||
        url.pathname === "/api/desktop-home/status-card" ||
        url.pathname === "/api/desktop-home/observation-review" ||
        url.pathname === "/api/desktop-home/observation-verify" ||
        url.pathname === "/api/desktop-home/attachment" ||
        url.pathname === "/api/desktop-home/shared-image" ||
        url.pathname === "/api/desktop-home/personal-drop" ||
        url.pathname === "/api/desktop-home/personal-history" ||
        url.pathname === "/api/desktop-home/video" ||
        url.pathname === "/api/desktop-home/screen-result" ||
        url.pathname === "/api/desktop-home/desktop-capture-result" ||
        url.pathname === "/api/desktop-home/screen-claim" ||
        url.pathname === "/api/desktop-home/native-result" ||
        url.pathname === "/api/desktop-home/native-claim" ||
        url.pathname === "/api/desktop-home/body-claim" ||
        url.pathname === "/api/desktop-home/body-result"
      ) {
        if (req.method !== "POST") return deny("METHOD", 405);
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
          req.socket.remoteAddress,
        );
        if (!local || !equal(req.headers["x-desktop-home-token"], desktopKey))
          return deny("UNAUTHORIZED", 401);
        if (url.pathname.endsWith("/shared-image"))
          return send(
            await runtime.desktopVisits.sharedImage(await readBody(2048)),
          );
        if (url.pathname.endsWith("/habitat"))
          return send(desktopHabitatView(runtime, await readBody(1024)));
        if (url.pathname.endsWith("/garden"))
          return send(await desktopGarden(runtime, await readBody(8192)));
        if (url.pathname.endsWith("/status-card"))
          return send(
            runtime.desktopVisits.statusCards.open(await readBody(1024)),
          );
        if (url.pathname.endsWith("/personal-history"))
          return send(
            runtime.desktopVisits.personal.history(await readBody(1024)),
          );
        if (url.pathname.endsWith("/personal-drop"))
          return send(
            await runtime.desktopVisits.personal.drop(
              await readBody(MAX_DESKTOP_ATTACHMENT_BODY + 16 * 1024),
            ),
          );
        if (url.pathname.endsWith("/video"))
          return send(
            await runtime.desktopVisits.attachVideo(req.headers, req),
          );
        if (url.pathname.endsWith("/observation-review"))
          return send(
            runtime.desktopVisits.observation.review(await readBody(1024)),
          );
        if (url.pathname.endsWith("/observation-verify"))
          return send(
            runtime.desktopVisits.observation.verifyResult(await readBody(512)),
          );
        if (url.pathname.endsWith("/screen-claim"))
          return send(runtime.desktopVisits.screen.claim(await readBody(512)));
        if (url.pathname.endsWith("/desktop-capture-result"))
          return send(
            runtime.desktopVisits.fullDesktop.receive(
              await readBody(MAX_DESKTOP_CAPTURE_WIRE_BYTES),
            ),
          );
        if (url.pathname.endsWith("/screen-result")) {
          const input = await readBody(MAX_DESKTOP_SCREEN_BODY);
          return send(runtime.desktopVisits.screen.receive(input));
        }
        if (url.pathname.endsWith("/native-result")) {
          const input = await readBody(MAX_DESKTOP_NATIVE_BODY);
          return send(runtime.desktopVisits.native.receive(input));
        }
        if (url.pathname.endsWith("/body-claim"))
          return send(runtime.desktopVisits.body.claim(await readBody(512)));
        if (url.pathname.endsWith("/body-result"))
          return send(
            runtime.desktopVisits.body.receive(await readBody(16 * 1024)),
          );
        if (url.pathname.endsWith("/native-claim")) {
          const input = await readBody(512);
          return send(runtime.desktopVisits.native.claim(input));
        }
        const input = await readBody(MAX_DESKTOP_ATTACHMENT_BODY);
        return send(await runtime.desktopVisits.attach(input));
      }
      if (url.pathname === "/api/desktop-home/observation-summaries") {
        if (req.method !== "POST") return deny("METHOD", 405);
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
          req.socket.remoteAddress,
        );
        if (!local || !equal(req.headers["x-admin-token"], token))
          return deny("UNAUTHORIZED", 401);
        return send(
          runtime.desktopVisits.observation.transfer(
            await readBody(1024 * 1024),
          ),
        );
      }
      if (url.pathname === "/api/desktop-home/message") {
        if (req.method !== "POST") return deny("METHOD", 405);
        if (!equal(req.headers["x-admin-token"], token))
          return deny("UNAUTHORIZED", 401);
        if (stopping || runtime.closed) throw Error("RUNTIME_CLOSING");
        return send({
          worldReceipt: runtime.desktopVisits.sendWorldMessage(
            await readBody(8192),
          ),
        });
      }
      if (url.pathname === "/api/desktop-home") {
        if (!equal(req.headers["x-admin-token"], token))
          return deny("UNAUTHORIZED", 401);
        const launcher = localDesktop() ? desktopLauncher : undefined;
        const desktop = runtime.desktopVisits;
        if (req.method === "GET") return send(desktopStatus());
        if (req.method !== "POST") return deny("METHOD", 405);
        const input = z
          .object({ enabled: z.boolean() })
          .strict()
          .safeParse(await readBody(512));
        if (!input.success) throw Error("INVALID_REQUEST");
        const { enabled } = input.data;
        if (enabled && launcher && !desktop.available())
          throw Error("DESKTOP_VISIT_UNAVAILABLE");
        if (enabled !== desktop.configured()) {
          await runtime.changeConfig(
            {
              ...runtime.config,
              desktopHome: { ...runtime.config.desktopHome, enabled },
            },
            runtime.configStore.revision,
          );
        }
        if (!desktop.configured()) desktopLauncher?.cancel();
        else if (enabled && desktop.available() && !desktop.connected())
          launcher?.open(server.address().port);
        return send(desktopStatus());
      }
      if (url.pathname === "/agent/catalog") {
        const ctx = runtime.capability(req.headers["x-agent-capability"]);
        if (req.method !== "POST") return send({ error: "METHOD" }, 405);
        if (
          ctx.runtimeKind === "desktop" &&
          !equal(req.headers["x-agent-relay-token"], relayToken)
        )
          return deny("MCP_RELAY_AUTH_REQUIRED", 403);
        try {
          const catalogRequest = await readBody(undefined, ctx);
          return send(mcpResult(scopedCatalog(runtime, ctx, catalogRequest)));
        } catch (e) {
          runtime.diagnostics.report(e, {
            component: "http",
            requestId,
            agentId: ctx.agentId,
            conversation: ctx.conversation,
            durationMs: Date.now() - startedAt,
          });
          return send({
            isError: true,
            content: [
              { type: "text", text: JSON.stringify(safeToolFailure(e)) },
            ],
          });
        }
      }
      if (url.pathname === "/agent/output-ack") {
        if (req.method !== "POST") return send({ error: "METHOD" }, 405);
        if (!equal(req.headers["x-agent-relay-token"], relayToken))
          return send(
            { accepted: false, error: "MCP_RELAY_AUTH_REQUIRED" },
            403,
          );
        const ctx = runtime.capability(req.headers["x-agent-capability"]);
        const data = await readBody(2048, ctx);
        if (
          typeof data?.receipt !== "string" ||
          typeof data.requestId !== "string" ||
          typeof data.digest !== "string" ||
          !/^[a-f0-9]{64}$/.test(data.digest)
        )
          return send({ accepted: false }, 400);
        const pending = ctx.relayOutputReceipts?.get(data.receipt);
        ctx.relayOutputReceipts?.delete(data.receipt);
        const accepted =
          !!pending &&
          pending.requestId === data.requestId &&
          pending.epoch === ctx.inputEpoch &&
          runtime.commitToolOutputDigest(ctx, data.receipt, data.digest);
        return send({ accepted });
      }
      if (url.pathname === "/agent/tools") {
        const ctx = runtime.capability(req.headers["x-agent-capability"]);
        if (req.method !== "POST") return send({ error: "METHOD" }, 405);
        const epoch = ctx.inputEpoch;
        const data = await readBody(undefined, ctx);
        const relayRequest = req.headers["x-agent-output-request"];
        const stdio = req.headers["x-agent-output-protocol"] === "stdio-v1";
        const relay =
          stdio &&
          equal(req.headers["x-agent-relay-token"], relayToken) &&
          typeof relayRequest === "string" &&
          relayRequest.length > 0 &&
          relayRequest.length <= 256;
        const present = async (original) => {
          const { wire, receipt } = await finalizeMcpOutput(
            {
              finalizeToolOutput: (value, options) =>
                runtime.finalizeToolOutput(ctx, value, {
                  ...options,
                  maxBytes:
                    relay && data.name === VIDEO_READ
                      ? MAX_VIDEO_RELAY_FRAME - 512
                      : relay &&
                          ctx.runtimeKind === "desktop" &&
                          data.name === DESKTOP_SCREEN_VIEW
                        ? MAX_DESKTOP_CAPTURE_WIRE_BYTES - 512
                        : 65024,
                }),
            },
            original,
          );
          if (ctx.inputEpoch !== epoch) throw Error("INPUT_EPOCH_CHANGED");
          if (receipt) {
            const text = toolOutputText(wire);
            if (relay) {
              (ctx.relayOutputReceipts ??= new Map()).set(receipt, {
                requestId: relayRequest,
                epoch,
              });
              res.setHeader("x-agent-output-receipt", receipt);
              res.setHeader(
                "x-agent-output-digest",
                createHash("sha256").update(text).digest("hex"),
              );
            } else if (!ctx.requiresInputSubmission) {
              res.once("finish", () =>
                runtime.commitToolOutput(ctx, receipt, text),
              );
            }
          }
          return send(wire);
        };
        try {
          if (ctx.inputEpoch !== epoch) throw Error("INPUT_EPOCH_CHANGED");
          if (ctx.runtimeKind === "desktop") {
            if (!relay) throw Error("MCP_RELAY_AUTH_REQUIRED");
            // Authenticated relay tools can prove input arrived before the
            // DSH prompt acknowledgement is returned over HTTP.
            scopedCatalog(runtime, ctx, { names: [data.name] });
            await ctx.desktopConsumeInput?.();
          }
          if (
            ctx.requiresInputSubmission &&
            ctx.backendInputEpoch !== ctx.inputEpoch
          )
            throw Error("BACKEND_INPUT_NOT_SUBMITTED");
          if (!relay && (stdio || ctx.requiresInputSubmission))
            throw Error("MCP_RELAY_AUTH_REQUIRED");
          const result = await runtime.callModelTool(
            ctx,
            data.name,
            data.arguments,
            {
              deferInput: true,
            },
          );
          return await present(result);
        } catch (e) {
          runtime.diagnostics.report(e, {
            component: "http",
            requestId,
            agentId: ctx.agentId,
            conversation: ctx.conversation,
            durationMs: Date.now() - startedAt,
          });
          if (ctx.inputEpoch === epoch) return await present(e);
          return send({
            isError: true,
            content: [
              { type: "text", text: JSON.stringify(safeToolFailure(e)) },
            ],
          });
        }
      }
      let downloadAgentId;
      if (req.method === "POST" && url.pathname === "/api/export/download") {
        expireTickets();
        const data = await body(req, 512, true);
        const grant = exportTickets.get(data.ticket);
        if (
          !grant ||
          grant.expiresAt <= runtime.now() ||
          Object.keys(data).length !== 1
        )
          return send({ error: "UNAUTHORIZED" }, 401);
        exportTickets.delete(data.ticket);
        downloadAgentId = grant.agentId;
        if (stopping || runtime.closed) throw Error("RUNTIME_CLOSING");
      }
      if (!downloadAgentId && !equal(req.headers["x-admin-token"], token))
        return deny("UNAUTHORIZED", 401);
      if (url.pathname.startsWith("/api/dreams/")) {
        const { result, status } = await dreamAdmin(
          runtime,
          req.method,
          url,
          readBody,
        );
        return send(result, status);
      }
      if (url.pathname.startsWith("/api/home-social/")) {
        const auth = "instance-administrator";
        const service = runtime.homeSocial;
        if (!service) return deny("HOME_UNAVAILABLE", 503);
        if (
          url.pathname === "/api/home-social/overview" &&
          req.method === "GET"
        ) {
          const query = Object.fromEntries(url.searchParams);
          if (Object.hasOwn(query, "limit")) query.limit = Number(query.limit);
          return send(service.adminOverview(auth, query));
        }
        const action = {
          "/api/home-social/read": "adminRead",
          "/api/home-social/lease-renew": "adminRenew",
        }[url.pathname];
        if (!action) return send({ error: "NOT_FOUND" }, 404);
        if (req.method !== "POST") return deny("METHOD", 405);
        let input;
        try {
          input = await readBody(8192);
        } catch (error) {
          auditSocialRejection(
            [
              "BODY_TOO_LARGE",
              "INVALID_JSON_BODY",
              "RUNTIME_CLOSING",
              "UPDATE_IN_PROGRESS",
            ].includes(error.message)
              ? error.message
              : "INVALID_JSON_BODY",
          );
          throw error;
        }
        try {
          // The service owns business-denial and successful-read audit transactions.
          if (action === "adminRead") socialReadAudited = true;
          return send(service[action](auth, input));
        } catch (error) {
          if (["AUDIENCE_DENIED", "IDENTITY_DENIED"].includes(error.message))
            return send({ error: error.message }, 403);
          throw error;
        }
      }

      if (url.pathname === "/api/home-stories") {
        if (req.method !== "POST") return deny("METHOD", 405);
        const args = storyInput.parse(await readBody(8192));
        if ("requestId" in args) {
          const contents = JSON.stringify(args);
          if (contents.includes(token) || containsCredential(contents))
            throw Error("SENSITIVE_OUTPUT_BLOCKED");
        }
        return send(
          runtime.home.stories.perform(storyAdmin, args, runtime.now()),
        );
      }
      if (url.pathname === "/api/home-astral-gazette") {
        if (req.method !== "GET") return deny("METHOD", 405);
        const query = z
          .strictObject({
            beforeEntry: z.coerce.number().int().positive().optional(),
            beforePhoto: z.coerce.number().int().positive().optional(),
            photoId: z.uuid().optional(),
          })
          .parse(Object.fromEntries(url.searchParams));
        const result = astralGazette(runtime, query);
        if (!("png" in result)) return send(result);
        res.writeHead(200, {
          "content-type": "image/png",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        return res.end(Buffer.from(result.png, "base64"));
      }
      const gardenRoute =
        /^\/api\/(?:home-garden|home-gardens\/([^/]+))(?:\/(.*))?$/.exec(
          url.pathname,
        );
      if (gardenRoute) {
        const [, gardenId = defaultGarden.gardenId, operation] = gardenRoute;
        if (gardenId !== defaultGarden.gardenId) return deny("NOT_FOUND", 404);
        if (req.method !== (operation === undefined ? "GET" : "POST"))
          return deny("METHOD", 405);
        if (operation === undefined)
          return send(adminGardenView(runtime, true));
        if (operation === "journal")
          return send(
            await operatorGardenJournal(runtime, await readBody(8192)),
          );
        if (
          ![
            "initialize",
            "settings",
            "act",
            "weather-trial",
            "event-trial",
          ].includes(operation)
        )
          return deny("NOT_FOUND", 404);
        try {
          return send(
            adminGardenWrite(runtime, operation, await readBody(128 * 1024)),
          );
        } catch (error) {
          if (
            [
              "GARDEN_SETTINGS_CONFLICT",
              "GARDEN_SHELTER_UNCHANGED",
              "GARDEN_EVENT_EXPIRED",
              "GARDEN_EVENT_HANDLED",
              "GARDEN_EVENT_OFFER",
              "GARDEN_REQUEST_CONFLICT",
              "GARDEN_PRICE_CHANGED",
              "GARDEN_PLANT_CHANGED",
              "GARDEN_PLOT_OCCUPIED",
              "GARDEN_PAUSED",
              "GARDEN_SEED_UNAVAILABLE",
              "GARDEN_RECIPIENT_UNAVAILABLE",
              "GARDEN_ITEM_UNAVAILABLE",
              "GARDEN_ITEM_NOT_USABLE",
              "GARDEN_STOCK_UNAVAILABLE",
            ].includes(error.message)
          )
            return send(
              {
                error: error.message,
                ...(error.message === "GARDEN_STOCK_UNAVAILABLE" && error.cause
                  ? { stock: error.cause }
                  : {}),
              },
              409,
            );
          throw error;
        }
      }
      if (url.pathname === "/api/home/overview" && req.method === "GET") {
        const overview = homeOverview(runtime);
        if (!url.searchParams.has("homeType")) return sendProjection(overview);
        const { room, worldDoor, ...desktop } = desktopStatus();
        const projection = homeProjection(runtime, url.searchParams, {
          desktop: {
            ...desktop,
            ...(worldDoor && {
              worldDoor: { online: worldDoor.online },
              residentCount: room.residents.length,
            }),
          },
        });
        return sendProjection({ ...overview, homeProjection: projection });
      }
      if (url.pathname === "/api/home/habitat" && req.method === "GET")
        return send(
          habitatClientView(
            runtime,
            url.searchParams.get("agentId"),
            url.searchParams.get("itemAfter") ?? undefined,
          ),
        );
      if (url.pathname === "/api/home/content" && req.method === "GET") {
        const agentId = url.searchParams.get("agentId");
        const reader = url.searchParams.get("reader");
        return send(
          reader === null
            ? runtime.home.rooms.display(agentId)
            : homeContentProjection(runtime.home, agentId, reader),
        );
      }
      if (url.pathname === "/api/home/moderate" && req.method === "POST") {
        try {
          return send(
            runtime.home.rooms.moderate(
              url.searchParams.get("agentId"),
              homeModeration.parse(await readBody(2048)),
            ),
          );
        } catch (error) {
          if (
            [
              "HOME_ITEM_CONFLICT",
              "HOME_IDENTITY_CHANGED",
              "HOME_REQUEST_CONFLICT",
              "UPDATE_IN_PROGRESS",
            ].includes(error.message)
          )
            return send({ error: error.message }, 409);
          throw error;
        }
      }
      if (url.pathname === "/api/home/scene") {
        const type = url.searchParams.get("type"),
          agentId = url.searchParams.get("agentId") ?? undefined;
        if (req.method === "GET") return send(runtime.home.read(type, agentId));
        if (req.method === "PUT" && agentId === undefined) {
          try {
            return send(runtime.home.saveShared(type, await readBody(32768)));
          } catch (error) {
            if (
              [
                "HOME_REVISION_CONFLICT",
                "HOME_ROSTER_CONFLICT",
                "HOME_REQUEST_CONFLICT",
                "UPDATE_IN_PROGRESS",
              ].includes(error.message)
            )
              return send({ error: error.message }, 409);
            throw error;
          }
        }
        return send({ error: "HOME_WRITE_DENIED" }, 403);
      }
      if (req.method === "GET" && url.pathname === "/api/games")
        return send(runtime.games.status());
      if (req.method === "POST" && url.pathname === "/api/games/verify-entry") {
        const data = z
          .strictObject({
            challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
            external: z.literal(true),
          })
          .parse(await readBody(512));
        return send(runtime.games.verifyEntry(data.challenge, data.external));
      }
      if (req.method === "POST" && url.pathname === "/api/games/abandon") {
        const data = z
          .strictObject({
            decisionId: z.uuid(),
            acknowledgeRemoteUnknown: z.literal(true),
            reason: z.enum([
              "remote_stopped_verified",
              "accept_remote_uncertainty",
            ]),
          })
          .parse(await readBody(512));
        return send(runtime.games.abandon(data.decisionId, data.reason));
      }
      if (req.method === "POST" && url.pathname === "/api/games/retry") {
        const data = z
          .strictObject({ decisionId: z.uuid() })
          .parse(await readBody(512));
        return send(await runtime.games.retry(data.decisionId));
      }
      if (req.method === "POST" && url.pathname === "/api/maintenance") {
        const data = await body(req, 512);
        if (Object.keys(data).length) throw Error("INVALID_REQUEST");
        return send(runtime.maintenance.begin());
      }
      if (req.method === "POST" && url.pathname === "/api/export/ticket") {
        const data = await readBody(512);
        const agent = runtime.agent(data.agentId);
        expireTickets();
        if (exportTickets.size >= 8) throw Error("EXPORT_TICKET_BUDGET");
        const ticket = randomUUID();
        exportTickets.set(ticket, {
          agentId: agent.id,
          expiresAt: runtime.now() + 60000,
        });
        return send({ ticket });
      }
      if (req.method === "POST" && url.pathname === "/api/github/credential") {
        const data = await readBody(4096);
        const agent = runtime.agent(data.agentId);
        if (agent.github.auth !== "token")
          throw Error("GITHUB_TOKEN_AUTH_REQUIRED");
        return send(
          saveGithubCredential(
            githubSecretFile,
            agent.github.tokenEnv,
            data.token,
          ),
        );
      }
      if (url.pathname.startsWith("/api/board")) {
        // The administrator reads every entry, removed ones included, and
        // writes without the agents' daily quota. Writing works while the
        // board is off so it can be prepared before agents see it.
        const board = new Board(runtime.gaia.layoutDatabase(), () =>
            reconcileBoardWithdrawals(runtime.memory.db),
          ),
          policy = runtime.config.board,
          show = boardAuthors(runtime.config, ADMIN_AUTHOR),
          page = (key, max) =>
            z.coerce
              .number()
              .int()
              .min(0)
              .max(max)
              .parse(url.searchParams.get(key) ?? 0);
        // Filters name an author kept on old posts even after the agent left
        // the config, so they are not checked against current agents.
        const person = (key) => {
          const value = url.searchParams.get(key);
          if (!value) return undefined;
          if (value === "admin") return ADMIN_AUTHOR;
          const [, agentId] =
            /^agent:([A-Za-z0-9_.-]{1,64})$/.exec(value) ||
            (() => {
              throw Error("BOARD_ENTRY_INVALID");
            })();
          return { kind: "agent", id: agentId };
        };
        // The administrator only @s agents, and only ones that exist now.
        const mentioned = (ids = []) =>
          ids.map((agentId) => {
            if (!runtime.config.agents.some((a) => a.id === agentId))
              throw Error("BOARD_MEMBER_UNKNOWN");
            return { kind: "agent", id: agentId };
          });
        const mentionIds = z.array(z.string().min(1).max(64)).max(5).optional();
        if (req.method === "GET" && url.pathname === "/api/board") {
          const day = boardDay(runtime.now(), policy.timezone);
          const posts = board.posts({
            offset: page("offset", 1e6),
            limit: BOARD_LIMITS.page,
            includeRemoved: url.searchParams.get("removed") === "1",
            author: person("author"),
            mention: person("mention"),
            query: z
              .string()
              .max(BOARD_LIMITS.query)
              .parse(url.searchParams.get("q") ?? ""),
            tag: z
              .string()
              .max(8)
              .parse(url.searchParams.get("tag") ?? ""),
            sort: z
              .enum(BOARD_SORTS)
              .parse(url.searchParams.get("sort") || "activity"),
          });
          const atAdmin = board.mentioning(ADMIN_AUTHOR, { limit: 1 });
          return send({
            policy,
            day,
            members: runtime.config.agents.map((a) => ({
              agentId: a.id,
              name: a.name,
            })),
            usage: runtime.config.agents.map((a) => ({
              agentId: a.id,
              name: a.name,
              ...board.usage({ kind: "agent", id: a.id }, day),
              reactions: board.reactionsUsed({ kind: "agent", id: a.id }, day),
            })),
            adminMentions: {
              total: atAdmin.total,
              latestSeq: atAdmin.latestSeq,
            },
            ...posts,
            items: posts.items.map(show),
          });
        }
        if (req.method === "GET" && url.pathname === "/api/board/photo") {
          try {
            return send(
              readBoardPhoto(
                runtime,
                z.uuid().parse(url.searchParams.get("id")),
              ),
            );
          } catch (error) {
            // A withdrawn print must not invalidate the viewer's home session.
            if (error.message === "HOME_SOURCE_DENIED")
              return send({ error: "HOME_SOURCE_DENIED" }, 404);
            throw error;
          }
        }
        if (req.method === "GET" && url.pathname === "/api/board/post") {
          const thread = board.thread(
            z.string().uuid().parse(url.searchParams.get("id")),
            {
              offset: page("offset", 1e6),
              limit: 100,
              includeRemoved: true,
            },
          );
          return send({
            ...thread,
            members: runtime.config.agents.map((a) => ({
              agentId: a.id,
              name: a.name,
            })),
            post: show(thread.post),
            comments: thread.comments.map(show),
          });
        }
        if (req.method === "POST" && url.pathname === "/api/board/post") {
          const data = z
            .object({
              title: z.string().min(1).max(BOARD_LIMITS.title),
              body: z.string().min(1).max(BOARD_LIMITS.post),
              tag: z.string().min(1).max(8).optional(),
              mentions: mentionIds,
              requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
            })
            .strict()
            .parse(await readBody(32 * 1024));
          if (data.tag && !policy.tags.includes(data.tag))
            throw Error("BOARD_TAG_UNKNOWN");
          return send(
            show(
              board.write({
                author: ADMIN_AUTHOR,
                ...data,
                mentions: mentioned(data.mentions),
                now: runtime.now(),
                timeZone: policy.timezone,
              }),
            ),
          );
        }
        if (req.method === "POST" && url.pathname === "/api/board/comment") {
          const data = z
            .object({
              postId: z.string().uuid(),
              stamp: z.boolean().optional(),
              body: z.string().min(1).max(BOARD_LIMITS.comment).optional(),
              replyTo: z.string().uuid().optional(),
              mentions: mentionIds,
              requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
            })
            .strict()
            .parse(await readBody(32 * 1024));
          if (data.stamp) boardPhotoSource(runtime, data.postId);
          const stamp = data.stamp ? "管理员印" : undefined;
          return send(
            show(
              board.write({
                author: ADMIN_AUTHOR,
                ...data,
                stamp,
                body: data.body ?? stamp,
                mentions: mentioned(data.mentions),
                now: runtime.now(),
                timeZone: policy.timezone,
              }),
            ),
          );
        }
        if (req.method === "POST" && url.pathname === "/api/board/react") {
          const data = z
            .object({
              id: z.string().uuid(),
              emoji: z.enum(BOARD_REACTIONS),
              on: z.boolean(),
            })
            .strict()
            .parse(await readBody(1024));
          return send(
            show(
              board.react({
                actor: ADMIN_AUTHOR,
                ...data,
                now: runtime.now(),
                timeZone: policy.timezone,
              }),
            ),
          );
        }
        if (req.method === "POST" && url.pathname === "/api/board/pin") {
          const data = z
            .object({ id: z.string().uuid(), pinned: z.boolean() })
            .strict()
            .parse(await readBody(1024));
          return send(show(board.pin(data.id, data.pinned, runtime.now())));
        }
        if (req.method === "POST" && url.pathname === "/api/board/remove") {
          const data = z
            .object({ id: z.string().uuid() })
            .strict()
            .parse(await readBody(1024));
          return send(show(board.remove(data.id, runtime.now())));
        }
      }
      if (url.pathname.startsWith("/api/workspaces")) {
        const wsActor = {
          type: "administrator",
          id: null,
          name: "管理员",
          conversation: "@console",
        };
        const wsIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
        const wsPathSchema = z.string().max(500);
        const wsIntParam = (key, def, min, max) =>
          z.coerce
            .number()
            .int()
            .min(min)
            .max(max)
            .parse(url.searchParams.get(key) ?? def);
        const sendConflict = (error) => {
          if (error instanceof WorkspaceConflictError) {
            send(
              {
                error: "WORKSPACE_REVISION_CONFLICT",
                latestEtag: error.latestEtag,
                lastActor: error.lastActor,
                requestId,
                retryable: false,
              },
              409,
            );
            return true;
          }
          return false;
        };
        if (req.method === "GET" && url.pathname === "/api/workspaces") {
          return send(runtime.workspaces.listWorkspaces(wsActor));
        }
        if (req.method === "GET" && url.pathname === "/api/workspaces/tree") {
          const id = wsIdSchema.parse(url.searchParams.get("id") || "");
          const rel = wsPathSchema.parse(url.searchParams.get("path") || "");
          return send(
            await runtime.workspaces.listDir(wsActor, id, rel, {
              offset: wsIntParam("offset", 0, 0, 1e6),
              limit: wsIntParam("limit", 100, 1, 200),
            }),
          );
        }
        if (req.method === "GET" && url.pathname === "/api/workspaces/read") {
          const id = wsIdSchema.parse(url.searchParams.get("id") || "");
          const rel = wsPathSchema.parse(url.searchParams.get("path") || "");
          const queryParam = url.searchParams.get("query");
          return send(
            await runtime.workspaces.readFile(wsActor, id, rel, {
              offset: wsIntParam("offset", 0, 0, 1e8),
              maxChars: wsIntParam("maxChars", 8000, 512, 16000),
              ...(queryParam !== null && queryParam !== ""
                ? { query: z.string().min(1).max(200).parse(queryParam) }
                : {}),
            }),
          );
        }
        if (req.method === "POST" && url.pathname === "/api/workspaces/write") {
          const etagSchema = z.string().regex(/^[a-f0-9]{64}$/);
          const summarySchema = z.string().trim().min(1).max(200).optional();
          const reqIdSchema = z.string().min(1).max(200).optional();
          const body = z
            .discriminatedUnion("action", [
              z.strictObject({
                workspaceId: wsIdSchema,
                action: z.literal("create"),
                path: wsPathSchema.min(1),
                text: z.string().max(500000),
                summary: summarySchema,
                requestId: reqIdSchema,
              }),
              z.strictObject({
                workspaceId: wsIdSchema,
                action: z.literal("edit"),
                path: wsPathSchema.min(1),
                baseEtag: etagSchema,
                text: z.string().max(500000),
                summary: summarySchema,
                requestId: reqIdSchema,
              }),
              z.strictObject({
                workspaceId: wsIdSchema,
                action: z.literal("patch"),
                path: wsPathSchema.min(1),
                baseEtag: etagSchema,
                oldText: z.string().min(1).max(100000),
                newText: z.string().max(100000),
                summary: summarySchema,
                requestId: reqIdSchema,
              }),
              z.strictObject({
                workspaceId: wsIdSchema,
                action: z.literal("mkdir"),
                path: wsPathSchema.min(1),
                summary: summarySchema,
                requestId: reqIdSchema,
              }),
              z.strictObject({
                workspaceId: wsIdSchema,
                action: z.literal("rename"),
                path: wsPathSchema.min(1),
                toPath: wsPathSchema.min(1),
                baseEtag: etagSchema.optional(),
                summary: summarySchema,
                requestId: reqIdSchema,
              }),
            ])
            .parse(await readBody(2 * 1024 * 1024));
          const { workspaceId: id, ...input } = body;
          try {
            return send(await runtime.workspaces.write(wsActor, id, input));
          } catch (error) {
            if (sendConflict(error)) return;
            throw error;
          }
        }
        if (
          req.method === "POST" &&
          url.pathname === "/api/workspaces/delete"
        ) {
          const body = z
            .strictObject({
              workspaceId: wsIdSchema,
              path: wsPathSchema.min(1),
              baseEtag: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .optional(),
              summary: z.string().trim().min(1).max(200).optional(),
              requestId: z.string().min(1).max(200).optional(),
            })
            .parse(await readBody(4096));
          const { workspaceId: id, ...input } = body;
          try {
            return send(
              await runtime.workspaces.deleteFile(wsActor, id, input),
            );
          } catch (error) {
            if (sendConflict(error)) return;
            throw error;
          }
        }
        if (
          req.method === "GET" &&
          url.pathname === "/api/workspaces/history"
        ) {
          const id = wsIdSchema.parse(url.searchParams.get("id") || "");
          const relParam = url.searchParams.get("path");
          const includeDiffParam = url.searchParams.get("includeDiff");
          return send(
            runtime.workspaces.history(wsActor, id, {
              ...(relParam ? { path: wsPathSchema.parse(relParam) } : {}),
              offset: wsIntParam("offset", 0, 0, 1e6),
              limit: wsIntParam("limit", 20, 1, 100),
              includeDiff: includeDiffParam !== "0",
            }),
          );
        }
        if (req.method === "GET" && url.pathname === "/api/workspaces/git") {
          const id = wsIdSchema.parse(url.searchParams.get("id") || "");
          const kind = z
            .enum([
              "status",
              "diff",
              "log",
              "show",
              "branches",
              "pr_list",
              "pr_view",
            ])
            .parse(url.searchParams.get("kind") || "status");
          const refParam = url.searchParams.get("ref");
          const stateParam = url.searchParams.get("state");
          const prNumParam = url.searchParams.get("pullNumber");
          return send(
            await runtime.workspaces.git.read(wsActor, id, {
              kind,
              ...(refParam ? { ref: refParam } : {}),
              staged: url.searchParams.get("staged") === "1",
              againstBase: url.searchParams.get("againstBase") === "1",
              ...(stateParam
                ? {
                    state: z.enum(["open", "closed", "all"]).parse(stateParam),
                  }
                : {}),
              ...(prNumParam
                ? {
                    pullNumber: z.coerce
                      .number()
                      .int()
                      .min(1)
                      .parse(prNumParam),
                  }
                : {}),
              offset: wsIntParam("offset", 0, 0, 1e6),
              limit: wsIntParam("limit", 20, 1, 50),
            }),
          );
        }
        if (
          req.method === "POST" &&
          url.pathname === "/api/workspaces/git/credential"
        ) {
          const data = z
            .strictObject({
              workspaceId: wsIdSchema,
              token: z.string().min(1).max(400),
            })
            .parse(await readBody(4096));
          const ws = runtime.workspaces.resolveWorkspace(
            wsActor,
            data.workspaceId,
          );
          if (!ws.git?.enabled) throw Error("WORKSPACE_GIT_DISABLED");
          if (ws.git.auth !== "token")
            throw Error("GITHUB_TOKEN_AUTH_REQUIRED");
          return send(
            saveGithubCredential(githubSecretFile, ws.git.tokenEnv, data.token),
          );
        }
      }
      if (req.method === "GET" && url.pathname === "/api/projects/compare") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        const query = Object.fromEntries(url.searchParams);
        delete query.agentId;
        return send(compareConsoleProjects(runtime, a.id, query));
      }
      if (
        req.method === "GET" &&
        url.pathname === "/api/projects/creative-intentions"
      ) {
        const a = runtime.agent(url.searchParams.get("agentId"));
        return send(
          listConsoleCreativeIntentions(
            runtime.memory.bind(a.id),
            url.searchParams.get("offset") ?? undefined,
          ),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/projects") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        const query = Object.fromEntries(url.searchParams);
        delete query.agentId;
        return send(listConsoleProjects(runtime.memory.bind(a.id), query));
      }
      if (
        url.pathname === "/api/project/work/preview" &&
        req.method === "POST"
      ) {
        const scope = z
          .strictObject({
            agentId: z.string(),
            projectId: z.uuid(),
            workId: z.uuid(),
          })
          .parse(await readBody(4096));
        return send(projectPreview.ticket(scope));
      }
      if (
        url.pathname === "/api/project/work/markdown" &&
        req.method === "GET"
      ) {
        const { relativePath, ...scope } = z
          .strictObject({
            agentId: z.string(),
            projectId: z.uuid(),
            workId: z.uuid(),
            relativePath: z.string().max(240),
          })
          .parse(Object.fromEntries(url.searchParams));
        return send(projectPreview.markdown(scope, relativePath));
      }
      if (url.pathname === "/api/project/work/zip" && req.method === "GET") {
        const scope = z
          .strictObject({
            agentId: z.string(),
            projectId: z.uuid(),
            workId: z.uuid(),
          })
          .parse(Object.fromEntries(url.searchParams));
        const archive = projectPreview.zip(scope);
        res.writeHead(200, {
          "content-type": "application/zip",
          "content-disposition": 'attachment; filename="project-work.zip"',
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        return res.end(archive);
      }
      if (url.pathname === "/api/project/work" && req.method === "GET") {
        const agentId = url.searchParams.get("agentId");
        const origin = runtime.projectWork.consoleOrigin(agentId);
        return send(
          runtime.projectWork.view(
            origin,
            z.uuid().parse(url.searchParams.get("projectId")),
          ),
        );
      }
      if (url.pathname === "/api/project/work" && req.method === "POST") {
        const { agentId, action, ...input } = await readBody();
        const service = runtime.projectWork;
        const origin = service.consoleOrigin(agentId);
        if (action === "submit") return send(service.submit(origin, input));
        if (action === "stop") {
          const { projectId, workId } = z
            .strictObject({ projectId: z.uuid(), workId: z.uuid() })
            .parse(input);
          return send(await service.stop(origin, projectId, workId));
        }
        throw Error("INVALID_ACTION");
      }
      if (
        req.method === "POST" &&
        url.pathname === "/api/project/participate"
      ) {
        const data = await readBody(256 * 1024);
        const agent = runtime.agent(data.agentId);
        const { agentId: _agentId, ...input } = data;
        return send(participateInProject(runtime, agent.id, input));
      }
      if (req.method === "GET" && url.pathname === "/api/project") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        const args = { id: url.searchParams.get("id") };
        for (const key of ["revision", "offset", "maxChars", "historyOffset"])
          if (url.searchParams.has(key))
            args[key] = Number(url.searchParams.get(key));
        return send(
          readProjects(
            runtime,
            { agentId: a.id, conversation: "@subject" },
            projectReadSchema.parse(args),
          ),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/subject/logs") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        const params = z
          .object({
            query: z.string().max(500).default(""),
            did: z.string().max(32).default(""),
            offset: z.coerce
              .number()
              .int()
              .nonnegative()
              .max(Number.MAX_SAFE_INTEGER)
              .default(0),
            limit: z.coerce.number().int().min(1).max(50).default(5),
          })
          .parse(Object.fromEntries(url.searchParams));
        return send(subjectLogs(runtime.memory.bind(a.id), a.id, params));
      }
      if (req.method === "GET" && url.pathname === "/api/mind") {
        const a = runtime.agent(url.searchParams.get("agentId")),
          m = runtime.memory.bind(a.id);
        // A mood is about the people whose messages it cites; the card and the
        // timeline show each other by reference, nothing is copied.
        const moods = m.identity.moodHistory(500),
          about = m.identity.moodPeople(moods, qqAccountId(runtime.config, a)),
          cards = m.identity
            .personCards()
            .map((card) =>
              withInteraction(
                m,
                card,
                runtime.now(),
                qqAccountId(runtime.config, a),
              ),
            ),
          cardOf = new Map(cards.map((c) => [c.personId, c])),
          namesOf = (qq) =>
            JSON.parse(
              m.db
                .prepare("SELECT names FROM people WHERE agent_id=? AND qq=?")
                .get(a.id, qq)?.names || "[]",
            );
        const shownMoods = moods.slice(0, 50),
          diariesIn = m.diariesInMoods(shownMoods.map((x) => x.id));
        return send({
          current: m.identity.withEvidence(
            m.identity.initialize(a, runtime.now()),
          ),
          anchors: m.identity.anchors(a),
          history: m.identity.history().map((v) => m.identity.withEvidence(v)),
          candidates: m.identity
            .list("self_candidates")
            .map((c) => m.identity.withEvidence(c)),
          intents: m.identity.list("intentions"),
          // Read-only: the agent's own projects, active ones first.
          projects: m.identity.projects(),
          // Read-only: only the agent writes or clears its own mood.
          mood: {
            current: m.identity.currentMood(runtime.now()),
            history: shownMoods.map((x) => ({
              ...x,
              people: about.get(x.id).map((personId) => ({
                personId,
                call: cardOf.get(personId)?.call || "",
                name: namesOf(personId).at(-1) || "",
                card: cardOf.has(personId),
              })),
              diaries: diariesIn.get(x.id) || [],
            })),
          },
          personCards: cards.map((card) => ({
            ...card,
            names: namesOf(card.personId),
            corrections: m.corrections.forPeople([card.personId]),
            moods: moods
              .filter((x) => about.get(x.id).includes(card.personId))
              .slice(0, 5)
              .map(({ id, action, mood, intensity, reason, writtenAt }) => ({
                id,
                action,
                mood,
                intensity,
                reason,
                writtenAt,
              })),
            diaries: m
              .diariesAbout(card.personId, 3)
              .map(({ id, title, updatedAt }) => ({ id, title, updatedAt })),
            // Read-only: promises, shared moments and boundaries the agent
            // keeps beside the card, open ones first.
            items: m.identity
              .personItems(card.personId)
              .map(
                ({
                  id,
                  kind,
                  body,
                  status,
                  outcome,
                  revision,
                  createdAt,
                  updatedAt,
                  createdIn,
                }) => ({
                  id,
                  revision,
                  kind,
                  body,
                  status,
                  outcome,
                  createdAt,
                  updatedAt,
                  createdIn,
                }),
              ),
          })),
          subject: {
            checkStatus: runtime.subject.checkStatus(
              a,
              residentLifeMode(runtime.config.gaia, a.id) === "world",
            ),
            ...m.state("@subject"),
            ...subjectActivity(m, a.id, runtime.now()),
            ...subjectConsoleState(runtime, a),
            pendingActivities: runtime.subject.pendingActivities(a.id),
            turns: m.db
              .prepare(
                "SELECT value FROM model_turns WHERE agent_id=? AND json_extract(value,'$.conversation')='@subject' ORDER BY json_extract(value,'$.startedAt') DESC, id DESC LIMIT 10",
              )
              .all(a.id)
              .map((row) => JSON.parse(row.value)),
          },
          turns: m.identity.list("model_turns").slice(0, 50),
          sessions: m.db
            .prepare(
              "SELECT conversation,value FROM runtime WHERE agent_id=? AND (conversation IN ('@subject','@desktop','@world') OR conversation LIKE 'group:%' OR conversation LIKE 'private:%')",
            )
            .all(a.id)
            .map((r) => ({
              conversation: r.conversation,
              ...readConversationState(JSON.parse(r.value)),
            })),
          retired: m.identity.list("session_history").slice(0, 30),
        });
      }
      if (req.method === "POST" && url.pathname === "/api/self") {
        const data = await readBody(),
          a = runtime.agent(data.agentId),
          m = runtime.memory.bind(a.id);
        if (
          !Number.isSafeInteger(data.expectedVersion) ||
          typeof data.reason !== "string"
        )
          throw Error("INVALID_SELF_EDIT");
        if (data.action === "restore")
          return send(
            m.identity.restore(
              data.version,
              data.expectedVersion,
              data.reason,
              runtime.now(),
            ),
          );
        if (
          data.action !== "edit" ||
          typeof data.body !== "string" ||
          data.body.length > a.selfPolicy.maxBodyChars
        )
          throw Error("INVALID_SELF_EDIT");
        return send(
          m.identity.adminEdit(
            {
              body: data.body,
              reason: data.reason,
              expectedVersion: data.expectedVersion,
            },
            runtime.now(),
          ),
        );
      }
      // Read when a card's panel opens, not with every /api/mind: what was
      // sent under each of its versions and where the person spoke lately.
      if (req.method === "GET" && url.pathname === "/api/person-card/links") {
        const a = runtime.agent(url.searchParams.get("agentId")),
          m = runtime.memory.bind(a.id),
          personId = url.searchParams.get("personId") || "";
        if (!/^\d{5,12}$/.test(personId)) throw Error("INVALID_PERSON");
        const card = m.identity.personCard(personId);
        return send({
          sent: card ? m.sentUnderCard(card.id) : [],
          chats: m.recentChatsWith(personId),
        });
      }
      if (req.method === "POST" && url.pathname === "/api/person-card") {
        const data = await readBody(),
          a = runtime.agent(data.agentId),
          m = runtime.memory.bind(a.id);
        if (!Number.isSafeInteger(data.expectedRevision))
          throw Error("INVALID_PERSON_NOTE");
        if (data.action === "delete")
          return send(
            m.identity.deletePersonCard(
              String(data.personId),
              data.expectedRevision,
            ),
          );
        if (data.action !== "edit") throw Error("INVALID_PERSON_NOTE");
        // An administrator edit is a new revision; the agent sees it the next
        // time this person speaks in each conversation.
        return send(
          m.identity.savePersonCard(
            {
              personId: data.personId,
              call: data.call ?? "",
              body: data.body,
              closenessOverride: data.closenessOverride,
              expectedRevision: data.expectedRevision,
            },
            { writtenIn: "console", author: "admin", now: runtime.now() },
          ),
        );
      }
      if (req.method === "POST" && url.pathname === "/api/person-item") {
        const data = await readBody(),
          a = runtime.agent(data.agentId),
          m = runtime.memory.bind(a.id);
        if (
          data.action !== "delete" ||
          !Number.isSafeInteger(data.expectedRevision)
        )
          throw Error("INVALID_PERSON_ITEM");
        return send(
          m.identity.deletePersonItem(String(data.id), data.expectedRevision),
        );
      }
      if (req.method === "POST" && url.pathname === "/api/intent/cancel") {
        const data = await readBody(),
          a = runtime.agent(data.agentId),
          m = runtime.memory.bind(a.id),
          i = m.identity.get("intentions", data.id);
        if (i.revision !== data.expectedRevision)
          throw Error("REVISION_CONFLICT");
        if (
          ["completed", "cancelled", "expired", "failed", "unknown"].includes(
            i.status,
          )
        )
          throw Error("INTENT_CLOSED");
        return send(
          runtime.subject.transition(
            a.id,
            i,
            "cancelled",
            "administrator cancellation",
          ),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/home")
        return send({
          agents: runtime.config.agents.map((a) => {
            const backend = runtime.config.backends.find(
              (b) => b.id === a.backendId,
            );
            return {
              ...homeSummary(runtime.memory, a.id, { now: runtime.now() }),
              freeTimeCheck: runtime.subject.checkStatus(
                a,
                residentLifeMode(runtime.config.gaia, a.id) === "world",
              ),
              portrait: backend ? residentArt(a, backend)?.id : null,
            };
          }),
        });
      if (req.method === "GET" && url.pathname === "/api/session-transcripts") {
        const agent = runtime.agent(url.searchParams.get("agentId"));
        const db = runtime.memory.db;
        const key = url.searchParams.get("key");
        const before = url.searchParams.get("before");
        if (!key && !before) return send(listSessionTranscripts(db, agent.id));
        if (
          !key ||
          !/^[a-f0-9]{64}$/.test(key) ||
          (before && before.length > 100)
        )
          return send({ error: "INVALID_REQUEST" }, 400);
        const read = new AbortController();
        const disconnect = () => read.abort();
        res.once("close", disconnect);
        try {
          const result = await sessionTranscript({
            db,
            dataRoot: runtime.installationRoot,
            agentId: agent.id,
            key,
            before,
            now: runtime.now(),
            signal: read.signal,
          });
          return result
            ? send(result)
            : send({ error: "RECORD_NOT_FOUND" }, 404);
        } finally {
          res.removeListener("close", disconnect);
        }
      }
      if (req.method === "GET" && url.pathname === "/api/activity") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        const filter = url.searchParams.get("filter") || "all";
        if (!["all", "subject", "chat", "browse"].includes(filter))
          throw Error("INVALID_ACTIVITY_FILTER");
        const before = Number(url.searchParams.get("before"));
        return send(
          activityPage(runtime.memory, a.id, {
            filter,
            before:
              Number.isSafeInteger(before) && before > 0 ? before : undefined,
            limit: 20,
            now: runtime.now(),
          }),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/deliveries") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        return send(
          runtime.memory.bind(a.id).unresolvedDeliveries({
            offset: Math.max(
              0,
              Math.min(100000, Number(url.searchParams.get("offset")) || 0),
            ),
            limit: 20,
          }),
        );
      }
      if (
        req.method === "POST" &&
        url.pathname === "/api/deliveries/reconcile"
      ) {
        const data = deliveryReconciliation.parse(await readBody(1024)),
          a = runtime.agent(data.agentId);
        return send(
          runtime.memory
            .bind(a.id)
            .reconcileDelivery(data.requestId, data.resolution),
        );
      }
      if (url.pathname.startsWith("/api/updates")) {
        if (!runtime.updates) throw Error("UPDATE_UNAVAILABLE");
        const snapshot = () => ({
          ...runtime.updates.snapshot(),
          upgrade: runtime.upgradeManager?.snapshot() || {
            managed: false,
            phase: "idle",
          },
        });
        if (req.method === "GET" && url.pathname === "/api/updates")
          return send(snapshot());
        if (req.method === "POST" && url.pathname === "/api/updates/install") {
          const data = z
            .object({ tag: z.string().max(80) })
            .strict()
            .parse(await readBody(1024));
          if (!runtime.upgradeManager)
            throw Error("UPDATE_MANAGED_START_REQUIRED");
          const available = runtime.updates.snapshot();
          if (
            data.tag !== available.latest?.tag ||
            available.comparison !== "available"
          )
            throw Error("UPDATE_RELEASE_CHANGED");
          return send(await runtime.upgradeManager.install(data.tag), 202);
        }
        if (req.method === "POST" && url.pathname === "/api/updates/check") {
          await readBody(1024);
          await runtime.updates.check();
          return send(snapshot());
        }
        if (req.method === "PUT" && url.pathname === "/api/updates/settings") {
          runtime.updates.configure(await readBody(1024));
          return send(snapshot());
        }
      }
      if (
        req.method === "GET" &&
        url.pathname === "/api/diagnostics/message-timing"
      )
        return send(
          runtime.messageTiming?.snapshot() ?? disabledMessageTimingSnapshot(),
        );
      if (req.method === "GET" && url.pathname === "/api/status") {
        const status = runtime.status();
        return send({
          ...status,
          qzoneApprovals: runtime.qzoneApprovals.list(),
          version: packageVersion,
          updateNotice: runtime.updates
            ? {
                notify: runtime.updates.snapshot().notify,
                tag: runtime.updates.latest?.tag || null,
              }
            : null,
          allowLive,
          readiness: readiness(runtime.config, status, { allowLive }),
        });
      }
      if (req.method === "PUT" && url.pathname === "/api/permissions/apps") {
        const data = await readBody();
        return send(
          await runtime.changeAppPermissions(
            data.agentId,
            data.apps,
            data.revision,
          ),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/apps") {
        const agentId = url.searchParams.get("agentId");
        runtime.agent(agentId);
        return send({
          intents: shareList(appService(runtime), agentId),
          progress: appService(runtime).progress(agentId),
          readsLastDay: appService(runtime).readsLastDay(agentId),
          capabilities: appService(runtime).capabilities(agentId),
          history: appService(runtime).history(
            agentId,
            Math.max(
              0,
              Math.min(100000, Number(url.searchParams.get("offset")) || 0),
            ),
          ),
        });
      }
      if (req.method === "POST" && url.pathname === "/api/apps/cancel") {
        const data = await readBody();
        runtime.agent(data.agentId);
        return send(
          await cancelShare(
            appService(runtime),
            data.agentId,
            data.id,
            data.revision,
          ),
        );
      }
      if (req.method === "POST" && url.pathname === "/api/apps/probe") {
        const data = await readBody();
        runtime.agent(data.agentId);
        return send(
          await appService(runtime).probe(data.platform, data.agentId),
        );
      }
      if (req.method === "PUT" && url.pathname === "/api/permissions/files") {
        const data = await readBody();
        return send(
          await runtime.changeFilePermissions(
            data.agentId,
            data.files,
            data.revision,
          ),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/files") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        const listing = runtime.files.list(a.id, {
          offset: Math.max(0, Number(url.searchParams.get("offset")) || 0),
          limit: 30,
          query: (url.searchParams.get("query") || "").slice(0, 100),
        });
        return send(listing);
      }
      if (req.method === "POST" && url.pathname === "/api/files/recovery") {
        const data = fileRecoveryRequest.parse(await readBody()),
          a = runtime.agent(data.agentId);
        return send(
          await runtime.files.acquire(a.id, () => {
            const result =
              data.action === "repair"
                ? runtime.files.repair(a.id, data.fileId, data.name, a.files)
                : runtime.files.removeDamaged(a.id, data.fileId);
            return result;
          }),
        );
      }
      if (req.method === "POST" && url.pathname === "/api/files/import") {
        const data = await readBody(70 * 1024 * 1024),
          a = runtime.agent(data.agentId);
        if (
          typeof data.base64 !== "string" ||
          data.base64.length > Math.ceil(a.files.maxBytes / 3) * 4 ||
          data.base64.length % 4 ||
          /[^A-Za-z0-9+/=]/.test(data.base64) ||
          (data.base64.includes("=") && !/^[^=]*={1,2}$/.test(data.base64))
        )
          throw Error("INVALID_FILE_BYTES");
        return send(
          await runtime.files.acquire(a.id, () =>
            runtime.files.put(
              a.id,
              Buffer.from(data.base64, "base64"),
              data.name,
              a.files,
              { kind: "administrator-upload" },
            ),
          ),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/files/read") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        const fileId = url.searchParams.get("fileId");
        return send({
          ...readFileText(runtime.files, a.id, fileId, {
            offset: Number(url.searchParams.get("offset") || 0),
            maxChars: Number(url.searchParams.get("maxChars") || 8000),
            query: url.searchParams.get("query") || "",
          }),
          projects: fileProjects(runtime.memory.bind(a.id), fileId),
        });
      }
      if (req.method === "GET" && url.pathname === "/api/project/files") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        return send(projectFiles(runtime, a.id, url.searchParams.get("id")));
      }
      if (req.method === "GET" && url.pathname === "/api/files/download") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        const { meta, buffer } = runtime.files.read(
          a.id,
          url.searchParams.get("fileId"),
          50 * 1024 * 1024,
        );
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-disposition":
            "attachment; filename*=UTF-8''" + encodeURIComponent(meta.name),
        });
        res.end(buffer);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/schedules") {
        const id = url.searchParams.get("agentId");
        runtime.agent(id);
        return send({
          ...runtime.scheduler.state(id),
          tasks: runtime.scheduler.list(id),
        });
      }
      if (req.method === "POST" && url.pathname === "/api/schedules") {
        const data = await readBody(),
          id = data.agentId;
        runtime.agent(id);
        if (data.action === "preview")
          return send({ next: runtime.scheduler.preview(id, data.task) });
        if (data.action === "create")
          return send(runtime.scheduler.create(id, data.task));
        if (data.action === "update")
          return send(runtime.scheduler.update(id, data.id, data.task));
        if (data.action === "delete")
          return send(runtime.scheduler.remove(id, data.id));
        if (data.action === "run") {
          if (!allowLive) throw Error("ISOLATED_MODE");
          return send(runtime.scheduler.runNow(id, data.id, data.requestId));
        }
        throw Error("INVALID_ACTION");
      }
      // Groups and people this role has met, for the console's pickers.
      if (req.method === "GET" && url.pathname === "/api/known-targets") {
        const a = runtime.agent(url.searchParams.get("agentId"));
        return send(runtime.memory.bind(a.id).knownTargets());
      }
      if (req.method === "GET" && url.pathname === "/api/conversations") {
        const id = url.searchParams.get("agentId");
        runtime.agent(id);
        const mem = runtime.memory.bind(id);
        return send(
          mem.db
            .prepare(
              "SELECT conversation,value FROM runtime WHERE agent_id=? AND (conversation='@world' OR conversation LIKE 'group:%' OR conversation LIKE 'private:%') ORDER BY conversation",
            )
            .all(id)
            .map((r) => ({
              conversation: r.conversation,
              ...readConversationState(JSON.parse(r.value)),
            })),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/voices") {
        const id = url.searchParams.get("agentId");
        runtime.agent(id);
        return send(
          runtime.voices.list(id, {
            query: url.searchParams.get("query") || "",
            offset: Math.max(0, Number(url.searchParams.get("offset")) || 0),
            limit: 30,
          }),
        );
      }
      if (req.method === "POST" && url.pathname === "/api/voices/import") {
        const data = await readBody(29 * 1024 * 1024),
          a = runtime.agent(data.agentId);
        if (
          typeof data.base64 !== "string" ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(data.base64)
        )
          throw Error("INVALID_AUDIO");
        return send(
          await runtime.voices.put(
            a.id,
            Buffer.from(data.base64, "base64"),
            a.voice,
            { title: String(data.title || "导入语音") },
          ),
        );
      }
      if (req.method === "GET" && url.pathname === "/api/voices/play") {
        const id = url.searchParams.get("agentId");
        runtime.agent(id);
        const audio = runtime.voices.read(id, url.searchParams.get("id"));
        res.writeHead(200, {
          "content-type": audio.mimeType,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(Buffer.from(audio.data, "base64"));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/operations")
        return send(runtime.operations.snapshot());
      if (req.method === "POST" && url.pathname === "/api/operations") {
        const data = await readBody();
        if (data.action === "revoke") {
          runtime.operations.revoke(data.agentId);
          return send({ level: "L0" });
        }
        if (data.action === "confirm") {
          if (!allowLive) throw Error("ISOLATED_MODE");
          return send(
            await runtime.operations.confirm(
              data.agentId,
              data.conversation,
              data.id,
              data.code,
              data.otp,
            ),
          );
        }
        throw Error("INVALID_ACTION");
      }
      if (url.pathname === "/api/gaia/chats") {
        if (req.method !== "GET") return deny("METHOD", 405);
        return sendProjection({
          ...astralChatDirectory(runtime),
          visits: [],
        });
      }
      if (url.pathname === "/api/gaia/chats/messages") {
        if (req.method !== "GET") return deny("METHOD", 405);
        const query = astralChatPage.parse(
          Object.fromEntries(url.searchParams),
        );
        const page = runtime.gaia.publicWorld().placeChat(query.placeId, query);
        return sendProjection(
          {
            ...page,
            residents: page.residents.map(({ agentId }) =>
              chatResident(runtime, agentId),
            ),
          },
          query,
        );
      }
      if (url.pathname === "/api/gaia/chats/send") {
        if (req.method !== "POST") return deny("METHOD", 405);
        const input = astralChatSend.parse(await readBody(32 * 1024));
        try {
          return send(runtime.desktopVisits.publishAstralMessage(input));
        } catch (error) {
          if (error.message === "GAIA_REQUEST_CONFLICT")
            return deny(error.message, 409);
          throw error;
        }
      }
      if (req.method === "GET" && url.pathname === "/api/gaia/astral-world") {
        let cachedHomeOverview;
        const readHomeOverview = () =>
          (cachedHomeOverview ??= runtime.home.overview());
        const world = astralWorld(runtime, readHomeOverview);
        const projection = homeProjection(runtime, url.searchParams, {
          overview: url.searchParams.has("homeType")
            ? homeOverview(runtime, readHomeOverview())
            : undefined,
        });
        return sendProjection(
          projection ? { ...world, homeProjection: projection } : world,
        );
      }
      if (url.pathname === "/api/gaia/astral-item") {
        if (req.method !== "POST") return deny("METHOD", 405);
        return send(adminUsePiece(runtime, await readBody(4096)));
      }
      if (url.pathname === "/api/gaia/astral-web-play") {
        if (req.method !== "POST") return deny("METHOD", 405);
        return send(await adminWebPlay(runtime, await readBody(4096)));
      }
      if (url.pathname === "/api/gaia/astral-web") {
        if (req.method !== "POST") return deny("METHOD", 405);
        return send(projectPreview.publicTicket(await readBody(4096)));
      }
      if (url.pathname === "/api/gaia/astral-game") {
        if (req.method !== "POST") return deny("METHOD", 405);
        return send(adminHallGame(runtime, await readBody(4096)));
      }
      if (url.pathname === "/api/gaia/astral-post") {
        if (req.method !== "POST") return deny("METHOD", 405);
        return send(adminAstralPost(runtime, await readBody(4096)));
      }
      if (url.pathname === "/api/gaia/astral-series") {
        if (req.method !== "GET") return deny("METHOD", 405);
        const query = seriesQuery.safeParse(
          Object.fromEntries(url.searchParams),
        );
        if (!query.success) return deny("INVALID_REQUEST", 400);
        const archive = astralSeries(runtime, query.data);
        return archive ? send(archive) : deny("GAIA_TARGET_UNAVAILABLE", 404);
      }
      if (url.pathname === "/api/gaia/astral-today") {
        if (req.method !== "GET") return deny("METHOD", 405);
        return send(
          astralToday(
            runtime,
            todayQuery.parse(Object.fromEntries(url.searchParams)),
          ),
        );
      }
      if (url.pathname === "/api/gaia/astral-npc-dialogues") {
        if (req.method !== "GET") return deny("METHOD", 405);
        const placeId = url.searchParams.get("placeId")?.trim() || "";
        if (!placeId) return deny("INVALID_REQUEST", 400);
        const result = astralAdminNpcDialogues(runtime, placeId);
        if (!result) return deny("NOT_FOUND", 404);
        return send(result);
      }
      if (url.pathname === "/api/gaia/astral-town-chronicle") {
        if (req.method !== "GET") return deny("METHOD", 405);
        const cursor = url.searchParams.get("before");
        const before = cursor === null ? undefined : Number(cursor);
        if (
          before !== undefined &&
          (!Number.isSafeInteger(before) || before < 1)
        )
          return deny("INVALID_REQUEST", 400);
        return send(
          runtime.gaia.readLayoutSnapshot(() => {
            const db = runtime.gaia.layoutDatabase();
            const entries = astralChronicle(db, { before, limit: 9 });
            const page = entries.slice(0, 8);
            return {
              entries: page,
              next: entries.length > page.length ? page.at(-1).seq : null,
            };
          }),
        );
      }
      if (url.pathname === "/api/gaia/astral-npc-visit") {
        if (req.method === "POST")
          return send(npcVisits.enter(await readBody(1024)));
        if (req.method === "DELETE")
          return send(npcVisits.leave(await readBody(1024)));
        return deny("METHOD", 405);
      }
      if (req.method === "POST" && url.pathname === "/api/gaia/astral-npc")
        return send(
          await astralAdminAction(
            runtime,
            await readBody(4096),
            (id, world, place) =>
              !res.destroyed && npcVisits.valid(id, world, place),
          ),
        );
      if (req.method === "POST" && url.pathname === "/api/gaia/astral-diy")
        return send(adminAstralDiy(runtime, await readBody(4096)));
      const blueprintTemplates =
        url.pathname === "/api/gaia/astral-blueprint-templates";
      const npcWorkshop = url.pathname === "/api/gaia/astral-workshop-npcs";
      if (npcWorkshop && req.method === "GET")
        return runtime.gaia.readLayoutSnapshot(() => {
          const db = runtime.gaia.layoutDatabase();
          const id = url.searchParams.get("id");
          if (id === null) return send(workshopNpcCatalog(db));
          const npc = readWorkshopNpc(db, id);
          return npc ? send(npc) : deny("NOT_FOUND", 404);
        });
      if (blueprintTemplates && req.method === "GET") {
        if (url.searchParams.get("catalog") === "1")
          return send(workshopCatalog());
        const { islands, blueprints } = loadAstralContent();
        const id = url.searchParams.get("id");
        if (url.searchParams.get("resident") === "1" && id !== null) {
          return runtime.gaia.readLayoutSnapshot(() => {
            const entry = residentWorkshop(runtime.gaia.layoutDatabase(), id);
            return entry ? send(entry) : deny("NOT_FOUND", 404);
          });
        }
        if (id === null || id.startsWith("workshop-"))
          return runtime.gaia.readLayoutSnapshot(() => {
            const db = runtime.gaia.layoutDatabase();
            if (id !== null) {
              const entry = readWorkshopTemplate(db, id);
              return entry ? send(entry) : deny("NOT_FOUND", 404);
            }
            return send({
              templates: [
                ...[...islands.values()].map(({ id, label }) => ({
                  id,
                  label,
                })),
                ...listWorkshopTemplates(db),
                ...(url.searchParams.get("resident") === "1"
                  ? residentWorkshop(db, null)
                  : []),
              ],
            });
          });
        const blueprint = blueprints.get(id);
        return blueprint ? send({ blueprint }) : deny("NOT_FOUND", 404);
      }
      if (
        ((blueprintTemplates || npcWorkshop) &&
          ["POST", "PUT"].includes(req.method)) ||
        (req.method === "POST" &&
          url.pathname === "/api/gaia/astral-topology") ||
        (["POST", "PUT"].includes(req.method) &&
          url.pathname === "/api/gaia/astral-blueprint")
      ) {
        try {
          if (npcWorkshop)
            return send(
              saveWorkshopNpc(runtime, await readBody(8192), {
                preview: req.method === "POST",
              }),
            );
          if (blueprintTemplates)
            return send(
              saveWorkshopTemplate(runtime, await readBody(64_000 + 1024), {
                preview: req.method === "POST",
              }),
            );
          return url.pathname === "/api/gaia/astral-topology"
            ? send(saveAstralTopology(runtime, await readBody(4096)))
            : send(
                savePublicBlueprint(runtime, await readBody(96 * 1024), {
                  preview: req.method === "POST",
                }),
              );
        } catch (error) {
          if (error?.npcShift)
            return send(
              { error: "HOME_SCENE_INVALID", npcShift: error.npcShift },
              400,
            );
          if (
            [
              "GAIA_REQUEST_CONFLICT",
              "HOME_REQUEST_CONFLICT",
              "HOME_REVISION_CONFLICT",
            ].includes(error?.message)
          )
            return deny(error.message, 409);
          if (error?.cause instanceof AstralRouteAnchorError)
            return send(
              {
                error: "HOME_SCENE_INVALID",
                anchorId: error.cause.anchorId,
                anchorReason: error.cause.reason,
                ...(error.scheduleAnchor && { scheduleAnchor: true }),
                ...(error.npcDependencies?.length && {
                  npcDependencies: error.npcDependencies,
                }),
                ...(error.cause.layout && { layout: error.cause.layout }),
              },
              400,
            );
          if (error?.cause instanceof AstralTileLayoutError)
            return send(
              {
                error: "HOME_SCENE_INVALID",
                layout: error.cause.layout,
                ...(error.npcDependencies?.length && {
                  npcDependencies: error.npcDependencies,
                }),
              },
              400,
            );
          throw error;
        }
      }
      if (blueprintTemplates || npcWorkshop) return deny("METHOD", 405);
      if (
        req.method === "PUT" &&
        url.pathname === "/api/gaia/private-room-door"
      )
        return send(savePrivateRoomDoor(runtime, await readBody(4096)));
      if (url.pathname === "/api/gaia/membership") {
        if (req.method === "GET") return send(worldMembership(runtime));
        if (req.method === "PUT") {
          if (runtime.config.mode === "live" && !allowLive)
            throw Error("RESTART_WITH_LIVE_FLAG_REQUIRED");
          return send(await updateWorldMembership(runtime, await readBody()));
        }
      }
      if (req.method === "GET" && url.pathname === "/api/config")
        return send({
          config: runtime.config,
          revision: runtime.configStore.revision,
          migrationWarnings: runtime.configStore.migrationWarnings || [],
          tools: TOOL_NAMES,
          agentDefaults: defaultAgentCapabilities(),
          ...(runtime.desktopVisits.desktopUnified === true && {
            desktopUnified: true,
          }),
          desktopPublicFields: DESKTOP_PUBLIC_FIELDS,
          desktopPublicCadences: DESKTOP_PUBLIC_CADENCES,
        });
      if (req.method === "PUT" && url.pathname === "/api/config") {
        const data = await readBody();
        if (data.config?.mode === "live" && !allowLive)
          throw Error("RESTART_WITH_LIVE_FLAG_REQUIRED");
        // Older console forms can omit CLI settings when editing an existing backend.
        if (Array.isArray(data.config?.backends)) {
          for (const backend of data.config.backends) {
            if (backend?.type !== "antigravity") continue;
            const previous = runtime.config.backends.find(
              (item) => item.id === backend.id && item.type === "antigravity",
            );
            if (!previous) continue;
            if (backend.cliProtocol === undefined)
              backend.cliProtocol = previous.cliProtocol;
            if (backend.cliReuse === undefined)
              backend.cliReuse = previous.cliReuse;
          }
        }
        const result = await runtime.changeConfig(data.config, data.revision);
        return send({
          ...result,
          ok: true,
          revision: runtime.configStore.revision,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/mode") {
        const data = await readBody(512);
        if (!["isolated", "live"].includes(data.mode))
          throw Error("INVALID_MODE");
        if (data.mode === "live" && !allowLive)
          throw Error("RESTART_WITH_LIVE_FLAG_REQUIRED");
        if (data.mode === "isolated") runtime.autoResume.cancel();
        await runtime.setMode(data.mode, data.revision);
        return send({
          ok: true,
          mode: runtime.config.mode,
          revision: runtime.configStore.revision,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/pause") {
        const data = await readBody();
        if (typeof data.paused !== "boolean") throw Error("INVALID_PAUSE");
        // A global pause or resume from the console ends automatic resume.
        if ((data.agentId || "all") === "all") runtime.autoResume.cancel();
        return send(await runtime.pause(data.agentId || "all", data.paused));
      }
      if (req.method === "POST" && url.pathname === "/api/connection") {
        const data = await readBody();
        if (data.action === "preview") {
          if (data.revision !== runtime.configStore.revision)
            throw Error("CONFIG_CONFLICT");
          return send(
            gatewayPreview(
              runtime.memory.db,
              runtime.config,
              validateConfig(data.config),
            ),
          );
        }
        if (data.action === "observe") {
          if (!allowLive || runtime.config.mode !== "live")
            throw Error("ISOLATED_MODE");
          return send(
            await runtime.trackWork(
              runtime.gatewayRoutes.observe(runtime.connection(data.id)),
            ),
          );
        }
        if (["check", "reconnect"].includes(data.action)) {
          if (!allowLive || runtime.config.mode !== "live")
            throw Error("ISOLATED_MODE");
          return send(
            await runtime.trackWork(
              runtime.connectionRecovery.login.run(data.id, data.action),
            ),
          );
        }
        if (!["connect", "disconnect"].includes(data.action))
          throw Error("INVALID_ACTION");
        if (data.action === "connect") {
          if (!allowLive) throw Error("ISOLATED_MODE");
          if (data.background === true) {
            runtime.connectionRecovery.start(data.id);
            return send({ accepted: true });
          }
          return send(await runtime.startConnection(data.id));
        }
        await runtime.stopConnection(data.id);
        return send({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/process") {
        if (!allowLive || runtime.config.mode !== "live")
          throw Error("ISOLATED_MODE");
        const data = await readBody();
        if (!runtime.lifecycle) throw Error("LIFECYCLE_UNAVAILABLE");
        const c = runtime.connection(data.id);
        if (data.action === "start") {
          if (!c.enabled) throw Error("CONNECTION_DISABLED");
          await runtime.lifecycle.start(c);
        } else if (data.action === "stop") {
          await runtime.stopConnection(c.id);
          await runtime.lifecycle.stop(c.id);
        } else throw Error("INVALID_ACTION");
        return send({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/models") {
        if (!allowLive || runtime.config.mode !== "live")
          throw Error("ISOLATED_MODE");
        const data = await readBody();
        if (data.acp !== undefined || (data.backendId && !data.agentId)) {
          const input = z
            .strictObject({
              backendId: z.string().min(1).optional(),
              acp: z
                .strictObject({
                  type: z.enum(["opencode2", "claude"]),
                  model: z.string().trim().max(200),
                  provider: z.enum(["", "deepseek"]),
                })
                .optional(),
            })
            .safeParse(data);
          if (!input.success) throw Error("INVALID_REQUEST");
          const { backendId, acp } = input.data;
          const saved = backendId
            ? runtime.backendConnections.config(backendId)
            : undefined;
          let config = saved;
          if (acp) {
            // Catalog reads may preview a model, never an executable, environment
            // or MCP server from a draft. Use only the saved or built-in command.
            const parsed = configSchema.shape.backends.element.safeParse({
              id: backendId ?? "acp-preview",
              label: "ACP",
              ...acp,
              command: saved?.type === acp.type ? saved.command : undefined,
            });
            if (!parsed.success) throw Error("BACKEND_MODEL_UNAVAILABLE");
            config = parsed.data;
          }
          if (!config || !["opencode2", "claude"].includes(config.type))
            throw Error("BACKEND_NO_AGENTS");
          const probe = runtime.backendConnections.npcAdapter(config);
          try {
            return send({ models: await probe.models() });
          } finally {
            await probe.close();
          }
        }
        const a = runtime.agent(data.agentId),
          b = runtime.config.backends.find((b) => b.id === a.backendId);
        const existing = runtime.backends.get(a.id),
          backend = existing || runtime.backendFactory(b, a);
        try {
          return send({ models: await backend.models() });
        } finally {
          if (!existing) await backend.close();
        }
      }
      if (req.method === "POST" && url.pathname === "/api/backend") {
        if (!allowLive || runtime.config.mode !== "live")
          throw Error("ISOLATED_MODE");
        return send(await runtime.backendConnections.handle(await readBody()));
      }
      if (url.pathname === "/api/protected-work") {
        if (req.method === "GET")
          return send({
            tasks: runtime.protectedWork.list(url.searchParams.get("agentId")),
          });
        if (req.method === "POST") {
          const data = await readBody();
          if (data.action === "run" && !allowLive) throw Error("ISOLATED_MODE");
          return send(
            data.action
              ? await runtime.protectedWork.act(data)
              : runtime.protectedWork.create(data),
          );
        }
      }
      if (req.method === "POST" && url.pathname === "/api/qzone/approval") {
        const data = await readBody();
        if (data.action === "approve" && !allowLive)
          throw Error("ISOLATED_MODE");
        return send(await runtime.qzoneApprovals.act(data));
      }
      if (req.method === "POST" && url.pathname === "/api/disclosure") {
        const data = await readBody();
        return send(runtime.grant(data));
      }
      if (req.method === "POST" && url.pathname === "/api/session/reset") {
        const data = await readBody();
        await runtime.resetSession(data.agentId, data.conversation);
        return send({ ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/session/recover") {
        const data = await readBody();
        return send(
          await runtime.recoverProtectedConversation(
            data.agentId,
            data.conversation,
          ),
        );
      }
      if (req.method === "POST" && url.pathname === "/api/conversation/state") {
        const data = await readBody();
        runtime.agent(data.agentId);
        if (
          !(data.conversation === WORLD
            ? runtime.worldResidents.enabled(data.agentId)
            : /^(group|private):\d+$/.test(data.conversation)) ||
          typeof data.paused !== "boolean"
        )
          throw Error("INVALID_CONVERSATION_STATE");
        if (data.conversation === WORLD) {
          const presence = runtime.worldResidents.presence(data.agentId);
          if (!presence) throw Error("GAIA_AVATAR_UNBOUND");
          runtime.worldResidents.prepareIdentity(data.agentId, presence);
        }
        const mem = runtime.memory.bind(data.agentId);
        // Persist first: the stopping turn then cannot send, and state written
        // while it finishes is not overwritten by a stale copy.
        mem.setState(data.conversation, {
          ...mem.state(data.conversation),
          paused: data.paused,
          pauseReason: undefined,
          silenceUntil: 0,
        });
        if (data.paused)
          await runtime.cancelConversation(data.agentId, data.conversation);
        return send({ ok: true, paused: data.paused });
      }
      if (req.method === "GET" && url.pathname === "/api/memory") {
        const agentId = url.searchParams.get("agentId");
        runtime.agent(agentId);
        const q = Object.fromEntries(url.searchParams);
        delete q.agentId;
        if (q.cursor) q.cursor = JSON.parse(q.cursor);
        for (const key of [
          "limit",
          "offset",
          "diaryOffset",
          "maxChars",
          "contextBefore",
          "contextAfter",
          "contextSeconds",
        ])
          if (q[key] !== undefined) q[key] = Number(q[key]);
        const m = runtime.memory.bind(agentId),
          result = m.search(q);
        // The call each speaker's person card gives, for the speakers on this
        // page that have one; the console names them by it and opens the card.
        const speakers = [
          ...new Set(
            result.items.flatMap((r) => [
              r.senderId,
              ...[...(r.scene?.messages || []), ...(r.scene?.quoted || [])].map(
                (x) => x.senderId,
              ),
            ]),
          ),
        ].filter(Boolean);
        const people = speakers.length
          ? Object.fromEntries(
              m.db
                .prepare(
                  "SELECT person_id AS id, json_extract(value,'$.call') AS call FROM person_notes WHERE agent_id=? AND person_id IN (SELECT value FROM json_each(?))",
                )
                .all(agentId, JSON.stringify(speakers))
                .map((r) => [r.id, { call: r.call || "" }]),
            )
          : {};
        return send({ ...result, people });
      }
      if (req.method === "GET" && url.pathname === "/api/memory/conversation") {
        const agentId = url.searchParams.get("agentId");
        runtime.agent(agentId);
        const q = {};
        for (const key of ["conversation", "connectionId", "aroundId"])
          if (url.searchParams.has(key)) q[key] = url.searchParams.get(key);
        if (url.searchParams.has("aroundCursor"))
          q.aroundCursor = JSON.parse(url.searchParams.get("aroundCursor"));
        for (const key of [
          "beforeSeq",
          "afterSeq",
          "limit",
          "maxChars",
          "contextSeconds",
        ])
          if (url.searchParams.has(key))
            q[key] = Number(url.searchParams.get(key));
        return send(runtime.memory.bind(agentId).conversation(q));
      }
      if (req.method === "GET" && url.pathname === "/api/memory/related") {
        const agentId = url.searchParams.get("agentId");
        runtime.agent(agentId);
        return send(
          runtime.memory.bind(agentId).related({
            id: url.searchParams.get("id"),
            afterSeq: Number(url.searchParams.get("afterSeq") || 0),
          }),
        );
      }
      if (
        req.method === "GET" &&
        ["/api/memory/read", "/api/memory/view"].includes(url.pathname)
      ) {
        const agentId = url.searchParams.get("agentId");
        runtime.agent(agentId);
        const memory = runtime.memory.bind(agentId),
          method = url.pathname.endsWith("/view") ? "view" : "read";
        return send(
          memory[method]({
            id: url.searchParams.get("id"),
            offset: Number(url.searchParams.get("offset") || 0),
            ...(url.searchParams.has("revision")
              ? { revision: Number(url.searchParams.get("revision")) }
              : {}),
          }),
        );
      }
      if (
        downloadAgentId ||
        (req.method === "GET" && url.pathname === "/api/export")
      ) {
        const agentId = downloadAgentId || url.searchParams.get("agentId");
        runtime.agent(agentId);
        const controller = new AbortController();
        const disconnect = () => {
          if (!res.writableFinished) controller.abort();
        };
        res.once("close", disconnect);
        try {
          await withExport(
            runtime.memory,
            agentId,
            async ({ path: file, bytes, signal }) => {
              res.writeHead(200, {
                "content-type": "application/json; charset=utf-8",
                "content-disposition": `attachment; filename="${agentId}-export.json"`,
                "content-length": bytes,
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
              });
              await streamExport(file, res, signal);
            },
            { ...exportOptions, signal: controller.signal },
          );
        } finally {
          res.off("close", disconnect);
        }
        return;
      }
      send({ error: "NOT_FOUND" }, 404);
    } catch (e) {
      const failure = runtime.diagnostics.report(e, {
        component: "http",
        requestId,
        durationMs: Date.now() - startedAt,
      });
      auditSocialRejection(failure.code);
      send(
        {
          error: failure.code,
          requestId,
          retryable: failure.retryable,
          ...(failure.fields ? { fields: failure.fields } : {}),
        },
        failure.status,
      );
    }
  };
  const server = http.createServer((req, res) => {
    const job = handle(req, res).catch((error) => {
      runtime.diagnostics.report(error, { component: "http" });
      res.destroy();
    });
    requests.add(job);
    runtime.trackWork(job);
    job.then(() => requests.delete(job));
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  return {
    server,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => resolve(server.address().port));
      });
    },
    close() {
      if (closing) return closing;
      stopping = true;
      exportTickets.clear();
      const stopped = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      closing = (async () => {
        await stopped;
        while (requests.size) await Promise.allSettled([...requests]);
      })();
      return closing;
    },
  };
}
