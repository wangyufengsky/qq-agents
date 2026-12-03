// @ts-check
import { randomUUID } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { ADMIN_ROOM as ROOM, PORCH } from "./resident-signals.mjs";
/** @typedef {import("./kernel.mjs").WorldKernel} World */
/** @typedef {import("./resident-signals.mjs").ResidentPresence} Presence */
/** @typedef {{mode:string,version:number}} DoorSettings */
/** @typedef {{id:string,agent_id:string,generation:string,porch_epoch:number|null,version:number,connection_id:string,kind:string,status:string,expires_at:number,receipt:string|null}} DoorRequest */
/** @typedef {{agent_id:string,generation:string,visit_epoch:number,connection_id:string}} Occupancy */
/** @typedef {{agent_id:string,connection_id:string,receipt:string}} ExitReceipt */
/** @typedef {{requestId:string,connectionId:string,version:number}} Confirmation */
/** @typedef {{status:string,porchEpoch?:number|null,receipt?:string|null}} Decision */

const REQUEST_TTL = 5 * 60_000;
const MODES = ["off", "welcome", "always", "busy"];
const activeStates = ["pending", "offered", "accepted"];
const unavailable = () => Error("DESKTOP_VISIT_UNAVAILABLE");

export const worldDoorSchema = `
  CREATE TABLE IF NOT EXISTS resident_door (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    mode TEXT NOT NULL,
    version INTEGER NOT NULL,
    unified INTEGER NOT NULL DEFAULT 0 CHECK (unified IN (0,1))
  ) STRICT;
  INSERT OR IGNORE INTO resident_door VALUES (1, 'off', 1, 0);
  CREATE TABLE IF NOT EXISTS resident_door_requests (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    generation TEXT NOT NULL,
    porch_epoch INTEGER,
    version INTEGER NOT NULL,
    connection_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    receipt TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS resident_door_agent ON resident_door_requests(agent_id, generation);
  CREATE TABLE IF NOT EXISTS resident_door_exits (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    receipt TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS resident_door_occupancy (
    agent_id TEXT PRIMARY KEY,
    generation TEXT NOT NULL,
    visit_epoch INTEGER NOT NULL,
    connection_id TEXT NOT NULL
  ) STRICT;
`;

/** @param {DoorRequest} row */
function publicRequest(row) {
  return {
    id: row.id,
    agentId: row.agent_id,
    kind: row.kind,
    status: row.status,
    expiresAt: row.expires_at,
    ...(row.receipt && { receipt: JSON.parse(row.receipt) }),
  };
}

export class WorldDoor {
  /** @param {any} host */
  constructor(host) {
    this.host = host;
    this.activated = false;
  }

  get enabled() {
    if (!this.host.desktopUnified) return false;
    if (this.activated || this.runtime.config.gaia.avatarRoles.length)
      return true;
    const world = this.runtime.gaia?.gardenPropertyWorld?.();
    this.activated = Boolean(
      world?.db.prepare("SELECT unified FROM resident_door").get()?.unified,
    );
    return this.activated;
  }

  get runtime() {
    return this.host.runtime;
  }

  /** @returns {World} */
  world() {
    return this.runtime.gaia.publicWorld();
  }

  connected() {
    return (
      this.enabled &&
      this.host.connected() &&
      this.host.client?.worldDoorProtocol === 1
    );
  }

  connectionId() {
    return this.connected() ? this.host.live.room.epoch : null;
  }

