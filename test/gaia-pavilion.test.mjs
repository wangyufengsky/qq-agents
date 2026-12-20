import { createSocietyItem } from "../src/gaia/society-items.mjs";
import { requireActor } from "../src/gaia/society-state.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { inlineGaia } from "./fixtures/gaia-wire.mjs";
import test from "node:test";
import { installWorldPack, retireWorldPack } from "../src/gaia/world-packs.mjs";
import { astralToday, todayQuery } from "../src/gaia/astral-today.mjs";
import { astralBlueprintAt } from "../src/gaia/astral-npcs.mjs";
import { validateAstralBlueprint } from "../public/home-space/astral-blueprint.mjs";
import { HomeStore } from "../src/home/store.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

const pack = { packId: "rose-garden", version: 1 };
const manifest = JSON.parse(
  readFileSync(new URL("../src/gaia/packs/rose.json", import.meta.url)),
);
const design = {
  action: "construct.design",
  name: "海边的玫瑰",
  purpose: "展出小画",
  templateRevision: 1,
};
const sponsor = (target) => ({
  action: "construct.sponsor",
  target,
  clippings: 1,
  durationMs: 30000,
});
const claim = { action: "materials.claim", ...pack };
const craft = { action: "item.craft", ...pack, recipeId: "rose" };
function setup(t, count = 3) {
  const cfg = config(count);
  cfg.gaia.avatarRoles = cfg.agents.slice(0, 3).map((a) => a.id);
  for (const a of cfg.agents) a.tools.push(...GAIA_TOOLS);
  let now = 1000;
  const { runtime } = fixture(t, { cfg, clock: () => new Date(now) });
  runtime.initializeRuntime();
  const people = cfg.agents.map((a) => context(runtime, a.id));
  const world = () => runtime.gaia.worldFor(people[0].agentId);
  const view = (i) =>
    runtime.callTool(people[i], "gaia_observe", { detail: "full" });
  const act = (i, args) =>
    runtime.callTool(people[i], "gaia_act", {
      requestId: randomUUID(),
      ...args,
    });
  const ok = async (i, args) => {
    const r = await act(i, args);
    assert.equal(r.status, "succeeded", JSON.stringify(r));
    return r;
  };
  const vote = (i, p, vote = "yes", requestId = randomUUID()) =>
    ok(i, {
      action: "construct.vote",
      target: p.target,
      expectedVersion: p.version,
      vote,
      requestId,
    });
  const start = () => installWorldPack(world(), manifest);
  const enter = async (i, target) =>
    ok(i, {
      action: "move",
      target,
      expectedVersion: (await view(i)).avatar.version,
    });
  const stock = async () =>
    (await view(0)).creation.materials.find((m) => m.id === "garden-clipping");
  const advance = (ms) => {
    now += ms;
    runtime.syncGaia();
  };
  return {
    runtime,
    people,
    world,
    act,
    ok,
    view,
    vote,
    start,
    enter,
    stock,
    advance,
  };
}

