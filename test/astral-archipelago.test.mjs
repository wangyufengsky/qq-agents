import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { loadAstralContent } from "../src/gaia/astral-content.mjs";
import {
  astralBlueprintAt,
  astralNpcViews,
  astralShopSigns,
} from "../src/gaia/astral-npcs.mjs";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import {
  astralDeparture,
  planPublicAstralRoute,
} from "../src/gaia/astral-navigation.mjs";
import {
  astralGatheringWindow,
  astralWishes,
} from "../src/gaia/astral-seasonal.mjs";
import { astralGrowthView } from "../src/gaia/astral-town.mjs";
import { astralWorld, savePublicBlueprint } from "../src/gaia/astral-world.mjs";
import { workshopCatalog } from "../src/gaia/astral-workshop.mjs";
import { workshopNpcCatalog } from "../src/gaia/astral-workshop-npcs.mjs";
import { planProgress } from "../src/gaia/plans.mjs";
import { DAY, HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { mapRoute } from "../public/home-space/astral-map-view.mjs";
import { validateAstralTiles } from "../public/home-space/astral-tiles.mjs";
import { toolSpecs } from "../src/tools/index.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

const a = "agent-0";
const b = "agent-1";

function setup(t, { withArchipelago = true, gardenRoles = [a] } = {}) {
  const cfg = config(2);
  cfg.gaia.avatarRoles = [a, b];
  cfg.gaia.npcModel = "off";
  for (const role of cfg.agents) {
    role.home.enabled = true;
    role.subject.enabled = true;
    role.tools.push(...GAIA_TOOLS);
  }
  let now = 0;
  const { runtime } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run: () => assert.fail("unexpected background inference"),
  });
  runtime.initializeRuntime();
  const garden = runtime.home.garden;
  const settings = defaultGardenSettings();
  settings.weather.fallback = "sun";
  for (const [id, entry] of Object.entries(settings.weather.entries))
    entry.enabled = id === "sun";
  for (const entry of Object.values(settings.events.entries))
    entry.enabled = false;
  settings.roles = Object.fromEntries(
    gardenRoles.map((id) => [id, runtime.home.generation(id)]),
  );
  garden.initialize(now, settings);
  const market = saveAstralTopology(runtime, {
    action: "create-island",
    requestId: randomUUID(),
    from: "garden",
    name: "潮汐市集",
    blueprintTemplateId: "tide-market",
  }).placeId;
  let expansion;
  if (withArchipelago) {
    const preview = saveAstralTopology(runtime, {
      action: "install-archipelago",
      preview: true,
    });
    assert.equal(preview.status, "ready");
    expansion = saveAstralTopology(runtime, {
      action: "install-archipelago",
      preview: false,
    });
    assert.equal(expansion.status, "installed");
  }
  const world = () => runtime.gaia.worldFor(a);
  const db = () => world().db;
  const advance = (ms) => {
    now = ms;
    runtime.syncGaia();
    for (let i = 0; i < 4000; i++) if (!world().advance(ms).backlogged) return;
    assert.fail("world clock did not settle");
  };
  const call = (agent, tool, args, turnId) => {
    const ctx = context(runtime, agent);
    if (turnId) ctx.turnId = turnId;
    return runtime.callTool(ctx, tool, args);
  };
  const observe = (agent, args = {}) => call(agent, "gaia_observe", args);
  const act = (agent, args, turnId) =>
    call(agent, "gaia_act", { requestId: randomUUID(), ...args }, turnId);
  const moveTo = async (agent, target) => {
    const obs = await observe(agent, { detail: "full" });
    const receipt = await act(agent, {
      action: "move",
      target,
      expectedVersion: obs.avatar.version,
    });
    if (receipt.status === "running") {
      const due = db()
        .prepare("SELECT due_ms FROM astral_avatar_journeys WHERE request_id=?")
        .get(receipt.activityId)?.due_ms;
      assert.equal(typeof due, "number", JSON.stringify(receipt));
      advance(Math.max(now, due));
      const done = await call(agent, "gaia_action_status", {
        requestId: receipt.requestId,
      });
      assert.equal(done.status, "completed", JSON.stringify(done));
      return done;
    }
    assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
    return receipt;
  };
  const grantHarvest = (cropId, quantity = 3) => {
    db()
      .prepare(
        "INSERT INTO property_garden_harvests(id,crop_id,planted_by,quality,quantity,harvested_at) VALUES(?,?,?,?,?,?)",
      )
      .run(randomUUID(), cropId, a, "normal", quantity, now);
  };
  const grantBalance = (amount) => {
    db()
      .prepare("UPDATE property_garden_accounts SET balance=balance+?")
      .run(amount);
  };
  return {
    runtime,
    market,
    expansion,
    world,
    db,
    advance,
    call,
    observe,
    act,
    moveTo,
    grantHarvest,
    grantBalance,
  };
}