  /** @param {World} world */
  #settings(world) {
    return /** @type {DoorSettings} */ (
      world.db.prepare("SELECT mode, version FROM resident_door").get()
    );
  }

  /** @param {World} world @param {string} requestId */
  #read(world, requestId) {
    return /** @type {DoorRequest | undefined} */ (
      world.db
        .prepare("SELECT * FROM resident_door_requests WHERE id=?")
        .get(requestId)
    );
  }

  /** @param {World} world */
  #active(world) {
    return /** @type {DoorRequest[]} */ (
      world.db
        .prepare(
          "SELECT * FROM resident_door_requests WHERE status IN ('pending','offered','accepted') ORDER BY expires_at,id",
        )
        .all()
    );
  }

  /** @param {World} world @param {string} agentId */
  #presence(world, agentId) {
    try {
      return world.residentPresence(agentId);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "GAIA_AVATAR_UNBOUND")
        throw error;
    }
  }

  /** @param {World} world @param {DoorRequest} row @param {{version:number}} settings @param {string|null} connectionId */
  #current(world, row, settings, connectionId) {
    if (
      !connectionId ||
      row.connection_id !== connectionId ||
      row.version !== settings.version ||
      row.expires_at <= this.runtime.now() ||
      !this.runtime.config.gaia.avatarRoles.includes(row.agent_id) ||
      this.runtime.home.generation(row.agent_id) !== row.generation
    )
      return false;
    if (row.porch_epoch === null) return true;
    const presence = this.#presence(world, row.agent_id);
    return (
      presence?.placeId === PORCH && presence.visitEpoch === row.porch_epoch
    );
  }

  /** @param {World} world @param {string|null} connectionId */
  #invalidate(world, connectionId) {
    const settings = this.#settings(world);
    const update = world.db.prepare(
      "UPDATE resident_door_requests SET status='expired' WHERE id=?",
    );
    for (const row of this.#active(world)) {
      if (!this.#current(world, row, settings, connectionId))
        update.run(row.id);
    }
  }

  /** @param {World} world @param {string|null} connectionId */
  #clearOccupancy(world, connectionId) {
    const records = /** @type {Occupancy[]} */ (
      world.db.prepare("SELECT * FROM resident_door_occupancy").all()
    );
    const rows = new Map(records.map((row) => [row.agent_id, row]));
    for (const { agentId, generation, visitEpoch } of world.residentsAt(ROOM)) {
      const row = rows.get(agentId);
      if (
        connectionId &&
        row?.connection_id === connectionId &&
        row.generation === generation &&
        row.visit_epoch === visitEpoch &&
        this.runtime.config.gaia.avatarRoles.includes(agentId) &&
        this.runtime.home.generation(agentId) === generation
      ) {
        rows.delete(agentId);
        continue;
      }
      world.moveDoorResident(
        agentId,
        generation,
        visitEpoch,
        "exit",
        randomUUID(),
      );
    }
    const remove = world.db.prepare(
      "DELETE FROM resident_door_occupancy WHERE agent_id=?",
    );
    for (const agentId of rows.keys()) remove.run(agentId);
  }

  reconcile({ disconnected = false } = {}) {
    if (!this.enabled) return;
    const world = this.world();
    const connectionId = disconnected ? null : this.connectionId();
    withImmediateTransaction(world.db, () => {
      world.db
        .prepare("UPDATE resident_door SET unified=1 WHERE unified=0")
        .run();
      this.#invalidate(world, connectionId);
      this.#clearOccupancy(world, connectionId);
    });
    this.activated = true;
  }

  /** @param {string} [agentId] */
  snapshot(agentId) {
    const world = this.world();
    const { mode, version } = this.#settings(world);
    const connectionId = this.connectionId();
    const requests = this.#active(world)
      .filter(
        (row) =>
          (!agentId || row.agent_id === agentId) &&
          this.#current(world, row, { version }, connectionId),
      )
      .map(publicRequest);
    return {
      mode,
      version,
      online: Boolean(connectionId),
      connectionId,
      requests,
    };
  }

  /** @param {Presence} presence @param {{id:string,porchEpoch:number|null}|undefined} previous */
  invitationForTurn(presence, previous) {
    const connectionId = this.connectionId();
    if (!connectionId) return;
    const world = this.world();
    const row = /** @type {DoorRequest|undefined} */ (
      world.db
        .prepare(
          `SELECT r.* FROM resident_door_requests r JOIN resident_door d ON r.version=d.version
         WHERE r.agent_id=? AND r.generation=? AND r.connection_id=? AND r.kind='invite'
           AND r.status='offered' AND r.expires_at>?`,
        )
        .get(
          presence.agentId,
          presence.generation,
          connectionId,
          this.runtime.now(),
        )
    );
    if (!row) return;
    const porchEpoch = presence.placeId === PORCH ? presence.visitEpoch : null;
    if (row.porch_epoch !== null && row.porch_epoch !== porchEpoch) return;
    if (previous?.id === row.id && previous.porchEpoch === porchEpoch) return;
    // Once the resident reaches the porch, leaving invalidates this offer.
    if (porchEpoch !== null && row.porch_epoch === null)
      world.db
        .prepare("UPDATE resident_door_requests SET porch_epoch=? WHERE id=?")
        .run(porchEpoch, row.id);
    return { id: row.id, porchEpoch };
  }

  /** @param {string} agentId @param {string} [requestId] */
  status(agentId, requestId) {
    if (!requestId) {
      const snapshot = this.snapshot(agentId);
      return {
        mode: snapshot.mode,
        online: snapshot.online,
        requests: snapshot.requests,
      };
    }
    const world = this.world();
    const row = this.#read(world, requestId);
    if (
      !row ||
      row.agent_id !== agentId ||
      !this.runtime.config.gaia.avatarRoles.includes(agentId) ||
      row.generation !== this.runtime.home.generation(agentId)
    )
      return { status: "unknown" };
    if (
      activeStates.includes(row.status) &&
      !this.#current(world, row, this.#settings(world), this.connectionId())
    )
      return publicRequest({ ...row, status: "expired" });
    return publicRequest(row);
  }

  /** @param {string} requestId */
  administratorStatus(requestId) {
    const world = this.world();
    const row = this.#read(world, requestId);
    if (row) return this.status(row.agent_id, requestId);
    const exit = /** @type {{receipt:string}|undefined} */ (
      world.db
        .prepare("SELECT receipt FROM resident_door_exits WHERE id=?")
        .get(requestId)
    );
    if (exit) return JSON.parse(exit.receipt);
    return (
      world.administratorSpeechStatus(requestId) ??
      world.administratorSpeechStatus("attachment:" + requestId) ?? {
        status: "unknown",
      }
    );
  }

  /** @param {string} agentId @param {Pick<Presence,"visitEpoch"|"generation">} [expected] */
  isHere(agentId, expected) {
    const connectionId = this.connectionId();
    if (
      !connectionId ||
      !this.runtime.config.gaia.avatarRoles.includes(agentId)
    )
      return false;
    const world = this.world();
    const presence = this.#presence(world, agentId);
    if (
      presence?.placeId !== ROOM ||
      (expected &&
        (expected.visitEpoch !== presence.visitEpoch ||
          expected.generation !== presence.generation)) ||
      this.runtime.home.generation(agentId) !== presence.generation
    )
      return false;
    return Boolean(
      world.db
        .prepare(
          "SELECT 1 FROM resident_door_occupancy WHERE agent_id=? AND generation=? AND visit_epoch=? AND connection_id=?",
        )
        .get(agentId, presence.generation, presence.visitEpoch, connectionId),
    );
  }

  /** @param {string} agentId @param {{requestId:string,kind:string}} input */
  request(agentId, { requestId, kind }) {
    if (!this.enabled || !["knock", "enter", "invite"].includes(kind))
      throw unavailable();
    const { runtime } = this;
    const world = /** @type {World} */ (runtime.gaia.worldFor(agentId));
    this.world();
    const generation = runtime.home.generation(agentId);
    const result = withImmediateTransaction(world.db, () => {
      const prior = this.#read(world, requestId);
      if (prior) {
        if (
          prior.agent_id !== agentId ||
          prior.generation !== generation ||
          prior.kind !== kind
        )
          throw unavailable();
        return this.status(agentId, requestId);
      }
      const settings = this.#settings(world);
      const connectionId = this.connectionId();
      const presence = this.#presence(world, agentId);
      if (
        !connectionId ||
        !presence ||
        !this.host
          .catalog()
          .some((/** @type {{id:string}} */ { id }) => id === agentId) ||
        (kind !== "invite" && presence.placeId !== PORCH) ||
        presence.placeId === ROOM ||
        (kind === "enter" && settings.mode !== "always") ||
        (kind === "knock" && settings.mode !== "welcome") ||
        (kind === "invite" && settings.mode === "off")
      )
        throw unavailable();
      const pending = this.#active(world).find(
        (row) =>
          row.agent_id === agentId &&
          row.generation === generation &&
          this.#current(world, row, settings, connectionId),
      );
      if (pending) throw unavailable();
      world.db
        .prepare(
          "INSERT INTO resident_door_requests VALUES(?,?,?,?,?,?,?,?,?,NULL)",
        )
        .run(
          requestId,
          agentId,
          generation,
          kind === "invite" ? null : presence.visitEpoch,
          settings.version,
          connectionId,
          kind,
          kind === "invite"
            ? "offered"
            : kind === "knock"
              ? "pending"
              : "accepted",
          runtime.now() + REQUEST_TTL,
        );
      return publicRequest(
        /** @type {DoorRequest} */ (this.#read(world, requestId)),
      );
    });
    this.host.notify();
    return result;
  }

  /** @param {string} requestId @param {(world:World,row:DoorRequest,settings:DoorSettings,connectionId:string|null)=>Decision} decide */
  #change(requestId, decide) {
    const world = this.world();
    const result = withImmediateTransaction(world.db, () => {
      const row = this.#read(world, requestId);
      if (!row) throw unavailable();
      const {
        status,
        porchEpoch = row.porch_epoch,
        receipt = row.receipt,
      } = decide(world, row, this.#settings(world), this.connectionId());
      if (
        status === row.status &&
        porchEpoch === row.porch_epoch &&
        receipt === row.receipt
      )
        return publicRequest(row);
      world.db
        .prepare(
          "UPDATE resident_door_requests SET status=?, porch_epoch=?, receipt=? WHERE id=?",
        )
        .run(status, porchEpoch, receipt, row.id);
      return publicRequest(
        /** @type {DoorRequest} */ (this.#read(world, row.id)),
      );
    });
    this.host.syncWorldRoom();
    this.host.notify();
    return result;
  }

  /** @param {string} agentId @param {{requestId:string,accept:boolean}} input */
  decide(agentId, { requestId, accept }) {
    return this.#change(requestId, (world, row, settings, connectionId) => {
      if (
        row.agent_id !== agentId ||
        row.kind !== "invite" ||
        this.runtime.home.generation(agentId) !== row.generation
      )
        throw unavailable();
      if (
        (!accept && row.status === "declined") ||
        (accept && row.status === "admitted")
      )
        return row;
      if (accept && row.status === "accepted") {
        if (!this.#current(world, row, settings, connectionId))
          throw unavailable();
        return row;
      }
      if (
        row.status !== "offered" ||
        !this.#current(world, row, settings, connectionId)
      )
        throw unavailable();
      if (!accept) return { status: "declined" };
      const presence = this.#presence(world, agentId);
      if (presence?.placeId !== PORCH) throw unavailable();
      return { status: "accepted", porchEpoch: presence.visitEpoch };
    });
  }

  /** @param {Confirmation & {accept:boolean}} input */
  answer({ requestId, accept, version, connectionId: fromClient }) {
    return this.#change(requestId, (world, row, settings, connectionId) => {
      if (
        fromClient !== connectionId ||
        version !== settings.version ||
        !this.#current(world, row, settings, connectionId)
      )
        throw unavailable();
      if (
        (accept && row.kind === "knock" && row.status === "accepted") ||
        (!accept && row.status === "declined")
      )
        return row;
      if (
        (accept && (row.kind !== "knock" || row.status !== "pending")) ||
        (!accept && !activeStates.includes(row.status))
      )
        throw unavailable();
      return { status: accept ? "accepted" : "declined" };
    });
  }

  /** @param {Confirmation} input */
  confirm({ requestId, connectionId: fromClient, version }) {
    return this.#change(requestId, (world, row, settings, connectionId) => {
      if (row.connection_id !== fromClient || row.version !== version)
        throw unavailable();
      if (row.status === "admitted") return row;
      if (
        !connectionId ||
        row.status !== "accepted" ||
        row.porch_epoch === null ||
        !this.#current(world, row, settings, connectionId)
      )
        throw unavailable();
      const moved = world.moveDoorResident(
        row.agent_id,
        row.generation,
        row.porch_epoch,
        "enter",
        row.id,
      );
      world.db
        .prepare(
          "INSERT OR REPLACE INTO resident_door_occupancy VALUES(?,?,?,?)",
        )
        .run(row.agent_id, row.generation, moved.visitEpoch, connectionId);
      return { status: "admitted", receipt: JSON.stringify(moved) };
    });
  }

  /** @param {{mode:string,connectionId:string,version:number}} input */
  setMode({ mode, connectionId, version }) {
    const world = this.world();
    withImmediateTransaction(world.db, () => {
      const current = this.#settings(world);
      if (
        connectionId !== this.connectionId() ||
        !connectionId ||
        !MODES.includes(mode)
      )
        throw unavailable();
      if (mode === current.mode) return;
      if (version !== current.version) throw unavailable();
      world.db
        .prepare("UPDATE resident_door SET mode=?, version=version+1")
        .run(mode);
      this.#invalidate(world, connectionId);
      if (mode === "off") this.#clearOccupancy(world, null);
    });
    this.host.syncWorldRoom();
    this.host.notify();
  }

  /** @param {{agentId:string,requestId:string,connectionId:string}} input */
  leave({ agentId, requestId, connectionId }) {
    const world = this.world();
    const receipt = withImmediateTransaction(world.db, () => {
      const prior = /** @type {ExitReceipt|undefined} */ (
        world.db
          .prepare("SELECT * FROM resident_door_exits WHERE id=?")
          .get(requestId)
      );
      if (prior) {
        if (prior.agent_id !== agentId || prior.connection_id !== connectionId)
          throw unavailable();
        return JSON.parse(prior.receipt);
      }
      if (
        !connectionId ||
        connectionId !== this.connectionId() ||
        !this.isHere(agentId)
      )
        throw unavailable();
      const { generation, visitEpoch } = world.residentPresence(agentId);
      const moved = world.moveDoorResident(
        agentId,
        generation,
        visitEpoch,
        "exit",
        requestId,
      );
      world.db
        .prepare("DELETE FROM resident_door_occupancy WHERE agent_id=?")
        .run(agentId);
      world.db
        .prepare("INSERT INTO resident_door_exits VALUES(?,?,?,?)")
        .run(requestId, agentId, connectionId, JSON.stringify(moved));
      return moved;
    });
    this.host.syncWorldRoom();
    this.host.notify();
    return receipt;
  }
}
