// @ts-check
import { createHash, randomUUID } from "node:crypto";
import { ADMIN_ROOM, PORCH, recordResidentMove } from "./resident-signals.mjs";
import { connectLivingToRoom } from "./community-routes.mjs";

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const CARE_MS = 1000;
export const CARE_RULE = "activity.care@1";

/** @typedef {import("node:sqlite").DatabaseSync} DatabaseSync */
/** @typedef {import("./ecology-pot.mjs").Due} Due */
/** @typedef {{entityId?:string,placeId?:string,causeSeq?:number,requestId?:string,rule?:string,payload?:Record<string,unknown>}} EventFields */
/** @typedef {{id:string,logical_ms:number}} World */
/** @typedef {{id:string,place_id:string,version:number,room_id:string,generation:string|null,visit_id:string|null}} Avatar */
/** @typedef {{visitId:string,ownerAgentId:string,ownerGeneration:string,guestAgentId:string,guestGeneration:string,grantRevision:number}} VisitGrant */
/** @typedef {{id:string,kind:string,version:number,state:string}} EntityRow */
/** @typedef {{id:string,avatar_id:string,target_id:string,place_id:string,started_at_ms:number,due_at_ms:number,started_event_seq:number,terminal_event_seq:number|null,status:"running"|"completed"|"canceled"|"interrupted"}} Activity */
/** @typedef {{requestId:string,action:"move"|"start-care",target:string,expectedVersion:number}|{requestId:string,action:"set-moisture",target:string,expectedVersion:number,moist:boolean}|{requestId:string,action:"cancel",target:string}} Action */
/** @typedef {{worldId:string,requestId:string,action:Action["action"],status:"succeeded"|"rejected"|Activity["status"],logicalMs:number,eventSeq?:number,activityId?:string,reason?:string}} Receipt */
/** @typedef {{action:Action["action"],target:string,expectedVersion?:number}} Affordance */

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
  const { requestId, action, target, expectedVersion, moist } = fields;
  if (
    typeof requestId !== "string" ||
    !isId(requestId) ||
    typeof target !== "string" ||
    !isId(target)
  )
    throw Error("GAIA_ACTION_INVALID");
  const keys = ["requestId", "action", "target"];
  if (action !== "cancel") keys.push("expectedVersion");
  if (action === "set-moisture") keys.push("moist");
  if (
    Reflect.ownKeys(fields).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(fields, key))
  )
    throw Error("GAIA_ACTION_INVALID");
  if (action === "cancel") return { requestId, action, target };
  if (
    typeof expectedVersion !== "number" ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1
  )
    throw Error("GAIA_ACTION_INVALID");
  if (action === "move" || action === "start-care")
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
  }

  /** @param {string} agentId */
  #avatar(agentId) {
    assertAgentId(agentId);
    return /** @type {Avatar|undefined} */ (
      this.db
        .prepare(
          "SELECT entities.id,place_id,version,room_id,generation,visit_id FROM avatars JOIN entities ON entity_id=entities.id WHERE agent_id=?",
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
      const hub = this.db.prepare("SELECT 1 FROM places WHERE id='hall'").get()
        ? "hall"
        : "garden";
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
      this.#deactivate(avatar);
      const place =
        avatar.place_id === ADMIN_ROOM
          ? PORCH
          : avatar.visit_id
            ? "hall"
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
    this.#deactivate(avatar);
    const hub = this.db.prepare("SELECT 1 FROM places WHERE id='hall'").get()
      ? "hall"
      : "garden";
    this.#relocate(world, avatar, hub);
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

  /** @param {Avatar} avatar */
  #deactivate(avatar) {
    this.db
      .prepare("UPDATE avatars SET resident_active=0 WHERE entity_id=?")
      .run(avatar.id);
  }

  /** @param {World} world @param {Avatar} avatar @param {string} placeId @param {string} [requestId] */
  #relocate(world, avatar, placeId, requestId) {
    const activity = this.#ownActivity(avatar.id);
    if (activity) this.#finish(activity, "interrupted", world.logical_ms, {});
    this.db
      .prepare("UPDATE avatars SET visit_id=NULL WHERE entity_id=?")
      .run(avatar.id);
    if (avatar.place_id === placeId) return;
    this.db
      .prepare("UPDATE entities SET place_id=?,version=version+1 WHERE id=?")
      .run(placeId, avatar.id);
    const eventSeq = this.hooks.event(world.logical_ms, "avatar.relocated", {
      entityId: avatar.id,
      requestId,
      payload: { from: avatar.place_id, to: placeId },
    });
    recordResidentMove(this.db, avatar.id, placeId, eventSeq);
    return eventSeq;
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
    return /** @type {{ownerAgentId:string,ownerGeneration:string | null}|undefined} */ (
      this.db
        .prepare(
          "SELECT agent_id AS ownerAgentId,generation AS ownerGeneration FROM avatars WHERE room_id=?",
        )
        .get(placeId)
    );
  }

  /** @param {Avatar} avatar @param {string} agentId @param {string} placeId @param {VisitGrant[]} visits @param {string|null} [seated] */
  #grant(avatar, agentId, placeId, visits, seated) {
    const room = this.privateRoom(placeId);
    return (
      room &&
      visits.find(
        (grant) =>
          grant.ownerAgentId === room.ownerAgentId &&
          grant.ownerGeneration === room.ownerGeneration &&
          grant.guestAgentId === agentId &&
          grant.guestGeneration === avatar.generation &&
          (seated === undefined || grant.visitId === seated),
      )
    );
  }

  /** @param {World} world @param {string} agentId @param {VisitGrant[]} visits */
  reconcileVisit(world, agentId, visits) {
    const avatar = this.requireAvatar(agentId);
    if (
      avatar.visit_id &&
      !this.#grant(avatar, agentId, avatar.place_id, visits, avatar.visit_id)
    )
      this.#relocate(world, avatar, "hall");
  }

  /** @param {Avatar} avatar @param {string} agentId @param {VisitGrant[]} visits */
  #exits(avatar, agentId, visits) {
    return /** @type {{id:string,access:string,owner:string|null,label:string|null}[]} */ (
      this.db
        .prepare(
          this.hooks.islandLabels
            ? `SELECT places.id,places.access,places.owner,islands.label FROM connections
               JOIN places ON to_id=places.id
               LEFT JOIN habitat_world_islands islands ON islands.place_id=places.id
               WHERE from_id=? ORDER BY places.id`
            : `SELECT places.id,places.access,places.owner,NULL AS label FROM connections
               JOIN places ON to_id=places.id WHERE from_id=? ORDER BY places.id`,
        )
        .all(avatar.place_id)
    ).flatMap(({ id, access, owner, label }) =>
      id !== ADMIN_ROOM &&
      (access === "public" ||
        (access === "private" &&
          (owner === agentId || this.#grant(avatar, agentId, id, visits))))
        ? [{ id, ...(label !== null && { label }) }]
        : [],
    );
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

  /** @param {World} world @param {string} agentId @param {VisitGrant[]} visits */
  observe(world, agentId, visits) {
    const avatar = this.requireAvatar(agentId);
    const readable = this.db
      .prepare(
        "SELECT 1 FROM places WHERE id=? AND (access='public' OR (access='private' AND owner=?))",
      )
      .get(avatar.place_id, agentId);
    const visit = readable
      ? undefined
      : this.#grant(avatar, agentId, avatar.place_id, visits, avatar.visit_id);
    if (!readable && !visit && avatar.place_id !== ADMIN_ROOM)
      throw Error("GAIA_TARGET_UNAVAILABLE");
    const exits = this.#exits(avatar, agentId, visits);
    const entities = this.#visibleEntities(avatar, agentId);
    const activity = this.#ownActivity(avatar.id);
    /** @type {Affordance[]} */
    const availableActions = [];
    if (activity)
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
        ...(visit && {
          visit: { id: visit.visitId, ownerAgentId: visit.ownerAgentId },
        }),
      },
      exits,
      entities: entities.map(({ id, kind, version, state }) => ({
        id,
        kind,
        version,
        state: /** @type {Record<string,unknown>} */ (JSON.parse(state)),
      })),
      availableActions,
      ...(activity && { activity: activityView(activity) }),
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
    if (result.status !== "running" || !result.activityId) return result;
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

  /** @param {World} world @param {string} agentId @param {Avatar} avatar @param {Action} action @param {string} digest @param {VisitGrant[]} visits */
  act(world, agentId, avatar, action, digest, visits) {
    const state = this.#execute(world, agentId, avatar, action, visits);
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

  /** @param {World} world @param {string} agentId @param {Avatar} avatar @param {Action} action @param {VisitGrant[]} visits
   * @returns {Pick<Receipt,"status"|"reason"|"eventSeq"|"activityId">}
   */
  #execute(world, agentId, avatar, action, visits) {
    /** @param {string} reason @returns {{status:"rejected",reason:string}} */
    const reject = (reason) => ({ status: "rejected", reason });
    const at = world.logical_ms;
    const { target, requestId } = action;
    const activity = this.#ownActivity(avatar.id);
    if (action.action === "cancel") {
      if (activity?.id !== target) return reject("GAIA_TARGET_UNAVAILABLE");
      const eventSeq = this.#finish(activity, "canceled", at, { requestId });
      return { status: "canceled", eventSeq, activityId: activity.id };
    }
    if (action.action === "move") {
      if (!this.#exits(avatar, agentId, visits).some(({ id }) => id === target))
        return reject("GAIA_TARGET_UNAVAILABLE");
      if (activity) return reject("GAIA_ACTIVITY_BUSY");
      if (avatar.version !== action.expectedVersion)
        return reject("GAIA_VERSION_CONFLICT");
      this.db
        .prepare("UPDATE entities SET place_id=?,version=version+1 WHERE id=?")
        .run(target, avatar.id);
      const grant = this.#grant(avatar, agentId, target, visits);
      this.db
        .prepare("UPDATE avatars SET visit_id=? WHERE entity_id=?")
        .run(grant?.visitId ?? null, avatar.id);
      const eventSeq = this.hooks.event(at, "avatar.moved", {
        entityId: avatar.id,
        requestId,
        payload: { from: avatar.place_id, to: target },
      });
      recordResidentMove(this.db, avatar.id, target, eventSeq);
      return { status: "succeeded", eventSeq };
    }
    const [entity] = this.#visibleEntities(avatar, agentId, target);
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