test("voluntary co-design pins a layout, one contribution and the actual majority across restart", async (t) => {
  const f = setup(t);
  const { view, ok, act, vote, world, stock } = f;
  assert.equal((await act(0, design)).status, "rejected");
  f.start();
  const guarded = context(f.runtime, "agent-0");
  guarded.privateRead.add("operations:fixture");
  await assert.rejects(
    f.runtime.callTool(guarded, "gaia_act", {
      ...design,
      requestId: randomUUID(),
    }),
    { message: "HOME_SOURCE_DENIED" },
  );
  const preview = await ok(1, { ...design, dryRun: true });
  assert.equal(preview.impact.cost.count, 1);
  assert.deepEqual((await view(0)).creation.scenes.pavilionPlans.drafts, []);
  const blocked = await act(1, { ...design, at: [9, 9], dryRun: true });
  assert.equal(blocked.status, "rejected");
  assert.ok(
    blocked.layout.blockedCells.length && blocked.layout.suggest.length,
  );
  const first = await ok(1, design);
  const other = (await view(0)).creation.scenes.pavilionPlans.drafts[0];
  assert.equal(other.id, first.target);
  const revised = await ok(0, {
    ...design,
    templateRevision: 2,
    parent: other.id,
    name: "灯下小画廊",
  });
  const terms = sponsor(revised.target);
  assert.equal((await act(0, terms)).reason, "GAIA_PACK_MATERIALS");
  await ok(0, claim);
  const p = await ok(0, terms);
  assert.equal((await stock()).quantity, 1);
  assert.equal((await stock()).reserved, 1);
  assert.equal((await act(0, craft)).reason, "GAIA_PACK_MATERIALS");
  const recipe = await ok(0, {
    action: "template.create",
    name: "枝条环",
    description: "玫瑰枝编成",
    materials: [
      {
        packId: pack.packId,
        packVersion: pack.version,
        material: "garden-clipping",
        count: 1,
      },
    ],
  });
  const refused = await act(0, {
    action: "template.craft",
    target: recipe.target,
    expectedVersion: 1,
  });
  assert.match(refused.feedback, /还差 1 份 garden-clipping/);
  assert(
    !(await view(0)).availableActions.some((a) => a.action === "item.craft"),
  );
  assert.equal((await act(0, terms)).reason, "GAIA_SOCIETY_CONFLICT");
  const yes = await vote(1, p);
  assert.equal(yes.result, "open");
  f.runtime.gaia.close();
  const frozen = (await view(2)).creation.scenes.proposals[0];
  assert.equal(frozen.design.parent, first.target);
  assert.equal(frozen.design.templateRevision, 2);
  assert.equal((await stock()).reserved, 1);
  const requestId = randomUUID();
  const built = await vote(2, yes, "yes", requestId);
  assert.equal(built.result, "adopted");
  assert.equal((await vote(2, yes, "yes", requestId)).eventSeq, built.eventSeq);
  assert.equal((await stock()).quantity, 0);
  assert.equal((await stock()).reserved, 0);
  const place = built.placeId;
  const board = astralBlueprintAt(world().db, place);
  assert.ok(board.objects.some((x) => x.ref === "street-pavilion"));
  assert.ok(board.objects.filter((x) => x.ref === "warm-lamp").length >= 2);
  await f.enter(0, place);
  await f.enter(1, place);
  const current = await view(0);
  assert.equal(current.place.label, "灯下小画廊");
  const activity = current.availableActions.find(
    (a) => a.action === "construct.activity",
  );
  assert.ok(activity);
  const manage = async (i, operation) =>
    act(i, {
      action: "construct.manage",
      target: place,
      operation,
      expectedVersion: (await view(i)).creation.scenes.pavilion.version,
    });
  assert.equal((await manage(1, "take")).status, "rejected");
  assert.equal((await manage(0, "close")).open, false);
  assert.equal((await act(1, activity)).status, "rejected");
  assert.equal((await manage(0, "release")).manager, null);
  assert.equal((await manage(1, "take")).manager, (await view(1)).avatar.id);
  assert.equal((await manage(1, "open")).open, true);
  await ok(1, activity);
  assert.equal(
    (await view(1)).creation.scenes.pavilion.design.purpose,
    design.purpose,
  );
  await f.enter(0, "garden");
  world().releaseResidents((id) => id === f.people[1].agentId);
  const next = (await view(2)).exits.find((exit) => exit.id === place);
  assert.equal(next.label, "灯下小画廊");
  await f.enter(2, place);
  assert.equal((await manage(2, "take")).manager, (await view(2)).avatar.id);
  assert.equal(
    (await view(2)).creation.scenes.pavilion.builtSeq,
    built.eventSeq,
  );
});

test("withdrawal, rejection, expiry and changed site release a hold without transferring votes", async (t) => {
  const f = setup(t);
  const { view, ok, vote, stock, act } = f;
  f.start();
  await ok(0, claim);
  const draft = await ok(1, design);
  const begin = () => ok(0, sponsor(draft.target));
  const p = await vote(1, await begin());
  await ok(0, {
    action: "construct.withdraw",
    target: p.target,
    expectedVersion: p.version,
  });
  assert.equal((await stock()).reserved, 0);
  const retry = await begin();
  assert.equal((await view(1)).creation.scenes.proposals[0].ownVote, null);
  assert.equal(
    (await vote(2, await vote(1, retry, "no"), "no")).result,
    "rejected",
  );
  assert.equal((await stock()).reserved, 0);
  await begin();
  f.advance(31000);
  assert.equal((await stock()).reserved, 0);
  const active = await vote(0, await begin());
  new HomeStore(f.world().db).commit(
    "astral-public:garden",
    { layout: null, expectedRevision: 0, requestId: randomUUID() },
    null,
    (x) => x,
    0,
  );
  assert.equal((await vote(2, active)).result, "conflicted");
  assert.equal((await stock()).reserved, 0);
  assert.equal(
    f.world().db.prepare("SELECT count(*) n FROM creation_spaces").get().n,
    0,
  );
  assert.equal(
    (await act(0, sponsor(draft.target))).reason,
    "GAIA_SOCIETY_CONFLICT",
  );
  await ok(0, craft);
});

