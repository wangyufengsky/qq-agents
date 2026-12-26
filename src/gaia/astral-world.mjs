// @ts-check
import {
  commitWebStep,
  prepareWebStep,
  activeVersion,
  visibleWebStep,
} from "./web-play.mjs";
import { humanWebCommand, humanItemCommand } from "./society-protocol.mjs";
import { usePublicPiece } from "./society-items.mjs";
import { state, isRejection } from "./society-state.mjs";
import { hallGames } from "./hall-games.mjs";
import { displayShelf } from "./display-shelf.mjs";
import { publicExhibitions } from "./exhibitions.mjs";
import { flowerShow } from "./stand-loans.mjs";
import { astralInnPlaque, astralOutsideFerry } from "./astral-visitors.mjs";
import { ADMIN_ROOM, PORCH, placeChatSummary } from "./resident-signals.mjs";
import { websites } from "./websites.mjs";
import { createHash } from "node:crypto";
import { containsCredential } from "../core/secrets.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { z } from "zod";
import { HomeStore } from "../home/store.mjs";
import { residentArt } from "../home/resident-art.mjs";
import { catalog } from "../../public/home-preview/catalog.mjs";
import { resolveScene } from "../../public/home-preview/scene.mjs";
import { createTemplate } from "../../public/home-preview/templates.mjs";
import {
  areaKind,
  facilityDefinition,
  findArea,
} from "../../public/home-space/area-kinds.mjs";
import { defaultGarden } from "../../public/garden-art/garden.js";
import { gardenPlantSnapshot } from "../home/garden-catalog.mjs";
import { boardNotes } from "../home/garden-companion.mjs";
import {
  astralSkinKeys,
  checkAstralBlueprintSize,
} from "../../public/home-space/astral-blueprint.mjs";
import { CultivatedGardenState } from "./ecology-garden-state.mjs";
import {
  astralGeometry,
  validateSavedBlueprint,
} from "../home/astral-layout.mjs";
import { worldGardenFacilities } from "./property-garden-view.mjs";
import { readCultivatedPlots } from "./ecology-plot-store.mjs";
import { roomDoorModes } from "./embodiment.mjs";
import { worldRequestIdPattern } from "./request-id.mjs";
import {
  archipelagoExpansion,
  publicBlueprintKey,
  routeAnchorIds,
  townExpansion,
  postExpansion,
} from "./astral-topology-store.mjs";
import {
  astralAdminOwner,
  astralAtmosphere,
  astralGardenNpcs,
  astralNpcViews,
  astralNpcTransits,
  astralNpcWitnesses,
  astralPlaceNpcDialogues,
  astralPlaceNpcMoments,
  astralShopSigns,
  astralTeaNews,
  bindAstralMarket,
  marketPlace,
  townHomeLights,
  townScheduleAnchors,
  validateAstralMarketDesign,
} from "./astral-npcs.mjs";
import { recordNpcNews } from "./astral-npc-life.mjs";
import { workshopNpcAnchorUses } from "./astral-workshop-npcs.mjs";
import {
  astralGathering,
  astralWishes,
  fulfillAstralWish,
} from "./astral-seasonal.mjs";
import {
  astralGrowthView,
  settleAstralGrowth,
  wakeAstralNpcs,
} from "./astral-town.mjs";
import { gardenPauseReason } from "../home/garden-console.mjs";
import {
  astralAvatarPosition,
  validateAstralFooting,
} from "./astral-navigation.mjs";
import {
  applyAstralDiy,
  adminDiyFlag,
  astralDiyAppearance,
  astralDiyCommand,
  retainAstralDiy,
} from "./astral-diy.mjs";
import {
  AstralRouteAnchorError,
  AstralTileLayoutError,
} from "../../public/home-space/astral-tiles.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{id:string,name:string,art:string|null,at?:number[]}} Resident */
/** @typedef {ReturnType<import("../home/service.mjs").HomeService["overview"]>["residents"][number]} HomeResident */

/** @param {any} runtime @param {any} role */
function ownerArt(runtime, role) {
  const backend = runtime.config.backends.find(
    (/** @type {any} */ entry) => entry.id === role.backendId,
  );
  return (backend && residentArt(role, backend)?.id) ?? null;
}

/** Only current identities with a world body have a physical location. An archived
 * avatar or someone whose membership ended must not appear as a resident.
 * @param {any} runtime @param {Db} db @param {string} [placeId] */
export function occupants(runtime, db, placeId) {
  const byRole = new Map(
    runtime.config.agents.map((/** @type {any} */ agent) => [agent.id, agent]),
  );
  /** @type {Map<string,{resident:Resident,roomId:string,placeId:string}>} */
  const roles = new Map();
  for (const row of db
    .prepare(
      `
    SELECT a.agent_id,a.room_id,e.place_id,e.id AS avatar_id FROM avatars a
    JOIN entities e ON e.id=a.entity_id
    JOIN habitat_residents h ON h.agent_id=a.agent_id AND h.generation=a.generation AND h.active=1
    WHERE a.resident_active=1 AND (? IS NULL OR e.place_id=?)
    ORDER BY a.agent_id`,
    )
    .all(placeId ?? null, placeId ?? null)) {
    const id = String(row.agent_id);
    const role = byRole.get(id);
    if (!role || !runtime.config.gaia.avatarRoles.includes(id)) continue;
    roles.set(id, {
      resident: {
        id,
        name: role.name,
        art: ownerArt(runtime, role),
        ...astralAvatarPosition(
          db,
          String(row.avatar_id),
          String(row.place_id),
        ),
      },
      roomId: String(row.room_id),
      placeId: String(row.place_id),
    });
  }
  return roles;
}

