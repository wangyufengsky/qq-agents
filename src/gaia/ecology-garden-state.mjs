// @ts-check
import { randomUUID } from "node:crypto";
import { normalizeSavedGardenSettings } from "../home/garden-state-port.mjs";
import {
  creditGardenStock,
  consumeGardenStock,
  initializeGardenEconomy,
  postGardenBalance,
  readGardenEconomy,
} from "./property-economy.mjs";
import {
  cultivatedGardenCommandsSchema,
  readCultivatedPlots,
  updateCultivatedPlot,
} from "./ecology-plot-store.mjs";

/** @typedef {import("../home/garden-service.mjs").State} State */
/** @typedef {import("../home/garden-service.mjs").Plot} Plot */
/** @typedef {import("../home/garden-rules.mjs").Settings} Settings */
/** @typedef {import("node:sqlite").DatabaseSync} Db */

/** The same GardenService rules can read and persist the authoritative plots
 * and clock from Gaia without storing a second plant or stock copy.
 */
export class CultivatedGardenState {
  /** @param {Db} db */
  constructor(db) {
    this.db = db;
  }

  stateRow() {
    return this.db
      .prepare(
        `
      SELECT g.elapsed,g.revision,g.settings_revision,g.weather_pool,s.settings
      FROM ecology_garden g JOIN ecology_garden_settings s USING(id) WHERE g.id=1
    `,
      )
      .get();
  }

  settings() {
    const row = this.stateRow();
    return row ? this.settingsFor(row) : undefined;
  }

  /** @param {Record<string,import("node:sqlite").SQLOutputValue>} row */
  settingsFor(row) {
    return normalizeSavedGardenSettings({
      ...JSON.parse(String(row.settings)),
      weather: JSON.parse(String(row.weather_pool)),
    });
  }

  /** @returns {State | undefined} */
  load() {
    const row = this.stateRow();
    if (!row) return;
    return {
      clock: Number(row.elapsed),
      revision: Number(row.revision),
      settingsRevision: Number(row.settings_revision),
      settings: this.settingsFor(row),
      plots: readCultivatedPlots(this.db).map(({ id, sheltered, plant }) => ({
        id,
        sheltered,
        plant,
      })),
      ...readGardenEconomy(this.db),
    };
  }

  clock() {
    return Number(
      this.db.prepare("SELECT elapsed FROM ecology_garden WHERE id=1").get()
        ?.elapsed ?? 0,
    );
  }

  initialized() {
    return Boolean(this.stateRow());
  }

  /** @param {string} roleId @param {string} generation */
  allowsRole(roleId, generation) {
    return Boolean(generation && this.settings()?.roles[roleId] === generation);
  }

  /** @param {Settings} settings */
  expandSettings(settings) {
    const { weather, ...data } = settings;
    this.db
      .prepare(
        `
      UPDATE ecology_garden SET weather_pool=?,settings_revision=settings_revision+1,enabled=?,speed=?
      WHERE id=1
    `,
      )
      .run(JSON.stringify(weather), Number(settings.enabled), settings.speed);
    this.db
      .prepare("UPDATE ecology_garden_settings SET settings=? WHERE id=1")
      .run(JSON.stringify(data));
  }

  /** @param {Settings} settings @param {Plot[]} plots */
  initialize(settings, plots) {
    this.assertWrite();
    this.db.exec(cultivatedGardenCommandsSchema);
    const world = this.db
      .prepare("SELECT target_ms,logical_ms FROM world")
      .get();
    if (!world) throw Error("GAIA_HOST_UNAVAILABLE");
    const { weather, ...data } = settings;
    this.db
      .prepare(
        `
      INSERT INTO ecology_garden(id,elapsed,world_target,world_logical,revision,settings_revision,enabled,speed,weather_seed,weather_pool,digest)
      VALUES(1,0,?,?,0,0,?,?,?,?,?)
    `,
      )
      .run(
        world.target_ms,
        world.logical_ms,
        Number(settings.enabled),
        settings.speed,
        randomUUID(),
        JSON.stringify(weather),
        "new-world",
      );
    this.db
      .prepare("INSERT INTO ecology_garden_settings VALUES(1,?)")
      .run(JSON.stringify(data));
    const plot = this.db.prepare(
      "INSERT INTO entities(id,place_id,kind,version,state) VALUES(?,'garden','garden-plot',1,?)",
    );
    for (const { id, sheltered } of plots)
      plot.run("garden-plot:" + id, JSON.stringify({ plot: id, sheltered }));
    initializeGardenEconomy(this.db, {
      balance: settings.initialBalance,
      seeds: {},
      fertilizer: 0,
    });
  }