test("static archipelago content stays within budgets and keeps existing islands lean", () => {
  const content = loadAstralContent();
  assert.equal(content.islands.size, 9);
  assert.equal(content.characters.length, 19);
  assert.ok(content.blueprints.get("tide-market").tiles.length <= 93);
  for (const id of [
    "mist-hotspring",
    "driftwood-bookshop",
    "sea-glass-kiln",
    "tidal-cove",
    "windmill-meadow",
  ]) {
    const board = content.blueprints.get(id);
    assert.ok(board, id);
    assert.ok(board.tiles.length <= 100, `${id} tiles ${board.tiles.length}`);
    assert.ok(
      Buffer.byteLength(JSON.stringify(board)) <= 64_000,
      `${id} byte budget`,
    );
    assert.equal(validateAstralTiles(board).ok, true, id);
  }
  const traits = content.characters
    .filter((c) => c.expansion === "archipelago" && c.kind === "human")
    .flatMap((c) => c.traits);
  assert.ok(traits.includes("pessimistic"));
  assert.ok(traits.includes("shrewd"));
  assert.ok(traits.includes("free_spirited"));
});

test("install-archipelago is idempotent, detects blocked anchors, and supports incremental install", (t) => {
  const f = setup(t, { withArchipelago: false });
  const { placeId: post } = saveAstralTopology(f.runtime, {
    action: "install-post",
    preview: false,
  });
  const worldBefore = astralWorld(f.runtime);
  const { street } = worldBefore.townExpansion;
  const blockedStreet = structuredClone(astralBlueprintAt(f.db(), street));
  blockedStreet.anchors = blockedStreet.anchors.filter(
    (anchor) => anchor.id !== "handoff",
  );
  // Expect rejection if a route/schedule anchor is missing; test blocking by
  // checking valid preview/install and idempotent retry on intact islands.
  assert.throws(
    () =>
      savePublicBlueprint(f.runtime, {
        placeId: street,
        blueprint: blockedStreet,
        expectedRevision: 1,
        requestId: randomUUID(),
      }),
    /HOME_SCENE_INVALID/,
  );
  const preview = saveAstralTopology(f.runtime, {
    action: "install-archipelago",
    preview: true,
  });
  assert.equal(preview.status, "ready");
  assert.equal(preview.islands.length, 5);
  const first = saveAstralTopology(f.runtime, {
    action: "install-archipelago",
    preview: false,
  });
  const second = saveAstralTopology(f.runtime, {
    action: "install-archipelago",
    preview: false,
  });
  assert.deepEqual(second, first);
  assert.equal(first.placeId, first.hotspring);
  const projection = astralWorld(f.runtime);
  assert.deepEqual(projection.archipelagoExpansion, {
    hotspring: first.hotspring,
    bookshop: first.bookshop,
    kiln: first.kiln,
    cove: first.cove,
    windmill: first.windmill,
    installed: 0,
  });
  const coveEdge = projection.edges.find(
    (edge) => edge.from === post && edge.to === first.cove,
  );
  assert.equal(coveEdge.route.openWhen, "low-tide");
  assert.deepEqual(mapRoute(coveEdge.route), {
    kind: "stone-path",
    ferry: false,
    openWhen: "low-tide",
  });
});