/** @param {any} runtime @param {Db} db @param {string} id */
function placedItems(runtime, db, id, /** @type {any[]} */ existing = []) {
  const shelf = displayShelf(
    { db, exhibit: { runtime, bookAccess: false } },
    id,
  );
  const items = db
    .prepare(
      `
    SELECT e.id,e.version,s.item_type,json_extract(e.state,'$.work') AS work FROM entities e JOIN society_items s ON s.id=e.id
    WHERE e.place_id=? AND s.placement='public' AND NOT EXISTS(SELECT 1 FROM property_garden_items WHERE entity_id=e.id AND consumed=1) ORDER BY e.id`,
    )
    .all(id)
    .map((row) => {
      const work = row.work && JSON.parse(String(row.work));
      return {
        id: String(row.id),
        kind: String(row.item_type),
        label: work?.name ?? facilityDefinition(String(row.item_type)).label,
        ...(shelf &&
          row.id === shelf.id && { at: shelf.at, label: shelf.name }),
        ...(work && { work, version: Number(row.version) }),
      };
    });
  // A resident piece has no facility route or skin, even inside the garden.
  const facilities = [...existing],
    placedItems = [];
  for (const item of items) {
    if (item.kind === "craft" && item.work?.template) placedItems.push(item);
    else facilities.push(item);
  }
  return { facilities, placedItems, ...(shelf && { shelf }) };
}

/** @param {Db} db */
function bedsAndServices(db, includeNoteIndicators = false) {
  const beds = readCultivatedPlots(db);
  const notes =
    includeNoteIndicators && beds.length ? boardNotes(db).plots : null;
  const plots = beds.map(({ id, plant, sheltered }) => ({
    id,
    sheltered,
    plant: plant ? gardenPlantSnapshot(plant) : null,
    ...(notes && Object.hasOwn(notes, id) && { hasNote: true }),
  }));
  const facilities = plots.length
    ? [
        ...["warehouse", "craft"].map((id) => ({
          id,
          kind: id,
          label: facilityDefinition(id).label,
        })),
        ...worldGardenFacilities(db)
          .filter((row) => row.built)
          .map((row) => ({ id: row.id, kind: row.id, label: row.name })),
      ]
    : [];
  const { gardenId, gardenName } = defaultGarden;
  return {
    gardenId,
    gardenName,
    initialized: plots.length > 0,
    plots,
    facilities,
  };
}

/** @param {any} runtime @param {string} kind @param {number} [page] */
function layoutTemplates(runtime, kind, page) {
  const layout = findArea(kind)?.route.layout;
  if (!layout) return [];
  /** @type {string[] | null} */
  const ids = layout.residentsPerPage ? runtime.home.ids() : null;
  const pageCount =
    ids && layout.residentsPerPage
      ? Math.max(1, Math.ceil(ids.length / layout.residentsPerPage))
      : 1;
  if (
    page !== undefined &&
    (!Number.isSafeInteger(page) || page < 1 || page > pageCount)
  )
    throw Error("HOME_SCENE_INVALID");
  const pages =
    page === undefined
      ? Array.from({ length: pageCount }, (_, i) => i + 1)
      : [page];
  return pages.map((n) => createTemplate(kind, ids?.length, n, ids));
}

/** @param {any} runtime @param {string} kind @param {string} [owner] @param {number} [page] */
function furnishings(runtime, kind, owner, page) {
  const templates = layoutTemplates(runtime, kind, page);
  if (templates.length === 0) return {};
  const { layout, layoutRevision } = runtime.home.read(kind, owner);
  const seen = new Set();
  const sceneObjects = templates.flatMap((template) => {
    return resolveScene(layout, template, catalog).flatMap((o) => {
      if (seen.has(o.id)) return [];
      seen.add(o.id);
      return [
        {
          id: o.id,
          instanceId: o.id,
          asset: o.asset,
          name: catalog[/** @type {keyof typeof catalog} */ (o.asset)].name,
          x: o.x,
          y: o.y,
          w: o.w,
          z: o.z,
          base: o.base,
          flip: o.flip,
          hidden: o.hidden,
        },
      ];
    });
  });
  const { astralBlueprint, ...furnitureLayout } = layout;
  return {
    layout: furnitureLayout,
    sceneObjects,
    layoutRevision,
    ...(astralBlueprint && { blueprint: astralBlueprint }),
  };
}

/** @param {Db} db @param {string} id @param {number[]|"admin"} [near] */
function publicDesign(db, id, near) {
  const result = new HomeStore(db).read(publicBlueprintKey(id), null);
  if (!result.layout)
    return { blueprintRevision: Number(result.layoutRevision) };
  const { diy: _internal, ...blueprint } = result.layout;
  const street = townExpansion(db)?.street === id;
  const post = postExpansion(db)?.place === id;
  const clock = logicalClock(db);
  const wishes = astralWishes(db, clock, id);
  const gathering = astralGathering(db, id, clock);
  const show = blueprint.grid && flowerShow(db, id);
  const innPlaque = street ? astralInnPlaque(db) : undefined;
  const surfaces =
    blueprint.grid &&
    astralDiyAppearance(
      result.layout,
      astralShopSigns(db, id, blueprint),
      clock,
      near,
      near === "admin" ? adminDiyFlag : undefined,
      near ? astralTeaNews(db, id, logicalClock(db)) : undefined,
    );
  return {
    blueprintRevision: Number(result.layoutRevision),
    blueprint,
    ...(blueprint.grid && { growth: astralGrowthView(db, id, blueprint) }),
    ...(street && { litWindows: townHomeLights(db, id), innPlaque }),
    ...(post && { postOffice: true }),
    ...(wishes.length && { wishes }),
    ...(gathering && { gathering }),
    ...(show && { flowerShow: show }),
    ...(surfaces?.length && { surfaces }),
  };
}

/** @param {Db} db */
const logicalClock = (db) =>
  Number(db.prepare("SELECT logical_ms FROM world").get()?.logical_ms);

/** @param {ReturnType<typeof occupants>} roles @param {string} place */
function atPlace(roles, place) {
  return [...roles.values()]
    .filter((v) => v.placeId === place)
    .map((v) => v.resident);
}

/** Build only this authorized photo's place. The operator's world index is never used
 * as the source for a resident tool result.
 * @param {any} runtime @param {string} type @param {string|undefined} ownerAgentId @param {{page?:number}} [options] */
