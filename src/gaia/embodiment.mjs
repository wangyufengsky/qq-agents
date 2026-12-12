// @ts-check
import { createHash, randomUUID } from "node:crypto";
import { recordAstralGrowth } from "./astral-town.mjs";
import {
  ADMIN_ROOM,
  PORCH,
  recordResidentMove,
  recordWalkArrival,
} from "./resident-signals.mjs";
import { connectLivingToRoom } from "./community-routes.mjs";
import { npcInteraction, npcInteractionResult } from "./astral-npcs.mjs";
import {
  activeAstralJourney,
  finishAstralJourney,
  interruptAstralJourney,
  moveCommand,
  planAstralMove,
  setAstralAvatarPosition,
} from "./astral-navigation.mjs";

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const CARE_MS = 1000;
export const CARE_RULE = "activity.care@1";

/** @typedef {import("node:sqlite").DatabaseSync} DatabaseSync */
/** @typedef {import("./ecology-pot.mjs").Due} Due */
/** @typedef {{entityId?:string,placeId?:string,causeSeq?:number,requestId?:string,rule?:string,payload?:Record<string,unknown>}} EventFields */
/** @typedef {{id:string,logical_ms:number,paused:number}} World */
/** @typedef {"open"|"knock"|"dnd"} DoorMode */
/** @typedef {{id:string,place_id:string,version:number,room_id:string,generation:string|null,visit_epoch:number,resident_active:number}} Avatar */
/** @typedef {{requestId:string,action:"room.door",mode:DoorMode}|{requestId:string,action:"room.answer",target:string,knockId:string,accept:boolean}|{requestId:string,action:"room.dismiss",target:string}} RoomAction */
/** @typedef {{current:(agentId:string,generation:string|null)=>boolean,canAnswer:(agentId:string)=>boolean,turnId?:string,npcPaused?:boolean,npcModel?:boolean,npcTalk?:{owner:string,epoch:number}}} RoomPolicy */
/** @typedef {{id:string,kind:string,version:number,state:string}} EntityRow */
/** @typedef {{id:string,avatar_id:string,target_id:string,place_id:string,started_at_ms:number,due_at_ms:number,started_event_seq:number,terminal_event_seq:number|null,status:"running"|"completed"|"canceled"|"interrupted"}} Activity */
/** @typedef {RoomAction|import("zod").infer<typeof npcInteraction>|import("zod").infer<typeof moveCommand>|{requestId:string,action:"start-care",target:string,expectedVersion:number}|{requestId:string,action:"set-moisture",target:string,expectedVersion:number,moist:boolean}|{requestId:string,action:"cancel",target:string}} Action */
/** @typedef {{worldId:string,requestId:string,action:Action["action"],status:"succeeded"|"pending"|"rejected"|Activity["status"],logicalMs:number,eventSeq?:number,activityId?:string,departedMs?:number,reason?:string,ownerAgentId?:string,reservation?:{id:string,expiresAt:number,status?:"waiting"}}} Receipt */
/** @typedef {{guest_agent_id:string,guest_generation:string,request_id:string}} KnockReceiptKey */
/** @typedef {{action:Action["action"],target?:string,expectedVersion?:number,knockId?:string,operation?:string}} Affordance */

export const roomDoorModes = /** @type {const} */ (["open", "knock", "dnd"]);
export const roomKnockIdPattern = /^[0-9a-f]{64}$/;

/** @param {unknown} input */
function isId(input) {
  return typeof input === "string" && idPattern.test(input);
}

/** @param {unknown} agentId */
function assertAgentId(agentId) {
  if (typeof agentId !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(agentId))
    throw Error("GAIA_AVATAR_INVALID");
}

/** @param {unknown} input @returns {Action} */
export function normalizeAction(input) {
  if (
    !input ||
    typeof input !== "object" ||
    Object.getPrototypeOf(input) !== Object.prototype
  )
    throw Error("GAIA_ACTION_INVALID");
  const fields = /** @type {Record<string,unknown>} */ (input);
  if (fields.action === "npc.interact" || fields.action === "move") {
    const parsed = (
      fields.action === "move" ? moveCommand : npcInteraction
    ).safeParse(fields);
    if (!parsed.success) throw Error("GAIA_ACTION_INVALID");
    return parsed.data;
  }
  const {
    requestId,
    action,
    target,
    expectedVersion,
    moist,
    mode,
    accept,
    knockId,
  } = fields;
  if (typeof requestId !== "string" || !isId(requestId))
    throw Error("GAIA_ACTION_INVALID");
  if (
    action === "room.door" &&
    (mode === "open" || mode === "knock" || mode === "dnd") &&
    Reflect.ownKeys(fields).length === 3 &&
    ["requestId", "action", "mode"].every((key) => Object.hasOwn(fields, key))
  )
    return { requestId, action, mode };
  if (typeof target !== "string" || !isId(target))
    throw Error("GAIA_ACTION_INVALID");
  const keys = ["requestId", "action", "target"];
  if (action === "room.answer") keys.push("accept", "knockId");
  else if (action !== "cancel" && action !== "room.dismiss")
    keys.push("expectedVersion");
  if (action === "set-moisture") keys.push("moist");
  if (
    Reflect.ownKeys(fields).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(fields, key))
  )
    throw Error("GAIA_ACTION_INVALID");
  if (action === "cancel" || action === "room.dismiss")
    return { requestId, action, target };
  if (
    action === "room.answer" &&
    typeof accept === "boolean" &&
    typeof knockId === "string" &&
    roomKnockIdPattern.test(knockId)
  )
    return { requestId, action, target, knockId, accept };
  if (
    typeof expectedVersion !== "number" ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1
  )
    throw Error("GAIA_ACTION_INVALID");
  if (action === "start-care")
    return { requestId, action, target, expectedVersion };
  if (action === "set-moisture" && typeof moist === "boolean")
    return { requestId, action, target, expectedVersion, moist };
  throw Error("GAIA_ACTION_INVALID");
}