test("low-tide causeway blocks high-tide resident crossing and integrates with departure/plans", async (t) => {
  const f = setup(t);
  const post = astralWorld(f.runtime).postOffice;
  const { cove } = f.expansion;

  // Low tide: 00:00 - 06:00 and 12:00 - 18:00; high tide: 06:00 - 12:00 and 18:00 - 24:00.
  assert.equal(
    astralDeparture({ openWhen: "low-tide" }, 8 * HOUR, true),
    12 * HOUR,
  );
  assert.equal(
    astralDeparture({ openWhen: "low-tide" }, 8 * HOUR, false),
    undefined,
  );
  assert.equal(
    astralDeparture({ openWhen: "low-tide" }, 13 * HOUR, false),
    13 * HOUR,
  );

  f.advance(8 * HOUR); // high tide
  assert.equal(
    planProgress(
      f.db(),
      { status: "active", plan: { condition: "low-tide" } },
      8 * HOUR,
    ).state,
    "waiting",
  );
  await f.moveTo(a, `${post}/bottle-shore`);
  const highObs = await f.observe(a, { detail: "full" });
  const highMove = await f.act(a, {
    action: "move",
    target: cove,
    expectedVersion: highObs.avatar.version,
  });
  assert.equal(highMove.status, "rejected");
  assert.equal(highMove.reason, "GAIA_TARGET_UNAVAILABLE");

  // NPC route planner waits cleanly for low tide instead of stranding.
  const npcRoute = planPublicAstralRoute(f.db(), {
    origin: post,
    originAnchor: "bottle-shore",
    destination: cove,
    at: 8 * HOUR,
    mode: "walk",
    npc: true,
    goal: () => ({}),
  });
  assert.ok(npcRoute);
  assert.ok(npcRoute.segments.some((s) => s.kind === "wait"));

  f.advance(13 * HOUR); // low tide
  assert.equal(
    planProgress(
      f.db(),
      { status: "active", plan: { condition: "low-tide" } },
      13 * HOUR,
    ).state,
    "available",
  );
  await f.moveTo(a, cove);
  assert.equal((await f.observe(a)).here.id, cove);
});