export function astralHomePlace(runtime, type, ownerAgentId, { page } = {}) {
  runtime.home.rosterRevision();
  return runtime.gaia.readLayoutSnapshot(() => {
    const db = runtime.gaia.layoutDatabase();
    const roles = occupants(runtime, db);
    const owner = type === "room" ? runtime.agent(ownerAgentId) : undefined;
    const id = owner ? roles.get(owner.id)?.roomId : type;
    const worldId =
      type === "study"
        ? db
            .prepare(
              "SELECT w.id FROM world w JOIN places p ON p.id='study' AND p.access='public'",
            )
            .get()?.id
        : undefined;
    if (type === "study" && typeof worldId !== "string")
      throw Error("HOME_SOURCE_DENIED");
    return {
      id: id ?? "room",
      kind: type,
      name: owner ? owner.name + "的房间" : areaKind(type).label,
      ...(typeof worldId === "string" && { sourceWorldId: worldId }),
      ...(owner
        ? {
            ownerAgentId: owner.id,
            ownerArt: roles.get(owner.id)?.resident.art,
          }
        : publicDesign(db, type)),
      ...furnishings(runtime, type, owner?.id, page),
      residents: id ? atPlace(roles, id) : [],
      ...(owner ? { facilities: [] } : placedItems(runtime, db, type)),
    };
  });
}

/** @param {any} runtime */
export function astralGardenPlace(runtime) {
  return runtime.gaia.readLayoutSnapshot(() => {
    const db = runtime.gaia.layoutDatabase(),
      garden = bedsAndServices(db);
    return {
      id: "garden",
      kind: "garden",
      name: areaKind("garden").label,
      ...publicDesign(db, "garden"),
      ...garden,
      ...placedItems(runtime, db, "garden", garden.facilities),
      residents: atPlace(occupants(runtime, db), "garden"),
      npcs: astralGardenNpcs(db),
      ...worldAtmosphere(db),
    };
  });
}

/** @param {string} id @param {unknown} label */
function publicArea(id, label) {
  const area = findArea(id);
  if (area && !area.route.ownedRoom) return { kind: id, name: area.label };
  if (typeof label === "string") return { kind: "island", name: label };
  return { kind: id, name: areaKind(id).label };
}

/** @param {Db} db @param {string} id */
function expansionIsland(db, id) {
  if (mapBuiltInPlaces.includes(id)) return undefined;
  return db
    .prepare(
      `
    SELECT COALESCE(i.label, s.label) AS label FROM places p
    LEFT JOIN creation_spaces s ON s.place_id=p.id
    LEFT JOIN habitat_world_islands i ON i.place_id=p.id
    WHERE p.id=? AND p.access='public'`,
    )
    .get(id);
}

/** @param {any} runtime @param {string} agentId */
export function astralCurrentPublicIsland(runtime, agentId) {
  const world = runtime.gaia.boundWorld(agentId);
  if (!world) throw Error("HOME_SOURCE_DENIED");
  return world.readSnapshot(() => {
    /** @type {Db} */
    const db = world.db;
    const location = db
      .prepare(
        `
      SELECT e.id AS avatar_id,e.place_id,e.version,a.resident_active FROM avatars a
      JOIN entities e ON e.id=a.entity_id
      JOIN habitat_residents h ON h.agent_id=a.agent_id AND h.generation=a.generation AND h.active=1
      WHERE a.agent_id=? AND a.generation=?`,
      )
      .get(agentId, runtime.home.generation(agentId));
    if (!location?.resident_active) throw Error("HOME_SOURCE_DENIED");
    const id = String(location.place_id);
    const island = expansionIsland(db, id);
    if (!island) throw Error("HOME_SOURCE_DENIED");
    const worldId = String(db.prepare("SELECT id FROM world").get()?.id);
    const area = publicArea(id, island.label);
    const at = logicalClock(db);
    const design = publicDesign(
      db,
      id,
      astralAvatarPosition(db, String(location.avatar_id), id)?.at,
    );
    const residents = atPlace(occupants(runtime, db, id), id);
    const npcs = astralNpcViews(db, id);
    const gathering = design.gathering;
    const near = (/** @type {number[]|undefined} */ cell) =>
      gathering &&
      cell &&
      Math.abs(cell[0] - gathering.at[0]) +
        Math.abs(cell[1] - gathering.at[1]) <=
        2;
    const moving = new Set(
      gathering &&
        db
          .prepare(
            `SELECT a.agent_id FROM astral_avatar_journeys j
      JOIN avatars a ON a.entity_id=j.avatar WHERE a.entity_id IN
        (SELECT id FROM entities WHERE place_id=?)`,
          )
          .all(id)
          .map(({ agent_id }) => agent_id),
    );
    const attendees = residents.filter(
      (resident) => near(resident.at) && !moving.has(resident.id),
    );
    const members = [
      ...attendees.map(({ id }) => "resident:" + id),
      ...npcs
        .filter(
          (npc) =>
            npc.kind !== "animal" &&
            !npc.journey &&
            !["closed", "stranded", "away"].includes(npc.state) &&
            near(npc.at),
        )
        .map(({ id }) => "npc:" + id),
    ];
    return {
      place: {
        id,
        ...area,
        ...design,
        ...furnishings(runtime, area.kind),
        residents,
        ...placedItems(runtime, db, id),
        npcs,
        ...shopDisplay(db, id),
        ...worldAtmosphere(db),
      },
      islandSource: { worldId, placeId: id },
      locationVersion: Number(location.version),
      ...(gathering &&
        members.length >= 2 &&
        attendees.some(({ id }) => id === agentId) && {
          group: { at, cycle: gathering.cycle, members },
        }),
    };
  });
}

/** Historical photos can be shared after leaving if their source is still public.
 * @param {any} runtime @param {{worldId:string,placeId:string}} source */
