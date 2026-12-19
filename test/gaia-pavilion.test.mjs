import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { installWorldPack, retireWorldPack } from "../src/gaia/world-packs.mjs";
import { astralBlueprintAt } from "../src/gaia/astral-npcs.mjs";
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
function setup(t) {
  const cfg = config(3);
  cfg.gaia.avatarRoles = cfg.agents.map((a) => a.id);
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