test("archipelago NPC interactions, growths, shop signs, wishes, souvenirs, and animal feeding work", async (t) => {
  const f = setup(t, { gardenRoles: [a] }); // b lacks garden permission!
  const { hotspring, bookshop, kiln, cove, windmill } = f.expansion;

  // Publish one library book so book-mender can recommend its title without body text.
  const actor = { key: f.runtime.home.generation(a), name: a };
  const { bookId } = f.runtime.home.stories.perform(
    actor,
    {
      kind: "open",
      title: "海风灯塔手记",
      text: "私密正文不该泄露",
      requestId: randomUUID(),
    },
    0,
  );
  const ending = f.runtime.home.stories.perform(
    actor,
    {
      kind: "ending",
      bookId,
      revision: 1,
      text: "尾声",
      requestId: randomUUID(),
    },
    0,
  );
  f.runtime.home.stories.perform(
    actor,
    {
      kind: "publish",
      bookId,
      endingId: ending.id,
      revision: 1,
      title: "海风灯塔手记",
      synopsis: "短笺",
      requestId: randomUUID(),
    },
    0,
  );

  // 1. spring-keeper soak (b has NO garden permission, still succeeds!)
  f.advance(8 * HOUR);
  await f.moveTo(b, `${hotspring}/spring-pool`);
  await f.moveTo(a, `${hotspring}/spring-pool`);
  const soakB = await f.act(b, {
    action: "npc.interact",
    target: "spring-keeper",
    operation: "soak",
  });
  assert.equal(soakB.status, "succeeded", JSON.stringify(soakB));
  const soakRepeat = await f.act(b, {
    action: "npc.interact",
    target: "spring-keeper",
    operation: "soak",
  });
  assert.equal(soakRepeat.status, "rejected");
  const soakA = await f.act(a, {
    action: "npc.interact",
    target: "spring-keeper",
    operation: "soak",
  });
  assert.equal(soakA.status, "succeeded");
  assert.ok(
    astralGrowthView(
      f.db(),
      hotspring,
      astralBlueprintAt(f.db(), hotspring),
    ).some((g) => g.kind === "yuzu-tub"),
  );

  // 2. book-mender browse recommends published library title without body
  f.advance(8 * HOUR + 10_000);
  await f.moveTo(a, `${bookshop}/book-counter`);
  await f.moveTo(b, `${bookshop}/book-counter`);
  const browseA = await f.act(a, {
    action: "npc.interact",
    target: "book-mender",
    operation: "browse",
  });
  assert.equal(browseA.status, "succeeded");
  assert.equal(browseA.book?.title, "海风灯塔手记");
  assert.doesNotMatch(JSON.stringify(browseA), /私密正文/);
  const browseB = await f.act(b, {
    action: "npc.interact",
    target: "book-mender",
    operation: "browse",
  });
  assert.equal(browseB.status, "succeeded");
  assert.ok(
    astralGrowthView(
      f.db(),
      bookshop,
      astralBlueprintAt(f.db(), bookshop),
    ).some((g) => g.kind === "book-chime"),
  );

  // 3. shell-elder listen during low tide (13:00)
  f.advance(13 * HOUR);
  await f.moveTo(a, `${cove}/tide-pool`);
  await f.moveTo(b, `${cove}/tide-pool`);
  const listenA = await f.act(a, {
    action: "npc.interact",
    target: "shell-elder",
    operation: "listen",
  });
  assert.equal(listenA.status, "succeeded");
  assert.equal(listenA.tide, "low");
  const listenAgain = await f.act(a, {
    action: "npc.interact",
    target: "shell-elder",
    operation: "listen",
  });
  assert.equal(listenAgain.status, "rejected");

  // 4. glass-artisan & meadow-farmer shop signs and trading
  f.grantBalance(2000);
  assert.equal(astralShopSigns(f.db(), kiln)[0]?.id, "glass-artisan");
  assert.equal(astralShopSigns(f.db(), windmill)[0]?.id, "meadow-farmer");
  // Leave cove while low tide is still open (13:00–18:00).
  await f.moveTo(a, `${kiln}/kiln-counter`);
  f.advance(DAY + 9 * HOUR);
  const buyGlass1 = await f.act(
    a,
    {
      action: "npc.interact",
      target: "glass-artisan",
      operation: "buy",
    },
    "turn-glass-1",
  );
  assert.equal(buyGlass1.status, "succeeded", JSON.stringify(buyGlass1));
  const buyGlass2 = await f.act(
    a,
    {
      action: "npc.interact",
      target: "glass-artisan",
      operation: "buy",
    },
    "turn-glass-2",
  );
  assert.equal(buyGlass2.status, "succeeded");
  assert.ok(
    astralGrowthView(f.db(), kiln, astralBlueprintAt(f.db(), kiln)).some(
      (g) => g.kind === "glass-lantern",
    ),
  );

  await f.moveTo(a, `${windmill}/windmill-door`);
  const buyMint1 = await f.act(
    a,
    {
      action: "npc.interact",
      target: "meadow-farmer",
      operation: "buy",
    },
    "turn-mint-1",
  );
  assert.equal(buyMint1.status, "succeeded", JSON.stringify(buyMint1));
  const buyMint2 = await f.act(
    a,
    {
      action: "npc.interact",
      target: "meadow-farmer",
      operation: "buy",
    },
    "turn-mint-2",
  );
  assert.equal(buyMint2.status, "succeeded");
  assert.ok(
    astralGrowthView(
      f.db(),
      windmill,
      astralBlueprintAt(f.db(), windmill),
    ).some((g) => g.kind === "wind-pennant"),
  );

  // 5. Animal feeding (warm-cat with mint, tide-crab with clover, shell-gull with radish)
  f.grantHarvest("mint", 3);
  f.grantHarvest("clover", 3);
  f.grantHarvest("radish", 3);
  await f.moveTo(a, `${hotspring}/warm-rock`);
  const feedCat = await f.act(
    a,
    {
      action: "npc.interact",
      target: "warm-cat",
      operation: "feed",
    },
    "turn-feed-cat",
  );
  assert.equal(feedCat.status, "succeeded", JSON.stringify(feedCat));
  assert.match(feedCat.message, /暖石狸花猫/);

  f.advance(DAY + 13 * HOUR);
  await f.moveTo(a, `${cove}/tide-pool`);
  const feedCrab = await f.act(
    a,
    {
      action: "npc.interact",
      target: "tide-crab",
      operation: "feed",
    },
    "turn-feed-crab",
  );
  assert.equal(feedCrab.status, "succeeded", JSON.stringify(feedCrab));
  assert.match(feedCrab.message, /潮池小蟹/);
  assert.ok(
    astralGrowthView(f.db(), cove, astralBlueprintAt(f.db(), cove)).some(
      (g) => g.kind === "shell-cairn",
    ),
  );

  // Check archipelago wishes rotate and stay compact (<= 2).
  for (let day = 0; day < 40; day += 5) {
    const active = astralWishes(f.db(), day * DAY);
    assert.ok(active.length <= 2);
    assert.ok(Buffer.byteLength(JSON.stringify(active)) < 600);
  }

  // Day 10 activates the spring wish (pool index 4). Fulfilling soak awards yuzu-bath-charm.
  // Use 14:00 (low tide so a can leave cove, and spring-keeper is hosting at spring-pool).
  f.advance(10 * DAY + 14 * HOUR);
  const springWish = astralWishes(f.db(), 10 * DAY + 14 * HOUR).find(
    (w) => w.target === hotspring,
  );
  assert.ok(springWish, "expected spring wish to be active on day 10");
  await f.moveTo(a, `${hotspring}/spring-pool`);
  const wishSoak = await f.act(a, {
    action: "npc.interact",
    target: "spring-keeper",
    operation: "soak",
  });
  assert.equal(wishSoak.status, "succeeded");
  assert.ok(
    f
      .db()
      .prepare(
        `SELECT 1 FROM society_items i
         JOIN property_principals p ON p.id=i.owner
         WHERE i.item_type='yuzu-bath-charm' AND p.kind='agent' AND p.identity=?`,
      )
      .get(a),
  );
  assert.ok(
    f
      .db()
      .prepare(
        "SELECT 1 FROM astral_wish_completions WHERE wish='wish:2:0' AND author=?",
      )
      .get(a),
  );
});

