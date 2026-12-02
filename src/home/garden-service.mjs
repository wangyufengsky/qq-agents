// @ts-check
import { gardenRuleTables } from "../gaia/ecology-rule-tables.mjs";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  checkCultivatedFertilizer,
  cultivatedHarvestState,
  seedPriceForPlanting,
  sowCultivatedPlant,
  waterCultivatedPlant,
} from "../gaia/ecology-care.mjs";
import { canonical } from "../backends/session-contract.mjs";
import { GardenGifts, giftActions, isGiftAction } from "./garden-items.mjs";
import { GardenJournal, gardenPlantRef } from "./garden-journal.mjs";
import {
  boardNotes,
  gardenRumors,
  unlockGardenRumor,
  writeBoardNote,
} from "./garden-companion.mjs";
import { GardenAlmanac } from "./garden-almanac.mjs";
import {
  buildGardenFacility,
  gardenFacilityId,
  gardenForecastHint,
  hasGardenFacility,
  viewGardenFacilities,
} from "./garden-facilities.mjs";
import { addGardenHarvest } from "../gaia/property-economy.mjs";
import { GardenClock } from "./garden-clock.mjs";
import { GardenCalendar } from "./garden-calendar.mjs";
import { LegacyGardenState } from "./garden-state-port.mjs";
import { memoryPresets } from "./garden-memory-rules.mjs";
import { tablePresets } from "./garden-table-rules.mjs";
import { explorerPresets } from "./garden-explorer-rules.mjs";
import { legacyEvents, withStoryEvents } from "./garden-event-rules.mjs";
import {
  cropId,
  DAY,
  explorerPlantView,
  gardenHarvestMeta,
  perillaVariants,
  LAMBS_EAR,
  lambsEarLeafShape,
  RATTLE_PEA,
  rattlePeaCount,
  HOUR,
  defaultGardenSettings,
  gardenSettings,
  gardenSettingsForPool,
  withExpandedCrops,
  gardenPlantRules,
  gardenVariantDetail,
  harvestCropId,
  PLOT_COUNT,
} from "./garden-rules.mjs";

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const quantity = z.number().int().min(1).max(1_000_000);
const quotedPrice = z.number().int().min(0);
const plot = z.number().int().min(1).max(PLOT_COUNT);
const plantId = z.uuid();
const eventId = z.string().regex(/^\d+:[a-z][a-z0-9-]{0,39}$/);
const person = z.strictObject({ kind: z.enum(["admin", "agent"]), id });
const inputSchema = z.strictObject({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
  action: z.discriminatedUnion("kind", [
    ...giftActions,
    z.strictObject({
      kind: z.literal("build_facility"),
      facilityId: gardenFacilityId,
      price: quotedPrice,
    }),
    z.strictObject({
      kind: z.literal("choose_event"),
      eventId,
      choiceId: id,
      harvestId: z.uuid().optional(),
      itemId: z.uuid().optional(),
      referenceDay: z.number().int().positive().optional(),
      cropId: cropId.optional(),
      plot: plot.optional(),
      text: z
        .string()
        .trim()
        .min(1)
        .refine((value) => [...value].length <= 120)
        .optional(),
    }),
    z.strictObject({
      kind: z.literal("set_board_note"),
      scope: z.enum(["garden", "plot"]),
      plot: plot.optional(),
      text: z.string().trim(),
    }),
    z.strictObject({ kind: z.enum(["chase_thief", "resolve_event"]), eventId }),
    z.strictObject({
      kind: z.enum(["buy_mystery_seed", "merchant_buy_fertilizer"]),
      eventId,
      quantity,
      price: quotedPrice,
    }),
    z.strictObject({ kind: z.literal("plant_mystery_seed"), plot }),
    z.strictObject({
      kind: z.literal("merchant_buy"),
      eventId,
      cropId,
      quantity,
      price: quotedPrice,
    }),
    z.strictObject({
      kind: z.literal("merchant_sell"),
      eventId,
      harvestId: z.uuid(),
      quantity,
      price: quotedPrice,
    }),
    z.strictObject({ kind: z.enum(["shelter", "unshelter"]), plot }),
    z.strictObject({
      kind: z.literal("buy_seed"),
      cropId,
      quantity,
      price: quotedPrice,
    }),
    z.strictObject({
      kind: z.literal("buy_fertilizer"),
      quantity,
      price: quotedPrice,
    }),
    z.strictObject({
      kind: z.literal("plant"),
      plot,
      cropId,
      buyPrice: quotedPrice.optional(),
    }),
    z.strictObject({
      kind: z.enum(["water", "fertilize", "harvest", "clear", "pop_seed_pod"]),
      plot,
      plantId,
    }),
    z.strictObject({
      kind: z.literal("sell"),
      harvestId: z.uuid(),
      quantity,
      price: quotedPrice,
    }),
    z.strictObject({
      kind: z.literal("gift"),
      harvestId: z.uuid(),
      quantity,
      recipient: person,
    }),
  ]),
});

/** @param {unknown} input */
export function parseGardenAction(input) {
  const command = inputSchema.parse(input);
  const { action } = command;
  if (action.kind === "set_board_note") {
    if ((action.scope === "plot") !== (action.plot !== undefined))
      throw Error("INVALID_REQUEST");
    if ([...action.text].length > 120) throw Error("GARDEN_NOTE_TOO_LONG");
  }
  return command;
}

/** @typedef {import("./garden-rules.mjs").Settings} Settings */
/** @typedef {import("./garden-rules.mjs").Plant} Plant */
/** @typedef {{id: number, sheltered: boolean, plant: Plant | null, note?: ReturnType<typeof boardNotes>["garden"]}} Plot */
/** @typedef {{clock: number, revision: number, settingsRevision: number, settings: Settings,
 * balance: number, plots: Plot[], seeds: Record<string, number>, fertilizer: number}} State */
/** @typedef {{kind: "admin", id: string, generation?:string} | {kind: "agent", id: string, turnId: string, generation?:string}} Actor */
/** @typedef {ReturnType<typeof inputSchema.parse>["action"]} Action */
/** @typedef {{id: string, crop_id: string, planted_by: string,
 * quality: import("./garden-rules.mjs").Quality, quantity: number, harvested_at: number, last_use: string | null}} Harvest */

