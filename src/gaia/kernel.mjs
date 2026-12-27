// @ts-check
import {
  connectLivingToHallNeighbors,
  connectLivingToRoom,
} from "./community-routes.mjs";
import { createHash, randomUUID } from "node:crypto";
import { issueWelcomeCoins } from "./resident-wallet.mjs";
import { ownerForBoundAvatar } from "./property-ownership.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import {
  RULES,
  RULE_VERSION,
  normalizeMoistureCommand,
  setPotMoisture,
} from "./ecology-pot.mjs";
import { CARE_RULE, Embodiment, normalizeAction } from "./embodiment.mjs";
import { worldEventPage } from "./event-page.mjs";
import { openWorldDatabase } from "./storage.mjs";
import { ensureFacilities } from "./society-items.mjs";
import { state } from "./society-state.mjs";
import {
  admitCultivatedTime,
  CULTIVATED_CALENDAR_JOB,
  settleCultivatedCalendar,
} from "./ecology-calendar-queue.mjs";
import { retireGenesisPot, genesisFixtureEnabled } from "./ecology-storage.mjs";
import { completeGrowth, STAGE_TRANSITION_RULE } from "./ecology-growth.mjs";
import {
  ADMIN_ROOM,
  PORCH,
  placeMessages,
  placeChatSummary,
  speechDelivery,
  adminSpeechQuota,
  updateAdminSpeechBudget,
  markSignals,
  pendingSignals,
  publicAdministratorReceipt,
  publishSpeech,
  residentPresence,
  residentsAt,
} from "./resident-signals.mjs";
import { rebuildExhibitionSchedules } from "./exhibitions.mjs";
import { nextWorldDeadline, settleWorldDeadline } from "./world-rules.mjs";
import { seedAstralSeasonal } from "./astral-seasonal.mjs";
import {
  astralCalendarWeather,
  recordAstralWeather,
  wakeAstralNpcs,
} from "./astral-town.mjs";

const MAX_BATCH = 1000;

/** @typedef {{id:string,logical_ms:number,target_ms:number,wall_high_ms:number,paused:number,rule_version:number}} WorldRow */
/** @typedef {{id:string,due_ms:number,rule:string,entity_id:string,cause_seq:number}} DueRow */
/** @typedef {import("./ecology-pot.mjs").Due} Due */
/** @typedef {import("./ecology-pot.mjs").PotCommand} PotCommand */

/** @param {number} value */
function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** @param {number} value */
function worldTime(value) {
  if (!nonNegativeInteger(value)) throw Error("GAIA_CLOCK_INVALID");
  return value;
}

/** @param {unknown} input */
function normalizeCommand(input) {
  if (
    !input ||
    typeof input !== "object" ||
    Object.getPrototypeOf(input) !== Object.prototype
  )
    throw Error("GAIA_COMMAND_INVALID");
  const fields = /** @type {Record<string,unknown>} */ (input);
  const { type, requestId } = fields;
  if (
    typeof requestId !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(requestId)
  )
    throw Error("GAIA_COMMAND_INVALID");
  if (type === "pause" || type === "resume") {
    if (
      Reflect.ownKeys(fields).length !== 2 ||
      !Object.hasOwn(fields, "type") ||
      !Object.hasOwn(fields, "requestId")
    )
      throw Error("GAIA_COMMAND_INVALID");
    return { type, requestId };
  }
  return { ...normalizeMoistureCommand(fields), requestId };
}

export class WorldKernel {
  #embodiment;
  #islandLabels;
  /** @type {()=>import("./resident-signals.mjs").AdminBudgetPolicy} */
  #adminBudget = () => ({ maxTurns: 6, refreshMinutes: 10 });
  /** @type {import("./ecology-calendar-queue.mjs").CultivatedCalendarRuntime|undefined} */
  #cultivatedCalendar;
  /** @type {any} */ exhibitionRuntime;

