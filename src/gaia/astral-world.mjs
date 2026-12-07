// @ts-check
import { ADMIN_ROOM, PORCH, placeChatSummary } from "./resident-signals.mjs";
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
import { astralSkinKeys } from "../../public/home-space/astral-blueprint.mjs";
import { CultivatedGardenState } from "./ecology-garden-state.mjs";
import { validateSavedBlueprint } from "../home/astral-layout.mjs";
import { worldGardenFacilities } from "./property-garden-view.mjs";
import { readCultivatedPlots } from "./ecology-plot-store.mjs";
import { roomDoorModes } from "./embodiment.mjs";
import { worldRequestIdPattern } from "./request-id.mjs";
import { publicBlueprintKey, routeAnchorIds } from "./astral-topology.mjs";
import {
  astralAdminOwner,
  astralAtmosphere,
  astralGardenNpcs,
  astralNpcViews,
  astralShopSign,
  bindAstralMarket,
  occupiedAstralAnchors,
} from "./astral-npcs.mjs";
import { gardenPauseReason } from "../home/garden-console.mjs";
import {
  astralAvatarPosition,
  validateAstralFooting,
} from "./astral-navigation.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{id:string,name:string,art:string|null}} Resident */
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
function occupants(runtime, db, placeId) {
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

/** @param {Db} db @param {string} id */
function placedItems(db, id) {
  return db
    .prepare(
      `
    SELECT e.id,s.item_type FROM entities e JOIN society_items s ON s.id=e.id
    WHERE e.place_id=? AND s.placement='public' ORDER BY e.id`,
    )
    .all(id)
    .map((row) => ({
      id: String(row.id),
      kind: String(row.item_type),
      label: facilityDefinition(String(row.item_type)).label,
    }));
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

/** @param {Db} db @param {string} id */
function publicDesign(db, id) {
  const result = new HomeStore(db).read(publicBlueprintKey(id), null);
  return {
    blueprintRevision: Number(result.layoutRevision),
    ...(result.layout && { blueprint: result.layout }),
  };
}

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
      facilities: owner ? [] : placedItems(db, type),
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
      facilities: [...garden.facilities, ...placedItems(db, "garden")],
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
      SELECT e.place_id,e.version FROM avatars a
      JOIN entities e ON e.id=a.entity_id
      JOIN habitat_residents h ON h.agent_id=a.agent_id AND h.generation=a.generation AND h.active=1
      WHERE a.agent_id=? AND a.generation=?`,
      )
      .get(agentId, runtime.home.generation(agentId));
    if (!location) throw Error("HOME_SOURCE_DENIED");
    const id = String(location.place_id);
    const island = expansionIsland(db, id);
    if (!island) throw Error("HOME_SOURCE_DENIED");
    const worldId = String(db.prepare("SELECT id FROM world").get()?.id);
    const area = publicArea(id, island.label);
    return {
      place: {
        id,
        ...area,
        ...publicDesign(db, id),
        ...furnishings(runtime, area.kind),
        residents: atPlace(occupants(runtime, db, id), id),
        facilities: placedItems(db, id),
        npcs: astralNpcViews(db, id),
        shopSign: astralShopSign(db, id),
        ...worldAtmosphere(db),
      },
      islandSource: { worldId, placeId: id },
      locationVersion: Number(location.version),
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
    const atmosphere = worldAtmosphere(db);
    const livingExists = db
      .prepare("SELECT 1 FROM places WHERE id='living' AND access='public'")
      .get();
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
              : { canDesign: true, ...publicDesign(db, id) }),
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
          facilities: [...(garden?.facilities ?? []), ...placedItems(db, id)],
          ...(!owner &&
            !adminRoom && {
              ...atmosphere,
              npcs: garden
                ? astralGardenNpcs(db, astralAdminOwner)
                : astralNpcViews(db, id, astralAdminOwner),
              shopSign: astralShopSign(db, id),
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
      marketPaused: Boolean(gardenPauseReason(runtime)),
      entryPlaceId: visible.has("living") ? "living" : null,
      places,
      homeRooms,
      edges,
    };
  });
}

const privateDoorChange = z.strictObject({
  placeId: z.string().startsWith("room:").max(128),
  requestId: z.string().regex(worldRequestIdPattern),
  mode: z.enum(roomDoorModes),
});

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
/** @param {any} runtime @param {unknown} input */
export function savePublicBlueprint(runtime, input) {
  if (
    runtime.closed ||
    runtime.updateMaintenance ||
    runtime.maintenance.snapshot().active
  )
    throw Error("UPDATE_IN_PROGRESS");
  const data = change.parse(input);
  if (data.blueprint === undefined) throw Error("HOME_SCENE_INVALID");
  /** @type {Db} */
  const db = runtime.gaia.layoutDatabase();
  const result = new HomeStore(db).commit(
    publicBlueprintKey(data.placeId),
    {
      expectedRevision: data.expectedRevision,
      requestId: data.requestId,
      layout: data.blueprint,
    },
    null,
    (value) => {
      const id = data.placeId;
      const requiredAnchors = [
        ...new Set([
          ...routeAnchorIds(db, id),
          ...occupiedAstralAnchors(db, id),
        ]),
      ];
      if (value === null && !requiredAnchors.length) {
        validateAstralFooting(db, id, null);
        return value;
      }
      const kind = findArea(id) ? id : "island";
      const blueprint = validateSavedBlueprint(value, {
        allowGrid: kind === "island",
        requiredAnchors,
        skinKeys: astralSkinKeys(kind, {
          furnitureIds: layoutTemplates(runtime, kind).flatMap(({ objects }) =>
            objects.map(({ id }) => id),
          ),
          cropIds: kind === "garden" ? gardenCropIds(db) : [],
          facilityKinds: placedItems(db, id).map(({ kind }) => kind),
        }),
      });
      validateAstralFooting(db, id, blueprint.grid ? blueprint : null);
      return blueprint;
    },
    runtime.now(),
    {
      beforeWrite() {
        if (
          !db
            .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
            .get(data.placeId)
        )
          throw Error("HOME_WRITE_DENIED");
      },
      afterWrite(_key, _data, receipt) {
        bindAstralMarket(db, data.placeId, receipt.layout);
        db.prepare(
          `INSERT INTO events(at_ms,type,payload,place_id)
        SELECT logical_ms,'habitat.astral-design-changed',?,? FROM world`,
        ).run(
          JSON.stringify({ layoutRevision: receipt.layoutRevision }),
          data.placeId,
        );
      },
    },
  );
  return { blueprintRevision: result.layoutRevision };
}