/** Shared garden persistence. Callers bind and authorize the actor before invoking it. */
export class GardenService {
  /** @param {{db: import("node:sqlite").DatabaseSync, transaction: <T>(fn: () => T) => T}} store
   * @param {import("./garden-clock.mjs").GardenTimeSource} [clockSource]
   * @param {import("../gaia/ecology-garden-residents.mjs").GardenResidents} [residents]
   * @param {Pick<LegacyGardenState, Exclude<keyof LegacyGardenState,"db">>} [statePort]
   * @param {Pick<import("./garden-climate-port.mjs").LegacyGardenClimate,Exclude<keyof import("./garden-climate-port.mjs").LegacyGardenClimate,"db">>} [climate]
   * @param {{world:import("../gaia/kernel.mjs").WorldKernel,journal:import("./garden-journal.mjs").WorldGardenJournal}} [native] */
  constructor(
    store,
    clockSource,
    residents = () =>
      !store.db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE name='home_identities' AND type='table'",
        )
        .get()
        ? []
        : store.db
            .prepare(
              "SELECT agent_id,generation FROM home_identities WHERE active=1",
            )
            .all()
            .map(({ agent_id, generation }) => ({
              agentId: String(agent_id),
              generation: String(generation),
            })),
    statePort = new LegacyGardenState(store.db),
    climate,
    native,
  ) {
    if (
      native &&
      (native.world.db !== store.db || native.journal.db !== store.db)
    )
      throw Error("GAIA_RULE_STATE_INVALID");
    this.native = native;
    this.statePort = statePort;
    this.store = store;
    this.db = store.db;
    this.gifts = new GardenGifts(this.db);
    this.journal = native?.journal ?? new GardenJournal(this.db);
    this.catalog = new GardenAlmanac(this.db, this.journal);
    this.calendar = new GardenCalendar(
      this.db,
      this.changeBalance.bind(this),
      this.journal,
      residents,
      this.statePort.closeDays.bind(this.statePort),
      () => this.statePort.clock(),
      this.statePort.recordStock.bind(this.statePort),
      climate,
    );
    if (!native) {
      if (
        !this.db
          .prepare(
            `SELECT 1 FROM ${gardenRuleTables(this.db).garden_story_presets} WHERE id=1`,
          )
          .get()
      )
        store.transaction(() => {
          const { changes } = this.db
            .prepare(
              `INSERT OR IGNORE INTO ${gardenRuleTables(this.db).garden_story_presets} VALUES (1)`,
            )
            .run();
          if (!changes) return;
          const saved = this.statePort.settings();
          if (saved) {
            saved.events = withStoryEvents(
              saved.events ?? legacyEvents,
              withExpandedCrops(saved.crops),
            );
            this.statePort.expandSettings(saved);
          }
        });
      // Each edition is added once so that later restarts respect the gardener's edits.
      const editions = [explorerPresets, tablePresets, memoryPresets];
      for (const [index, presets] of editions.entries()) {
        const edition = index + 1;
        if (
          this.db
            .prepare(
              `SELECT 1 FROM ${gardenRuleTables(this.db).garden_explorer_editions} WHERE edition=?`,
            )
            .get(edition)
        )
          continue;
        store.transaction(() => {
          if (
            !this.db
              .prepare(
                `INSERT OR IGNORE INTO ${gardenRuleTables(this.db).garden_explorer_editions} VALUES (?)`,
              )
              .run(edition).changes
          )
            return;
          const saved = this.statePort.settings();
          if (!saved) return;
          const pool = saved.events ?? structuredClone(legacyEvents);
          const missing = Object.entries(presets).filter(
            ([id]) => !Object.hasOwn(pool.entries, id),
          );
          if (!missing.length) return;
          saved.events = {
            ...pool,
            entries: { ...pool.entries, ...Object.fromEntries(missing) },
          };
          this.statePort.expandSettings(saved);
        });
      }
    }
    const state = this.load();
    if (state && !native)
      store.transaction(() => {
        if (!this.calendar.latest()) this.calendar.initialize(state, true);
        this.journal.initialize(state, true);
        this.catalog.initialize(state, Date.now());
      });
    this.clock = new GardenClock(
      state?.clock ?? 0,
      state?.settings.speed ?? 1,
      clockSource,
    );
    this.runtimeActive = false;
    this.savedClock = this.clock.elapsed;
    this.enabled = state?.settings.enabled ?? false;
  }

  load() {
    return this.statePort.load();
  }

  /** @param {number} now @param {unknown} settings */
  initialize(now, settings = defaultGardenSettings()) {
    const parsed = gardenSettings.parse(settings);
    const data = { ...parsed, crops: withExpandedCrops(parsed.crops) };
    this.store.transaction(() => {
      if (this.load()) return;
      const plots = Array.from({ length: PLOT_COUNT }, (_, i) => ({
        id: i + 1,
        sheltered: false,
        plant: null,
      }));
      this.statePort.initialize(data, plots);
      const state = this.requireState();
      this.journal.initialize(state, false);
      this.catalog.initialize(state, now);
      this.calendar.initialize(state);
      unlockGardenRumor(this.db, this.journal, "initial", 1, now);
      this.statePort.recordLedger(
        now,
        { kind: "admin", id: "system" },
        "initialize",
        data.initialBalance,
        data.initialBalance,
      );
    });
    const state = this.requireState();
    this.enabled = state.settings.enabled;
    if (!this.native) {
      this.clock.speed = state.settings.speed;
      this.clock.setRunning(
        now,
        this.runtimeActive && this.enabled,
        this.clock.source(now, true),
      );
    }
    return this.read(now);
  }

  initialized() {
    return this.statePort.initialized();
  }

  /** @param {string} roleId @param {string} generation */
  allowsRole(roleId, generation) {
    return this.statePort.allowsRole(roleId, generation);
  }

  /** @param {string} roleId @param {string} turnId */
  turnUsed(roleId, turnId) {
    return Number(
      this.db
        .prepare(
          `SELECT count(*) AS count FROM ${gardenRuleTables(this.db).garden_actions} WHERE actor_kind='agent' AND actor_id=? AND turn_id=? AND action!='set_board_note'`,
        )
        .get(roleId, turnId)?.count,
    );
  }

  requireState() {
    const current = this.load();
    if (!current) throw Error("GARDEN_NOT_INITIALIZED");
    return current;
  }

  /** @param {number} now @param {boolean} active @param {boolean} [sample] */
  syncClock(now, active, sample = true) {
    if (this.native) {
      try {
        if (sample) {
          this.native.world.sampleTime(now);
          this.native.world.advance(now);
        }
      } finally {
        this.runtimeActive = active;
      }
      return;
    }
    this.runtimeActive = active;
    const running = active && this.enabled;
    let point;
    try {
      point = this.clock.source(now, sample);
    } catch (error) {
      // A failed boundary sample must not reopen the previous active window
      // when the source is available again.
      this.clock.setRunning(now, running, null);
      this.checkpoint(now);
      throw error;
    }
    this.clock.setRunning(now, running, point);
    // Bound crash loss during normal operation and flush the final partial interval on pause.
    if (
      !running ||
      !point ||
      point.paused ||
      this.clock.elapsed - this.savedClock >= 15_000 * this.clock.speed
    )
      this.checkpoint(now);
  }

  /** @param {number} now */
  checkpoint(now) {
    if (this.native || this.clock.elapsed <= this.savedClock) return;
    this.store.transaction(() => {
      const state = this.requireState();
      const elapsed = Math.max(state.clock, this.clock.elapsed);
      this.calendar.advance(state, elapsed, now);
      this.statePort.checkpoint(state, elapsed);
    });
    this.savedClock = this.clock.elapsed;
  }

  /** @param {number} now @param {number} expectedRevision @param {unknown} input @param {"future" | "growing"} [scope] */
  configure(now, expectedRevision, input, scope = "future") {
    const configured = this.store.transaction(() => {
      if (this.native && !this.native.world.settleActionTime()) return null;
      const current = this.requireState();
      const next = gardenSettingsForPool(
        Object.keys(current.settings.events.entries).length,
      ).parse(
        input && typeof input === "object"
          ? {
              weather: current.settings.weather,
              careMode: current.settings.careMode,
              events: current.settings.events,
              giftBudgets: current.settings.giftBudgets,
              giftBudgetGenerations: current.settings.giftBudgetGenerations,
              ...input,
            }
          : input,
      );
      if (current.settingsRevision !== expectedRevision)
        throw Error("GARDEN_SETTINGS_CONFLICT");
      if (
        Object.keys(current.settings.crops).some(
          (key) => !Object.hasOwn(next.crops, key),
        )
      )
        throw Error("GARDEN_CROP_ID_REMOVED");
      const point = this.native ? undefined : this.clock.source(now, true);
      if (!this.native)
        this.calendar.advance(
          current,
          Math.max(current.clock, this.clock.elapsedAt(now, point)),
          now,
        );
      if (next.careMode === "gentle" && scope === "growing") {
        for (const { plant } of current.plots) {
          if (plant?.status !== "growing" || plant.rules.careMode === "gentle")
            continue;
          plant.rules.careMode = "gentle";
          this.journal.updatePlant(plant);
        }
      }
      this.statePort.configure(current, next);
      return { settings: next, point };
    });
    if (!configured) throw Error("GAIA_BACKLOG_PENDING");
    const { settings, point } = configured;
    if (!this.native) {
      this.clock.setRunning(now, this.runtimeActive && settings.enabled, point);
      this.savedClock = this.clock.elapsed;
      this.clock.speed = settings.speed;
    }
    this.enabled = settings.enabled;
    return this.read(now);
  }

  /** @param {number} now @param {boolean} [live] @param {Actor} [visitorActor] */
  snapshot(now, live = true, visitorActor) {
    if (this.native) return this.worldSnapshot(now, visitorActor);
    const read = () => {
      const state = this.requireState();
      const changes = this.db.prepare("SELECT total_changes() AS count");
      const before = changes.get()?.count;
      const storedClock = state.clock;
      const point = this.clock.source(now, false);
      if (live) this.clock.advance(now, point);
      const elapsed = Math.max(state.clock, this.clock.elapsed);
      const current = this.calendar.advance(state, elapsed, now);
      const running = this.enabled && this.clock.running(now, point);
      const openVisitor =
        running &&
        visitorActor &&
        this.calendar.events.get(current.day)?.status === "open";
      const claimed =
        running && visitorActor
          ? this.calendar.events.claimVisitor(current.day, visitorActor, state)
          : undefined;
      if (
        openVisitor &&
        claimed?.kind === "visitor" &&
        claimed.status === "claimed"
      )
        unlockGardenRumor(this.db, this.journal, "visitor", current.day, now);
      // Keep archived changes and their clock in one commit. An uneventful read
      // still leaves the last durable checkpoint alone.
      const durable = before === changes.get()?.count ? storedClock : elapsed;
      if (durable > storedClock) this.statePort.checkpoint(state, durable);
      return {
        view: this.snapshotView(state, current, running, claimed),
        durable,
      };
    };
    if (this.db.isTransaction) return read().view;
    const { view, durable } = this.store.transaction(read);
    this.savedClock = Math.max(this.savedClock, durable);
    return view;
  }

  /** @param {number} now @param {Actor} [visitorActor] */
  worldSnapshot(now, visitorActor) {
    const native = this.native;
    if (!native) throw Error("GAIA_RULE_STATE_INVALID");
    const read = () => {
      const { state, current } = this.committedEcology();
      const running =
        state.settings.enabled &&
        this.runtimeActive &&
        !native.world.clockState().paused;
      let claimed;
      if (
        running &&
        visitorActor &&
        this.calendar.events.get(current.day)?.status === "open"
      ) {
        claimed = this.calendar.events.claimVisitor(
          current.day,
          visitorActor,
          state,
        );
        if (claimed?.kind === "visitor" && claimed.status === "claimed")
          unlockGardenRumor(this.db, this.journal, "visitor", current.day, now);
      }
      return this.snapshotView(state, current, running, claimed);
    };
    if (this.db.isTransaction) return read();
    if (visitorActor) return this.store.transaction(read);
    this.db.exec("BEGIN");
    try {
      const view = read();
      this.db.exec("COMMIT");
      return view;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Read one committed ecological snapshot without time projection or rewards. */
  committedEcology() {
    const state = this.requireState();
    const current = this.calendar.latest();
    if (!current) throw Error("GARDEN_NOT_INITIALIZED");
    const dayStart = (current.day - 1) * DAY;
    const dayEnd = current.day * DAY;
    // Legacy clock-only checkpoints can precede settlement of later calendar days.
    if (state.clock >= dayEnd) {
      state.clock = Math.max(
        dayStart,
        ...state.plots.map(({ plant }) => plant?.settledAt ?? 0),
      );
    }
    const effectiveWeather = this.calendar.conditions(
      current,
      state.clock,
    ).weather;
    state.plots = state.plots.map((entry) => ({
      ...entry,
      plant: entry.plant && this.journal.settledPlant(entry.plant),
    }));
    return { state, current: { ...current, effectiveWeather } };
  }

  /** @param {number} now */
  observe(now) {
    if (this.native) return this.worldSnapshot(now);
    const { state, current } = this.committedEcology();
    return this.snapshotView(
      state,
      current,
      this.enabled && this.clock.running(now),
    );
  }

  /** @param {State} state @param {ReturnType<GardenCalendar["advance"]>} current
   * @param {boolean} running @param {ReturnType<GardenCalendar["events"]["claimVisitor"]>} [claimed] */
  snapshotView(state, current, running, claimed) {
    const notes = boardNotes(this.db);
    const almanac = this.catalog.view(state.settings);
    const { entries: _entries, ...almanacSummary } = almanac;
    const facilities = viewGardenFacilities(this.db);
    const tomorrowForecast = hasGardenFacility(this.db, "weather_chime")
      ? gardenForecastHint(this.calendar.forecast(state, current))
      : undefined;
    const event = this.calendar.events.view(current.day, state, claimed);
    const neighbors = this.calendar.neighbors.view(
      state,
      current.effectiveWeather.kind,
      hasGardenFacility(this.db, "bird_bath"),
    );
    const echoScent = this.calendar.neighbors.echoScent(state.clock);
    const nightDay =
      state.clock % DAY < 6 * HOUR ? current.day - 1 : current.day;
    return {
      ...state,
      plots: state.plots.map((plot) => ({
        ...plot,
        plant: plot.plant && {
          ...plot.plant,
          explorer: explorerPlantView(
            plot.plant,
            state.clock,
            current.effectiveWeather.kind,
            plot.sheltered,
          ),
        },
        note: notes.plots[plot.id] ?? null,
      })),
      boardNotes: notes,
      ...(echoScent && { echoScent }),
      almanac,
      almanacSummary,
      facilities,
      ...(tomorrowForecast && { tomorrowForecast }),
      rumors: gardenRumors(this.db),
      event,
      storyActions:
        event?.kind === "choice"
          ? this.calendar.events.stories.actions(event, state)
          : [],
      mysterySeeds: this.calendar.events.mysteryStock(),
      fertilizerCredits: this.calendar.events.credits(),
      running,
      day: current.day,
      dayRemaining: DAY - (state.clock % DAY),
      weather: current.effectiveWeather,
      weatherForecast: current.weather,
      weatherRevision: current.revision,
      ...neighbors,
      fullMoon:
        neighbors.nightScene.period === "night" &&
        this.calendar.fullMoon(nightDay),
      gateHistory: this.calendar.events.memories.gateHistory(),
      followups: [
        ...this.calendar.events.stories.view(current.day),
        ...this.calendar.events.explorers.followups(state.clock),
        ...this.calendar.events.tables.followups(current.day),
        ...this.calendar.events.memories.followups(current.day),
      ]
        .sort((a, b) => b.day - a.day)
        .slice(0, 5),
    };
  }

  almanac() {
    return this.catalog.view(this.requireState().settings);
  }

  /** @param {import("./garden-journal.mjs").Query} [query]
   * @param {{publicView?:boolean}} [options] */
  timeline(query = {}, { publicView = false } = {}) {
    this.requireState();
    return this.journal.query(query, publicView);
  }

  /** @param {import("./garden-journal.mjs").Query} query
   * @param {{publicView?:boolean}} [options] */
  plantHistory(query, { publicView = false } = {}) {
    this.requireState();
    return this.journal.plantHistory(query, publicView);
  }

  /** @param {import("./garden-journal.mjs").Identity} actor
   * @param {{publicView?:boolean}} [options] */
  digest(actor, { publicView = false } = {}) {
    this.requireState();
    return this.journal.digest(actor, publicView);
  }

  /** @param {import("./garden-journal.mjs").Identity} actor @param {number} through */
  ackDigest(actor, through) {
    this.requireState();
    return this.journal.ackDigest(actor, through);
  }

  /** @param {string[]} cropIds */
  knownHistoricalCrops(cropIds) {
    return this.db
      .prepare(
        `SELECT value FROM json_each(?) AS crop
         WHERE EXISTS (SELECT 1 FROM ${gardenRuleTables(this.db).garden_harvests} WHERE crop_id=crop.value)
            OR EXISTS (SELECT 1 FROM ${gardenRuleTables(this.db).garden_plant_archive} WHERE crop_id=crop.value)`,
      )
      .all(JSON.stringify(cropIds))
      .map(({ value }) => String(value));
  }

  /** @param {number} now @param {Actor} [visitorActor] */
  read(now, visitorActor) {
    return {
      ...this.snapshot(now, true, visitorActor),
      harvests: this.db
        .prepare(
          `SELECT * FROM ${gardenRuleTables(this.db).garden_harvests} WHERE quantity>0 ORDER BY rowid`,
        )
        .all(),
      ledger: this.db
        .prepare(
          `SELECT * FROM ${gardenRuleTables(this.db).garden_ledger} ORDER BY seq DESC LIMIT 50`,
        )
        .all(),
      activity: this.db
        .prepare(
          `SELECT actor_kind,actor_id,action,at,result FROM ${gardenRuleTables(this.db).garden_actions}
          WHERE action NOT IN ('buy_gift','craft_gift','send_gift','use_gift','display_gift','withdraw_gift')
          ORDER BY seq DESC LIMIT 50`,
        )
        .all()
        .map(({ result, ...entry }) => ({
          ...entry,
          result: JSON.parse(String(result)),
        })),
      gifts: this.db
        .prepare(
          `SELECT g.*, h.crop_id, h.quality FROM ${gardenRuleTables(this.db).garden_gifts} g JOIN ${gardenRuleTables(this.db).garden_harvests} h ON h.id=g.harvest_id ORDER BY g.rowid DESC LIMIT 50`,
        )
        .all(),
    };
  }

  /** @param {number} now @param {Actor} actor @param {unknown} input @param {(action: Action) => void} [validate] @param {(recipient:{kind:"admin"|"agent",id:string},result:{giftId:string,cropId:string,quantity:number})=>void} [onGift]
   * @param {import("./garden-items.mjs").GiftContext} [giftContext]
   * @param {(transfer:import("./garden-items.mjs").Transfer)=>void} [onItemTransfer]
   * @param {(surprise:{kind:string,title:string,detail:string,factId:number})=>string} [onSurprise] */
  act(
    now,
    actor,
    input,
    validate,
    onGift,
    giftContext,
    onItemTransfer,
    onSurprise,
  ) {
    const { requestId, action } = parseGardenAction(input);
    const owner =
      giftContext?.owner ??
      (actor.kind === "admin"
        ? { ...actor, generation: "instance" }
        : undefined);
    const turnId = actor.kind === "agent" ? actor.turnId : null;
    const digest = createHash("sha256")
      .update(
        JSON.stringify(
          canonical(
            isGiftAction(action) || action.kind === "choose_event"
              ? { action, generation: owner?.generation }
              : action,
          ),
        ),
      )
      .digest("hex");
    /** @type {import("./garden-clock.mjs").GardenTime|null|undefined} */
    let settledPoint;
    const write = () => {
      const native = this.native;
      const prior = this.db
        .prepare(
          `SELECT digest,result${native ? ",actor_generation" : ""} FROM ${gardenRuleTables(this.db).garden_actions} WHERE actor_kind=? AND actor_id=? AND request_id=?`,
        )
        .get(actor.kind, actor.id, requestId);
      if (prior) {
        if (
          prior.digest !== digest ||
          (native &&
            actor.kind === "agent" &&
            prior.actor_generation !== owner?.generation)
        )
          throw Error("GARDEN_REQUEST_CONFLICT");
        const result = JSON.parse(String(prior.result));
        for (const surprise of native
          ? []
          : (result.surprises ?? [result.surprise])) {
          if (
            typeof surprise?.evidenceId === "string" &&
            !this.db
              .prepare(
                `SELECT 1 FROM events WHERE id=? AND agent_id=?
               AND json_extract(payload,'$.generation')=?`,
              )
              .get(
                surprise.evidenceId,
                actor.id,
                giftContext?.owner.generation ?? null,
              )
          )
            throw Error("GARDEN_REQUEST_CONFLICT");
        }
        return { ...result, replayed: true };
      }
      let state = this.requireState();
      if (
        !state.settings.enabled ||
        (native
          ? !this.runtimeActive || native.world.clockState().paused
          : !this.clock.running(now, this.clock.source(now, false)))
      )
        throw Error("GARDEN_PAUSED");
      if (native) {
        if (!native.world.settleActionTime()) return null;
        state = this.requireState();
      }
      if (actor.kind === "agent") {
        if (!turnId) throw Error("GARDEN_TURN_REQUIRED");
        if (action.kind === "set_board_note") {
          const count = Number(
            this.db
              .prepare(
                `SELECT count(*) AS count FROM ${gardenRuleTables(this.db).garden_actions}
            WHERE actor_kind='agent' AND actor_id=? AND turn_id=? AND action='set_board_note'`,
              )
              .get(actor.id, turnId)?.count,
          );
          if (count >= 3) throw Error("GARDEN_NOTE_LIMIT");
        } else if (this.turnUsed(actor.id, turnId) >= state.settings.turnLimit)
          throw Error("GARDEN_TURN_LIMIT");
      }
      const point = native ? undefined : this.clock.source(now, true);
      if (!native) {
        if (!this.clock.running(now, point)) throw Error("GARDEN_PAUSED");
        this.calendar.advance(
          state,
          Math.max(state.clock, this.clock.elapsedAt(now, point)),
          now,
        );
      }
      validate?.(action);
      const day = Math.floor(state.clock / DAY) + 1;
      const harvested =
        action.kind === "harvest" &&
        state.plots.find(({ id }) => id === action.plot)?.plant;
      const harvestedRef =
        harvested && "plot" in action
          ? gardenPlantRef(/** @type {number} */ (action.plot), harvested)
          : undefined;
      let result;
      if (isGiftAction(action)) {
        if (!giftContext) throw Error("GARDEN_ROLE_UNAVAILABLE");
        result = this.gifts.apply(
          action,
          giftContext,
          Math.floor(state.clock / DAY) + 1,
          now,
          state,
          this.calendar.events,
          (price) => this.changeBalance(now, actor, action.kind, state, -price),
          (transfer) => {
            this.recordGiftHighlight(
              transfer.recipient,
              state.clock,
              transfer.id,
            );
            if (!native) onItemTransfer?.(transfer);
          },
          action.kind === "craft_gift" &&
            hasGardenFacility(this.db, "drying_rack"),
        );
      } else if (action.kind === "set_board_note") {
        const scope =
          action.scope === "garden" ? "garden" : `plot:${action.plot}`;
        result = writeBoardNote(
          this.db,
          scope,
          action.text,
          giftContext?.owner ?? actor,
          day,
          now,
        );
      } else {
        result = this.apply(
          now,
          { ...actor, generation: owner?.generation },
          action,
          state,
          owner,
        );
      }
      if (
        [
          "merchant_buy",
          "merchant_buy_fertilizer",
          "merchant_sell",
          "buy_gift",
        ].includes(action.kind)
      )
        unlockGardenRumor(this.db, this.journal, "merchant", day, now);
      const { almanacUnlock, ...resultForReceipt } =
        /** @type {typeof result & {almanacUnlock?:ReturnType<GardenAlmanac["record"]>}} */ (
          result
        );
      const surprise = this.recordSurprise(
        state,
        actor,
        requestId,
        action,
        result,
        harvestedRef,
      );
      const surprises = [surprise, ...(almanacUnlock ?? [])]
        .filter(Boolean)
        .map((item) => ({
          ...item,
          evidenceId: (native ? undefined : onSurprise?.(item)) ?? item.factId,
        }));
      if (
        action.kind === "gift" &&
        "giftId" in result &&
        result.giftId &&
        "cropId" in result &&
        result.cropId
      ) {
        const recipient = giftContext?.recipient(action.recipient);
        if (recipient)
          this.recordGiftHighlight(
            recipient,
            state.clock,
            String(result.giftId),
          );
        if (!native)
          onGift?.(
            action.recipient,
            /** @type {{giftId:string,cropId:string,quantity:number}} */ (
              result
            ),
          );
      }
      this.statePort.commitAction(state);
      const receipt = {
        action: action.kind,
        revision: state.revision + 1,
        balance: state.balance,
        ...resultForReceipt,
        ...(surprises.length && {
          surprise: surprises[0],
          ...(surprises.length > 1 && { surprises }),
        }),
      };
      const common = [
        actor.kind,
        actor.id,
        turnId,
        requestId,
        action.kind,
        now,
        digest,
        JSON.stringify(receipt),
      ];
      if (native)
        this.db
          .prepare(
            `
          INSERT INTO property_garden_actions(actor_kind,actor_id,turn_id,request_id,action,at,digest,result,actor_generation)
          VALUES(?,?,?,?,?,?,?,?,?)
        `,
          )
          .run(...common, owner?.generation ?? null);
      else
        this.db
          .prepare(
            `
        INSERT INTO garden_actions(actor_kind,actor_id,turn_id,request_id,action,at,digest,result)
        VALUES(?,?,?,?,?,?,?,?)
      `,
          )
          .run(...common);
      settledPoint = point;
      return { ...receipt, replayed: false };
    };
    // A delegated action and its progress receipt are committed by the same caller.
    const response = this.db.isTransaction
      ? write()
      : this.store.transaction(write);
    if (!response) throw Error("GAIA_BACKLOG_PENDING");
    if (!this.native && !response.replayed && !this.db.isTransaction) {
      this.clock.advance(now, settledPoint);
      this.savedClock = this.clock.elapsed;
    }
    return response;
  }

  /** @param {import("./garden-journal.mjs").Identity} recipient @param {number} clock @param {string} id */
  recordGiftHighlight(recipient, clock, id) {
    this.journal.record({
      type: "private_gift",
      clock,
      source: "action",
      detail: { reader: this.journal.readerKey(recipient) },
      key: `received:${id}`,
    });
  }

  /** @param {State} state @param {Actor} actor @param {string} requestId @param {Action} action @param {any} result @param {ReturnType<typeof gardenPlantRef>} [harvestedRef] */
  recordSurprise(state, actor, requestId, action, result, harvestedRef) {
    let surprise = result.surprise;
    if (action.kind === "plant_mystery_seed") {
      const name = this.getCrop(state.settings, result.cropId).name;
      const firstTime = !this.db
        .prepare(
          `SELECT 1 FROM ${gardenRuleTables(this.db).garden_facts} WHERE type='event'
        AND json_extract(detail,'$.kind')='mystery_seed' AND json_extract(detail,'$.cropId')=?`,
        )
        .get(result.cropId);
      surprise = {
        kind: "mystery_seed",
        title: `盲盒揭晓：${name}`,
        detail: `${result.plot} 号地种下了一粒${name}种子。`,
        firstTime,
      };
    }
    if (!surprise) return;
    const key = JSON.stringify(["surprise", actor.kind, actor.id, requestId]);
    const plant =
      "plot" in action &&
      state.plots.find(({ id }) => id === action.plot)?.plant;
    this.journal.record({
      key,
      type: action.kind === "harvest" ? "variant" : "event",
      source: "action",
      clock: state.clock,
      actor,
      plants: harvestedRef
        ? [harvestedRef]
        : plant
          ? [gardenPlantRef(/** @type {number} */ (result.plot), plant)]
          : [],
      detail: {
        stage: surprise.title,
        description: surprise.detail,
        kind: surprise.kind,
        cropId: result.cropId,
        variant: result.variant,
      },
    });
    const fact = this.db
      .prepare(
        `SELECT id FROM ${gardenRuleTables(this.db).garden_facts} WHERE unique_key=?`,
      )
      .get(key);
    return { ...surprise, factId: Number(fact?.id) };
  }

  /** @param {number} now @param {Actor} actor @param {Exclude<Action,import("./garden-items.mjs").GiftAction | {kind:"set_board_note"}>} action @param {State} state @param {import("./garden-items.mjs").Owner} [owner] */
  apply(now, actor, action, state, owner) {
    const rules = state.settings;
    const day = Math.floor(state.clock / DAY) + 1;
    switch (action.kind) {
      case "build_facility":
        return buildGardenFacility(
          this.db,
          action.facilityId,
          action.price,
          day,
          now,
          actor,
          (delta) => this.changeBalance(now, actor, action.kind, state, delta),
        );
      case "choose_event":
      case "buy_mystery_seed":
      case "merchant_buy_fertilizer":
      case "resolve_event":
      case "merchant_buy":
      case "merchant_sell":
      case "chase_thief":
        return this.calendar.events.perform(
          day,
          now,
          actor,
          action,
          state,
          owner,
        );
      case "buy_seed": {
        const crop = this.getCrop(rules, action.cropId);
        if (!crop.market || !crop.enabled)
          throw Error("GARDEN_SEED_UNAVAILABLE");
        const price = crop.seedPrice * action.quantity;
        if (price !== action.price) throw Error("GARDEN_PRICE_CHANGED");
        this.changeBalance(now, actor, action.kind, state, -price);
        state.seeds[action.cropId] =
          this.seedCount(state, action.cropId) + action.quantity;
        return { cropId: action.cropId, quantity: action.quantity };
      }
      case "buy_fertilizer": {
        const price = rules.fertilizerPrice * action.quantity;
        if (price !== action.price) throw Error("GARDEN_PRICE_CHANGED");
        this.changeBalance(now, actor, action.kind, state, -price);
        state.fertilizer += action.quantity;
        return { quantity: action.quantity };
      }
      case "sell":
      case "gift":
        return this.useHarvest(now, actor, action, state);
      default: {
        const entry = state.plots[action.plot - 1];
        if (action.kind === "plant_mystery_seed") {
          if (entry.plant) throw Error("GARDEN_PLOT_OCCUPIED");
          const { cropId, crop, bagId, rules } = this.calendar.events.openBag();
          return {
            ...this.sow(now, actor, cropId, crop, entry, state, rules),
            cropId,
            bagId,
          };
        }
        if (action.kind === "plant")
          return this.plant(now, actor, action, entry, state);
        if (action.kind === "shelter" || action.kind === "unshelter") {
          const sheltered = action.kind === "shelter";
          if (entry.sheltered === sheltered)
            throw Error("GARDEN_SHELTER_UNCHANGED");
          entry.sheltered = sheltered;
          return { plot: entry.id, sheltered };
        }
        if (
          !("plantId" in action) ||
          !entry.plant ||
          entry.plant.id !== action.plantId
        )
          throw Error("GARDEN_PLANT_CHANGED");
        const plant = entry.plant;
        switch (action.kind) {
          case "water": {
            waterCultivatedPlant(plant);
            const careFactId = this.recordCare(
              action.kind,
              entry.id,
              plant,
              state.clock,
              actor,
            );
            return {
              plot: entry.id,
              plantId: plant.id,
              water: plant.water,
              careFactId,
            };
          }
          case "fertilize": {
            checkCultivatedFertilizer(plant);
            const usedEarthworm = this.calendar.events.useEarthworm(
              plant.earthwormDay,
              entry.id,
              plant.id,
            );
            const usedCredit =
              !usedEarthworm && this.calendar.events.useCredit();
            if (!usedEarthworm && !usedCredit) {
              if (!state.fertilizer) throw Error("GARDEN_STOCK_UNAVAILABLE");
              state.fertilizer--;
            }
            if (usedEarthworm) delete plant.earthwormDay;
            plant.fertilizer++;
            this.recordCare(action.kind, entry.id, plant, state.clock, actor);
            return {
              plot: entry.id,
              plantId: plant.id,
              fertilizer: plant.fertilizer,
              ...(usedCredit && { usedCredit }),
              ...(usedEarthworm && { usedEarthworm }),
            };
          }
          case "pop_seed_pod": {
            if (!this.calendar.events.popBalsamPod(state, entry, actor))
              throw Error("GARDEN_PLANT_STATE");
            return { plot: entry.id, plantId: plant.id, seedBag: true };
          }
          case "harvest": {
            const { harvestCount, maxHarvests, regrowing, next, quality } =
              cultivatedHarvestState(plant, state.clock);
            const harvestId = randomUUID();
            const harvestMeta = gardenHarvestMeta(plant, state.clock);
            const quantity = this.calendar.events.harvestQuantity(
              day,
              entry.id,
              plant,
            );
            const cropId = state.settings.crops.four_leaf_clover.enabled
              ? harvestCropId(plant, this.calendar.neighbors.seed())
              : plant.cropId;
            const mutation = cropId !== plant.cropId;
            const variant = gardenVariantDetail(plant);
            const hiddenCrop = !state.settings.crops[cropId].market;
            const firstTime =
              (hiddenCrop || plant.variant) &&
              !this.db
                .prepare(
                  `SELECT 1 FROM ${gardenRuleTables(this.db).garden_facts} WHERE type='harvest'
               AND json_extract(detail,'$.cropId')=? AND json_extract(detail,'$.variant') IS ? LIMIT 1`,
                )
                .get(cropId, plant.variant ?? null) &&
              (!hiddenCrop ||
                !this.db
                  .prepare(
                    `SELECT 1 FROM ${gardenRuleTables(this.db).garden_harvests} WHERE crop_id=? LIMIT 1`,
                  )
                  .get(cropId));
            const cropName = state.settings.crops[cropId].name;
            const leafVariants =
              cropId === "perilla" ? Object.keys(perillaVariants) : undefined;
            if (this.native)
              addGardenHarvest(this.db, {
                id: harvestId,
                cropId,
                plantedBy: plant.actorId,
                quality,
                quantity,
                harvestedAt: now,
                plantId: plant.id,
                harvestMeta: Object.keys(harvestMeta).length
                  ? harvestMeta
                  : null,
              });
            else
              this.db
                .prepare(
                  `INSERT INTO ${gardenRuleTables(this.db).garden_harvests}
                (id,crop_id,planted_by,quality,quantity,harvested_at,plant_id,harvest_meta)
                VALUES(?,?,?,?,?,?,?,?)`,
                )
                .run(
                  harvestId,
                  cropId,
                  plant.actorId,
                  quality,
                  quantity,
                  now,
                  plant.id,
                  Object.keys(harvestMeta).length
                    ? JSON.stringify(harvestMeta)
                    : null,
                );
            entry.plant = next;
            this.recordCare(
              action.kind,
              entry.id,
              entry.plant ?? { ...plant, harvestCount },
              state.clock,
              actor,
              regrowing ? "growing" : "harvested",
              {
                cropId,
                ...variant,
                ...(mutation && { name: cropName }),
                harvestCount,
                harvestId,
                cropName,
                ...harvestMeta,
                ...(leafVariants && { variants: leafVariants }),
                ...(cropId === LAMBS_EAR && {
                  leafShape: lambsEarLeafShape(plant),
                }),
                ...(plant.maturedAt !== undefined && {
                  maturedDay: Math.floor(plant.maturedAt / DAY) + 1,
                }),
              },
            );
            const almanacUnlock = this.catalog.record(
              state,
              now,
              cropId,
              [gardenPlantRef(entry.id, plant)],
              {
                kind: "harvest",
                quality,
                variant: plant.variant,
                variants: leafVariants,
              },
            );
            const surprise = mutation
              ? {
                  kind: "variant_harvest",
                  title: `意外发现：${cropName}！`,
                  detail: `收获 ${entry.id} 号地的${plant.crop.name}时，找到了一株${cropName}。`,
                  firstTime,
                }
              : firstTime
                ? {
                    kind: plant.variant ? "variant_harvest" : "hidden_harvest",
                    title: `首次收获：${variant.variantName ?? cropName}！`,
                    detail: `${entry.id} 号地收获了${variant.variantName ?? cropName}。`,
                    firstTime,
                  }
                : undefined;
            return {
              plot: entry.id,
              plantId: plant.id,
              harvestId,
              quality,
              quantity,
              cropId,
              ...variant,
              ...harvestMeta,
              harvestCount,
              maxHarvests,
              regrowing,
              ...(cropId === RATTLE_PEA && {
                peasPerPod: rattlePeaCount(plant),
                podCount: quantity / rattlePeaCount(plant),
              }),
              ...(surprise && { surprise }),
              ...(almanacUnlock && { almanacUnlock }),
            };
          }
          case "clear":
            if (plant.status !== "withered") throw Error("GARDEN_PLANT_STATE");
            this.recordCare(
              action.kind,
              entry.id,
              plant,
              state.clock,
              actor,
              "cleared",
            );
            entry.plant = null;
            return { plot: entry.id, plantId: plant.id };
        }
      }
    }
  }

  /** @param {State} state @param {string} key */
  seedCount(state, key) {
    return Object.hasOwn(state.seeds, key) ? state.seeds[key] : 0;
  }

  /** @param {Settings} settings @param {string} key */
  getCrop(settings, key) {
    if (!Object.hasOwn(settings.crops, key)) throw Error("GARDEN_CROP_UNKNOWN");
    return settings.crops[key];
  }

  /** @param {number} now @param {Actor} actor @param {Extract<Action, {kind:"plant"}>} action @param {Plot} entry @param {State} state */
  plant(now, actor, action, entry, state) {
    if (entry.plant) throw Error("GARDEN_PLOT_OCCUPIED");
    const crop = this.getCrop(state.settings, action.cropId);
    const count = this.seedCount(state, action.cropId);
    const price = seedPriceForPlanting(crop, count, action.buyPrice);
    if (price === undefined) state.seeds[action.cropId] = count - 1;
    else this.changeBalance(now, actor, "buy_seed_and_plant", state, -price);
    return this.sow(now, actor, action.cropId, crop, entry, state);
  }

  /** @param {number} now @param {Actor} actor @param {string} cropId @param {import("./garden-rules.mjs").Crop} crop @param {Plot} entry @param {State} state @param {Plant["rules"]} [rules] */
  sow(
    now,
    actor,
    cropId,
    crop,
    entry,
    state,
    rules = gardenPlantRules(state.settings),
  ) {
    entry.plant = sowCultivatedPlant({
      cropId,
      crop,
      actorId: actor.id,
      at: now,
      activeMs: state.clock,
      rules: { ...rules, careMode: state.settings.careMode },
    });
    const plantId = entry.plant.id;
    const ref = gardenPlantRef(entry.id, entry.plant);
    this.journal.addPlant(ref, entry.plant, state.clock, actor);
    this.journal.record({
      type: "planted",
      detail: { actorGeneration: actor.generation },
      clock: state.clock,
      plants: [ref],
      actor,
      source: "action",
    });
    const almanacUnlock = this.catalog.record(state, now, cropId, [ref], {
      kind: "plant",
    });
    return { plot: entry.id, plantId, ...(almanacUnlock && { almanacUnlock }) };
  }

  /** @param {string} type @param {number} plot @param {Plant} plant @param {number} clock @param {Actor} actor @param {string} [status] @param {Record<string,unknown>} [detail] */
  recordCare(type, plot, plant, clock, actor, status, detail) {
    this.journal.updatePlant(plant, status);
    return this.journal.record({
      type,
      clock,
      plants: [gardenPlantRef(plot, plant)],
      actor,
      source: "action",
      detail: { ...detail, actorGeneration: actor.generation },
    });
  }

  /** @param {number} now @param {Actor} actor @param {Extract<Action, {kind:"sell"|"gift"}>} action @param {State} state */
  useHarvest(now, actor, action, state) {
    const harvest = /** @type {Harvest | undefined} */ (
      this.db
        .prepare(
          `SELECT * FROM ${gardenRuleTables(this.db).garden_harvests} WHERE id=?`,
        )
        .get(action.harvestId)
    );
    if (!harvest || harvest.quantity < action.quantity)
      throw Error("GARDEN_STOCK_UNAVAILABLE", {
        cause: {
          available: harvest?.quantity ?? 0,
          lastUse: harvest?.last_use ?? null,
        },
      });
    let giftId;
    if (action.kind === "sell") {
      const crop = this.getCrop(state.settings, harvest.crop_id);
      const multiplier =
        harvest.quality === "perfect"
          ? state.settings.perfectMultiplier
          : harvest.quality === "fine"
            ? state.settings.fineMultiplier
            : 1;
      const price = Math.round(crop.salePrice * multiplier * action.quantity);
      if (price !== action.price) throw Error("GARDEN_PRICE_CHANGED");
      this.changeBalance(now, actor, "sell", state, price);
    } else {
      if (
        action.recipient.kind === actor.kind &&
        action.recipient.id === actor.id
      )
        throw Error("GARDEN_RECIPIENT_UNAVAILABLE");
      giftId = randomUUID();
      this.db
        .prepare("INSERT INTO garden_gifts VALUES(?,?,?,?,?,?,?,?)")
        .run(
          giftId,
          now,
          harvest.id,
          actor.kind,
          actor.id,
          action.recipient.kind,
          action.recipient.id,
          action.quantity,
        );
    }
    this.db
      .prepare(
        `UPDATE ${gardenRuleTables(this.db).garden_harvests} SET quantity=quantity-?,last_use=? WHERE id=?`,
      )
      .run(action.quantity, action.kind, harvest.id);
    return {
      harvestId: harvest.id,
      quantity: action.quantity,
      ...(giftId && { giftId, cropId: harvest.crop_id }),
    };
  }

  /** @param {number} now @param {Actor} actor @param {string} action @param {State} state @param {number} delta */
  changeBalance(now, actor, action, state, delta) {
    if (!delta) return;
    const balance = state.balance + delta;
    if (balance < 0) throw Error("GARDEN_BALANCE_LOW");
    if (!Number.isSafeInteger(balance)) throw Error("GARDEN_BALANCE_OVERFLOW");
    this.statePort.recordLedger(now, actor, action, delta, balance);
    state.balance = balance;
  }
}
