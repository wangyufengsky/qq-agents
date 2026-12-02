// @ts-check
import { defaultWeather } from "./garden-weather.mjs";
import { legacyEvents } from "./garden-event-rules.mjs";
import { withExpandedCrops } from "./garden-rules.mjs";

/** @typedef {import("./garden-service.mjs").State} State */
/** @typedef {import("./garden-service.mjs").Plot} Plot */
/** @typedef {import("./garden-rules.mjs").Settings} Settings */

/** Normalize the old settings shape before applying or importing its rules.
 * @param {ReturnType<typeof JSON.parse>} saved @returns {Settings}
 */
export function normalizeSavedGardenSettings(saved) {
  return {
    roles: {},
    giftBudgets: { total: 0, roles: {} },
    giftBudgetGenerations: {},
    delegationHours: 24,
    weather: defaultWeather,
    events: legacyEvents,
    careMode: "classic",
    ...saved,
    crops: withExpandedCrops(saved.crops),
  };
}

/** Legacy data is read only by the old runtime or the cutpoint normalizer. */
export class LegacyGardenState {
  /** @param {import("node:sqlite").DatabaseSync} db */
  constructor(db) {
    this.db = db;
  }

  settings() {
    const row = this.db
      .prepare("SELECT settings FROM garden_state WHERE id=1")
      .get();
    return row ? JSON.parse(String(row.settings)) : undefined;
  }

  /** @param {Settings} settings */
  expandSettings(settings) {
    this.db
      .prepare(
        "UPDATE garden_state SET settings=?,settings_revision=settings_revision+1 WHERE id=1",
      )
      .run(JSON.stringify(settings));
  }

  /** @param {Settings} settings @param {Plot[]} plots */
  initialize(settings, plots) {
    this.db
      .prepare("INSERT INTO garden_state VALUES(1,0,0,0,?,?,?,'{}',0)")
      .run(
        JSON.stringify(settings),
        settings.initialBalance,
        JSON.stringify(plots),
      );
  }

  /** @param {number} now @param {import("./garden-service.mjs").Actor} actor @param {string} action @param {number} delta @param {number} balance */
  recordLedger(now, actor, action, delta, balance) {
    this.db
      .prepare(
        "INSERT INTO garden_ledger(at,actor_kind,actor_id,action,delta,balance) VALUES(?,?,?,?,?,?)",
      )
      .run(now, actor.kind, actor.id, action, delta, balance);
  }

  clock() {
    return Number(
      this.db.prepare("SELECT clock FROM garden_state WHERE id=1").get()
        ?.clock ?? 0,
    );
  }

  initialized() {
    return Boolean(
      this.db.prepare("SELECT 1 FROM garden_state WHERE id=1").get(),
    );
  }

  /** @param {string} roleId @param {string} generation */
  allowsRole(roleId, generation) {
    const row = this.db
      .prepare(
        "SELECT value FROM garden_state,json_each(settings,'$.roles') WHERE garden_state.id=1 AND key=?",
      )
      .get(roleId);
    return row?.value === generation;
  }

  /** @param {State} state @param {number} [clock] */
  recordStock(state, clock) {
    this.db
      .prepare(
        `
      UPDATE garden_state SET seeds=?,fertilizer=?,clock=MAX(clock,COALESCE(?,clock)),revision=revision+1
      WHERE id=1
    `,
      )
      .run(JSON.stringify(state.seeds), state.fertilizer, clock ?? null);
  }

  /** @param {State} _state @param {number} clock */
  checkpoint(_state, clock) {
    this.db
      .prepare("UPDATE garden_state SET clock=MAX(clock,?) WHERE id=1")
      .run(clock);
  }

  /** @param {State} state @param {Settings} settings */
  configure(state, settings) {
    this.db
      .prepare(
        "UPDATE garden_state SET clock=MAX(clock,?),settings_revision=settings_revision+1,settings=?,plots=? WHERE id=1",
      )
      .run(state.clock, JSON.stringify(settings), JSON.stringify(state.plots));
  }

  /** @param {State} state */
  commitAction(state) {
    this.db
      .prepare(
        "UPDATE garden_state SET clock=?,revision=revision+1,balance=?,plots=?,seeds=?,fertilizer=? WHERE id=1",
      )
      .run(
        state.clock,
        state.balance,
        JSON.stringify(state.plots),
        JSON.stringify(state.seeds),
        state.fertilizer,
      );
  }

  /** @param {State} state @param {number} clock */
  closeDays(state, clock) {
    this.db
      .prepare(
        "UPDATE garden_state SET plots=?,clock=MAX(clock,?),balance=? WHERE id=1",
      )
      .run(JSON.stringify(state.plots), clock, state.balance);
  }

  /** @returns {State | undefined} */
  load() {
    const row = this.db.prepare("SELECT * FROM garden_state WHERE id=1").get();
    if (!row) return;
    const saved = JSON.parse(String(row.settings));
    return {
      clock: Number(row.clock),
      revision: Number(row.revision),
      settingsRevision: Number(row.settings_revision),
      settings: normalizeSavedGardenSettings(saved),
      balance: Number(row.balance),
      plots: JSON.parse(String(row.plots)),
      seeds: JSON.parse(String(row.seeds)),
      fertilizer: Number(row.fertilizer),
    };
  }
}
