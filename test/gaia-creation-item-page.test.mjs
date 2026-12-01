import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createSocietyItem } from "../src/gaia/society-items.mjs";
import { requireActor, state } from "../src/gaia/society-state.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

test("the resident tool restores a named work and its action on a later inventory page", async (t) => {
  const cfg = config(2);
  cfg.gaia = { enabled: true, avatarRoles: cfg.agents.map(({ id }) => id) };
  for (const role of cfg.agents) {
    role.home.enabled = true;
    role.tools.push(...GAIA_TOOLS);
  }
  const { runtime } = fixture(t, { cfg });
  runtime.clock = () => new Date(1000);
  runtime.initializeRuntime();
  const [maker, other] = cfg.agents.map(({ id }) => context(runtime, id));
  const world = runtime.gaia.boundWorld(maker.agentId);
  const manifest = JSON.parse(
    readFileSync(
      new URL("../src/gaia/packs/rose.json", import.meta.url),
      "utf8",
    ),
  );
  installWorldPack(world, manifest);
  const act = async (args) => {
    const result = await runtime.callTool(maker, "gaia_act", args);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result;
  };
  const pack = { packId: manifest.packId, version: manifest.version };
  await act({
    ...pack,
    action: "materials.claim",
    requestId: "page-materials",
  });
  const work = await act({
    ...pack,
    action: "item.craft",
    requestId: "page-craft",
    recipeId: "rose",
    name: "分页玫瑰",
    description: "第六页的原创作品",
  });
  world.db.exec("BEGIN IMMEDIATE");
  try {
    const active = state(world);
    const owner = requireActor(world.db, maker.agentId);
    for (let index = 0; index < 65; index++)
      createSocietyItem(active, {
        id: "item:early-" + String(index).padStart(2, "0"),
        itemType: "memento",
        owner,
      });
    world.db.exec("COMMIT");
  } catch (error) {
    world.db.exec("ROLLBACK");
    throw error;
  }

  let itemAfter;
  let visible;
  for (let index = 0; index < 6; index++) {
    visible = await runtime.callTool(
      maker,
      "gaia_observe",
      itemAfter ? { itemAfter } : {},
    );
    assert.equal(visible.society.itemPage.after, itemAfter ?? null);
    if (visible.society.items.some(({ id }) => id === work.target)) break;
    assert(!visible.creation.items.some(({ id }) => id === work.target));
    itemAfter = visible.society.itemPage.nextAfter;
    assert.ok(itemAfter);
  }
  assert.ok(itemAfter);
  const projected = visible.creation.items.find(({ id }) => id === work.target);
  assert.equal(projected.label, "分页玫瑰");
  assert.equal(projected.description, "第六页的原创作品");
  assert.equal(projected.state.lifecycle, "crafted");
  assert.equal(runtime.gaia.sameLocalVisibility(maker, visible), true);
  const unowned = await runtime.callTool(other, "gaia_observe", { itemAfter });
  assert(!unowned.creation.items.some(({ id }) => id === work.target));

  const offered = visible.availableActions.find(
    ({ action, target }) => action === "item.plant" && target === work.target,
  );
  assert.ok(offered);
  assert.equal(offered.expectedVersion, projected.version);
  const planted = await act({ ...offered, requestId: "page-plant" });
  assert.equal(planted.target, work.target);
  const current = await runtime.callTool(maker, "gaia_observe", {});
  assert.equal(
    current.entities.find(({ id }) => id === work.target).state.lifecycle,
    "planted",
  );
});