test("a failed route write leaves the original vote, stock and receipt available for retry", async (t) => {
  const f = setup(t);
  f.start();
  await f.ok(0, claim);
  const proposal = await f.vote(
    0,
    await f.ok(0, sponsor((await f.ok(1, design)).target)),
  );
  const db = f.world().db;
  db.exec(
    "CREATE TEMP TRIGGER refuse_path BEFORE INSERT ON habitat_connection_routes BEGIN SELECT RAISE(ABORT,'fixture route unavailable'); END",
  );
  const requestId = randomUUID();
  await assert.rejects(
    f.vote(2, proposal, "yes", requestId),
    /fixture route unavailable/,
  );
  assert.equal((await f.stock()).reserved, 1);
  assert.equal((await f.stock()).quantity, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM creation_spaces").get().n, 0);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM habitat_scene_layouts WHERE scene_key LIKE 'astral-public:pack-space:%'",
      )
      .get().n,
    0,
  );
  db.exec("DROP TRIGGER refuse_path");
  assert.equal((await f.vote(2, proposal, "yes", requestId)).result, "adopted");
  assert.equal((await f.stock()).quantity, 0);
});

test("custom siting cannot publish a blueprint and retiring the exact pack prevents construction", async (t) => {
  const f = setup(t);
  f.start();
  await f.ok(0, claim);
  const custom = await f.ok(0, { ...design, at: [5, 2] });
  assert.equal(custom.impact.reviewOnly, true);
  assert.equal((await f.act(0, sponsor(custom.target))).status, "rejected");
  const p = await f.ok(0, sponsor((await f.ok(0, design)).target));
  retireWorldPack(f.world(), pack.packId, 1);
  assert.equal((await f.vote(1, await f.vote(0, p))).result, "conflicted");
  assert.equal((await f.stock()).quantity, 1);
  assert.equal((await f.stock()).reserved, 0);
});

