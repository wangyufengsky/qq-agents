// @ts-check
import { z } from "zod";
import {
  AstralRouteAnchorError,
  AstralTileLayoutError,
} from "../../public/home-space/astral-tiles.mjs";
import { loadAstralContent } from "../gaia/astral-content.mjs";
import { astralAdminAction } from "../gaia/astral-npcs.mjs";
import { adminAstralPost } from "../gaia/astral-post.mjs";
import {
  astralSeries,
  astralToday,
  seriesQuery,
  todayQuery,
} from "../gaia/astral-today.mjs";
import { saveAstralTopology } from "../gaia/astral-topology.mjs";
import { astralChronicle } from "../gaia/astral-town.mjs";
import {
  adminAstralDiy,
  adminUsePiece,
  adminWebPlay,
  astralAdminNpcDialogues,
  astralChatDirectory,
  astralWorld,
  chatResident,
  savePrivateRoomDoor,
  savePublicBlueprint,
} from "../gaia/astral-world.mjs";
import {
  readWorkshopNpc,
  saveWorkshopNpc,
  workshopNpcCatalog,
} from "../gaia/astral-workshop-npcs.mjs";
import {
  listWorkshopTemplates,
  readWorkshopTemplate,
  saveWorkshopTemplate,
  workshopCatalog,
} from "../gaia/astral-workshop.mjs";
import { adminHallGame } from "../gaia/hall-games.mjs";
import { updateWorldMembership, worldMembership } from "../gaia/membership.mjs";
import { residentWorkshop } from "../gaia/pavilion.mjs";
import { worldRequestIdPattern } from "../gaia/request-id.mjs";
import { homeOverview, homeProjection } from "../home/browser-projection.mjs";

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

/** @param {any} srv @param {any} reqCtx */
export async function handleGaiaRoutes(srv, reqCtx) {
  const { runtime, allowLive, npcVisits, projectPreview } = srv;
  const { req, res, url, send, sendProjection, deny, readBody } = reqCtx;

  if (url.pathname === "/api/gaia/chats") {
    if (req.method !== "GET") return deny("METHOD", 405);
    return sendProjection({
      ...astralChatDirectory(runtime),
      visits: [],
    });
  }
  if (url.pathname === "/api/gaia/chats/messages") {
    if (req.method !== "GET") return deny("METHOD", 405);
    const query = astralChatPage.parse(Object.fromEntries(url.searchParams));
    const page = runtime.gaia.publicWorld().placeChat(query.placeId, query);
    return sendProjection(
      {
        ...page,
        residents: page.residents.map((/** @type {any} */ { agentId }) =>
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
      if (error instanceof Error && error.message === "GAIA_REQUEST_CONFLICT")
        return deny(error.message, 409);
      throw error;
    }
  }
  if (req.method === "GET" && url.pathname === "/api/gaia/astral-world") {
    /** @type {any} */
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
    const query = seriesQuery.safeParse(Object.fromEntries(url.searchParams));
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
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
      return deny("INVALID_REQUEST", 400);
    return send(
      runtime.gaia.readLayoutSnapshot(() => {
        const db = runtime.gaia.layoutDatabase();
        const entries = astralChronicle(db, { before, limit: 9 });
        const page = entries.slice(0, 8);
        return {
          entries: page,
          next:
            entries.length > page.length ? (page.at(-1)?.seq ?? null) : null,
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
    if (url.searchParams.get("catalog") === "1") return send(workshopCatalog());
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
              ? /** @type {any[]} */ (residentWorkshop(db, null))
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
    (req.method === "POST" && url.pathname === "/api/gaia/astral-topology") ||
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
      const err = /** @type {any} */ (error);
      if (err?.npcShift)
        return send(
          { error: "HOME_SCENE_INVALID", npcShift: err.npcShift },
          400,
        );
      if (
        [
          "GAIA_REQUEST_CONFLICT",
          "HOME_REQUEST_CONFLICT",
          "HOME_REVISION_CONFLICT",
        ].includes(err?.message)
      )
        return deny(err.message, 409);
      if (err?.cause instanceof AstralRouteAnchorError)
        return send(
          {
            error: "HOME_SCENE_INVALID",
            anchorId: err.cause.anchorId,
            anchorReason: err.cause.reason,
            ...(err.scheduleAnchor && { scheduleAnchor: true }),
            ...(err.npcDependencies?.length && {
              npcDependencies: err.npcDependencies,
            }),
            ...(err.cause.layout && { layout: err.cause.layout }),
          },
          400,
        );
      if (err?.cause instanceof AstralTileLayoutError)
        return send(
          {
            error: "HOME_SCENE_INVALID",
            layout: err.cause.layout,
            ...(err.npcDependencies?.length && {
              npcDependencies: err.npcDependencies,
            }),
          },
          400,
        );
      throw error;
    }
  }
  if (blueprintTemplates || npcWorkshop) return deny("METHOD", 405);
  if (req.method === "PUT" && url.pathname === "/api/gaia/private-room-door")
    return send(savePrivateRoomDoor(runtime, await readBody(4096)));
  if (url.pathname === "/api/gaia/membership") {
    if (req.method === "GET") return send(worldMembership(runtime));
    if (req.method === "PUT") {
      if (runtime.config.mode === "live" && !allowLive)
        throw Error("RESTART_WITH_LIVE_FLAG_REQUIRED");
      return send(await updateWorldMembership(runtime, await readBody()));
    }
  }
  return false;
}