/** @param {Activity} activity */
function activityView(activity) {
  return {
    id: activity.id,
    target: activity.target_id,
    status: activity.status,
    startedAtMs: activity.started_at_ms,
    dueAtMs: activity.due_at_ms,
  };
}

export class Embodiment {
  /**
   * Only the World Kernel runs these operations, inside its own transaction.
   * @param {DatabaseSync} db
   * @param {{
   *   islandLabels:boolean,
   *   event:(at:number,type:string,fields:EventFields)=>number,
   *   schedule:(due:Due,causeSeq:number)=>void,
   *   setMoisture:(at:number,entityId:string,moist:boolean,fields:EventFields)=>number
   * }} hooks
   */
  constructor(db, hooks) {
    this.db = db;
    this.hooks = hooks;
    this.schemaVersion = Number(
      db.prepare("PRAGMA user_version").get()?.user_version,
    );
  }

  /** @param {string} agentId */
  #avatar(agentId) {
    assertAgentId(agentId);
    return /** @type {Avatar|undefined} */ (
      this.db
        .prepare(
          `SELECT entities.id,place_id,version,room_id,
            ${this.schemaVersion < 3 ? "NULL AS generation" : "generation"},
            ${this.schemaVersion < 9 ? "1 AS visit_epoch,1 AS resident_active" : "visit_epoch,resident_active"}
          FROM avatars JOIN entities ON entity_id=entities.id WHERE agent_id=?`,
        )
        .get(agentId)
    );
  }

  /** @param {string} agentId */
  requireAvatar(agentId) {
    const avatar = this.#avatar(agentId);
    if (!avatar) throw Error("GAIA_AVATAR_UNBOUND");
    return avatar;
  }

  #hub() {
    return this.db.prepare("SELECT 1 FROM places WHERE id='hall'").get()
      ? "hall"
      : "garden";
  }

  /** @param {World} world @param {string} agentId @param {string} [generation] */
  bind(world, agentId, generation) {
    let avatar = this.#avatar(agentId);
    if (avatar && generation && avatar.generation !== generation) {
      if (avatar.generation === null) {
        // Phase II identities did not record a home generation. Adopt a
        // legacy binding only from its public starting position.
        this.#adopt(world, avatar, generation);
        avatar = this.requireAvatar(agentId);
      } else {
        this.#retire(world, avatar);
        avatar = undefined;
      }
    }
    if (!avatar) {
      const id = `avatar:${randomUUID()}`;
      const roomId = `room:${randomUUID()}`;
      this.db
        .prepare("INSERT INTO places(id,access,owner) VALUES(?,'private',?)")
        .run(roomId, agentId);
      const hub = this.#hub();
      this.db
        .prepare("INSERT INTO connections(from_id,to_id) VALUES(?,?),(?,?)")
        .run(hub, roomId, roomId, hub);
      if (hub === "hall") connectLivingToRoom(this.db, roomId);
      this.db
        .prepare(
          "INSERT INTO entities(id,place_id,kind,version,state,owner,container_id) VALUES(?,'garden','avatar',1,'{}',?,NULL)",
        )
        .run(id, agentId);
      this.db
        .prepare(
          "INSERT INTO avatars(agent_id,entity_id,room_id,generation) VALUES(?,?,?,?)",
        )
        .run(agentId, id, roomId, generation ?? null);
      this.hooks.event(world.logical_ms, "avatar.bound", { entityId: id });
      avatar = this.requireAvatar(agentId);
    }
    this.db
      .prepare(
        `UPDATE avatars SET resident_active=1,visit_epoch=visit_epoch+1
      WHERE entity_id=? AND resident_active=0`,
      )
      .run(avatar.id);
    return {
      worldId: world.id,
      avatarId: avatar.id,
      placeId: avatar.place_id,
      version: avatar.version,
    };
  }

  /** @param {World} world @param {(id:string)=>boolean} departed */
  releaseResidents(world, departed) {
    // Reopening must remove departed residents from the live roster even when
    // they have no in-flight work to settle.
    const pending = this.db
      .prepare(
        `
      SELECT agent_id FROM avatars WHERE generation IS NOT NULL AND resident_active=1
    `,
      )
      .all();
    for (const row of pending) {
      const id = String(row.agent_id);
      if (!departed(id)) continue;
      const avatar = this.requireAvatar(id);
      this.#deactivate(world, avatar);
      const place =
        avatar.place_id === ADMIN_ROOM
          ? PORCH
          : avatar.place_id !== avatar.room_id &&
              this.privateRoom(avatar.place_id)
            ? this.#hub()
            : avatar.place_id;
      this.#relocate(world, avatar, place);
    }
  }

  /** @param {World} world @param {Avatar} avatar @param {string} generation */
  #adopt(world, avatar, generation) {
    if (avatar.place_id !== "garden") this.#relocate(world, avatar, "garden");
    this.db
      .prepare("UPDATE avatars SET generation=? WHERE entity_id=?")
      .run(generation, avatar.id);
  }

  /** @param {World} world @param {Avatar} avatar */
  #retire(world, avatar) {
    this.#deactivate(world, avatar);
    this.#relocate(world, avatar, this.#hub());
    const retired = "retired:" + avatar.id;
    this.db
      .prepare("UPDATE avatars SET agent_id=? WHERE entity_id=?")
      .run(retired, avatar.id);
    this.db
      .prepare("UPDATE entities SET owner=? WHERE id=?")
      .run(retired, avatar.id);
    this.db
      .prepare("UPDATE places SET owner=? WHERE id=?")
      .run(retired, avatar.room_id);
  }

  /** @param {World} world @param {Avatar} avatar */
  #deactivate(world, avatar) {
    interruptAstralJourney(this.db, avatar.id, world.logical_ms);
    this.db
      .prepare(
        "UPDATE avatars SET resident_active=0,visit_epoch=visit_epoch+1 WHERE entity_id=?",
      )
      .run(avatar.id);
    this.#clearKnocks(world, avatar, true);
    const hub = this.#hub();
    for (const row of this.db
      .prepare(
        `
      SELECT a.agent_id FROM avatars a JOIN entities e ON e.id=a.entity_id
      WHERE e.place_id=? AND a.entity_id<>? AND a.resident_active=1
    `,
      )
      .all(avatar.room_id, avatar.id)) {
      this.#relocate(
        world,
        this.requireAvatar(String(row.agent_id)),
        hub,
        undefined,
        "avatar.moved",
      );
    }
  }

  /** @param {string} predicate @param {...(string|null)} values */
  #takeKnocks(predicate, ...values) {
    return /** @type {KnockReceiptKey[]} */ (
      this.db
        .prepare(
          `
        DELETE FROM private_room_knocks WHERE ${predicate}
        RETURNING guest_agent_id,guest_generation,request_id
      `,
        )
        .all(...values)
    );
  }

  /** @param {World} world @param {KnockReceiptKey[]} knocks @param {Pick<Receipt,"status"|"reason"|"eventSeq">} [outcome] */
  #settleKnocks(
    world,
    knocks,
    outcome = { status: "rejected", reason: "GAIA_TARGET_UNAVAILABLE" },
  ) {
    if (!knocks.length) return;
    // A retired guest's request ID can be reused on the replacement avatar.
    const update = this.db.prepare(`
      UPDATE avatar_receipts SET result=json_patch(result,?)
      WHERE avatar_id=(SELECT entity_id FROM avatars WHERE agent_id=? AND generation=?)
        AND request_id=? AND json_extract(result,'$.status')='pending'
        AND json_extract(result,'$.action')='move'
    `);
    const result = JSON.stringify({ ...outcome, logicalMs: world.logical_ms });
    for (const knock of knocks)
      update.run(
        result,
        knock.guest_agent_id,
        knock.guest_generation,
        knock.request_id,
      );
  }

  /** @param {World} world @param {Avatar} avatar @param {boolean} clearRoom */
  #clearKnocks(world, avatar, clearRoom) {
    this.#settleKnocks(
      world,
      this.#takeKnocks(
        "room_id=? OR guest_agent_id=(SELECT agent_id FROM avatars WHERE entity_id=?)",
        clearRoom ? avatar.room_id : null,
        avatar.id,
      ),
    );
  }

  /** @param {World} world @param {Avatar} avatar @param {string} placeId @param {string} [requestId] @param {string} [type] */
  #relocate(world, avatar, placeId, requestId, type = "avatar.relocated") {
    const activity = this.#ownActivity(avatar.id);
    if (activity) this.#finish(activity, "interrupted", world.logical_ms, {});
    if (avatar.place_id === placeId) return;
    interruptAstralJourney(this.db, avatar.id, world.logical_ms);
    this.db
      .prepare("DELETE FROM astral_avatar_positions WHERE avatar=?")
      .run(avatar.id);
    this.#clearKnocks(world, avatar, avatar.place_id === avatar.room_id);
    this.db
      .prepare("UPDATE entities SET place_id=?,version=version+1 WHERE id=?")
      .run(placeId, avatar.id);
    const eventSeq = this.hooks.event(world.logical_ms, type, {
      entityId: avatar.id,
      requestId,
      payload: { from: avatar.place_id, to: placeId },
    });
    recordResidentMove(this.db, avatar.id, placeId, eventSeq);
    return eventSeq;
  }

  /** @param {World} world @param {Avatar} avatar @param {NonNullable<ReturnType<typeof planAstralMove>>} plan @param {string} requestId */
  #arrive(world, avatar, plan, requestId) {
    let eventSeq = this.#relocate(
      world,
      avatar,
      plan.place,
      requestId,
      "avatar.moved",
    );
    if (eventSeq === undefined) {
      this.db
        .prepare("UPDATE entities SET version=version+1 WHERE id=?")
        .run(avatar.id);
      eventSeq = this.hooks.event(world.logical_ms, "astral.avatar-walked", {
        entityId: avatar.id,
        placeId: plan.place,
        requestId,
      });
      if (plan.mode === "walk") recordWalkArrival(this.db, avatar.id, eventSeq);
    }
    setAstralAvatarPosition(this.db, avatar.id, plan.place, plan, eventSeq);
    if (plan.edges.at(-1)?.edge.requiresBoat)
      recordAstralGrowth(
        this.db,
        plan.place,
        "beacon",
        eventSeq,
        world.logical_ms,
      );
    return eventSeq;
  }

  /** @param {World} world @param {string} id @param {number} at */
  finishJourney(world, id, at) {
    const avatar = this.db
      .prepare("SELECT agent_id FROM avatars WHERE entity_id=?")
      .get(id);
    finishAstralJourney(
      this.db,
      at,
      id,
      (
        /** @type {NonNullable<ReturnType<typeof planAstralMove>>} */ plan,
        /** @type {string} */ requestId,
      ) =>
        this.#arrive(
          { ...world, logical_ms: at },
          this.requireAvatar(String(avatar?.agent_id)),
          plan,
          requestId,
        ),
    );
  }

  /** @param {World} world @param {string} agentId @param {string} destination @param {string} requestId */
  moveDoorResident(world, agentId, destination, requestId) {
    const avatar = this.requireAvatar(agentId);
    if (destination === ADMIN_ROOM && this.#ownActivity(avatar.id))
      throw Error("GAIA_ACTIVITY_BUSY");
    return this.#relocate(world, avatar, destination, requestId);
  }

  /** @param {string} placeId */
  privateRoom(placeId) {
    return /** @type {{ownerAgentId:string,ownerGeneration:string|null,mode:DoorMode,atHome:number,active:number}|undefined} */ (
      this.db
        .prepare(
          `
        SELECT a.agent_id AS ownerAgentId,${this.schemaVersion < 3 ? "NULL" : "a.generation"} AS ownerGeneration,
          ${this.schemaVersion < 11 ? "'open'" : "a.room_door_mode"} AS mode,
          e.place_id=a.room_id AS atHome,${this.schemaVersion < 9 ? "1" : "a.resident_active"} AS active
        FROM avatars a JOIN entities e ON e.id=a.entity_id
        JOIN places p ON p.id=a.room_id AND p.access='private' AND p.owner=a.agent_id
        WHERE a.room_id=?
      `,
        )
        .get(placeId)
    );
  }

  /** @param {string} ownerId @param {boolean} [unpresented] */
  roomKnocks(ownerId, unpresented = false) {
    if (this.schemaVersion < 11) return [];
    return /** @type {{guestAgentId:string,guestGeneration:string,guestAvatarId:string,requestId:string,atMs:number}[]} */ (
      this.db
        .prepare(
          `
        SELECT g.agent_id AS guestAgentId,g.generation AS guestGeneration,g.entity_id AS guestAvatarId,
          k.request_id AS requestId,k.at_ms AS atMs
        FROM private_room_knocks k JOIN avatars host ON host.room_id=k.room_id
        JOIN entities e ON e.id=host.entity_id AND e.place_id=host.room_id
        JOIN avatars g ON g.agent_id=k.guest_agent_id AND g.generation=k.guest_generation
          AND g.visit_epoch=k.guest_visit_epoch AND g.resident_active=1
        WHERE host.agent_id=? AND host.resident_active=1 AND host.room_door_mode='knock'
        ${unpresented ? "AND k.presented=0" : ""}
        ORDER BY k.at_ms,g.agent_id
      `,
        )
        .all(ownerId)
    ).map(({ guestAvatarId, ...knock }) => ({
      ...knock,
      // Request ids are scoped to a guest avatar. A replacement can reuse one.
      knockId: createHash("sha256")
        .update(JSON.stringify([guestAvatarId, knock.requestId]))
        .digest("hex"),
    }));
  }

  /** @param {Avatar} avatar */
  #exits(avatar) {
    // Cold inspection projects old rooms with their original owner-only exits.
    const native = this.schemaVersion >= 11;
    return /** @type {{id:string,label:string|null,ownerAgentId:string|null,doorMode:DoorMode|null}[]} */ (
      this.db
        .prepare(
          `
        SELECT p.id,a.agent_id AS ownerAgentId,${native ? "a.room_door_mode" : "NULL"} AS doorMode,
          ${this.hooks.islandLabels ? "islands.label" : "NULL"} AS label
        FROM connections c JOIN places p ON p.id=c.to_id
        LEFT JOIN avatars a ON a.room_id=p.id AND p.access='private' AND a.agent_id=p.owner
          ${native ? "AND a.resident_active=1" : ""}
        ${this.hooks.islandLabels ? "LEFT JOIN habitat_world_islands islands ON islands.place_id=p.id" : ""}
        WHERE c.from_id=? AND p.id<>? AND
          (p.access='public' OR (a.entity_id IS NOT NULL AND
            (p.id=? ${native ? "OR (? IS NOT NULL AND a.generation IS NOT NULL)" : ""})))
        ORDER BY p.id
      `,
        )
        .all(
          avatar.place_id,
          ADMIN_ROOM,
          avatar.room_id,
          ...(native ? [avatar.generation] : []),
        )
    ).map(({ id, label, ownerAgentId, doorMode }) => ({
      id,
      ...(label !== null && { label }),
      ...(ownerAgentId && { ownerAgentId, doorMode }),
    }));
  }

  /** @param {Avatar} avatar @param {string} agentId @param {string|null} [target] */
  #visibleEntities(avatar, agentId, target = null) {
    return /** @type {EntityRow[]} */ (
      this.db
        .prepare(
          `SELECT entities.id,kind,version,
          CASE WHEN kind='cultivated-plant' THEN json_object(
            'stage',json_extract(entities.state,'$.status'),
            'cropId',json_extract(entities.state,'$.cropId'),
            'moist',json_extract(entities.state,'$.water')>json_extract(entities.state,'$.rules.lowWater')
          ) WHEN kind='potted-plant' THEN json_remove(entities.state,'$.stageTransitions')
          ELSE entities.state END AS state
          FROM entities JOIN places ON place_id=places.id
          WHERE place_id=? AND kind NOT IN ('avatar','society-item','world-internal','archived-genesis-plant','archived-genesis-pot')
          AND (kind<>'cultivated-plant' OR container_id IS NOT NULL)
          AND (access='public' OR (access='private' AND places.owner=?))
          AND (? IS NULL OR entities.id=?) ORDER BY entities.id`,
        )
        .all(avatar.place_id, agentId, target, target)
    );
  }

  /** @param {string} avatarId */
  #ownActivity(avatarId) {
    return /** @type {Activity|undefined} */ (
      this.db
        .prepare(
          "SELECT * FROM activities WHERE avatar_id=? AND status='running'",
        )
        .get(avatarId)
    );
  }

  /** @param {string} target */
  targetBusy(target) {
    return !!this.db
      .prepare(
        "SELECT 1 FROM activities WHERE target_id=? AND status='running'",
      )
      .get(target);
  }

  /** @param {World} world @param {string} agentId */
  observe(world, agentId) {
    const avatar = this.requireAvatar(agentId);
    const readable = this.db
      .prepare(
        "SELECT 1 FROM places WHERE id=? AND (access='public' OR (access='private' AND owner=?))",
      )
      .get(avatar.place_id, agentId);
    const room = this.privateRoom(avatar.place_id);
    const isOwner =
      room?.ownerAgentId === agentId &&
      avatar.room_id === avatar.place_id &&
      room.ownerGeneration === avatar.generation;
    if (
      !readable &&
      !(room?.active && avatar.resident_active && avatar.generation) &&
      avatar.place_id !== ADMIN_ROOM
    )
      throw Error("GAIA_TARGET_UNAVAILABLE");
    const exits = this.#exits(avatar);
    const knocks = isOwner ? this.roomKnocks(agentId) : [];
    const entities = this.#visibleEntities(avatar, agentId);
    const activity = this.#ownActivity(avatar.id);
    /** @type {Affordance[]} */
    const availableActions = [];
    const journey = activeAstralJourney(this.db, avatar.id);
    if (journey)
      availableActions.push({ action: "cancel", target: journey.id });
    else if (activity)
      availableActions.push({ action: "cancel", target: activity.id });
    else {
      for (const exit of exits)
        availableActions.push({
          action: "move",
          target: exit.id,
          expectedVersion: avatar.version,
        });
      for (const entity of entities) {
        if (
          !["plant", "potted-plant"].includes(entity.kind) ||
          this.targetBusy(entity.id)
        )
          continue;
        availableActions.push(
          {
            action: "set-moisture",
            target: entity.id,
            expectedVersion: entity.version,
          },
          {
            action: "start-care",
            target: entity.id,
            expectedVersion: entity.version,
          },
        );
      }
    }
    if (
      this.schemaVersion >= 11 &&
      avatar.resident_active &&
      this.privateRoom(avatar.room_id)
    )
      availableActions.push({ action: "room.door" });
    if (this.schemaVersion >= 11 && isOwner) {
      for (const { guestAgentId, knockId } of knocks)
        availableActions.push({
          action: "room.answer",
          target: guestAgentId,
          knockId,
        });
      for (const row of this.db
        .prepare(
          `
        SELECT a.agent_id FROM avatars a JOIN entities e ON e.id=a.entity_id
        WHERE e.place_id=? AND a.entity_id<>? AND a.resident_active=1 ORDER BY a.agent_id
      `,
        )
        .all(avatar.room_id, avatar.id))
        availableActions.push({
          action: "room.dismiss",
          target: String(row.agent_id),
        });
    }
    // Only public entity results or this resident's own avatar facts are
    // referenced. A sequence number is a pointer, never a global read grant.
    const latest = this.db.prepare(
      "SELECT seq,type,at_ms AS atMs FROM events WHERE place_id=? AND entity_id=? ORDER BY seq DESC LIMIT 1",
    );
    const facts = [avatar.id, ...entities.map(({ id }) => id)].flatMap((id) => {
      const row = latest.get(avatar.place_id, id);
      return row
        ? [/** @type {{seq:number,type:string,atMs:number}} */ ({ ...row })]
        : [];
    });
    const island = this.hooks.islandLabels
      ? this.db
          .prepare("SELECT label FROM habitat_world_islands WHERE place_id=?")
          .get(avatar.place_id)
      : undefined;
    const visible = {
      logicalMs: world.logical_ms,
      avatar: {
        id: avatar.id,
        placeId: avatar.place_id,
        version: avatar.version,
      },
      place: {
        id: avatar.place_id,
        ...(island && { label: String(island.label) }),
        ...(room && {
          ownerAgentId: room.ownerAgentId,
          doorMode: room.mode,
          isOwner,
        }),
      },
      exits,
      ...(this.schemaVersion >= 11 &&
        isOwner && {
          roomKnocks: knocks.map(
            ({ guestAgentId, requestId, knockId, atMs }) => ({
              guestAgentId,
              requestId,
              knockId,
              atMs,
            }),
          ),
        }),
      entities: entities.map(({ id, kind, version, state }) => ({
        id,
        kind,
        version,
        state: /** @type {Record<string,unknown>} */ (JSON.parse(state)),
      })),
      availableActions,
      ...(activity && { activity: activityView(activity) }),
      ...(journey && { journey }),
      facts,
    };
    return {
      worldId: world.id,
      observationId: createHash("sha256")
        .update(JSON.stringify([world.id, visible]))
        .digest("hex"),
      ...visible,
    };
  }

  /** @param {Avatar} avatar @param {string} requestId */
  #receipt(avatar, requestId) {
    return /** @type {{digest:string,result:string}|undefined} */ (
      this.db
        .prepare(
          "SELECT digest,result FROM avatar_receipts WHERE avatar_id=? AND request_id=?",
        )
        .get(avatar.id, requestId)
    );
  }

  /** @param {Avatar} avatar @param {Action} action */
  replay(avatar, action) {
    const digest = createHash("sha256")
      .update(JSON.stringify(action))
      .digest("hex");
    const existing = this.#receipt(avatar, action.requestId);
    if (existing && existing.digest !== digest)
      throw Error("GAIA_REQUEST_CONFLICT");
    return {
      digest,
      result: existing && /** @type {Receipt} */ (JSON.parse(existing.result)),
    };
  }

  /** @param {World} world @param {string} agentId @param {string} requestId */
  actionStatus(world, agentId, requestId) {
    if (!isId(requestId)) throw Error("GAIA_ACTION_INVALID");
    const avatar = this.requireAvatar(agentId);
    const existing = this.#receipt(avatar, requestId);
    if (!existing) throw Error("GAIA_ACTION_NOT_FOUND");
    const stored = JSON.parse(existing.result);
    if (stored.domain !== undefined) throw Error("GAIA_ACTION_NOT_FOUND");
    const result = /** @type {Receipt} */ (stored);
    if (
      result.status !== "running" ||
      !result.activityId ||
      result.action === "move"
    )
      return result;
    const activity = /** @type {Activity|undefined} */ (
      this.db
        .prepare("SELECT * FROM activities WHERE id=? AND avatar_id=?")
        .get(result.activityId, avatar.id)
    );
    if (!activity) throw Error("GAIA_RULE_STATE_INVALID");
    if (activity.status === "running") return result;
    const terminal = this.db
      .prepare("SELECT at_ms FROM events WHERE seq=?")
      .get(activity.terminal_event_seq);
    if (!terminal || activity.terminal_event_seq === null)
      throw Error("GAIA_RULE_STATE_INVALID");
    return {
      ...result,
      worldId: world.id,
      status: activity.status,
      eventSeq: activity.terminal_event_seq,
      logicalMs: /** @type {number} */ (terminal.at_ms),
    };
  }

  /** @param {World} world @param {string} agentId @param {Avatar} avatar @param {Action} action @param {string} digest @param {RoomPolicy} policy */
  act(world, agentId, avatar, action, digest, policy) {
    const state = this.#execute(world, agentId, avatar, action, policy);
    const result = {
      worldId: world.id,
      requestId: action.requestId,
      action: action.action,
      logicalMs: world.logical_ms,
      ...state,
    };
    this.db
      .prepare(
        "INSERT INTO avatar_receipts(avatar_id,request_id,digest,result) VALUES(?,?,?,?)",
      )
      .run(avatar.id, action.requestId, digest, JSON.stringify(result));
    return result;
  }

  /** @param {World} world @param {string} agentId @param {Avatar} avatar @param {Action} action @param {RoomPolicy} policy
   * @returns {Pick<Receipt,"status"|"reason"|"eventSeq"|"activityId"|"departedMs"|"ownerAgentId"|"reservation">}
   */
  #execute(world, agentId, avatar, action, policy) {
    /** @param {string} reason @returns {{status:"rejected",reason:string}} */
    const reject = (reason) => ({ status: "rejected", reason });
    const at = world.logical_ms;
    const { requestId } = action;
    if (action.action === "npc.interact") {
      if (
        !avatar.resident_active ||
        !policy.current(agentId, avatar.generation) ||
        (policy.npcTalk &&
          (avatar.id !== policy.npcTalk.owner ||
            avatar.visit_epoch !== policy.npcTalk.epoch))
      )
        return reject("GAIA_TARGET_UNAVAILABLE");
      if (activeAstralJourney(this.db, avatar.id))
        return reject("GAIA_ACTIVITY_BUSY");
      return npcInteractionResult(
        this.db,
        {
          avatar,
          agentId,
          place: avatar.place_id,
          at,
          paused: world.paused || policy.npcPaused,
          turnId: policy.turnId,
          npcModel: policy.npcModel,
        },
        action,
      );
    }
    if (
      action.action === "room.door" ||
      action.action === "room.answer" ||
      action.action === "room.dismiss"
    )
      return this.#roomAction(world, agentId, avatar, action, policy);
    const { target } = action;
    const activity = this.#ownActivity(avatar.id);
    if (action.action === "cancel") {
      if (activeAstralJourney(this.db, avatar.id)?.id === target) {
        interruptAstralJourney(this.db, avatar.id, at);
        return { status: "canceled", activityId: target };
      }
      if (activity?.id !== target) return reject("GAIA_TARGET_UNAVAILABLE");
      const eventSeq = this.#finish(activity, "canceled", at, { requestId });
      return { status: "canceled", eventSeq, activityId: activity.id };
    }
    if (action.action === "move") {
      const direct = this.#exits(avatar).some(({ id }) => id === target);
      if (activity || activeAstralJourney(this.db, avatar.id))
        return reject("GAIA_ACTIVITY_BUSY");
      if (avatar.version !== action.expectedVersion)
        return reject("GAIA_VERSION_CONFLICT");
      const room =
        direct && typeof target === "string"
          ? this.privateRoom(target)
          : undefined;
      if (!room) {
        if (
          !direct &&
          (!avatar.resident_active ||
            !policy.current(agentId, avatar.generation))
        )
          return reject("GAIA_TARGET_UNAVAILABLE");
        const plan = planAstralMove(this.db, avatar, action, at, direct);
        if (!plan) return reject("GAIA_TARGET_UNAVAILABLE");
        if (plan.arrival > at) {
          if (world.paused) return reject("GAIA_TARGET_UNAVAILABLE");
          this.db
            .prepare("INSERT INTO astral_avatar_journeys VALUES(?,?,?,?)")
            .run(
              avatar.id,
              requestId,
              plan.arrival,
              JSON.stringify({
                ...plan,
                origin: avatar.place_id,
                version: avatar.version,
                started: at,
              }),
            );
          // The terminal receipt replaces logicalMs with arrival/interruption time.
          return {
            status: "running",
            activityId: requestId,
            ...(plan.place !== avatar.place_id && { departedMs: at }),
          };
        }
        return {
          status: "succeeded",
          eventSeq: this.#arrive(world, avatar, plan, requestId),
        };
      }
      if (typeof target !== "string") return reject("GAIA_TARGET_UNAVAILABLE");
      if (room && room.ownerAgentId !== agentId) {
        if (
          !avatar.resident_active ||
          !avatar.generation ||
          !policy.current(agentId, avatar.generation) ||
          !policy.current(room.ownerAgentId, room.ownerGeneration)
        )
          return reject("GAIA_TARGET_UNAVAILABLE");
        if (room.mode === "dnd") return reject("GAIA_ROOM_DND");
        if (room.mode === "knock") {
          if (
            !room.atHome ||
            world.paused ||
            !policy.canAnswer(room.ownerAgentId)
          )
            return reject("GAIA_ROOM_NO_ANSWER");
          this.#settleKnocks(
            world,
            this.#takeKnocks("room_id=? AND guest_agent_id=?", target, agentId),
          );
          this.db
            .prepare(
              `
            INSERT INTO private_room_knocks
              (room_id,guest_agent_id,guest_generation,guest_visit_epoch,request_id,at_ms)
            VALUES(?,?,?,?,?,?)
          `,
            )
            .run(
              target,
              agentId,
              avatar.generation,
              avatar.visit_epoch,
              requestId,
              at,
            );
          return { status: "pending", ownerAgentId: room.ownerAgentId };
        }
      }
      const eventSeq = this.#relocate(
        world,
        avatar,
        target,
        requestId,
        "avatar.moved",
      );
      return { status: "succeeded", eventSeq };
    }
    const [entity] = this.#visibleEntities(avatar, agentId, action.target);
    if (!entity || !["plant", "potted-plant"].includes(entity.kind))
      return reject("GAIA_TARGET_UNAVAILABLE");
    if (activity || this.targetBusy(entity.id))
      return reject("GAIA_ACTIVITY_BUSY");
    if (entity.version !== action.expectedVersion)
      return reject("GAIA_VERSION_CONFLICT");
    if (action.action === "set-moisture") {
      const eventSeq = this.hooks.setMoisture(at, entity.id, action.moist, {
        requestId,
        payload: { avatarId: avatar.id },
      });
      return { status: "succeeded", eventSeq };
    }
    const id = `care:${randomUUID()}`;
    const dueAt = at + CARE_MS;
    const eventSeq = this.hooks.event(at, "activity.started", {
      entityId: avatar.id,
      requestId,
      payload: { activityId: id, target: entity.id, dueAtMs: dueAt },
    });
    this.db
      .prepare(
        "INSERT INTO activities(id,avatar_id,target_id,place_id,started_at_ms,due_at_ms,started_event_seq,status) VALUES(?,?,?,?,?,?,?,'running')",
      )
      .run(id, avatar.id, entity.id, avatar.place_id, at, dueAt, eventSeq);
    this.hooks.schedule(
      { id, dueMs: dueAt, entityId: avatar.id, rule: CARE_RULE },
      eventSeq,
    );
    return { status: "running", eventSeq, activityId: id };
  }

  /** @param {World} world @param {string} agentId @param {Avatar} avatar @param {RoomAction} action @param {RoomPolicy} policy
   * @returns {Pick<Receipt,"status"|"reason"|"eventSeq">}
   */
  #roomAction(world, agentId, avatar, action, policy) {
    const unavailable = /** @type {const} */ ({
      status: "rejected",
      reason: "GAIA_TARGET_UNAVAILABLE",
    });
    const room = this.privateRoom(avatar.room_id);
    if (
      !room?.active ||
      room.ownerAgentId !== agentId ||
      !policy.current(agentId, avatar.generation)
    )
      return unavailable;
    if (action.action === "room.door") {
      if (room.mode === action.mode) return { status: "succeeded" };
      this.db
        .prepare("UPDATE avatars SET room_door_mode=? WHERE entity_id=?")
        .run(action.mode, avatar.id);
      this.#settleKnocks(world, this.#takeKnocks("room_id=?", avatar.room_id));
      return { status: "succeeded" };
    }
    if (
      !/^[a-z][a-z0-9_-]{0,63}$/.test(action.target) ||
      action.target === agentId
    )
      return unavailable;
    const guest = this.#avatar(action.target);
    if (
      !guest?.resident_active ||
      !guest.generation ||
      !policy.current(action.target, guest.generation)
    )
      return unavailable;
    if (action.action === "room.dismiss") {
      if (guest.place_id !== avatar.room_id) return unavailable;
      return {
        status: "succeeded",
        eventSeq: this.#relocate(
          world,
          guest,
          this.#hub(),
          action.requestId,
          "avatar.moved",
        ),
      };
    }
    if (
      !room.atHome ||
      room.mode !== "knock" ||
      world.paused ||
      !policy.canAnswer(agentId) ||
      !this.#exits(guest).some(({ id }) => id === avatar.room_id)
    )
      return unavailable;
    const knock = this.roomKnocks(agentId).find(
      ({ guestAgentId, guestGeneration, knockId }) =>
        guestAgentId === action.target &&
        guestGeneration === guest.generation &&
        knockId === action.knockId,
    );
    if (!knock) return unavailable;
    if (action.accept && this.#ownActivity(guest.id))
      return { status: "rejected", reason: "GAIA_ACTIVITY_BUSY" };
    // Remove the answered knock before movement invalidates the guest's other knocks.
    const answered = this.#takeKnocks(
      "room_id=? AND guest_agent_id=? AND guest_generation=? AND request_id=?",
      avatar.room_id,
      action.target,
      knock.guestGeneration,
      knock.requestId,
    );
    if (!action.accept) {
      this.#settleKnocks(world, answered, {
        status: "rejected",
        reason: "GAIA_ROOM_DECLINED",
      });
      return { status: "succeeded" };
    }
    const eventSeq = this.#relocate(
      world,
      guest,
      avatar.room_id,
      action.requestId,
      "avatar.moved",
    );
    const result = /** @type {const} */ ({ status: "succeeded", eventSeq });
    this.#settleKnocks(world, answered, result);
    return result;
  }

  /** @param {string} id @param {string} avatarId @param {number} at @param {number} causeSeq */
  complete(id, avatarId, at, causeSeq) {
    const activity = /** @type {Activity|undefined} */ (
      this.db
        .prepare(
          "SELECT * FROM activities WHERE id=? AND avatar_id=? AND status='running'",
        )
        .get(id, avatarId)
    );
    if (
      !activity ||
      activity.started_event_seq !== causeSeq ||
      activity.due_at_ms !== at
    )
      throw Error("GAIA_RULE_STATE_INVALID");
    const consistent = this.db
      .prepare(
        `SELECT 1 FROM avatars
        JOIN entities AS actor ON actor.id=avatars.entity_id
        JOIN entities AS target ON target.id=? AND target.place_id=actor.place_id
        JOIN places ON places.id=actor.place_id
        WHERE actor.id=? AND actor.place_id=? AND target.kind IN ('plant','potted-plant')
        AND (places.access='public' OR (places.access='private' AND places.owner=avatars.agent_id))`,
      )
      .get(activity.target_id, avatarId, activity.place_id);
    if (!consistent) {
      this.#finish(activity, "interrupted", at, { rule: CARE_RULE });
      return;
    }
    const water = this.hooks.setMoisture(at, activity.target_id, true, {
      causeSeq,
      rule: CARE_RULE,
      payload: { activityId: id, avatarId },
    });
    this.#finish(activity, "completed", at, {
      causeSeq: water,
      rule: CARE_RULE,
    });
  }

  /** @param {Activity} activity @param {"completed"|"canceled"|"interrupted"} status @param {number} at @param {EventFields} fields */
  #finish(activity, status, at, fields) {
    const eventSeq = this.hooks.event(at, `activity.${status}`, {
      entityId: activity.avatar_id,
      placeId: activity.place_id,
      causeSeq: activity.started_event_seq,
      ...fields,
      payload: { activityId: activity.id },
    });
    this.db
      .prepare("UPDATE activities SET status=?,terminal_event_seq=? WHERE id=?")
      .run(status, eventSeq, activity.id);
    this.db.prepare("DELETE FROM scheduled_rules WHERE id=?").run(activity.id);
    return eventSeq;
  }
}
