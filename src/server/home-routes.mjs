// @ts-check
import { z } from "zod";
import { defaultGarden } from "../../public/garden-art/garden.js";
import { containsCredential } from "../core/secrets.mjs";
import { dreamAdmin } from "../dream/admin.mjs";
import { habitatClientView } from "../gaia/client-view.mjs";
import { astralGazette } from "../home/astral-gazette.mjs";
import {
  homeContentProjection,
  homeOverview,
  homeProjection,
} from "../home/browser-projection.mjs";
import { adminGardenView, adminGardenWrite } from "../home/garden-console.mjs";
import { operatorGardenJournal } from "../home/garden-journal-console.mjs";
import { storyAdmin, storyInput } from "../home/story-circle.mjs";
import { homeModeration } from "../tools/home.mjs";

const GARDEN_CONFLICT_CODES = [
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
];

/** @param {any} srv @param {any} reqCtx */
export async function handleHomeRoutes(srv, reqCtx) {
  const { runtime, token } = srv;
  const {
    req,
    res,
    url,
    send,
    sendProjection,
    deny,
    readBody,
    desktopStatus,
    auditSocialRejection,
    markSocialReadAudited,
  } = reqCtx;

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
    if (url.pathname === "/api/home-social/overview" && req.method === "GET") {
      /** @type {Record<string, any>} */
      const query = Object.fromEntries(url.searchParams);
      if (Object.hasOwn(query, "limit")) query.limit = Number(query.limit);
      return send(service.adminOverview(auth, query));
    }
    const action = /** @type {Record<string, string>} */ ({
      "/api/home-social/read": "adminRead",
      "/api/home-social/lease-renew": "adminRenew",
    })[url.pathname];
    if (!action) return send({ error: "NOT_FOUND" }, 404);
    if (req.method !== "POST") return deny("METHOD", 405);
    let input;
    try {
      input = await readBody(8192);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      auditSocialRejection(
        [
          "BODY_TOO_LARGE",
          "INVALID_JSON_BODY",
          "RUNTIME_CLOSING",
          "UPDATE_IN_PROGRESS",
        ].includes(message)
          ? message
          : "INVALID_JSON_BODY",
      );
      throw error;
    }
    try {
      // The service owns business-denial and successful-read audit transactions.
      if (action === "adminRead") markSocialReadAudited();
      return send(service[action](auth, input));
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (["AUDIENCE_DENIED", "IDENTITY_DENIED"].includes(message))
        return send({ error: message }, 403);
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
    return send(runtime.home.stories.perform(storyAdmin, args, runtime.now()));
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
    res.end(Buffer.from(result.png, "base64"));
    return true;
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
    if (operation === undefined) return send(adminGardenView(runtime, true));
    if (operation === "journal")
      return send(await operatorGardenJournal(runtime, await readBody(8192)));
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
        adminGardenWrite(
          runtime,
          /** @type {"initialize" | "settings" | "act" | "weather-trial" | "event-trial"} */ (
            operation
          ),
          await readBody(128 * 1024),
        ),
      );
    } catch (error) {
      const err = /** @type {any} */ (error);
      if (GARDEN_CONFLICT_CODES.includes(err?.message))
        return send(
          {
            error: err.message,
            ...(err.message === "GARDEN_STOCK_UNAVAILABLE" && err.cause
              ? { stock: err.cause }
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
      const message = error instanceof Error ? error.message : "";
      if (
        [
          "HOME_ITEM_CONFLICT",
          "HOME_IDENTITY_CHANGED",
          "HOME_REQUEST_CONFLICT",
          "UPDATE_IN_PROGRESS",
        ].includes(message)
      )
        return send({ error: message }, 409);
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
        const message = error instanceof Error ? error.message : "";
        if (
          [
            "HOME_REVISION_CONFLICT",
            "HOME_ROSTER_CONFLICT",
            "HOME_REQUEST_CONFLICT",
            "UPDATE_IN_PROGRESS",
          ].includes(message)
        )
          return send({ error: message }, 409);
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
  return false;
}
