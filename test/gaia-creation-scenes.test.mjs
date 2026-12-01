import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { installWorldPack, retireWorldPack } from "../src/gaia/world-packs.mjs";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

const manifestFile = new URL("../src/gaia/packs/rose.json", import.meta.url);

test("a voted pack space appears as its own public scene and hosts the fixed activity", async (t) => {
  const cfg = config(3);
  cfg.gaia = { enabled: true, avatarRoles: cfg.agents.map(({ id }) => id) };
  for (const role of cfg.agents) {
    role.home.enabled = true;
    role.tools.push(...GAIA_TOOLS);
  }
  const { runtime } = fixture(t, { cfg });
  let clock = 1000;
  runtime.clock = () => new Date(clock);
  runtime.initializeRuntime();
  const roles = cfg.agents.map(({ id }) => context(runtime, id));
  const [builder, neighbor] = roles;
  const world = runtime.gaia.boundWorld(builder.agentId);
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  manifest.spaces = [
    { id: "reading-porch", label: "阅读廊", entry: "garden" },
    { id: "practice-pavilion", label: "练习亭", entry: "garden" },
  ];
  manifest.activities = [
    {
      id: "porch-gathering",
      label: "廊下聚会",
      spaceId: "reading-porch",
      kind: "gathering",
      capacity: 3,
      durationMs: 3000,
    },
  ];
  installWorldPack(world, manifest);
  const view = (ctx) => runtime.callTool(ctx, "gaia_observe", {});
  const invoke = async (ctx, action, requestId, match = () => true) => {
    const affordance = (await view(ctx)).availableActions.find(
      (x) => x.action === action && match(x),
    );
    assert.ok(affordance, action);
    const result = await runtime.callTool(ctx, "gaia_act", {
      ...affordance,
      requestId,
    });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result;
  };
  const pending = await invoke(
    builder,
    "construct.propose",
    "propose-porch",
    ({ spaceId }) => spaceId === "reading-porch",
  );
  // Recent closed proposals should never displace a pending vote.
  for (let index = 0; index < 16; index++) {
    const practice = await invoke(
      builder,
      "construct.propose",
      "practice-" + index,
      ({ spaceId }) => spaceId === "practice-pavilion",
    );
    await invoke(
      builder,
      "construct.withdraw",
      "withdraw-practice-" + index,
      ({ target }) => target === practice.target,
    );
  }
  const recent = (await view(neighbor)).creation.scenes.proposals;
  assert.equal(recent.length, 16);
  assert.equal(recent[0].id, pending.target);
  assert.equal(recent[0].label, "阅读廊");
  assert.equal(recent[0].canVote, true);
  assert(recent.slice(1).every((p) => p.status === "withdrawn" && !p.canVote));
  // The bounded view can still fill with newer live proposals from other packs.
  for (let batch = 0; batch < 2; batch++) {
    const spaces = Array.from({ length: 8 }, (_, index) => ({
      id: "porch-" + index,
      label: "共建廊 " + index,
      entry: "garden",
    }));
    const packId = "neighborhood-" + batch;
    installWorldPack(world, { ...manifest, packId, spaces, activities: [] });
    for (const { id } of spaces)
      await invoke(
        builder,
        "construct.propose",
        packId + "-" + id,
        (draft) => draft.packId === packId && draft.spaceId === id,
      );
  }
  const current = await view(builder);
  assert.equal(current.creation.scenes.proposals.length, 16);
  assert(
    !current.creation.scenes.proposals.some(({ id }) => id === pending.target),
  );
  assert(
    !current.availableActions.some(
      ({ action, spaceId }) =>
        action === "construct.propose" && spaceId === "reading-porch",
    ),
  );
  const duplicate = await runtime.callTool(builder, "gaia_act", {
    action: "construct.propose",
    requestId: "duplicate-porch",
    packId: manifest.packId,
    version: manifest.version,
    spaceId: "reading-porch",
    durationMs: 300_000,
  });
  assert.equal(duplicate.reason, "GAIA_SOCIETY_CONFLICT");
  // Once an open proposal drops off the recent list, its known version and
  // electorate can still vote via the exact original proposal receipt.
  const voteKnown = (ctx, requestId) =>
    runtime.callTool(ctx, "gaia_act", {
      action: "construct.vote",
      requestId,
      target: pending.target,
      expectedVersion: pending.version,
      vote: "yes",
    });
  assert(
    !runtime.gaia
      .observeFor(builder.agentId)
      .exits.some(({ label }) => label === "阅读廊"),
  );
  const firstVote = await voteKnown(builder, "builder-yes");
  assert.equal(firstVote.status, "succeeded");
  const accepted = await runtime.callTool(neighbor, "gaia_act", {
    action: "construct.vote",
    requestId: "neighbor-yes",
    target: pending.target,
    expectedVersion: firstVote.version,
    vote: "yes",
  });
  assert.equal(accepted.result, "adopted");
  assert.equal(accepted.societyFact.rootSeq, pending.eventSeq);
  const place = accepted.placeId;
  const entrance = (await view(builder)).exits.find(({ id }) => id === place);
  assert.equal(entrance.label, "阅读廊");

  await invoke(
    builder,
    "move",
    "enter-porch",
    ({ target }) => target === place,
  );
  const local = await view(builder);
  assert.equal(local.place.label, "阅读廊");
  assert.equal(local.place.ownerAgentId, undefined);
  assert.equal(
    local.entities.filter(({ kind }) => kind === "furniture").length,
    0,
  );
  assert(!local.services.some(({ id }) => id === "service:layout"));
  const gathering = local.availableActions.find(
    ({ action }) => action === "construct.activity",
  );
  assert.ok(gathering);
  const ran = await invoke(builder, "construct.activity", "gathering-porch");
  const occupied = await view(builder);
  assert(
    occupied.creation.scenes.activities.some(
      ({ id }) => id === gathering.activityId,
    ),
  );
  assert(
    !occupied.availableActions.some(
      ({ action }) => action === "construct.activity",
    ),
  );
  const racing = await runtime.callTool(builder, "gaia_act", {
    ...gathering,
    requestId: "gathering-race",
  });
  assert.equal(racing.reason, "GAIA_SOCIETY_CONFLICT");
  assert.ok(
    (await view(builder)).society.activities.some(
      ({ id }) => id === ran.target,
    ),
  );
  const origin = world.db
    .prepare(
      "SELECT pack_id,pack_version,activity_key FROM creation_activity_origins WHERE activity_id=?",
    )
    .get(ran.target);
  assert.equal(origin.pack_id, manifest.packId);
  assert.equal(origin.pack_version, manifest.version);
  assert.equal(origin.activity_key, "porch-gathering");
  clock += 3000;
  runtime.syncGaia();
  const restarted = await invoke(
    builder,
    "construct.activity",
    "gathering-after-expiry",
  );
  assert.notEqual(restarted.target, ran.target);
  retireWorldPack(world, manifest.packId, manifest.version);
  const retired = await view(builder);
  assert.equal(retired.place.label, "阅读廊");
  assert(
    !retired.availableActions.some(
      ({ action }) => action === "construct.activity",
    ),
  );
  assert(retired.society.activities.some(({ id }) => id === restarted.target));
});