export function isPublicAstralIslandSource(runtime, source) {
  return runtime.gaia.readLayoutSnapshot(() => {
    /** @type {Db} */
    const db = runtime.gaia.layoutDatabase();
    return (
      db.prepare("SELECT id FROM world").get()?.id === source.worldId &&
      Boolean(
        source.placeId === "study"
          ? db
              .prepare(
                "SELECT 1 FROM places WHERE id='study' AND access='public'",
              )
              .get()
          : expansionIsland(db, source.placeId),
      )
    );
  });
}

const mapBuiltInPlaces = ["living", "garden", "study", PORCH, ADMIN_ROOM];

/** @param {Db} db */
function worldAtmosphere(db) {
  const logical = Number(
    db.prepare("SELECT logical_ms FROM world").get()?.logical_ms ?? 0,
  );
  return astralAtmosphere(db, logical);
}

/** @param {Db} db */
function mapSlots(db) {
  const builtIn = mapBuiltInPlaces;
  const slots = new Map(builtIn.map((id, index) => [id, index]));
  // Keep a place's position when its owner leaves and reserve slots for both
  // construction paths. Their creation records remain in the world database.
  const rooms = db.prepare("SELECT room_id FROM avatars ORDER BY rowid").all();
  const islands = db
    .prepare(
      `SELECT place_id,event_seq FROM habitat_world_islands
    UNION ALL SELECT place_id,event_seq FROM creation_spaces ORDER BY event_seq`,
    )
    .all();
  rooms.forEach(({ room_id }, index) =>
    slots.set(String(room_id), builtIn.length + index * 2),
  );
  islands.forEach(({ place_id }, index) =>
    slots.set(String(place_id), builtIn.length + index * 2 + 1),
  );
  return slots;
}

/** @param {Db} db @param {ReturnType<typeof occupants>} roles */
function visiblePlaces(db, roles) {
  const rooms = new Map([...roles.values()].map((v) => [v.roomId, v.resident]));
  return db
    .prepare(
      `SELECT p.id,p.access,COALESCE(i.label,s.label) AS label FROM places p
    LEFT JOIN creation_spaces s ON s.place_id=p.id
    LEFT JOIN habitat_world_islands i ON i.place_id=p.id ORDER BY p.id`,
    )
    .all()
    .flatMap((row) => {
      const id = String(row.id),
        owner = rooms.get(id);
      const adminRoom = id === ADMIN_ROOM && row.access === "administrator";
      if (row.access !== "public" && !owner && !adminRoom) return [];
      const area = owner
        ? { kind: "room", name: owner.name + "的房间" }
        : publicArea(id, row.label);
      return [{ id, ...area, owner, adminRoom }];
    });
}

/** @param {any} runtime @param {string} agentId */
export function chatResident(runtime, agentId) {
  const agent = runtime.config.agents.find(
    (/** @type {any} */ entry) => entry.id === agentId,
  );
  const controller = runtime.worldResidents;
  const status = agent && controller ? controller.status(agent) : "paused";
  return {
    agentId,
    name: agent?.name ?? agentId,
    status:
      status === "available" && controller?.resting(agentId)
        ? "resting"
        : status,
  };
}

/** @param {any} runtime @param {string} placeId */
export function astralAdminNpcDialogues(runtime, placeId) {
  return runtime.gaia.readLayoutSnapshot(() => {
    /** @type {Db} */
    const db = runtime.gaia.layoutDatabase();
    const roles = occupants(runtime, db);
    const place = visiblePlaces(db, roles).find(
      ({ id, owner, adminRoom }) => id === placeId && !owner && !adminRoom,
    );
    if (!place) return null;
    const roleNames = new Map(
      [...roles.values()].map(({ resident }) => [resident.id, resident.name]),
    );
    return {
      worldId: String(db.prepare("SELECT id FROM world").get()?.id),
      placeId,
      dialogues: astralPlaceNpcDialogues(db, placeId, { roles: roleNames }),
    };
  });
}

/** @param {any} runtime */
export function astralChatDirectory(runtime) {
  return runtime.gaia.readLayoutSnapshot(() => {
    /** @type {Db} */
    const db = runtime.gaia.layoutDatabase();
    const roles = occupants(runtime, db);
    return {
      worldId: String(db.prepare("SELECT id FROM world").get()?.id),
      places: visiblePlaces(db, roles).map(({ id, kind, name }) => ({
        id,
        kind,
        name,
        residents: atPlace(roles, id).map(({ id }) =>
          chatResident(runtime, id),
        ),
        chatSummary: placeChatSummary(db, id),
      })),
    };
  });
}

/**
 * @param {any} runtime
 * @param {() => ReturnType<import("../home/service.mjs").HomeService["overview"]>} [readOverview]
 */