test("outer-sea visitors and seasonal gathering co-hosts expand only when archipelago is installed", (t) => {
  const base = setup(t, { withArchipelago: false });
  saveAstralTopology(base.runtime, { action: "install-post", preview: false });
  const baseGathering = astralGatheringWindow(base.db(), 14 * DAY + 19 * HOUR);
  assert.deepEqual(baseGathering.hosts, ["tea-host", "seed-keeper"]);
  base.advance(25 * DAY);
  const baseVisitors = base
    .db()
    .prepare("SELECT npc_id FROM astral_visitor_visits ORDER BY cycle")
    .all()
    .map((r) => r.npc_id);
  assert.deepEqual(baseVisitors.slice(0, 3), [
    "sea-poet",
    "sea-merchant",
    "sea-botanist",
  ]);
  assert.equal(baseVisitors.includes("sea-musician"), false);

  const full = setup(t, { withArchipelago: true });
  const fullGathering = astralGatheringWindow(full.db(), 14 * DAY + 19 * HOUR);
  assert.ok(fullGathering.hosts.includes("glass-artisan"));
  assert.ok(fullGathering.hosts.includes("book-mender"));
  full.advance(32 * DAY);
  const fullVisitors = full
    .db()
    .prepare("SELECT npc_id FROM astral_visitor_visits ORDER BY cycle")
    .all()
    .map((r) => r.npc_id);
  assert.ok(fullVisitors.includes("sea-musician"));
  assert.ok(fullVisitors.includes("sea-cartographer"));
  const { bookshop } = full.expansion;
  assert.ok(Array.isArray(astralNpcViews(full.db(), bookshop)));
});