test("one pack plant shares the actual garden and its displayed flower never leaks to another room", async (t) => {
  const cfg = config(2);
  cfg.gaia = { enabled: true, avatarRoles: cfg.agents.map(({ id }) => id) };
  for (const role of cfg.agents) role.tools.push(...GAIA_TOOLS);
  const { runtime } = fixture(t, { cfg });
  let now = 1000;
  runtime.clock = () => new Date(now);
  runtime.initializeRuntime();
  runtime.home.garden.initialize(now, defaultGardenSettings());
  const owner = context(runtime, "agent-0");
  const peer = context(runtime, "agent-1");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  installWorldPack(runtime.gaia.boundWorld(owner.agentId), manifest);
  const current = (ctx) => runtime.gaia.observeFor(ctx.agentId, ctx);
  const invoke = async (ctx, action, requestId, predicate = () => true) => {
    const draft = current(ctx).availableActions.find(
      (entry) => entry.action === action && predicate(entry),
    );
    assert.ok(draft, action);
    const result = await runtime.callTool(ctx, "gaia_act", {
      ...draft,
      requestId,
    });
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result;
  };
  await invoke(owner, "materials.claim", "garden-claim");
  const recipe = current(owner).availableActions.find(
    ({ action }) => action === "item.craft",
  );
  const draft = {
    ...recipe,
    requestId: "garden-craft",
    name: "留给春天的纪念物",
    description: "纪念一起照料庭院的第一个早晨。",
  };
  assert.ok(recipe);
  for (const marker of ["operations:fixture", "context:group:20000"]) {
    const privateContext = context(runtime, owner.agentId);
    privateContext.privateRead.add(marker);
    await assert.rejects(runtime.callTool(privateContext, "gaia_act", draft), {
      message: "HOME_SOURCE_DENIED",
    });
    assert.ok(await runtime.callTool(privateContext, "gaia_observe", {}));
  }
  await assert.rejects(
    Promise.resolve().then(() =>
      runtime.callTool(owner, "gaia_act", {
        ...draft,
        description: "长".repeat(241),
      }),
    ),
  );
  assert.deepEqual(current(owner).creation.items, []);
  const crafted = await runtime.callTool(owner, "gaia_act", draft);
  assert.equal(crafted.status, "succeeded", JSON.stringify(crafted));
  const attribution = current(owner).avatar.id;
  const checkWork = (item) => {
    assert.equal(item.label, draft.name);
    assert.equal(item.description, draft.description);
    assert.equal(item.creatorAvatarId, attribution);
  };
  checkWork(
    current(owner).creation.items.find(({ id }) => id === crafted.target),
  );
  const replay = await runtime.callTool(owner, "gaia_act", draft);
  assert.equal(replay.target, crafted.target);
  assert.equal(replay.eventSeq, crafted.eventSeq);
  await assert.rejects(
    runtime.callTool(owner, "gaia_act", {
      ...draft,
      name: "同一标识不可换作品",
    }),
    { message: "GAIA_REQUEST_CONFLICT" },
  );
  assert(!current(owner).entities.some(({ id }) => id === crafted.target));
  const planted = await invoke(owner, "item.plant", "garden-plant");
  assert.equal(crafted.target, planted.target);
  for (const actor of [owner, peer]) {
    const local = current(actor);
    assert(local.entities.some(({ kind }) => kind === "garden-plot"));
    checkWork(local.entities.find(({ id }) => id === planted.target));
    assert(!local.entities.some(({ id }) => id === "plant"));
  }
  await invoke(peer, "item.water", "garden-water");
  now += 60_000;
  runtime.syncGaia();
  const harvested = await invoke(owner, "item.harvest", "garden-harvest");
  await invoke(
    owner,
    "move",
    "display-hall",
    ({ target }) => target === "hall",
  );
  await invoke(owner, "move", "display-room", ({ target }) =>
    target.startsWith("room:"),
  );
  const display = await invoke(owner, "item.display", "display-flower");
  assert.equal(display.target, harvested.target);
  assert(current(owner).entities.some(({ id }) => id === display.target));
  assert(!current(peer).entities.some(({ id }) => id === display.target));

  await invoke(owner, "move", "gift-hall", ({ target }) => target === "hall");
  await invoke(
    owner,
    "move",
    "gift-garden",
    ({ target }) => target === "garden",
  );
  const gift = await invoke(
    owner,
    "item.offer",
    "offer-original",
    (entry) =>
      entry.target === display.target && entry.recipient === peer.agentId,
  );
  const incoming = current(peer).society.gifts.find(
    ({ id }) => id === gift.target,
  );
  assert.equal(incoming.label, draft.name);
  assert.equal(incoming.outgoing, false);
  assert.equal(incoming.description, undefined);
  await invoke(
    peer,
    "item.respond",
    "accept-original",
    (entry) => entry.target === gift.target && entry.decision === "accept",
  );
  const received = current(peer).creation.items.find(
    ({ id }) => id === display.target,
  );
  assert.equal(received.owned, true);
  checkWork(received);
  assert(
    !current(owner).creation.items.some(({ id }) => id === display.target),
  );
  await invoke(
    peer,
    "item.place",
    "place-original",
    (entry) => entry.target === display.target && entry.placement === "public",
  );
  checkWork(current(owner).entities.find(({ id }) => id === display.target));
  await invoke(
    peer,
    "item.place",
    "store-original",
    (entry) => entry.target === display.target && entry.placement === "stored",
  );
  assert(!current(owner).entities.some(({ id }) => id === display.target));
});