export function astralWorld(
  runtime,
  readOverview = () => runtime.home.overview(),
) {
  // Cold identity initialization writes and must precede the read snapshot.
  runtime.home.rosterRevision();
  const door = runtime.desktopVisits?.worldDoor;
  const world = door?.enabled ? door.world() : undefined;
  return runtime.gaia.readLayoutSnapshot(() => {
    /** @type {Db} */
    const db = runtime.gaia.layoutDatabase();
    const threshold = world && door.snapshot();
    const doorSign = threshold && {
      mode: threshold.mode,
      online: threshold.online,
      pending: threshold.requests.filter(
        (/** @type {{status:string}} */ request) =>
          request.status === "pending",
      ).length,
    };
    // Only the authenticated world index requests the administrator's room labels.
    // Photo and resident projections continue to resolve their own audience separately.
    /** @type {HomeResident[]} */
    const homeResidents = readOverview().residents;
    const roomNameplates = Object.fromEntries(
      homeResidents.map(({ id, name, tagline }) => [
        id,
        { name, ...(tagline && { tagline }) },
      ]),
    );
    const roles = occupants(runtime, db);
    const slots = mapSlots(db);
    const clock = runtime.gaia.gardenPropertyWorld()?.clockState();
    const atmosphere = {
      ...worldAtmosphere(db),
      logicalMs: logicalClock(db),
      clockMoving: Boolean(
        clock &&
        !clock.paused &&
        clock.logicalMs === clock.targetMs &&
        !gardenPauseReason(runtime),
      ),
    };
    const livingExists = db
      .prepare("SELECT 1 FROM places WHERE id='living' AND access='public'")
      .get();
    const publicShows = publicExhibitions(db, runtime);
    const shows = publicShows.filter((s) => s.phase !== "ended");
    const places = visiblePlaces(db, roles).map(
      ({ id, kind, name, owner, adminRoom }) => {
        const garden =
          kind === "garden" ? bedsAndServices(db, true) : undefined;
        const ownerStatus =
          owner && runtime.home.residentState(runtime.agent(owner.id));
        const ownerTagline = owner && roomNameplates[owner.id].tagline;
        const privateDoorMode =
          owner &&
          db
            .prepare("SELECT room_door_mode FROM avatars WHERE room_id=?")
            .get(id)?.room_door_mode;
        const mapSlot = slots.get(id);
        return {
          id,
          kind,
          name,
          games: hallGames(db, id),
          websites: websites(db, id),
          exhibitionSeries: publicShows.some(
            (s) => s.placeId === id && s.phase === "ended" && s.series,
          ),
          exhibitions: shows.filter((s) => s.placeId === id),
          chatSummary: placeChatSummary(db, id),
          ...(owner
            ? {
                ownerAgentId: owner.id,
                ownerName: owner.name,
                ownerArt: owner.art,
                privateDoorMode,
                ...(ownerTagline && { roomTagline: ownerTagline }),
                ...(ownerStatus !== "online" && { ownerStatus }),
              }
            : adminRoom
              ? {}
              : { canDesign: true, ...publicDesign(db, id, "admin") }),
          ...(mapSlot !== undefined && { mapSlot }),
          ...(doorSign && (id === PORCH || adminRoom) && { door: doorSign }),
          ...(adminRoom &&
            threshold && { connectionId: threshold.connectionId }),
          ...(kind === "hall" && {
            roomNameplates,
            ...(livingExists && { parentPlaceId: "living" }),
          }),
          ...furnishings(runtime, kind, owner?.id),
          ...garden,
          ...(garden && { cropIds: gardenCropIds(db) }),
          ...placedItems(runtime, db, id, garden?.facilities),
          ...(!owner &&
            !adminRoom && {
              ...atmosphere,
              npcs: garden
                ? astralGardenNpcs(db, astralAdminOwner)
                : astralNpcViews(db, id, astralAdminOwner),
              npcDialogues: astralPlaceNpcMoments(db, id),
              ...shopDisplay(db, id),
            }),
          residents: atPlace(roles, id).filter(
            ({ id: agentId }) => !adminRoom || (world && door.isHere(agentId)),
          ),
        };
      },
    );
    const projectedOwners = new Set(
      places.map(({ ownerAgentId }) => ownerAgentId),
    );
    const homeRooms = homeResidents
      .filter(({ id }) => !projectedOwners.has(id))
      .map(({ id, name, state, tagline }) => ({
        id: "home-room:" + id,
        kind: "room",
        name: name + "的房间",
        ownerAgentId: id,
        ownerName: name,
        ownerArt: ownerArt(runtime, runtime.agent(id)),
        ownerStatus: state,
        ...(tagline && { roomTagline: tagline }),
        ...furnishings(runtime, "room", id),
        residents: [],
        facilities: [],
      }));
    const visible = new Set(places.map((p) => p.id));
    const edges = db
      .prepare(
        `
        SELECT c.from_id,c.to_id,r.route FROM connections c
        LEFT JOIN habitat_connection_routes r USING(from_id,to_id)
        ORDER BY c.from_id,c.to_id
      `,
      )
      .all()
      .filter(
        (row) =>
          visible.has(String(row.from_id)) && visible.has(String(row.to_id)),
      )
      .map((row) => ({
        from: String(row.from_id),
        to: String(row.to_id),
        ...(typeof row.route === "string" && { route: JSON.parse(row.route) }),
      }));
    return {
      worldId: String(db.prepare("SELECT id FROM world").get()?.id),
      atmosphere,
      marketId: marketPlace(db),
      townExpansion: townExpansion(db),
      postOffice: postExpansion(db)?.place,
      archipelagoExpansion: archipelagoExpansion(db),
      outsideFerry: astralOutsideFerry(db),
      marketPaused: Boolean(gardenPauseReason(runtime)),
      entryPlaceId: visible.has("living") ? "living" : null,
      places,
      homeRooms,
      edges,
      transits: astralNpcTransits(db),
    };
  });
}

const privateDoorChange = z.strictObject({
  placeId: z.string().startsWith("room:").max(128),
  requestId: z.string().regex(worldRequestIdPattern),
  mode: z.enum(roomDoorModes),
});

/** @param {Db} db @param {string} place */
function shopDisplay(db, place) {
  const shops = astralShopSigns(db, place);
  return shops.length
    ? { shops, shopSign: shops[0].text, marketActive: true }
    : {};
}

/** @param {import("../core/runtime.mjs").Runtime & {updateMaintenance?:boolean}} runtime @param {unknown} input */
export function savePrivateRoomDoor(runtime, input) {
  if (
    runtime.closed ||
    runtime.updateMaintenance ||
    runtime.maintenance.snapshot().active
  )
    throw Error("UPDATE_IN_PROGRESS");
  const { placeId, requestId, mode } = privateDoorChange.parse(input);
  const world = runtime.gaia.publicWorld();
  const room = world.privateRoom(placeId);
  if (
    !room?.active ||
    !runtime.config.gaia.avatarRoles.includes(room.ownerAgentId)
  )
    throw Error("GAIA_TARGET_UNAVAILABLE");
  runtime.gaia.worldFor(room.ownerAgentId);
  if (
    world.privateRoom(placeId)?.ownerGeneration !==
    runtime.home.generation(room.ownerAgentId)
  )
    throw Error("GAIA_TARGET_UNAVAILABLE");
  return runtime.gaia.actFor(room.ownerAgentId, {
    action: "room.door",
    requestId,
    mode,
  });
}