const woodPack = { packId: "flower-stand", version: 1 };
const wood = { action: "materials.claim", ...woodPack };
const shelfDesign = {
  action: "construct.design",
  name: "春日展架",
  purpose: "挂大家画的花",
  templateRevision: 3,
  at: [5, 4],
};
const offerWood = (target) => ({
  action: "construct.sponsor",
  wood: 1,
  durationMs: 30000,
  target,
});
function shelfSetup(t, count = 3) {
  const f = setup(t, count);
  const manifest = JSON.parse(
    readFileSync(
      new URL("../src/gaia/packs/flower-stand.json", import.meta.url),
    ),
  );
  installWorldPack(f.world(), manifest);
  const lumber = async (i) =>
    (await f.view(i)).creation.materials.find((m) => m.id === "wood");
  const propose = async () => {
    const draft = await f.ok(1, shelfDesign);
    const first = await f.ok(0, offerWood(draft.target));
    return f.ok(1, offerWood(first.target));
  };
  return { ...f, lumber, propose };
}
test("neighbors preview a shelf, reserve separately and spend only after a majority", async (t) => {
  const f = shelfSetup(t),
    { runtime, act, view, ok, vote, lumber } = f;
  const preview = await ok(1, { ...shelfDesign, dryRun: true });
  assert.deepEqual(preview.impact.at, shelfDesign.at);
  assert.equal(preview.impact.cost.count, 2);
  assert.equal((await view(0)).creation.scenes.shelfPlans.drafts.length, 0);
  assert.equal(
    (await act(1, { ...shelfDesign, at: [12, 8] })).status,
    "rejected",
  );
  const plans = (
    await runtime.callModelTool(f.people[0], "gaia_observe", {
      detail: "l1",
      focus: "creation",
    })
  ).creation.scenes.shelfPlans;
  assert.equal(plans.templateRevision, 3);
  assert.ok(plans.positions.some(([x, y]) => x === 5 && y === 4));
  const firstDraft = await ok(1, shelfDesign);
  const partner = f.people[1];
  partner.privateRead.add("operations:fixture");
  await assert.rejects(
    act(1, { ...shelfDesign, purpose: "只作受限材料测试" }),
    { message: "HOME_SOURCE_DENIED" },
  );
  assert.equal(
    (await act(0, offerWood(firstDraft.target))).reason,
    "GAIA_PACK_MATERIALS",
  );
  await ok(0, wood);
  await ok(1, wood);
  const sponsor = (v, target) =>
    v.creation.scenes.availableActions.find(
      (a) => a.action === "construct.sponsor" && a.target === target,
    );
  const first = await ok(0, sponsor(await view(0), firstDraft.target));
  assert.equal((await lumber(0)).reserved, 1);
  const waiting = (await view(1)).creation.scenes.proposals[0];
  assert.equal(waiting.canVote, false);
  assert.equal((await act(0, offerWood(first.target))).status, "rejected");
  assert.equal(
    (
      await act(2, {
        action: "construct.vote",
        target: first.target,
        expectedVersion: 1,
        vote: "yes",
      })
    ).status,
    "rejected",
  );
  const second = await ok(1, sponsor(await view(1), first.target));
  assert.ok(partner.privateRead.has("operations:fixture"));
  assert.equal(first.target, second.target);
  const oldCraft = {
    action: "item.craft",
    ...woodPack,
    recipeId: "flower-stand",
  };
  assert.equal((await act(1, oldCraft)).reason, "GAIA_PACK_MATERIALS");
  const frame = await ok(0, {
    action: "template.create",
    name: "画框",
    description: "用一根木料",
    materials: [
      { packId: woodPack.packId, packVersion: 1, material: "wood", count: 1 },
    ],
  });
  assert.equal(
    (
      await act(0, {
        action: "template.craft",
        target: frame.target,
        expectedVersion: 1,
      })
    ).reason,
    "GAIA_PACK_MATERIALS",
  );
  runtime.gaia.close();
  runtime.syncGaia();
  const yes = await vote(1, second);
  const requestId = randomUUID();
  const won = await vote(2, yes, "yes", requestId);
  assert.equal(won.result, "adopted");
  assert.equal((await vote(2, yes, "yes", requestId)).eventSeq, won.eventSeq);
  for (const i of [0, 1]) {
    assert.equal((await lumber(i)).quantity, 0);
    assert.equal((await lumber(i)).reserved, 0);
  }
  const built = f
    .world()
    .db.prepare(
      "SELECT i.id, e.place_id AS place, i.placement, i.portable FROM society_items i JOIN entities e ON e.id=i.id WHERE item_type='display-shelf'",
    )
    .all();
  assert.deepEqual(
    built.map((x) => ({ ...x })),
    [
      {
        id: "society:shelf:garden",
        place: "garden",
        placement: "public",
        portable: 0,
      },
    ],
  );
  assert.equal((await view(0)).creation.scenes.shelfPlans, undefined);
  assert.equal(
    astralToday(runtime, todayQuery.parse({})).entries.filter(
      (e) => e.title === "春日展架 · 公共展架建成",
    ).length,
    1,
  );
  assert.equal(
    (
      await act(1, {
        action: "item.claim",
        target: built[0].id,
        expectedVersion: 1,
      })
    ).status,
    "rejected",
  );
  assert.equal((await act(0, shelfDesign)).status, "rejected");
});
test("neither wood donation is spent when the sponsors withdraw, time passes, or the site changes", async (t) => {
  const f = shelfSetup(t),
    { propose, lumber, ok, vote, view } = f;
  await ok(0, wood);
  await ok(1, wood);
  const verify = async () => {
    for (const i of [0, 1]) {
      assert.equal((await lumber(i)).quantity, 1);
      assert.equal((await lumber(i)).reserved, 0);
    }
    const garden = await view(0);
    assert.ok(garden.creation.scenes.shelfPlans);
    const cue = garden.shelfConstruction;
    assert.equal(cue.remainingMs, undefined);
    assert.ok(cue.design.draft.dryRun);
    assert.ok(
      !cue.availableActions.some((a) =>
        ["construct.withdraw", "construct.vote"].includes(a.action),
      ),
    );
  };
  const p = await propose();
  await ok(1, {
    action: "construct.withdraw",
    target: p.target,
    expectedVersion: p.version,
  });
  await verify();
  await propose();
  f.advance(31000);
  await verify();
  assert.equal(
    (await vote(2, await vote(1, await propose(), "no"), "no")).result,
    "rejected",
  );
  await verify();
  const active = await vote(1, await propose());
  new HomeStore(f.world().db).commit(
    "astral-public:garden",
    { layout: null, expectedRevision: 0, requestId: randomUUID() },
    null,
    (x) => x,
    0,
  );
  assert.equal((await vote(2, active)).result, "conflicted");
  await verify();
});

test("a failed installation rolls back both debits and the decisive vote; a retired pack releases both holds", async (t) => {
  for (const retire of [false, true]) {
    const f = shelfSetup(t);
    const { db } = f.world();
    await f.ok(0, wood);
    await f.ok(1, wood);
    const p = await f.vote(0, await f.propose());
    const requestId = randomUUID();
    if (retire) {
      retireWorldPack(f.world(), woodPack.packId, woodPack.version);
    } else {
      db.exec(
        "CREATE TEMP TRIGGER shelf_fail BEFORE INSERT ON society_items WHEN NEW.item_type='display-shelf' BEGIN SELECT RAISE(ABORT,'display unavailable'); END",
      );
      await assert.rejects(
        f.vote(2, p, "yes", requestId),
        /display unavailable/,
      );
      for (const i of [0, 1]) {
        assert.equal((await f.lumber(i)).quantity, 1);
        assert.equal((await f.lumber(i)).reserved, 1);
      }
      db.exec("DROP TRIGGER shelf_fail");
    }
    assert.equal(
      (await f.vote(2, p, "yes", requestId)).result,
      retire ? "conflicted" : "adopted",
    );
    for (const i of [0, 1]) {
      assert.equal((await f.lumber(i)).quantity, retire ? 1 : 0);
      assert.equal((await f.lumber(i)).reserved, 0);
    }
  }
});

