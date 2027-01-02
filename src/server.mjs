// @ts-check
import { randomUUID } from "node:crypto";
import http from "node:http";
import {
  ProjectWorkPreview,
  projectPreviewPrefix,
} from "./core/project-work-preview.mjs";
import { deriveRelayToken } from "./core/relay-auth.mjs";
import { createAstralAdminNpcVisits } from "./gaia/astral-npcs.mjs";
import { projectionTag } from "./home/browser-projection.mjs";
import { desktopToken } from "./home/desktop-auth.mjs";
import { assetQuery } from "./home/static-response.mjs";
import { handleAdminRoutes } from "./server/admin-routes.mjs";
import { handleAgentRoutes } from "./server/agent-routes.mjs";
import { handleCollaborationRoutes } from "./server/collaboration-routes.mjs";
import { handleDesktopRoutes } from "./server/desktop-routes.mjs";
import { handleGaiaRoutes } from "./server/gaia-routes.mjs";
import { handleHomeRoutes } from "./server/home-routes.mjs";
import { body, equal, serveConsoleStatic } from "./server/http-helpers.mjs";
import { handleMindRoutes } from "./server/mind-routes.mjs";

const ADMIN_ROUTE_HANDLERS = [
  handleHomeRoutes,
  handleCollaborationRoutes,
  handleMindRoutes,
  handleGaiaRoutes,
  handleAdminRoutes,
];

/**
 * @param {{
 *   runtime: any,
 *   token: string,
 *   allowLive?: boolean,
 *   githubSecretFile?: string,
 *   exportOptions?: any,
 *   publicPort?: number,
 *   desktopLauncher?: any,
 * }} options
 */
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
  let stopping = false;
  /** @type {Promise<void> | undefined} */
  let closing;
  /** @type {Set<Promise<any>>} */
  const requests = new Set();
  const npcVisits = createAstralAdminNpcVisits(runtime);
  /** @type {Map<string, { agentId: string, expiresAt: number }>} */
  const exportTickets = new Map();
  const projectPreview = new ProjectWorkPreview(runtime);
  const expireTickets = () => {
    for (const [ticket, value] of exportTickets)
      if (value.expiresAt <= runtime.now()) exportTickets.delete(ticket);
  };
  const srv = {
    runtime,
    token,
    allowLive,
    githubSecretFile,
    exportOptions,
    desktopLauncher,
    relayToken,
    desktopKey,
    buildQuery,
    npcVisits,
    exportTickets,
    expireTickets,
    projectPreview,
    isStopping: () => stopping,
    serverPort: () => {
      const addr = server.address();
      return typeof addr === "object" && addr ? addr.port : undefined;
    },
  };

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  const handle = async (req, res) => {
    const requestId = randomUUID(),
      startedAt = Date.now();
    /** @param {any} data @param {number} [status] @param {Record<string, string>} [headers] */
    const send = (data, status = 200, headers = {}) => {
      if (res.destroyed || res.writableEnded) return true;
      if (res.headersSent) {
        res.destroy();
        return true;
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
      return true;
    };
    /** @param {any} data @param {any} [scope] */
    const sendProjection = (data, scope) => {
      const etag = projectionTag(scope ? [scope, data] : data);
      // Only the concrete representation validator authorizes reusing an
      // in-memory projection. A wildcard cannot renew a reader's lease.
      return send(data, req.headers["if-none-match"] === etag ? 304 : 200, {
        etag,
      });
    };
    const localDesktop = () =>
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(
        req.socket.remoteAddress || "",
      );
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
    let socialReadAudited = false;
    const socialReadRequest =
      req.url?.split("?")[0] === "/api/home-social/read";
    /** @param {string} code */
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
    const markSocialReadAudited = () => {
      socialReadAudited = true;
    };
    /** @param {string} code @param {number} status */
    const deny = (code, status) => {
      auditSocialRejection(code);
      return send({ error: code }, status);
    };
    // The console is only served under a loopback name, even when the socket
    // listens on 0.0.0.0 inside a container: a host port mapping such as
    // 127.0.0.1:8080:3210 is admitted through publicPort, and any other name
    // (a LAN address, a rebinding domain) is refused before authentication.
    const expectedHosts = new Set(
      [srv.serverPort(), publicPort]
        .filter((port) => port !== undefined)
        .flatMap((port) => [
          `127.0.0.1:${port}`,
          `localhost:${port}`,
          `[::1]:${port}`,
        ]),
    );
    if (!expectedHosts.has(req.headers.host || ""))
      return deny("INVALID_HOST", 403);
    /** @param {number} [limit] @param {any} [ctx] */
    const readBody = async (limit, ctx) => {
      const data = await body(req, limit);
      if (stopping || runtime.closed) throw Error("RUNTIME_CLOSING");
      if (runtime.updateMaintenance && !runtime.maintenance.allows(ctx))
        throw Error("UPDATE_IN_PROGRESS");
      return data;
    };
    try {
      if (stopping || runtime.closed) throw Error("RUNTIME_CLOSING");
      const url = new URL(req.url || "/", "http://" + req.headers.host);
      if (url.pathname.startsWith(projectPreviewPrefix)) {
        if (
          req.method !== "GET" ||
          url.origin !== "http://" + req.headers.host ||
          (req.headers.origin &&
            !["null", url.origin].includes(req.headers.origin))
        )
          return deny("NOT_FOUND", 404);
        projectPreview.serve(res, url);
        return;
      }
      if (
        req.headers.origin &&
        req.headers.origin !== `http://${req.headers.host}`
      )
        return deny("CROSS_ORIGIN", 403);
      if (req.headers["sec-fetch-site"] === "cross-site")
        return deny("CROSS_SITE", 403);

      /** @type {any} */
      const reqCtx = {
        req,
        res,
        url,
        requestId,
        startedAt,
        send,
        sendProjection,
        deny,
        readBody,
        localDesktop,
        desktopStatus,
        auditSocialRejection,
        markSocialReadAudited,
        downloadAgentId: undefined,
      };
      if (await serveConsoleStatic(srv, reqCtx)) return;
      if (await handleDesktopRoutes(srv, reqCtx)) return;
      if (await handleAgentRoutes(srv, reqCtx)) return;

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
        reqCtx.downloadAgentId = grant.agentId;
        if (stopping || runtime.closed) throw Error("RUNTIME_CLOSING");
      }
      if (
        !reqCtx.downloadAgentId &&
        !equal(req.headers["x-admin-token"], token)
      )
        return deny("UNAUTHORIZED", 401);

      for (const route of ADMIN_ROUTE_HANDLERS) {
        if (await route(srv, reqCtx)) return;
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
        server.listen(port, host, () => {
          const addr = server.address();
          resolve(typeof addr === "object" && addr ? addr.port : port);
        });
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