/** @param {Db} db */
function gardenCropIds(db) {
  // A cold world can already expose the garden before its cultivation schema exists.
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ecology_garden_settings'",
      )
      .get()
  )
    return [];
  return Object.keys(new CultivatedGardenState(db).settings()?.crops ?? {});
}

const change = z.strictObject({
  placeId: z.string().min(1).max(128),
  expectedRevision: z.number().int().nonnegative(),
  requestId: z.uuid(),
  blueprint: z.unknown(),
});
/** @param {any} runtime */
function authorizeLayoutChange(runtime) {
  if (
    runtime.closed ||
    runtime.updateMaintenance ||
    runtime.maintenance.snapshot().active
  )
    throw Error("UPDATE_IN_PROGRESS");
}

/** @param {any} runtime @param {Db} db @param {string} id @param {unknown} value */
export function validatePublicLayout(runtime, db, id, value) {
  const routes = routeAnchorIds(db, id);
  const schedule = townScheduleAnchors(db, id);
  const workshop = workshopNpcAnchorUses(db, id);
  const requiredAnchors = [
    ...new Set([
      ...routes,
      ...schedule,
      ...workshop.map(({ anchorId }) => anchorId),
    ]),
  ];
  const kind = findArea(id) ? id : "island";
  let blueprint;
  try {
    blueprint =
      value === null && !requiredAnchors.length
        ? null
        : validateSavedBlueprint(value, {
            allowGrid: kind === "island",
            requiredAnchors,
            skinKeys:
              value &&
              typeof value === "object" &&
              "grid" in value &&
              value.grid !== undefined
                ? undefined
                : astralSkinKeys(kind, {
                    furnitureIds: layoutTemplates(runtime, kind).flatMap(
                      ({ objects }) => objects.map(({ id }) => id),
                    ),
                    cropIds: kind === "garden" ? gardenCropIds(db) : [],
                    facilityKinds: placedItems(runtime, db, id).facilities.map(
                      ({ kind }) => kind,
                    ),
                  }),
          });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const cause = error.cause;
    if (
      cause instanceof AstralRouteAnchorError ||
      cause instanceof AstralTileLayoutError
    ) {
      const anchor =
        cause instanceof AstralRouteAnchorError ? cause.anchorId : undefined;
      const blocked = new Set(
        cause.layout?.blocked.map((/** @type {{id:string}} */ { id }) => id),
      );
      if (anchor) blocked.add(anchor);
      const dependencies = workshop.filter(({ anchorId }) =>
        blocked.has(anchorId),
      );
      if (cause.layout) {
        // Tile layout errors have already passed structural validation. An
        // unreachable landmark can share a cell with a committed landing.
        try {
          validateAstralFooting(
            db,
            id,
            /** @type {import("./astral-npcs.mjs").PixelBlueprint} */ (value),
          );
        } catch (footing) {
          if (!(footing instanceof Error && "npcDependencies" in footing))
            throw footing;
          Object.assign(error, {
            npcDependencies: [
              ...dependencies,
              .../** @type {typeof dependencies} */ (footing.npcDependencies),
            ],
          });
        }
      }
      if (dependencies.length && !("npcDependencies" in error))
        Object.assign(error, { npcDependencies: dependencies });
      if (
        anchor &&
        (workshop.some(({ anchorId }) => anchorId === anchor) ||
          (schedule.includes(anchor) && !routes.includes(anchor)))
      )
        Object.assign(error, { scheduleAnchor: true });
    }
    throw error;
  }
  const pixel = blueprint?.grid ? blueprint : null;
  const entries = validateAstralMarketDesign(db, id, pixel);
  const relocatedAnchors = validateAstralFooting(db, id, pixel);
  return { blueprint, entries, relocatedAnchors };
}

/** @param {unknown} layout */
function assertStoredLayoutSize(layout) {
  try {
    checkAstralBlueprintSize(JSON.stringify(layout));
  } catch (cause) {
    throw Error("HOME_SCENE_INVALID", { cause });
  }
}

/** @param {Db} db @param {string} placeId */
function requirePublicPlace(db, placeId) {
  if (
    !db
      .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
      .get(placeId)
  )
    throw Error("HOME_WRITE_DENIED");
}

/** @param {Db} db @param {string} id @param {number} revision
 * @param {Pick<ReturnType<typeof validatePublicLayout>,"entries"|"relocatedAnchors">} layout */
function recordAstralLayout(db, id, revision, { entries, relocatedAnchors }) {
  bindAstralMarket(db, id, entries);
  for (const { id: npc, footing } of relocatedAnchors)
    db.prepare("UPDATE astral_npcs SET footing=? WHERE id=?").run(footing, npc);
  settleAstralGrowth(db, id, logicalClock(db));
  wakeAstralNpcs(db, logicalClock(db), true);
  return Number(
    db
      .prepare(
        `INSERT INTO events(at_ms,type,payload,place_id)
    SELECT logical_ms,'habitat.astral-design-changed',?,? FROM world`,
      )
      .run(JSON.stringify({ layoutRevision: revision }), id).lastInsertRowid,
  );
}

/** @param {any} runtime @param {unknown} input @param {{preview?:boolean}} [options] */
export function savePublicBlueprint(runtime, input, { preview = false } = {}) {
  authorizeLayoutChange(runtime);
  const { placeId, expectedRevision, requestId, blueprint } =
    change.parse(input);
  if (blueprint === undefined) throw Error("HOME_SCENE_INVALID");
  /** @type {Db} */
  const db = runtime.gaia.layoutDatabase();
  const store = new HomeStore(db);
  const key = publicBlueprintKey(placeId);
  /** @type {ReturnType<typeof validatePublicLayout>} */
  let validated;
  /** @param {unknown} value */
  const validate = (value) => {
    validated = validatePublicLayout(runtime, db, placeId, value);
    const { diy } = store.read(key, null).layout ?? {};
    if (!diy || !validated.blueprint?.grid) return validated.blueprint;
    const retained = retainAstralDiy(
      { ...validated.blueprint, diy },
      astralShopSigns(db, placeId, validated.blueprint),
    );
    assertStoredLayoutSize(retained);
    return retained;
  };
  if (preview) {
    requirePublicPlace(db, placeId);
    if (store.read(key, null).layoutRevision !== expectedRevision)
      throw Error("HOME_REVISION_CONFLICT");
    validate(blueprint);
    return { blueprintRevision: expectedRevision };
  }
  const result = store.commit(
    key,
    { expectedRevision, requestId, layout: blueprint },
    null,
    validate,
    runtime.now(),
    {
      beforeWrite: () => requirePublicPlace(db, placeId),
      afterWrite(_key, _input, receipt) {
        recordAstralLayout(db, placeId, receipt.layoutRevision, validated);
      },
    },
  );
  return { blueprintRevision: result.layoutRevision };
}