test("a resident can rework a public draft around existing objects and a planting spot", async (t) => {
  const f = shelfSetup(t);
  const early = await f.ok(0, shelfDesign);
  await f.ok(0, wood);
  const pending = await f.ok(0, offerWood(early.target));
  const store = new HomeStore(f.world().db);
  const layout = {
    version: 1,
    base: "field-island",
    palette: {},
    definitions: [],
    objects: [{ id: "spring-tree", ref: "tree", name: "新树", at: [5, 4] }],
    anchors: [{ slot: "plot.1", at: [0, 5] }],
  };
  store.commit(
    "astral-public:garden",
    { layout, expectedRevision: 0, requestId: randomUUID() },
    null,
    validateAstralBlueprint,
    0,
  );
  const plans = (await f.view(1)).creation.scenes.shelfPlans;
  assert.deepEqual(plans.positions, [[4, 5]]);
  assert.deepEqual(plans.drafts, []);
  await f.ok(1, wood);
  const changed = (await f.view(1)).creation.scenes;
  assert.equal(changed.shelfPlans.changedProposal, pending.target);
  const local = async (i) =>
    (await inlineGaia(f.runtime, f.people[i], { detail: "l0" })).seen
      .shelfConstruction;
  const stale = await local(1);
  assert.equal(stale.changed, true);
  assert.ok(
    !stale.availableActions.some(
      (d) => d.action === "materials.claim" || d.action === "construct.sponsor",
    ),
  );
  assert.ok(
    (await local(0)).availableActions.some(
      (d) => d.action === "construct.withdraw",
    ),
  );
  assert.ok(
    !changed.availableActions.some(
      (a) => a.action === "construct.sponsor" && a.target === pending.target,
    ),
  );
  assert.equal(
    (await f.act(1, offerWood(pending.target))).reason,
    "GAIA_SOCIETY_CONFLICT",
  );
  const takeBack = (await f.view(0)).creation.scenes.availableActions.find(
    (a) => a.action === "construct.withdraw" && a.target === pending.target,
  );
  await f.ok(0, takeBack);
  assert.equal((await f.lumber(0)).reserved, 0);
  assert.equal(
    (await f.act(1, offerWood(early.target))).reason,
    "GAIA_SOCIETY_CONFLICT",
  );
  assert.equal((await f.act(1, shelfDesign)).reason, "GAIA_SOCIETY_CONFLICT");
  const amended = await f.ok(1, {
    ...shelfDesign,
    at: plans.positions[0],
    parent: early.target,
  });
  assert.equal(
    (await f.view(0)).creation.scenes.shelfPlans.drafts[0].parent,
    early.target,
  );
  const updated = await f.ok(1, offerWood(amended.target));
  assert.equal((await f.lumber(1)).reserved, 1);
  await f.ok(1, {
    action: "construct.withdraw",
    target: updated.target,
    expectedVersion: updated.version,
  });
  assert.equal((await f.lumber(1)).reserved, 0);
  assert.deepEqual(
    store.read("astral-public:garden", null).layout.objects,
    layout.objects,
  );
});