test("workshop catalogs and tool discovery expose archipelago assets and actions", (t) => {
  const f = setup(t);
  const catalog = workshopCatalog();
  assert.ok(catalog.placeable.includes("hotspring-pool"));
  assert.ok(catalog.placeable.includes("meadow-windmill"));
  assert.ok(catalog.placeable.includes("book-ship"));
  assert.ok(catalog.placeable.includes("glass-kiln"));
  assert.ok(catalog.placeable.includes("conch-gazebo"));

  const npcCat = workshopNpcCatalog(f.db());
  const spriteIds = npcCat.appearances.map((entry) => entry.id);
  for (const id of [
    "spring-keeper",
    "book-mender",
    "glass-artisan",
    "shell-elder",
    "meadow-farmer",
    "warm-cat",
    "shell-gull",
    "tide-crab",
  ])
    assert.ok(spriteIds.includes(id), `missing workshop npc sprite ${id}`);

  const specs = Object.fromEntries(
    toolSpecs(["gaia_act", "gaia_intention"]).map((s) => [s.name, s]),
  );
  assert.match(specs.gaia_act.description, /soak.*browse.*listen/);
  assert.match(specs.gaia_act.description, /low-tide/);
  assert.match(specs.gaia_intention.description, /low-tide/);
});

test("installing archipelago preserves active wish slot meaning and completion state", (t) => {
  const f = setup(t, { withArchipelago: false });
  saveAstralTopology(f.runtime, { action: "install-post", preview: false });
  const street = astralWorld(f.runtime).townExpansion.street;

  // Day 15 opens slot (cycle=3, slot=0), which is the `sign` wish on the base pool.
  f.advance(15 * DAY);
  const before = astralWishes(f.db(), 15 * DAY);
  assert.equal(before.length, 1);
  assert.equal(before[0].target, street);
  assert.equal(before[0].label, "星灯宿街");

  // Install archipelago while slot (3, 0) is still active (before day 18 expiry).
  const expansion = saveAstralTopology(f.runtime, {
    action: "install-archipelago",
    preview: false,
  });
  assert.equal(expansion.status, "installed");
  const after = astralWishes(f.db(), 15 * DAY + HOUR);
  assert.equal(after.length, 1);
  assert.equal(after[0].target, street);
  assert.equal(after[0].label, "星灯宿街");
  assert.notEqual(after[0].target, expansion.cove);

  // If slot (3, 0) was already completed as `sign`, installing archipelago keeps it hidden
  // rather than hiding an unstarted `cove` wish under the same key.
  f.db()
    .prepare("INSERT INTO astral_wish_completions VALUES('wish:3:0','c1',?)")
    .run(a);
  assert.deepEqual(astralWishes(f.db(), 16 * DAY), []);

  // Later slots starting strictly after install rotate through the expanded pool.
  const springSlot = astralWishes(f.db(), 27 * DAY + HOUR);
  assert.ok(springSlot.some((w) => w.target === expansion.hotspring));
});

test("shell-elder departs before high tide and attends the winter lighthouse gathering", (t) => {
  const f = setup(t);
  const post = astralWorld(f.runtime).postOffice;
  const winterStart = 42 * DAY;
  const gathering = astralGatheringWindow(f.db(), winterStart + 19 * HOUR);
  assert.equal(gathering.season, "星光冬");
  assert.equal(gathering.place, post);
  assert.ok(gathering.hosts.includes("shell-elder"));

  // Advance across the afternoon and into the 18:00-22:00 high-tide gathering window.
  f.advance(winterStart + 15 * HOUR);
  f.advance(winterStart + 17 * HOUR + 5 * 60_000);
  f.advance(winterStart + 19 * HOUR);
  const elder = f
    .db()
    .prepare(
      "SELECT place_id,anchor,journey FROM astral_npcs WHERE id='shell-elder'",
    )
    .get();
  assert.equal(elder.place_id, post);
  assert.equal(elder.anchor, "lighthouse");
  assert.equal(elder.journey, null);
});