/** @param {import("../core/runtime.mjs").Runtime} runtime @param {unknown} input */
export function adminAstralDiy(runtime, input) {
  const { placeId, command } = z
    .strictObject({
      placeId: z.string().min(1).max(128),
      command: astralDiyCommand,
    })
    .parse(input);
  if (command.operation === "write" && containsCredential(command.text))
    throw Error("SENSITIVE_OUTPUT_BLOCKED");
  return runAstralDiy(runtime, command, placeId);
}

/** @param {any} runtime @param {import("./astral-diy.mjs").DiyCommand} command
 * @param {string|undefined} adminPlace @param {{agentId:string,worldTurn?:any}} [ctx] */
export function runAstralDiy(runtime, command, adminPlace, ctx) {
  authorizeLayoutChange(runtime);
  const world = ctx
    ? runtime.gaia.boundWorld(ctx.agentId)
    : runtime.gaia.publicWorld();
  if (!world) throw Error("GAIA_AVATAR_UNBOUND");
  /** @type {Db} */
  const db = world.db;
  const agent = ctx && runtime.agent(ctx.agentId);
  const generation = ctx && runtime.home.generation(ctx.agentId);
  const author = ctx
    ? {
        id: ctx.agentId + ":" + generation,
        name: agent.name,
        flag: "flag:" + ctx.agentId,
      }
    : {
        id: "administrator",
        name: "管理员",
        flag: adminDiyFlag,
        admin: /** @type {const} */ (true),
      };
  const id = ctx ? world.observe(ctx.agentId).place.id : adminPlace;
  const store = new HomeStore(db);
  const key = publicBlueprintKey(id);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([author.id, command.requestId]))
    .digest("hex");
  const { expectedRevision, dryRun, requestId } = command;
  const digestFor = (/** @type {boolean|undefined} */ previewFlag) =>
    createHash("sha256")
      .update(JSON.stringify({ ...command, dryRun: previewFlag }))
      .digest("hex");
  const digest = digestFor(dryRun);
  const beforeWrite = () => {
    requirePublicPlace(db, id);
    if (!expansionIsland(db, id)) throw Error("HOME_WRITE_DENIED");
    if (!ctx) return;
    if (ctx.worldTurn) runtime.worldResidents.assertVisit(ctx);
    if (world.clockState().paused) throw Error("GAIA_LIFE_UNAVAILABLE");
    if (
      runtime.gaia.boundWorld(ctx.agentId) !== world ||
      runtime.home.generation(ctx.agentId) !== generation ||
      world.observe(ctx.agentId).place.id !== id
    )
      throw Error("HOME_WRITE_DENIED");
    if (store.hasRequestOutside(key, fingerprint, "astral-public:*"))
      throw Error("HOME_REQUEST_CONFLICT");

    const bound = db
      .prepare(
        "SELECT scene_key,digest FROM habitat_astral_diy_scope WHERE request_id=?",
      )
      .get(fingerprint);
    if (!bound) return;
    // Earlier submissions recorded either false or an omitted dryRun flag.
    const matches = dryRun
      ? [false, undefined].some((flag) => bound.digest === digestFor(flag))
      : bound.digest === digest;
    if (bound.scene_key !== key || !matches)
      throw Error("HOME_REQUEST_CONFLICT");
    return bound;
  };
  /** @type {Pick<ReturnType<typeof validatePublicLayout>,"entries"|"relocatedAnchors">} */
  let validated = { entries: [], relocatedAnchors: [] };
  const apply = () => {
    const { layout } = store.read(key, null);
    if (!layout?.grid) throw Error("HOME_WRITE_DENIED");
    const validate = (
      /** @type {import("./astral-diy.mjs").DiyBlueprint} */ candidate,
    ) => {
      assertStoredLayoutSize(candidate);
      validated = validatePublicLayout(
        runtime,
        db,
        id,
        astralGeometry(candidate),
      );
    };
    return applyAstralDiy(
      layout,
      command,
      author,
      astralShopSigns(db, id, layout),
      logicalClock(db),
      "diy-" + fingerprint.slice(0, 16),
      validate,
    );
  };
  try {
    if (dryRun)
      return world.readSnapshot(() => {
        beforeWrite();
        if (store.read(key, null).layoutRevision !== expectedRevision)
          throw Error("HOME_REVISION_CONFLICT");
        const { board, ...preview } = apply();
        return {
          status: "preview",
          requestId,
          blueprintRevision: expectedRevision,
          ...preview,
          ...(!ctx && {
            blueprint: astralGeometry(board),
            surfaces: astralDiyAppearance(
              board,
              astralShopSigns(db, id, board),
              logicalClock(db),
              "admin",
              author.flag,
            ),
          }),
        };
      });
    if (ctx)
      withImmediateTransaction(db, () => {
        if (!beforeWrite())
          db.prepare("INSERT INTO habitat_astral_diy_scope VALUES(?,?,?)").run(
            fingerprint,
            key,
            digest,
          );
      });
    const commit = () =>
      store.commit(
        key,
        { expectedRevision, requestId: fingerprint, layout: command },
        null,
        () => apply().board,
        runtime.now(),
        {
          beforeWrite,
          afterWrite(_key, _input, receipt) {
            const seq = recordAstralLayout(
              db,
              id,
              receipt.layoutRevision,
              validated,
            );
            const wood =
              command.operation === "place" && command.kind === "wood-sign";
            const painted =
              command.operation === "paint" &&
              command.slot.startsWith("shop.sign:") &&
              command.pixels;
            if (wood)
              fulfillAstralWish(db, {
                kind: "sign",
                agentId: ctx?.agentId,
                place: id,
                at: logicalClock(db),
                cause: "layout:" + seq,
                note: "街角添了块手作木牌。",
              });
            if (!wood && !painted) return;
            const board =
              /** @type {import("./astral-diy.mjs").DiyBlueprint} */ (
                receipt.layout
              );
            const at = wood
              ? board.objects.find(
                  ({ id }) => id === "diy-" + fingerprint.slice(0, 16),
                )?.at
              : board.anchors.find(
                  ({ id }) =>
                    command.operation === "paint" &&
                    "shop.sign:" + id === command.slot,
                )?.at;
            recordNpcNews(
              db,
              seq,
              id,
              wood ? "手写木牌" : "自绘店招",
              wood ? "岛上刚挂了一块新木牌。" : "街上刚添了一面自绘店招。",
              astralNpcWitnesses(db, id, at),
            );
          },
        },
      );
    const result = ctx
      ? withImmediateTransaction(db, () =>
          world.settleActionTime() ? commit() : null,
        )
      : commit();
    if (!result) throw Error("GAIA_BACKLOG_PENDING");
    const target =
      command.operation === "place"
        ? "diy-" + fingerprint.slice(0, 16)
        : command.operation === "paint"
          ? command.slot
          : command.target;
    const at = result.layout.objects.find(
      (/** @type {{id:string}} */ object) => object.id === target,
    )?.at;
    return {
      status: "succeeded",
      requestId,
      blueprintRevision: result.layoutRevision,
      target,
      ...(at && { at }),
    };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (
      error.message === "HOME_REVISION_CONFLICT" ||
      error.message === "GAIA_TARGET_UNAVAILABLE"
    )
      return {
        status: "rejected",
        requestId,
        reason: error.message,
        blueprintRevision: store.read(key, null).layoutRevision,
      };
    const cause = error.cause;
    if (
      cause instanceof AstralRouteAnchorError ||
      cause instanceof AstralTileLayoutError
    )
      return {
        status: "rejected",
        requestId,
        reason: error.message,
        blueprintRevision: expectedRevision,
        ...(cause instanceof AstralRouteAnchorError && {
          anchorId: cause.anchorId,
          anchorReason: cause.reason,
        }),
        ...(cause.layout && { layout: cause.layout }),
        ...("npcDependencies" in error && {
          npcDependencies: error.npcDependencies,
        }),
      };
    throw error;
  }
}