async function exhibit(f, i, name) {
  const template = await f.ok(i, {
    action: "template.create",
    name,
    description: "花园里的" + name,
  });
  const item = await f.ok(i, {
    action: "template.craft",
    target: template.target,
    expectedVersion: 1,
  });
  const placed = await f.ok(i, {
    action: "item.place",
    target: item.target,
    expectedVersion: item.version,
    placement: "public",
  });
  return {
    action: "shelf.submit",
    source: { kind: "item", id: item.target, version: placed.version },
  };
}
test("two neighbors build a public shelf with a third artist and independent live entries", async (t) => {
  const f = shelfSetup(t),
    { runtime, people, act, view, ok, vote } = f;
  const model = scopedCatalog(runtime, people[0], {
    names: ["gaia_observe", "gaia_act"],
  }).tools;
  const command = model.find((x) => x.name === "gaia_act");
  for (const key of ["shelf.submit", "shelf.withdraw", "wood"]) {
    assert.ok(command.description.includes(key));
    assert.ok(JSON.stringify(command.inputSchema).includes(key));
  }
  assert.match(
    model.find((x) => x.name === "gaia_observe").description,
    /shelfPlans/,
  );
  await ok(0, wood);
  await ok(1, wood);
  const accepted = await vote(2, await vote(0, await f.propose()));
  assert.equal(accepted.result, "adopted");
  const shelf = async () => (await view(0)).society.shelf;
  assert.equal((await shelf()).name, shelfDesign.name);
  assert.equal((await shelf()).entries.length, 0);
  const moon = await exhibit(f, 2, "月光");
  const forest = await exhibit(f, 1, "林间");
  assert.equal((await act(0, moon)).status, "rejected");
  const posted = await ok(2, moon);
  assert.equal((await act(2, moon)).status, "rejected");
  const neighbor = await ok(1, forest);
  assert.deepEqual(
    (await shelf()).entries.map((e) => e.title),
    ["月光", "林间"],
  );
  assert.equal(
    (await act(2, { action: "shelf.withdraw", target: neighbor.target }))
      .status,
    "rejected",
  );
  const pending = await runtime.callTool(
    people[0],
    "gaia_observe",
    { focus: "society", detail: "l1" },
    { deferInput: true },
  );
  const stored = await ok(2, {
    action: "item.place",
    target: moon.source.id,
    expectedVersion: moon.source.version,
    placement: "stored",
  });
  assert.deepEqual(await runtime.directToolOutput(people[0], pending), {
    status: "withheld",
  });
  assert.equal((await shelf()).entries[0].title, "林间");
  await ok(2, {
    action: "item.place",
    target: moon.source.id,
    expectedVersion: stored.version,
    placement: "public",
  });
  assert.deepEqual(
    (await shelf()).entries.map((e) => e.title),
    ["林间"],
  );
  await ok(1, { action: "shelf.withdraw", target: neighbor.target });
  assert.equal((await shelf()).entries.length, 0);
  assert.notEqual(posted.target, neighbor.target);
  const { db } = f.world();
  const owner = requireActor(db, people[1].agentId);
  const keepsake = createSocietyItem({ db }, { itemType: "memento", owner });
  const placed = await ok(1, {
    action: "item.place",
    target: keepsake,
    placement: "public",
    expectedVersion: 1,
  });
  await ok(1, {
    action: "shelf.submit",
    source: { kind: "item", id: keepsake, version: placed.version },
  });
  const claimed = await ok(0, {
    action: "item.claim",
    target: keepsake,
    expectedVersion: placed.version,
  });
  assert.equal((await shelf()).entries.length, 0);
  const release = await ok(0, {
    action: "item.release",
    target: keepsake,
    expectedVersion: claimed.version,
  });
  assert.equal((await shelf()).entries[0].source.version, release.version);
  const rule = await act(0, {
    action: "proposal.create",
    target: (await shelf()).id,
    expectedVersion: 1,
    useLimit: 2,
    durationMs: 300000,
  });
  assert.equal(rule.status, "rejected");
});

