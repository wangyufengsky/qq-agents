// @ts-check

/** @typedef {import("node:sqlite").DatabaseSync} Db */

// Both identifiers are fixed schema names. Binding an authority selects the
// dedicated table before any rule is compiled, without retrying another store.
const schemas = {
  legacy: Object.freeze({
    garden_board_notes: "garden_board_notes",
    garden_rumors: "garden_rumors",
    garden_almanac: "garden_almanac",
    garden_almanac_migration: "garden_almanac_migration",
    garden_explorer_editions: "garden_explorer_editions",
    garden_story_presets: "garden_story_presets",
    garden_neighbor_pairs: "garden_neighbor_pairs",
    garden_event_followups: "garden_event_followups",
    garden_events: "garden_events",
    garden_mystery_bags: "garden_mystery_bags",
    garden_reward_stock: "garden_reward_stock",
    garden_delegations: "garden_delegations",
    garden_delegation_requests: "garden_delegation_requests",
    garden_delegation_steps: "garden_delegation_steps",
    garden_explorer_comparisons: "garden_explorer_comparisons",
    garden_table_followups: "garden_table_followups",
    garden_memory_coverage: "garden_memory_coverage",
    garden_memory_days: "garden_memory_days",
    garden_memory_returns: "garden_memory_returns",
    garden_memory_followups: "garden_memory_followups",
    garden_gate_history: "garden_gate_history",
    garden_plant_archive: "garden_plant_archive",
    garden_facts: "garden_facts",
    garden_actions: "garden_actions",
    garden_harvests: "garden_harvests",
    garden_ledger: "garden_ledger",
    garden_gifts: "garden_gifts",
    garden_facilities: "garden_facilities",
  }),
  world: Object.freeze({
    garden_board_notes: "ecology_garden_board_notes",
    garden_rumors: "ecology_garden_rumors",
    garden_almanac: "ecology_garden_almanac",
    garden_almanac_migration: "ecology_garden_almanac_migration",
    garden_explorer_editions: "ecology_garden_explorer_editions",
    garden_story_presets: "ecology_garden_story_presets",
    garden_neighbor_pairs: "ecology_garden_neighbor_pairs",
    garden_event_followups: "ecology_garden_event_followups",
    garden_events: "ecology_garden_events",
    garden_mystery_bags: "ecology_garden_mystery_bags",
    garden_reward_stock: "ecology_garden_reward_stock",
    garden_delegations: "ecology_garden_delegations",
    garden_delegation_requests: "ecology_garden_delegation_requests",
    garden_delegation_steps: "ecology_garden_delegation_steps",
    garden_explorer_comparisons: "ecology_garden_explorer_comparisons",
    garden_table_followups: "ecology_garden_table_followups",
    garden_memory_coverage: "ecology_garden_memory_coverage",
    garden_memory_days: "ecology_garden_memory_days",
    garden_memory_returns: "ecology_garden_memory_returns",
    garden_memory_followups: "ecology_garden_memory_followups",
    garden_gate_history: "ecology_garden_gate_history",
    garden_plant_archive: "history_plant_archive",
    garden_facts: "history_garden_facts",
    garden_actions: "property_garden_actions",
    garden_harvests: "property_garden_harvests",
    garden_ledger: "property_garden_ledger",
    garden_gifts: "property_garden_batch_transfers",
    garden_facilities: "property_garden_craft_facilities",
  }),
};

/** @type {WeakSet<Db>} */
const nativeConnections = new WeakSet();

/** @param {Db} db */
export function bindNativeGardenTables(db) {
  nativeConnections.add(db);
}

/** @param {Db} db */
export function gardenRuleTables(db) {
  return nativeConnections.has(db) ? schemas.world : schemas.legacy;
}

/** @param {Db} db */
export function gardenUsesWorldTables(db) {
  return nativeConnections.has(db);
}