/** @param {any} runtime @param {unknown} input */
export function adminUsePiece(runtime, input) {
  return adminAction(runtime, humanItemCommand.parse(input));
}

/** @param {any} runtime @param {boolean} paused */
function adminReadOnly(runtime, paused) {
  return (
    paused || runtime.config.globalPaused || runtime.config.mode !== "live"
  );
}

/** @param {any} runtime @param {unknown} input */
export async function adminWebPlay(runtime, input) {
  const args = humanWebCommand.parse(input);
  const world = runtime.gaia.publicWorld(),
    { db } = world;
  if (
    "requestId" in args &&
    db
      .prepare("SELECT 1 FROM astral_admin_receipts WHERE request_id=?")
      .get(args.requestId)
  )
    return adminAction(runtime, args);
  if ("requestId" in args && adminReadOnly(runtime, world.clockState().paused))
    throw Error("PAUSED");
  const step = await prepareWebStep(db, "admin", args);
  if (world !== runtime.gaia.publicWorld())
    throw Error("GAIA_TARGET_UNAVAILABLE");
  if ("requestId" in args) return adminAction(runtime, args, step);
  if (!step || !activeVersion(db, args.target, args.expectedVersion))
    throw Error("GAIA_TARGET_UNAVAILABLE");
  if (step.page && adminReadOnly(runtime, world.clockState().paused))
    return { readOnly: true, page: { ...step.page, actions: [] } };
  return { page: step.page, error: step.error };
}

/** @param {any} runtime @param {z.infer<typeof humanItemCommand>|Extract<z.infer<typeof humanWebCommand>,{requestId:string}>} args @param {import("./web-play.mjs").Prepared} [step] */
function adminAction(runtime, args, step) {
  if (runtime.closed || runtime.configChanging || runtime.maintenance.active)
    throw Error("UPDATE_IN_PROGRESS");
  const world = runtime.gaia.publicWorld(),
    { db } = world;
  const digest = createHash("sha256")
    .update(JSON.stringify(args))
    .digest("hex");
  const receipt = withImmediateTransaction(db, () => {
    const previous = db
      .prepare(
        "SELECT digest,result FROM astral_admin_receipts WHERE request_id=?",
      )
      .get(args.requestId);
    if (previous) {
      if (previous.digest !== digest) throw Error("GAIA_REQUEST_CONFLICT");
      return visibleWebStep(db, JSON.parse(previous.result));
    }
    if (!world.settleActionTime()) return null;
    const ctx = { ...state(world), requestId: args.requestId };
    if (adminReadOnly(runtime, ctx.paused)) throw Error("PAUSED");
    let value;
    try {
      value = {
        status: "succeeded",
        ...("actionId" in args
          ? { action: "web.act", ...commitWebStep(db, "admin", args, step) }
          : usePublicPiece(ctx, args)),
      };
    } catch (error) {
      if (!isRejection(error)) throw error;
      value = { status: "rejected", reason: error.message };
    }
    const result = { requestId: args.requestId, ...value };
    db.prepare("INSERT INTO astral_admin_receipts VALUES(?,?,?)").run(
      args.requestId,
      digest,
      JSON.stringify(result),
    );
    return result;
  });
  if (!receipt) throw Error("GAIA_BACKLOG_PENDING");
  return receipt;
}