test("residents rotate the first exhibit by world day and a newcomer can restore submission order", async (t) => {
  const f = shelfSetup(t, 4);
  const { runtime, people, ok, view, act, vote, advance } = f;
  await ok(0, wood);
  await ok(1, wood);
  const building = await f.propose();
  assert.equal((await vote(2, await vote(0, building))).result, "adopted");
  const entries = [];
  for (const [i, name] of ["月光", "林间", "花火"].entries())
    entries.push(await ok(i, await exhibit(f, i, name)));
  const shelf = async (i = 0) => (await view(i)).society.shelf;
  const first = async () => (await shelf()).entries[0]?.title;
  const propose = async (i, reason) => {
    const { society } = await view(i);
    assert.ok(
      !society.availableActions.some(
        (x) => x.action === "proposal.create" && x.target === society.shelf.id,
      ),
    );
    const { label, needs, draft } = society.starters.find(
      (x) => x.action === "proposal.create" && x.target === society.shelf.id,
    );
    assert.match(label, /首展/);
    assert.deepEqual(needs, ["reason", "durationMs"]);
    return ok(i, { ...draft, reason, durationMs: 300000 });
  };
  const ballot = (i, p, vote = "yes") =>
    ok(i, {
      action: "proposal.vote",
      target: p.target,
      expectedVersion: p.version,
      vote,
    });
  assert.equal(await first(), "月光");
  const prior = await shelf();
  assert.equal(prior.rule.shelfMode, "submission");
  const spec = scopedCatalog(runtime, people[0], {
    names: ["gaia_observe", "gaia_act"],
  }).tools;
  const tool = spec.find((t) => t.name === "gaia_act");
  assert.match(tool.description, /proposal\.create.*shelfMode.*proposal\.vote/);
  assert.ok(JSON.stringify(tool.inputSchema).includes("shelfMode"));
  assert.match(
    spec.find((t) => t.name === "gaia_observe").description,
    /首展.*previous/,
  );
  const generic = await act(0, {
    action: "proposal.create",
    target: prior.id,
    expectedVersion: prior.version,
    useLimit: 2,
    durationMs: 300000,
  });
  assert.equal(generic.status, "rejected");
  const reason = "让晚投稿的画也能排在最前面。";
  const rejected = await propose(0, "先听听大家的想法。");
  assert.equal(
    (await ballot(2, await ballot(1, rejected, "no"), "no")).result,
    "rejected",
  );
  assert.deepEqual((await shelf()).rule, prior.rule);
  const day = 86_400_000;
  const advanceTo = (time) => {
    const clock = () => f.world().clockState();
    advance(time - clock().logicalMs);
    for (let i = 0; i < 100 && clock().logicalMs < clock().targetMs; i++)
      advance(0);
    assert.equal(clock().logicalMs, time);
  };
  // Voting spans midnight. The day of adoption starts the rotation.
  advanceTo(day - 3000);
  const withdrawn = await propose(0, "我再想想。");
  assert.equal(
    (
      await ok(0, {
        action: "proposal.withdraw",
        target: withdrawn.target,
        expectedVersion: withdrawn.version,
      })
    ).result,
    "withdrawn",
  );
  const parallel = await propose(2, "每天换一件会有惊喜。");
  const proposal = await propose(1, reason);
  const row = (await view(2)).society.proposals.find(
    (p) => p.id === proposal.target,
  );
  const author = runtime.agent(people[1].agentId).name;
  assert.equal(row.reason, reason);
  assert.equal(row.proposerName, author);
  assert.equal(row.shelfMode, "daily");
  assert.equal(row.eligible, 3);
  assert.equal(row.useLimit, undefined);
  const pending = await ballot(2, proposal);
  assert.equal(pending.result, "open");
  assert.equal((await shelf()).rule.shelfMode, "submission");
  advanceTo(day + 1);
  const adopted = await ballot(0, pending);
  assert.equal(adopted.result, "adopted");
  assert.equal(
    (await ballot(2, await ballot(1, parallel))).result,
    "conflicted",
  );
  assert.equal((await shelf()).rule.reason, reason);
  assert.equal(await first(), "月光");
  advanceTo(2 * day - 1);
  assert.equal(await first(), "月光");
  advanceTo(2 * day);
  assert.equal(await first(), "林间");
  runtime.gaia.close();
  runtime.syncGaia();
  advanceTo(3 * day);
  assert.equal(await first(), "花火");
  runtime.config.gaia.avatarRoles.push(people[3].agentId);
  runtime.syncGaia();
  people[3] = context(runtime, people[3].agentId);
  assert.equal((await shelf(3)).rule.reason, reason);
  assert.equal((await shelf(3)).rule.proposerName, author);
  assert.equal((await shelf(3)).rule.effectiveDay, 2);
  await ok(1, { action: "shelf.withdraw", target: entries[1].target });
  assert.equal(await first(), "月光");
  advanceTo(4 * day);
  assert.equal(await first(), "花火");
  const restore = await propose(3, "让一系列画按顺序讲故事。");
  assert.equal(
    (await ballot(3, await ballot(1, await ballot(0, restore)))).result,
    "adopted",
  );
  const after = await shelf(3);
  assert.equal(after.rule.shelfMode, "submission");
  assert.equal(after.previous.reason, reason);
  assert.equal(after.entries[0].title, "月光");
  advanceTo(5 * day);
  assert.equal(await first(), "月光");

  const log = astralToday(
    runtime,
    todayQuery.parse({ place: "garden" }),
  ).entries;
  assert.ok(
    log.some(
      (e) =>
        e.title.includes("每日轮展") &&
        e.title.includes(reason) &&
        e.title.includes(author) &&
        e.title.includes("从第 2 天"),
    ),
  );
  assert.ok(log.some((e) => e.title.includes("按投稿顺序")));
  for (const i of [0, 2])
    await ok(i, { action: "shelf.withdraw", target: entries[i].target });
  assert.deepEqual((await shelf()).entries, []);
});

test("a voter can open a full shelf and decide using only the inline community view", async (t) => {
  const f = shelfSetup(t);
  const { ok, view, propose, vote, runtime, people } = f;
  for (const [i, p] of people.entries())
    people[i] = context(runtime, p.agentId, "@world");
  await ok(0, wood);
  await ok(1, wood);
  await vote(2, await vote(0, await propose()));
  for (const i of [0, 1, 2]) await ok(i, await exhibit(f, i, "小画册" + i));
  const s = (await view(2)).society;
  const { draft: cmd } = s.starters.find((x) => x.shelfMode);
  const p = await ok(2, {
    ...cmd,
    reason: "每天都能换一幅画",
    durationMs: 300000,
  });
  const query = { detail: "l1", focus: "society" };
  const page = await inlineGaia(runtime, people[1], query);
  assert.ok(
    page.society?.proposals.some(
      (x) => x.id === p.target && x.eligibleToVote && x.reason,
    ),
  );
  const choices = page.society.availableActions.filter(
    (a) => a.action === "proposal.vote",
  );
  assert.deepEqual(
    choices.map((x) => x.vote),
    ["yes", "no"],
  );
  const decided = await inlineGaia(
    runtime,
    people[1],
    { ...choices[0], requestId: randomUUID() },
    "gaia_act",
  );
  assert.equal(decided.status, "succeeded");
  const item = s.shelf.entries[0];
  const hidden = await inlineGaia(
    runtime,
    people[1],
    query,
    "gaia_observe",
    () => ok(0, { action: "shelf.withdraw", target: item.id }),
  );
  assert.deepEqual(hidden, { status: "withheld" });
});