  /** @param {string} file @param {{clock?:()=>number,batchSize?:number,create?:boolean,readOnly?:boolean,expectedWorldId?:string,personalHistory?:import("node:sqlite").DatabaseSync}} [options] */
  constructor(
    file,
    {
      clock = Date.now,
      batchSize = 32,
      create = false,
      readOnly = false,
      expectedWorldId,
      personalHistory,
    } = {},
  ) {
    if (
      typeof clock !== "function" ||
      !nonNegativeInteger(batchSize) ||
      !batchSize ||
      batchSize > MAX_BATCH
    )
      throw Error("GAIA_OPTIONS_INVALID");
    this.db = openWorldDatabase(file, { create, readOnly, expectedWorldId });
    try {
      if (!readOnly) {
        retireGenesisPot(this.db, personalHistory);
        withImmediateTransaction(this.db, () =>
          rebuildExhibitionSchedules(this.db),
        );
      }
      // Older read-only snapshots keep their original schema.
      this.#islandLabels =
        !readOnly ||
        Boolean(
          this.db
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='habitat_world_islands'",
            )
            .get(),
        );
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.clock = clock;
    this.batchSize = batchSize;
    this.#embodiment = new Embodiment(this.db, {
      islandLabels: this.#islandLabels,
      event: (at, type, fields) => this.#event(at, type, fields),
      schedule: (due, causeSeq) => this.#schedule(due, causeSeq),
      setMoisture: (at, target, moist, fields) =>
        this.#changeMoisture(
          at,
          { type: "set-moisture", target, moist },
          fields,
        ).eventSeq,
    });
  }

  /** @param {import("./ecology-calendar-queue.mjs").CultivatedCalendarRuntime} environment */
  bindCultivatedCalendar(environment) {
    this.#cultivatedCalendar = environment;
  }

  cultivatedCalendarBound() {
    return this.#cultivatedCalendar !== undefined;
  }

  close() {
    this.db.close();
  }

  /** @param {string} [worldId] */
  initialize(worldId) {
    return withImmediateTransaction(this.db, () => {
      if (this.#findWorld()) return this.#snapshot();
      this.db
        .prepare(
          "INSERT INTO world(id,logical_ms,target_ms,wall_high_ms,paused,rule_version) VALUES(?,0,0,?,0,?)",
        )
        .run(worldId ?? randomUUID(), worldTime(this.clock()), RULE_VERSION);
      this.db.exec(`
        INSERT INTO places(id,access,owner) VALUES('room','private','admin'),('garden','public',NULL);
        INSERT INTO connections(from_id,to_id) VALUES('room','garden'),('garden','room');
      `);
      this.#event(0, "world.initialized");
      return this.#snapshot();
    });
  }

  setupCommunity() {
    return withImmediateTransaction(this.db, () => {
      const world = this.#world();
      this.db.exec(`
        INSERT OR IGNORE INTO places(id,access) VALUES
          ('hall','public'),('living','public'),('admin-room','administrator');
        INSERT OR IGNORE INTO connections(from_id,to_id) VALUES
          ('admin-room','hall');
        INSERT OR IGNORE INTO connections(from_id,to_id) VALUES
          ('garden','hall'),('hall','garden'),('hall','living'),('living','hall');
        DELETE FROM connections WHERE
          (from_id='garden' AND to_id IN (SELECT room_id FROM avatars UNION SELECT 'room'))
          OR (to_id='garden' AND from_id IN (SELECT room_id FROM avatars UNION SELECT 'room'));
        INSERT OR IGNORE INTO connections(from_id,to_id) SELECT 'hall',room_id FROM avatars;
        INSERT OR IGNORE INTO connections(from_id,to_id) SELECT room_id,'hall' FROM avatars;
      `);
      const study = this.db
        .prepare(
          "INSERT OR IGNORE INTO places(id,access) VALUES('study','public')",
        )
        .run();
      if (
        this.db
          .prepare("SELECT 1 FROM places WHERE id='study' AND access='public'")
          .get()
      ) {
        this.db.exec(
          `INSERT OR IGNORE INTO connections(from_id,to_id) VALUES ('living','study'),('study','living');`,
        );
      }
      if (study.changes)
        this.#event(world.logical_ms, "habitat.study-opened", {
          placeId: "study",
        });
      connectLivingToHallNeighbors(this.db);
      for (const { room_id } of this.db
        .prepare("SELECT room_id FROM avatars")
        .all())
        connectLivingToRoom(this.db, String(room_id));
      ensureFacilities(state(this));
    });
  }

  status() {
    return this.readSnapshot(() => this.#snapshot());
  }

  clockState() {
    return this.#clockState(this.#world());
  }

  /** Admit a wall sample without settling native deadlines. @param {number} now */
  sampleTime(now) {
    return withImmediateTransaction(this.db, () =>
      this.#clockState(this.#sampleClock(this.#world(), now)),
    );
  }

  /** @param {WorldRow} world */
  #clockState(world) {
    return {
      worldId: world.id,
      logicalMs: world.logical_ms,
      targetMs: world.target_ms,
      paused: Boolean(world.paused),
    };
  }

  /** Host provisioning only. Model input never supplies agentId. @param {string} agentId @param {string} [generation] */
  bindAvatar(agentId, generation) {
    return withImmediateTransaction(this.db, () => {
      const result = this.#embodiment.bind(this.#world(), agentId, generation);
      ownerForBoundAvatar(this.db, result.avatarId);
      issueWelcomeCoins(this.db, result.avatarId);
      return result;
    });
  }

  /** @param {(id:string)=>boolean} departed */
  releaseResidents(departed) {
    return withImmediateTransaction(this.db, () =>
      this.#embodiment.releaseResidents(this.#world(), departed),
    );
  }

  /** @param {string} agentId */
  residentPresence(agentId) {
    return this.readSnapshot(() =>
      residentPresence(this.db, this.#world().id, agentId),
    );
  }

  /** @param {string} agentId */
  residentTraveling(agentId) {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM astral_avatar_journeys j
      JOIN avatars a ON a.entity_id=j.avatar WHERE a.agent_id=?`,
        )
        .get(agentId),
    );
  }

  /** @param {string} placeId */
  residentsAt(placeId) {
    return residentsAt(this.db, placeId);
  }

  /** @param {string} agentId @param {string} generation @param {number} [limit] @param {Parameters<typeof pendingSignals>[4]} [options] */
  pendingResidentSignals(agentId, generation, limit = 50, options = {}) {
    return pendingSignals(this.db, agentId, generation, limit, options);
  }

  /** @param {string} agentId @param {string} generation @param {{after?:number,afterAdministrator?:number,limit?:number,unarchived?:boolean}} [options] */
  presentedResidentSpeech(
    agentId,
    generation,
    {
      after = 0,
      afterAdministrator = after,
      limit = 50,
      unarchived = false,
    } = {},
  ) {
    return pendingSignals(this.db, agentId, generation, limit, {
      after,
      afterAdministrator,
      presented: true,
      unarchived,
    }).heard;
  }

  /** @param {string} agentId @param {string} generation @param {number[]} signalIds @param {import("./resident-signals.mjs").DeliveryState} state */
  markResidentSignals(agentId, generation, signalIds, state) {
    return withImmediateTransaction(this.db, () =>
      markSignals(this.db, agentId, generation, signalIds, state),
    );
  }

  recoverResidentSignalSubmissions() {
    this.db.exec(
      "UPDATE resident_signals SET state='unknown' WHERE state='submitting'",
    );
  }

  /** @param {()=>import("./resident-signals.mjs").AdminBudgetPolicy} policy */
  configureAdminSpeechBudget(policy) {
    this.#adminBudget = policy;
  }

  /** Owner interactions refresh the same durable quota as owner speech. */
  refillAdminSpeechBudget() {
    return withImmediateTransaction(this.db, () =>
      updateAdminSpeechBudget(this.db, this.clock(), this.#adminBudget(), true),
    );
  }

  /** @param {import("./resident-signals.mjs").ResidentPresence} presence @param {import("./resident-signals.mjs").Speech} speech @param {()=>void} [authorize] @param {number[]} [backupFor] @param {string} [frameworkSpeechTurnId] */
  publishResidentSpeech(
    presence,
    speech,
    authorize = () => {},
    backupFor = [],
    frameworkSpeechTurnId,
  ) {
    return withImmediateTransaction(this.db, () =>
      publishSpeech(
        this.db,
        this.#world(),
        speech,
        presence,
        worldTime(this.clock()),
        () => {
          authorize();
          if (presence.placeId === ADMIN_ROOM)
            updateAdminSpeechBudget(
              this.db,
              this.clock(),
              this.#adminBudget(),
              false,
            );
        },
        { backupFor, frameworkSpeechTurnId },
      ),
    );
  }

  /** @param {import("./resident-signals.mjs").Speech} speech @param {()=>void} authorize */
  publishAdministratorSpeech(speech, authorize) {
    return withImmediateTransaction(this.db, () =>
      publishSpeech(
        this.db,
        this.#world(),
        speech,
        null,
        worldTime(this.clock()),
        () => {
          authorize();
          updateAdminSpeechBudget(
            this.db,
            this.clock(),
            this.#adminBudget(),
            true,
          );
        },
      ),
    );
  }

  /** @param {string} placeId @param {import("./resident-signals.mjs").Speech} speech
   * @param {(residents:import("./resident-signals.mjs").Resident[])=>import("./resident-signals.mjs").Resident[]} chooseFloor */
  publishAdministratorPlaceSpeech(placeId, speech, chooseFloor) {
    return withImmediateTransaction(this.db, () => {
      const now = worldTime(this.clock());
      const worldReceipt = publishSpeech(
        this.db,
        this.#world(),
        { ...speech, placeId },
        null,
        now,
        () => {
          if (placeId === ADMIN_ROOM)
            updateAdminSpeechBudget(this.db, now, this.#adminBudget(), true);
        },
        { chooseFloor },
      );
      return { worldReceipt, delivery: speechDelivery(this.db, worldReceipt) };
    });
  }

  /** @param {string} agentId @param {string} generation @param {number[]} ids */
  acknowledgeResidentArchive(agentId, generation, ids) {
    const update = this.db.prepare(`UPDATE resident_signals SET archived=1
      WHERE listener_agent=? AND listener_generation=? AND event_seq=? AND state='presented'`);
    withImmediateTransaction(this.db, () => {
      for (const id of ids) update.run(agentId, generation, id);
    });
  }

  /** @param {string} agentId @param {string} generation @param {number} eventSeq */
  attemptResidentFloor(agentId, generation, eventSeq) {
    this.db
      .prepare(
        `UPDATE resident_signals SET priority_attempted=1
      WHERE listener_agent=? AND listener_generation=? AND event_seq=?`,
      )
      .run(agentId, generation, eventSeq);
  }

  /** @param {string} placeId @param {number} eventSeq @param {import("./resident-signals.mjs").Resident|undefined} backup */
  residentBackupAnswered(placeId, eventSeq, backup) {
    if (!backup) return false;
    // A speech from an ordinary turn must not finish an unanswered backup opportunity.
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM events e
          JOIN resident_signals s ON s.listener_id=e.entity_id AND s.event_seq=?
          JOIN resident_speech m ON m.event_seq=e.seq AND m.sender_generation=s.listener_generation
          WHERE e.place_id=? AND e.type='resident.spoke' AND e.seq>s.event_seq
          AND s.listener_agent=? AND s.listener_generation=? AND s.listener_epoch=?
          AND s.priority_attempted=1
          AND json_extract(e.payload,'$.speakerVisitEpoch')=s.listener_epoch
          AND EXISTS (SELECT 1 FROM json_each(e.payload,'$.backupFor') WHERE value=s.event_seq)
          LIMIT 1`,
        )
        .get(
          eventSeq,
          placeId,
          backup.agentId,
          backup.generation,
          backup.visitEpoch,
        ),
    );
  }

  /** @param {string} placeId @param {number} eventSeq */
  residentFloorState(placeId, eventSeq) {
    const answered = this.db
      .prepare(
        `SELECT 1 FROM events e JOIN resident_speech m ON m.event_seq=e.seq
      WHERE e.place_id=? AND e.type='resident.spoke' AND e.seq>? AND m.sender_id<>'' LIMIT 1`,
      )
      .get(placeId, eventSeq);
    const attempted = this.db
      .prepare(
        `SELECT listener_agent AS agentId FROM resident_signals
      WHERE event_seq=? AND (priority_attempted=1 OR state<>'pending')`,
      )
      .all(eventSeq);
    return {
      answered: Boolean(answered),
      attempted: new Set(attempted.map(({ agentId }) => agentId)),
    };
  }

  /** @param {string} placeId @param {{after?:number,before?:number,limit:number}} page */
  placeChat(placeId, { after, before, limit }) {
    return this.readSnapshot(() => {
      if (!this.db.prepare("SELECT 1 FROM places WHERE id=?").get(placeId))
        throw Error("GAIA_TARGET_UNAVAILABLE");
      return {
        worldId: this.#world().id,
        placeId,
        latestSeq: placeChatSummary(this.db, placeId)?.lastSeq ?? 0,
        residents: this.residentsAt(placeId),
        messages: placeMessages(
          this.db,
          placeId,
          after ?? 0,
          limit,
          before,
          after !== undefined,
        ),
      };
    });
  }

  /** @param {string} requestId @returns {import("./resident-signals.mjs").SpeechReceipt|undefined} */
  administratorSpeechStatus(requestId) {
    const row = this.db
      .prepare("SELECT result FROM resident_admin_receipts WHERE request_id=?")
      .get(requestId);
    return row && publicAdministratorReceipt(row.result);
  }

  /** @param {number} after @param {number} limit */
  administratorRoom(after = 0, limit = 100) {
    if (
      !nonNegativeInteger(after) ||
      !nonNegativeInteger(limit) ||
      limit < 1 ||
      limit > 500
    )
      throw Error("GAIA_EVENT_PAGE_INVALID");
    return this.readSnapshot(() => ({
      worldId: this.#world().id,
      residents: this.residentsAt(ADMIN_ROOM),
      quota: adminSpeechQuota(this.db, this.clock(), this.#adminBudget()),
      messages: placeMessages(this.db, ADMIN_ROOM, after, limit),
    }));
  }

  /**
   * Native admission validates and stores its ticket in the same transaction.
   * @param {string} agentId @param {string} generation @param {number} expectedVisitEpoch
   * @param {"enter"|"exit"} direction @param {string} requestId
   */
  moveDoorResident(
    agentId,
    generation,
    expectedVisitEpoch,
    direction,
    requestId,
  ) {
    if (!this.db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
    const world = this.#world();
    const current = residentPresence(this.db, world.id, agentId);
    const [from, to] =
      direction === "enter" ? [PORCH, ADMIN_ROOM] : [ADMIN_ROOM, PORCH];
    if (
      current.generation !== generation ||
      current.visitEpoch !== expectedVisitEpoch ||
      current.placeId !== from
    )
      throw Error("GAIA_VERSION_CONFLICT");
    const eventSeq = this.#embodiment.moveDoorResident(
      world,
      agentId,
      to,
      requestId,
    );
    return {
      ...residentPresence(this.db, world.id, agentId),
      requestId,
      action: "move",
      status: "succeeded",
      logicalMs: world.logical_ms,
      eventSeq,
    };
  }

  /** @param {string} placeId */
  privateRoom(placeId) {
    return this.#embodiment.privateRoom(placeId);
  }

  /** @param {string} agentId @param {boolean} [unpresented] */
  roomKnocks(agentId, unpresented) {
    return this.#embodiment.roomKnocks(agentId, unpresented);
  }

  /** @param {string} roomId @param {ReturnType<Embodiment["roomKnocks"]>} knocks */
  markRoomKnocksPresented(roomId, knocks) {
    const update = this.db.prepare(`
      UPDATE private_room_knocks SET presented=1
      WHERE room_id=? AND guest_agent_id=? AND guest_generation=? AND request_id=?
    `);
    withImmediateTransaction(this.db, () => {
      for (const { guestAgentId, guestGeneration, requestId } of knocks)
        update.run(roomId, guestAgentId, guestGeneration, requestId);
    });
  }

  /** @param {string} agentId */
  observe(agentId) {
    return this.observeWith(agentId, (view) => view);
  }

  /** @template T
   * @param {string} agentId
   * @param {(view: ReturnType<Embodiment["observe"]>)=>T} project
   */
  observeWith(agentId, project) {
    return this.readSnapshot(() =>
      project(this.#embodiment.observe(this.#world(), agentId)),
    );
  }

  /** @param {string} agentId @param {unknown} request
   * @param {import("./embodiment.mjs").RoomPolicy} [policy]
   */
  act(
    agentId,
    request,
    policy = { current: () => true, canAnswer: () => true },
  ) {
    const action = normalizeAction(request);
    const result = withImmediateTransaction(this.db, () => {
      const world = this.#world();
      const avatar = this.#embodiment.requireAvatar(agentId);
      if (
        this.db
          .prepare(
            "SELECT 1 FROM habitat_requests WHERE avatar_id=? AND request_id=?",
          )
          .get(avatar.id, action.requestId)
      )
        throw Error("GAIA_REQUEST_CONFLICT");
      const replay = this.#embodiment.replay(avatar, action);
      if (replay.result) return replay.result;
      this.#sampleClock(world);
      if (!this.#settleBeforeMutation(world)) return null;
      return this.#embodiment.act(
        world,
        agentId,
        this.#embodiment.requireAvatar(agentId),
        action,
        replay.digest,
        policy,
      );
    });
    if (!result) throw Error("GAIA_BACKLOG_PENDING");
    return result;
  }

  /** @param {string} agentId @param {string} requestId */
  actionStatus(agentId, requestId) {
    return this.readSnapshot(() =>
      this.#embodiment.actionStatus(this.#world(), agentId, requestId),
    );
  }

  /**
   * Keep the read-only projection on one committed version across tables.
   * @template T @param {()=>T} read @returns {T}
   */
  readSnapshot(read) {
    if (this.db.isTransaction) return read();
    this.db.exec("BEGIN");
    try {
      const result = read();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  events(after = 0, limit = 100) {
    this.#world();
    return worldEventPage(this.db, after, limit);
  }

  /** @param {string} agentId @param {number} after @param {number} limit
   * @template T
   * @param {(view:ReturnType<Embodiment["observe"]>)=>string[]} selectEntities
   * @param {(page:{events:any[],nextAfter:number},view:ReturnType<Embodiment["observe"]>)=>T} [projectPage]
   */
  visibleEvents(agentId, after, limit, selectEntities, projectPage) {
    return this.observeWith(agentId, (view) => {
      const visible = new Set([view.avatar.id, ...selectEntities(view)]);
      const pages = this.events(after, limit);
      const events = pages
        .filter(
          (event) =>
            typeof event.type === "string" &&
            !event.type.startsWith("society.") &&
            !event.type.startsWith("creation.") &&
            !event.type.startsWith("resident.") &&
            ![
              "astral.npc-reserved",
              "astral.npc-reservation-waiting",
              "astral.npc-traded",
              "astral.npc-addressed",
              "astral.bird-fed",
              "astral.animal-fed",
              "astral.spring-soaked",
              "astral.book-browsed",
              "astral.cove-listened",
            ].includes(event.type) &&
            (event.type !== "astral.npc-hold-ready" ||
              event.entityId === view.avatar.id) &&
            event.placeId === view.place.id &&
            (event.entityId === null ||
              visible.has(/** @type {string} */ (event.entityId))),
        )
        .map(({ seq, atMs, type, entityId, placeId, causeSeq }) => ({
          seq,
          atMs,
          type,
          entityId,
          placeId,
          causeSeq,
        }));
      const page = { events, nextAfter: Number(pages.at(-1)?.seq ?? after) };
      return projectPage ? projectPage(page, view) : page;
    });
  }

  /** @param {number} [now] */
  advance(now) {
    return withImmediateTransaction(this.db, () => {
      const world = this.#sampleClock(this.#world(), now);
      const { processed, backlogged } = this.#advanceRules(world);
      return {
        logicalMs: world.logical_ms,
        targetMs: world.target_ms,
        backlogMs: world.target_ms - world.logical_ms,
        processed,
        backlogged,
        paused: Boolean(world.paused),
      };
    });
  }

  /** @param {unknown} principal @param {unknown} input */
  command(principal, input) {
    if (principal !== "admin") throw Error("GAIA_COMMAND_DENIED");
    const command = normalizeCommand(input);
    const { requestId, type } = command;
    const digest = createHash("sha256")
      .update(JSON.stringify(command))
      .digest("hex");
    const result = withImmediateTransaction(this.db, () => {
      const world = this.#world();
      const existing = this.db
        .prepare("SELECT digest,result FROM receipts WHERE request_id=?")
        .get(requestId);
      if (existing) {
        if (existing.digest !== digest) throw Error("GAIA_REQUEST_CONFLICT");
        return JSON.parse(/** @type {string} */ (existing.result));
      }

      this.#sampleClock(world);
      const execution =
        "target" in command
          ? this.#applyEntityCommand(world, command)
          : this.#setPaused(world, type, requestId);
      // Progress up to this wall sample remains committed even if the entity
      // command conflicts; a caller must see the newly settled world on retry.
      const error = "error" in execution ? execution.error : undefined;
      if (error === "GAIA_BACKLOG_PENDING") return execution;
      const receipt = error
        ? { requestId, status: "rejected", ...execution }
        : { requestId, status: "applied", ...execution };
      this.db
        .prepare("INSERT INTO receipts(request_id,digest,result) VALUES(?,?,?)")
        .run(requestId, digest, JSON.stringify(receipt));
      return receipt;
    });
    if (result.error) throw Error(result.error);
    return result;
  }

  #findWorld() {
    return /** @type {WorldRow|undefined} */ (
      this.db.prepare("SELECT * FROM world LIMIT 1").get()
    );
  }

  #world() {
    const world = this.#findWorld();
    if (!world) throw Error("GAIA_NOT_INITIALIZED");
    return world;
  }

  #snapshot() {
    const world = this.#world();
    const schemaVersion = Number(
      this.db.prepare("PRAGMA user_version").get()?.user_version,
    );
    const unifiedGrowth = schemaVersion >= 6;
    const pendingRules = this.db.prepare(
      `SELECT id,rule,due_ms AS dueMs,entity_id AS entityId,cause_seq AS causeSeq FROM scheduled_rules
      ${unifiedGrowth ? "WHERE blocked=0 AND (growth_source IS NULL OR growth_source='genesis' OR rule=?)" : ""}
      ORDER BY due_ms,id`,
    );
    return {
      worldId: world.id,
      logicalMs: world.logical_ms,
      targetMs: world.target_ms,
      wallHighMs: world.wall_high_ms,
      paused: Boolean(world.paused),
      backlogMs: world.target_ms - world.logical_ms,
      backlogged: Boolean(
        nextWorldDeadline(this.db, schemaVersion)(
          world.logical_ms,
          world.target_ms,
        ),
      ),
      ruleVersion: world.rule_version,
      places: this.db
        .prepare(
          this.#islandLabels
            ? `SELECT p.id,p.access,p.owner,i.label FROM places p
              LEFT JOIN habitat_world_islands i ON i.place_id=p.id ORDER BY p.id`
            : "SELECT id,access,owner,NULL AS label FROM places ORDER BY id",
        )
        .all()
        .map(({ label, ...place }) =>
          label === null ? place : { ...place, label },
        ),
      connections: this.db
        .prepare(
          "SELECT from_id AS fromId,to_id AS toId FROM connections ORDER BY from_id,to_id",
        )
        .all(),
      entities: this.db
        .prepare(
          "SELECT id,place_id AS placeId,kind,version,state,owner,container_id AS containerId FROM entities ORDER BY id",
        )
        .all()
        .map((entity) => ({
          ...entity,
          state: JSON.parse(/** @type {string} */ (entity.state)),
        })),
      pendingRules: unifiedGrowth
        ? pendingRules.all(STAGE_TRANSITION_RULE)
        : pendingRules.all(),
    };
  }

  /** @param {WorldRow} world @param {number} [now] */
  #sampleClock(world, now = this.clock()) {
    const wallHighMs = Math.max(worldTime(now), world.wall_high_ms);
    const elapsed = world.paused ? 0 : wallHighMs - world.wall_high_ms;
    const targetMs = worldTime(world.target_ms + elapsed);
    if (wallHighMs !== world.wall_high_ms)
      this.db
        .prepare("UPDATE world SET wall_high_ms=?,target_ms=? WHERE id=?")
        .run(wallHighMs, targetMs, world.id);
    Object.assign(world, { wall_high_ms: wallHighMs, target_ms: targetMs });
    // An upgraded world enables seasonal records at the admitted present,
    // even when its older deadlines still need to catch up.
    seedAstralSeasonal(this.db, targetMs);
    if (this.#cultivatedCalendar)
      admitCultivatedTime(this.db, {
        targetMs,
        logicalMs: world.logical_ms,
        running: this.#cultivatedCalendar.running(),
        wallMs: wallHighMs,
      });
    return world;
  }

  /** @param {WorldRow} world */
  #advanceRules(world) {
    const next = nextWorldDeadline(this.db);
    let due = next(world.logical_ms, world.target_ms);
    if (world.paused) return { processed: 0, backlogged: Boolean(due) };
    if (world.rule_version !== RULE_VERSION)
      throw Error("GAIA_RULE_VERSION_UNSUPPORTED");
    let processed = 0;
    let settledAt = world.logical_ms;
    while (due && processed < this.batchSize) {
      if (due.kind === "native") {
        const native = /** @type {DueRow} */ (
          this.db
            .prepare("SELECT * FROM scheduled_rules WHERE id=?")
            .get(due.id)
        );
        this.#executeRule(native, settledAt);
      } else if (
        due.kind === "cultivated" &&
        due.id === CULTIVATED_CALENDAR_JOB
      ) {
        if (!this.#cultivatedCalendar) throw Error("GAIA_RULE_STATE_INVALID");
        const market = this.db.prepare("SELECT 1 FROM astral_market").get();
        const previousWeather = market ? astralCalendarWeather(this.db) : null;
        settleCultivatedCalendar(
          this.db,
          due.dueMs,
          this.#cultivatedCalendar.settle,
        );
        if (market) {
          const weather = astralCalendarWeather(this.db);
          if (settledAt <= due.dueMs)
            recordAstralWeather(this.db, due.dueMs, previousWeather, weather);
          if (previousWeather !== weather)
            wakeAstralNpcs(this.db, Math.max(settledAt, due.dueMs));
        }
      } else if (due.kind === "astral-journey") {
        this.#embodiment.finishJourney(
          world,
          due.id,
          Math.max(settledAt, due.dueMs),
        );
      } else {
        // A world created by an older runner can contain a late extension
        // deadline. Recover it without backdating a newly committed event.
        settleWorldDeadline(
          {
            db: this.db,
            worldId: world.id,
            now: Math.max(settledAt, due.dueMs),
            exhibitionRuntime: this.exhibitionRuntime,
            paused: false,
          },
          due.kind,
          due.id,
        );
      }
      settledAt = Math.max(settledAt, due.dueMs);
      due = next(settledAt, world.target_ms);
      processed++;
    }
    // A timestamp can span batches, so the explicit backlog marker accompanies
    // the time difference even when logical and target share that timestamp.
    world.logical_ms = due ? settledAt : world.target_ms;
    this.db
      .prepare("UPDATE world SET logical_ms=? WHERE id=?")
      .run(world.logical_ms, world.id);
    return { processed, backlogged: Boolean(due) };
  }

  /** Inside an action's writer transaction, after its idempotency lookup. */
  settleActionTime() {
    if (!this.db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
    return this.#settleBeforeMutation(this.#sampleClock(this.#world()));
  }

  /** @param {WorldRow} world @param {string} type @param {string} requestId */
  #setPaused(world, type, requestId) {
    const paused = type === "pause";
    // Commit the active prefix before closing the world's clock. An unfinished
    // batch remains retryable under the same request ID.
    if (
      paused &&
      !world.paused &&
      this.#cultivatedCalendar &&
      !this.#settleBeforeMutation(world)
    )
      return { error: "GAIA_BACKLOG_PENDING" };
    this.db
      .prepare("UPDATE world SET paused=? WHERE id=?")
      .run(Number(paused), world.id);
    return {
      eventSeq: this.#event(
        world.logical_ms,
        paused ? "world.paused" : "world.resumed",
        {
          requestId,
          payload: { changed: Boolean(world.paused) !== paused },
        },
      ),
    };
  }

  /** @param {WorldRow} world */
  #settleBeforeMutation(world) {
    if (world.rule_version !== RULE_VERSION)
      throw Error("GAIA_RULE_VERSION_UNSUPPORTED");
    const { backlogged } = this.#advanceRules(world);
    return !backlogged && world.logical_ms === world.target_ms;
  }

  /** @param {WorldRow} world @param {PotCommand & {requestId:string}} command */
  #applyEntityCommand(world, command) {
    if (!this.#settleBeforeMutation(world))
      return { error: "GAIA_BACKLOG_PENDING" };
    const entity = this.db
      .prepare(
        "SELECT id,version FROM entities WHERE id=? AND kind IN ('plant','potted-plant')",
      )
      .get(command.target);
    if (!entity) return { error: "GAIA_TARGET_UNAVAILABLE" };
    if (command.expectedVersion !== entity.version)
      return { error: "GAIA_VERSION_CONFLICT" };
    if (this.#embodiment.targetBusy(command.target))
      return { error: "GAIA_ACTIVITY_BUSY" };
    return this.#changeMoisture(world.logical_ms, command, {
      requestId: command.requestId,
    });
  }

  /** @param {number} at @param {Pick<PotCommand,"type"|"target"|"moist">} command
   * @param {import("./embodiment.mjs").EventFields} fields
   */
  #changeMoisture(at, command, fields) {
    const entity = this.#entity(command.target);
    if (entity.kind === "plant" && !genesisFixtureEnabled(this.db))
      throw Error("GAIA_TARGET_UNAVAILABLE");
    const change = setPotMoisture(command, entity, at);
    const entityVersion = this.#writeEntity(entity, change.state);
    const related =
      change.relatedDueId === undefined
        ? undefined
        : this.db
            .prepare("SELECT cause_seq FROM scheduled_rules WHERE id=?")
            .get(change.relatedDueId);
    const last = this.db
      .prepare(
        "SELECT seq FROM events WHERE entity_id=? ORDER BY seq DESC LIMIT 1",
      )
      .get(entity.id);
    const eventSeq = this.#event(at, change.type, {
      ...fields,
      entityId: entity.id,
      causeSeq:
        fields.causeSeq ??
        /** @type {number|undefined} */ (last?.seq ?? related?.cause_seq) ??
        null,
      payload: { ...change.payload, ...fields.payload, entityVersion },
    });
    // A changed precondition gets its own link without rescheduling the deadline.
    if (related && change.rebindCause && change.relatedDueId)
      this.db
        .prepare("UPDATE scheduled_rules SET cause_seq=? WHERE id=?")
        .run(eventSeq, change.relatedDueId);
    if (change.next) this.#schedule(change.next, eventSeq);
    return { eventSeq, entityVersion };
  }

  /** @param {string} id @returns {import("./ecology-pot.mjs").Entity} */
  #entity(id) {
    const row =
      /** @type {{id:string,kind:string,version:number,state:string}|undefined} */ (
        this.db
          .prepare("SELECT id,kind,version,state FROM entities WHERE id=?")
          .get(id)
      );
    if (!row) throw Error("GAIA_RULE_STATE_INVALID");
    const state = JSON.parse(row.state);
    if (!state || typeof state !== "object" || Array.isArray(state))
      throw Error("GAIA_RULE_STATE_INVALID");
    return { ...row, state };
  }

  /** @param {import("./ecology-pot.mjs").Entity} entity @param {Record<string,unknown>} state */
  #writeEntity(entity, state) {
    const version = entity.version + 1;
    this.db
      .prepare("UPDATE entities SET state=?,version=? WHERE id=?")
      .run(JSON.stringify(state), version, entity.id);
    return version;
  }

  /** @param {Due} due @param {number} causeSeq */
  #schedule(due, causeSeq) {
    this.db
      .prepare(
        "INSERT INTO scheduled_rules(id,rule,due_ms,entity_id,cause_seq,growth_source) VALUES(?,?,?,?,?,CASE WHEN ?='plant.grow@1' THEN 'genesis' WHEN ?=? THEN 'cultivated' END) ON CONFLICT(id) DO NOTHING",
      )
      .run(
        due.id,
        due.rule,
        worldTime(due.dueMs),
        due.entityId,
        causeSeq,
        due.rule,
        due.rule,
        STAGE_TRANSITION_RULE,
      );
  }

  /** @param {DueRow} due @param {number} logicalMs */
  #executeRule(due, logicalMs) {
    if (due.due_ms < logicalMs) throw Error("GAIA_RULE_STATE_INVALID");
    if (due.rule === CARE_RULE) {
      this.#embodiment.complete(
        due.id,
        due.entity_id,
        due.due_ms,
        due.cause_seq,
      );
      return;
    }
    const evaluate = RULES.get(due.rule);
    if (!evaluate || !genesisFixtureEnabled(this.db))
      throw Error("GAIA_RULE_VERSION_UNSUPPORTED");
    const entity = this.#entity(due.entity_id);
    const result = evaluate(entity, due.due_ms);
    const eventSeq = completeGrowth(
      this.db,
      { id: due.id, entityId: entity.id, state: result.state },
      (entityVersion) =>
        this.#event(due.due_ms, result.type, {
          entityId: entity.id,
          causeSeq: due.cause_seq,
          rule: due.rule,
          payload:
            entityVersion === undefined
              ? result.payload
              : { ...result.payload, entityVersion },
        }),
    );
    if (result.next) this.#schedule(result.next, eventSeq);
  }

  /** @param {number} atMs @param {string} type
   * @param {{entityId?:string|null,placeId?:string|null,causeSeq?:number|null,requestId?:string|null,rule?:string|null,payload?:Record<string,unknown>}} [event]
   */
  #event(
    atMs,
    type,
    {
      entityId = null,
      placeId = null,
      causeSeq = null,
      requestId = null,
      rule = null,
      payload = {},
    } = {},
  ) {
    const row = this.db
      .prepare(
        "INSERT INTO events(at_ms,type,entity_id,place_id,cause_seq,request_id,rule,payload) VALUES(?,?,?,COALESCE(?,(SELECT place_id FROM entities WHERE id=?)),?,?,?,?)",
      )
      .run(
        atMs,
        type,
        entityId,
        placeId,
        entityId,
        causeSeq,
        requestId,
        rule,
        JSON.stringify(payload),
      );
    return Number(row.lastInsertRowid);
  }
}