  /** @param {number} now @param {import("../home/garden-service.mjs").Actor} actor @param {string} action @param {number} delta @param {number} balance */
  recordLedger(now, actor, action, delta, balance) {
    if (action === "initialize") {
      // The opening balance already exists when the first day is drawn.
      this.assertWrite();
      this.db
        .prepare(
          `
        INSERT INTO property_garden_ledger(at,actor_kind,actor_id,actor_generation,action,delta,balance)
        VALUES(?,?,?,?,?,?,?)
      `,
        )
        .run(
          now,
          actor.kind,
          actor.id,
          actor.generation ?? null,
          action,
          delta,
          balance,
        );
      return;
    }
    const saved = postGardenBalance(this.db, { actor, at: now, action, delta });
    if (saved !== balance) throw Error("GAIA_RULE_STATE_INVALID");
  }

  /** @param {State} state @param {number} [clock] */
  recordStock(state, clock) {
    this.assertWrite();
    this.saveStock(state);
    this.db
      .prepare(
        `
      UPDATE ecology_garden SET elapsed=MAX(elapsed,COALESCE(?,elapsed)),revision=revision+1
      WHERE id=1
    `,
      )
      .run(clock ?? null);
  }

  /** @param {State} state @param {number} clock */
  checkpoint(state, clock) {
    this.assertWrite();
    this.savePlots(state.plots);
    this.saveStock(state);
    this.db
      .prepare("UPDATE ecology_garden SET elapsed=MAX(elapsed,?) WHERE id=1")
      .run(clock);
  }

  /** @param {State} state @param {Settings} settings */
  configure(state, settings) {
    this.checkpoint(state, state.clock);
    this.expandSettings(settings);
  }

  /** @param {State} state */
  commitAction(state) {
    this.checkpoint(state, state.clock);
    this.db.exec("UPDATE ecology_garden SET revision=revision+1 WHERE id=1");
  }

  /** @param {State} state @param {number} clock */
  closeDays(state, clock) {
    this.checkpoint(state, clock);
  }

  assertWrite() {
    if (!this.db.isTransaction) throw Error("GAIA_RULE_STATE_INVALID");
  }

  /** @param {Plot[]} plots */
  savePlots(plots) {
    const stored = readCultivatedPlots(this.db);
    for (const plot of plots) {
      const previous = stored.find(({ id }) => id === plot.id);
      if (!previous) throw Error("GAIA_RULE_STATE_INVALID");
      updateCultivatedPlot(this.db, previous, plot);
    }
  }

  /** @param {Pick<State,"seeds"|"fertilizer">} state */
  saveStock(state) {
    const stored = readGardenEconomy(this.db);
    for (const id of new Set([
      ...Object.keys(stored.seeds),
      ...Object.keys(state.seeds),
    ])) {
      const delta = (state.seeds[id] ?? 0) - (stored.seeds[id] ?? 0);
      if (delta)
        (delta > 0 ? creditGardenStock : consumeGardenStock)(this.db, {
          kind: "seed",
          id,
          quantity: Math.abs(delta),
        });
    }
    const delta = state.fertilizer - stored.fertilizer;
    if (delta)
      (delta > 0 ? creditGardenStock : consumeGardenStock)(this.db, {
        kind: "fertilizer",
        quantity: Math.abs(delta),
      });
  }
}