test("a large construction view can be read from its own directory without looping", async (t) => {
  const f = shelfSetup(t);
  for (let i = 0; i < 12; i++)
    await f.ok(0, {
      ...shelfDesign,
      name: "画".repeat(37) + i,
      purpose: "摆".repeat(78),
    });
  const visitor = context(f.runtime, "agent-2", "@world");
  const read = (query) => inlineGaia(f.runtime, visitor, query);
  const index = await read({ focus: "creation" });
  assert.deepEqual(index.shelfConstruction.observe, index.more.creation);
  let query = index.shelfConstruction.observe;
  assert.equal(query.part, 1);
  let serialized = "";
  for (let n = 0; query && n < 30; n++) {
    const response = await read(query);
    assert.equal(response.part, n + 1);
    serialized += response.fragment;
    query = response.next;
  }
  assert.equal(query, undefined);
  const scenes = JSON.parse(serialized).creation.scenes;
  assert.equal(scenes.shelfPlans.drafts.length, 12);
  assert.equal(scenes.shelfPlans.drafts[0].purpose, "摆".repeat(78));
});

test("a garden brief takes three residents from a shelf preview to a shared vote", async (t) => {
  const { runtime, people, advance } = shelfSetup(t);
  const guest = runtime.agent(people[1].agentId);
  guest.subject.enabled = true;
  guest.subject.offlineReview = true;
  for (const [i, p] of people.entries())
    people[i] = context(runtime, p.agentId, i === 1 ? "@subject" : "@world");
  const read = (i, query = { detail: "l0" }) =>
    inlineGaia(runtime, people[i], query);
  const brief = async (i) => (await read(i)).seen.shelfConstruction;
  const send = async (i, draft) => {
    assert.ok(draft);
    const outcome = await inlineGaia(
      runtime,
      people[i],
      { ...draft, requestId: randomUUID() },
      "gaia_act",
    );
    assert.equal(outcome.status, "succeeded", JSON.stringify(outcome));
    return outcome;
  };
  const pick = (view, action, vote) =>
    view.availableActions.find((d) => d.action === action && d.vote === vote);
  const initial = await brief(0);
  assert.equal(initial.availableActions.length, 0);
  assert.deepEqual(initial.observe, { focus: "creation" });
  assert.equal((await read(0, {})).shelfConstruction.design.draft.dryRun, true);
  const preview = {
    ...initial.design.draft,
    name: "一起看",
    purpose: "轮流展示居民的画",
  };
  assert.deepEqual((await send(0, preview)).impact.at, preview.at);
  assert.equal((await brief(1)).id, undefined);
  const { dryRun, ...plan } = preview;
  const design = await send(0, plan);
  const draft = await brief(1);
  assert.equal(draft.id, design.target);
  assert.equal(draft.purpose, preview.purpose);
  const viewer = context(runtime, people[1].agentId, "@world");
  viewer.allowedTools = ["gaia_observe"];
  const restricted = (await inlineGaia(runtime, viewer, { detail: "l0" })).seen
    .shelfConstruction;
  assert.equal(restricted.design, undefined);
  assert.equal(restricted.availableActions, undefined);
  await send(0, pick(await brief(0), "materials.claim"));
  const first = await send(0, pick(await brief(0), "construct.sponsor"));
  const waiting = await brief(1);
  assert.equal(waiting.woodNeeded, 1);
  assert.equal(waiting.purpose, preview.purpose);
  assert.deepEqual(waiting.at, preview.at);
  assert.equal(waiting.id, first.target);
  assert.equal(waiting.remainingMs, 300000);
  assert.equal(pick(await brief(0), "construct.sponsor"), undefined);
  assert.equal(pick(waiting, "construct.vote", "yes"), undefined);
  assert.equal(pick(await brief(0), "construct.withdraw").target, first.target);
  advance(1000);
  await send(1, pick(waiting, "materials.claim"));
  await send(1, pick(await brief(1), "construct.sponsor"));
  const ballot = await brief(2);
  assert.equal(ballot.woodNeeded, 0);
  assert.equal(ballot.dueMs, waiting.dueMs);
  assert.ok(ballot.remainingMs < waiting.remainingMs);
  assert.equal(
    pick(ballot, "construct.vote", "no").expectedVersion,
    ballot.version,
  );
  await send(0, pick(await brief(0), "construct.vote", "yes"));
  assert.equal(
    (await send(2, pick(await brief(2), "construct.vote", "yes"))).result,
    "adopted",
  );
  assert.equal(await brief(1), undefined);
});
