import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function createOldGardenFixture(baseline, root) {
  const load = (file) => import(pathToFileURL(path.join(baseline, file)).href);
  const [
    { MemoryStore },
    { ConfigStore },
    { defaultGardenSettings },
    { HomeService },
    { config },
  ] = await Promise.all([
    load("src/memory/store.mjs"),
    load("src/core/config.mjs"),
    load("src/home/garden-rules.mjs"),
    load("src/home/service.mjs"),
    load("test/helpers.mjs"),
  ]);
  fs.mkdirSync(root, { mode: 0o700 });
  const configStore = new ConfigStore(
    path.join(root, "config.json"),
    config(2),
  );
  const store = new MemoryStore(path.join(root, "memory.sqlite"));
  try {
    const start = Date.UTC(2026, 10, 16);
    const home = new HomeService({
      memory: store,
      configStore,
      config: configStore.value,
      now: () => start,
    });
    const { garden } = home;
    const generation = home.generation("agent-0");
    const policy = defaultGardenSettings();
    policy.roles = { "agent-0": generation };
    policy.crops.clover.hours = 2;
    policy.crops.clover.dailyWater = 0;
    if (policy.weather) {
      policy.weather.fallback = "cloud";
      for (const entry of Object.values(policy.weather.entries))
        entry.weight = 0;
    }
    garden.initialize(start, policy);
    const lease = 5 * 60 * 60 * 1000;
    garden.desktopSync(start, lease);
    const act = (at, requestId, action) =>
      garden.act(
        at,
        { kind: "admin", id: "administrator" },
        { requestId, action },
      );
    const { plantId } = act(start, "older-sow-for-stock", {
      kind: "plant",
      plot: 1,
      cropId: "clover",
      buyPrice: 0,
    });
    act(start, "older-water-for-stock", { kind: "water", plot: 1, plantId });
    const later = start + 3 * 60 * 60 * 1000;
    const harvest = act(later, "older-harvest-stock", {
      kind: "harvest",
      plot: 1,
      plantId,
    });
    const growing = act(later, "older-sow-growing", {
      kind: "plant",
      plot: 2,
      cropId: "clover",
      buyPrice: 0,
    });
    act(later, "older-water-growing", {
      kind: "water",
      plot: 2,
      plantId: growing.plantId,
    });
    garden.desktopStop(later);
    const state = garden.requireState();
    assert.equal(state.plots[1].plant.id, growing.plantId);
    assert.equal(state.plots[1].plant.status, "growing");
    assert.ok(harvest.harvestId);
    return {
      harvestId: harvest.harvestId,
      plantId: growing.plantId,
      generation,
      clock: state.clock,
      revision: state.revision,
    };
  } finally {
    store.close();
  }
}
