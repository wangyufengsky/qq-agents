import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { z } from "zod";
import {
  currentWorldProposalState,
  executeWorldProposal,
  refreshWorldProposalReceipt,
  pollWorldProposalReceipt,
  validateWorldProposal,
  worldProposalSchema,
} from "../src/core/world-proposal.mjs";
import { astralDesignGuide } from "../public/home-space/astral-blueprint.mjs";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { seedGenesisPlant } from "./fixtures/gaia-genesis-plant.mjs";
import { config, context, fixture } from "./helpers.mjs";

function setup(t, clock) {
  const cfg = config(1);
  cfg.gaia = { avatarRoles: ["agent-0"] };
  const [actor] = cfg.agents;
  actor.subject.enabled = true;
  actor.subject.inboxEnabled = true;
  actor.home.enabled = true;
  actor.tools.push(
    ...GAIA_TOOLS,
    "room_scene_read",
    "room_scene_patch",
    "garden_act",
  );
  const f = fixture(t, { cfg, clock });
  const { runtime } = f;
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(actor.id);
  const subject = context(runtime, actor.id, "@subject");
  subject.turnId = randomUUID();
  runtime.running.set(actor.id + "|@subject", subject);
  t.after(() => runtime.running.delete(actor.id + "|@subject"));
  const source = context(runtime, actor.id);
  const identityGeneration = runtime.home.generation(actor.id);
  const proposal = (tool, parameters) =>
    validateWorldProposal(runtime, source, {
      kind: "world-action",
      tool,
      parameters,
    });
  const bind = (payload) => ({
    id: "world:" + randomUUID(),
    executionNonce: randomUUID(),
    agentId: actor.id,
    worldId: world.clockState().worldId,
    identityGeneration,
    proposal: payload,
  });
  return {
    ...f,
    actor,
    subject,
    source,
    world,
    proposal,
    bind,
    identityGeneration,
  };
}

test("discovery describes distinct tools and native parameters with no authority or external fields", () => {
  const schema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("contact") }),
    worldProposalSchema,
  ]);
  const payload = (tool, parameters) => ({
    kind: "world-action",
    tool,
    parameters,
  });
  const gaia = (action, args = {}) => payload("gaia_act", { action, ...args });
  const garden = (kind, args) => payload("garden_act", { kind, args });
  const move = { target: "living", expectedVersion: 1 };
  assert.equal(schema.safeParse(gaia("move", move)).success, true);
  assert.equal(
    schema.safeParse(gaia("move", { ...move, requestId: "source-forgery" }))
      .success,
    false,
  );
  assert.equal(
    schema.safeParse(gaia("move", { ...move, agentId: "agent-1" })).success,
    false,
  );
  assert.equal(schema.safeParse(gaia("process-visit", move)).success, false);
  assert.equal(
    schema.safeParse(gaia("activity.invite", { ...move, recipient: "agent-1" }))
      .success,
    false,
  );
  assert.equal(
    schema.safeParse(
      gaia("activity.create", {
        kind: "gathering",
        access: "public",
        capacity: 2,
        durationMs: 10_000,
      }),
    ).success,
    true,
  );
  assert.equal(
    schema.safeParse(
      gaia("item.craft", {
        packId: "fixture",
        version: 1,
        recipeId: "fixture",
        description: "不可外发",
      }),
    ).success,
    false,
  );
  assert.equal(
    schema.safeParse(garden("plant", { plot: 1, cropId: "clover" })).success,
    true,
  );
  assert.equal(
    schema.safeParse(garden("plant", { plot: 1, cropId: "clover", foo: 1 }))
      .success,
    false,
  );
  assert.equal(
    schema.safeParse(
      garden("craft_gift", {
        recipeId: "fixture",
        harvestIds: [randomUUID()],
        price: 1,
        recipient: { kind: "agent", id: "agent-1" },
      }),
    ).success,
    false,
  );
  assert.equal(
    schema.safeParse(
      gaia("use-service", {
        target: "service:board",
        operation: "board_post",
        expectedVersion: 1,
        parameters: { text: "不发出去" },
      }),
    ).success,
    false,
  );
  assert.equal(
    schema.safeParse(
      payload("room_scene_patch", {
        expectedLayoutRevision: 0,
        operations: [{ action: "palette", palette: "rose" }],
        identityGeneration: randomUUID(),
      }),
    ).success,
    false,
  );
  assert.equal(z.toJSONSchema(schema).oneOf[1].oneOf.length, 3);
});

test("movement actually commits once, reports the historical destination on recovery, and respects current tool permissions", async (t) => {
  const { runtime, world, subject, source, proposal, bind, actor } = setup(t);
  const move = bind(
    proposal("gaia_act", {
      action: "move",
      target: "living",
      expectedVersion: 1,
    }),
  );
  assert.equal(
    (await executeWorldProposal(runtime, source, move)).error,
    "TOOL_DISABLED",
  );
  const first = await executeWorldProposal(runtime, subject, move);
  assert.equal(first.status, "executed");
  assert.equal(first.committedPlace.placeId, "living");
  assert.equal(first.currentState.place.placeId, "living");
  assert.equal(world.observe(actor.id).avatar.version, 2);
  const action = world
    .observe(actor.id)
    .availableActions.find(({ target }) => target === "hall");
  assert.equal(
    (
      await runtime.executeTool(subject, "gaia_act", {
        ...action,
        requestId: randomUUID(),
      })
    ).status,
    "succeeded",
  );
  const replay = await executeWorldProposal(
    runtime,
    subject,
    structuredClone(move),
  );
  assert.equal(replay.status, "executed");
  assert.equal(replay.committedPlace.placeId, "living");
  assert.equal(replay.currentState.place.placeId, "hall");
  assert.equal(world.observe(actor.id).avatar.version, 3);

  runtime.agent(actor.id).tools = runtime
    .agent(actor.id)
    .tools.filter((tool) => tool !== "gaia_act");
  assert.deepEqual(await executeWorldProposal(runtime, subject, move), {
    status: "failed",
    error: "TOOL_DISABLED",
  });
});

test("prepared garden commands execute through the native ledger and stale versions replay only the original receipt", async (t) => {
  const { runtime, world, subject, proposal, bind, actor, identityGeneration } =
    setup(t);
  const settings = defaultGardenSettings();
  settings.roles[actor.id] = identityGeneration;
  const garden = runtime.home.garden;
  garden.initialize(runtime.now(), settings);
  runtime.syncGardenClock();
  const service = runtime.gaia
    .observeFor(actor.id)
    .services.find(({ id }) => id === "service:garden");
  const plant = {
    kind: "plant",
    args: {
      plot: 1,
      cropId: "clover",
      buyPrice: settings.crops.clover.seedPrice,
    },
  };
  const item = bind(
    proposal("gaia_act", {
      action: "use-service",
      target: service.id,
      expectedVersion: service.version,
      operation: "garden_act",
      parameters: plant,
    }),
  );
  const first = await executeWorldProposal(runtime, subject, item);
  assert.equal(first.status, "executed");
  assert.equal(first.currentState.planted, true);
  assert.equal(first.currentState.cropId, "clover");
  assert.ok(first.committedRevision > 0);
  const replay = await executeWorldProposal(
    runtime,
    subject,
    structuredClone(item),
  );
  assert.equal(replay.status, "executed");
  assert.equal(replay.committedRevision, first.committedRevision);
  assert.equal(
    world.db
      .prepare(
        "SELECT count(*) AS total FROM property_garden_actions WHERE actor_kind='agent'",
      )
      .get().total,
    1,
  );
});

test("own-room proposals commit projected blueprints with original revision, protect prior reads and omit display contents", async (t) => {
  const { runtime, proposal, bind, subject, source, actor } = setup(t);
  const layout = {
    expectedLayoutRevision: 0,
    operations: [{ action: "blueprint", value: astralDesignGuide.example }],
  };
  source.privateRead.add("operations:fixture");
  assert.throws(
    () => proposal("room_scene_patch", layout),
    /SUBJECT_INBOX_SOURCE_DENIED|HOME_SOURCE_DENIED/,
  );
  source.privateRead.clear();
  const accepted = bind(proposal("room_scene_patch", layout));
  subject.privateRead.add("context:group:20000");
  assert.equal(
    (
      await executeWorldProposal(runtime, subject, {
        ...accepted,
        executionNonce: undefined,
      })
    ).error,
    "HOME_IDENTITY_CHANGED",
  );
  const first = await executeWorldProposal(runtime, subject, accepted);
  assert.deepEqual(first, {
    status: "executed",
    currentState: { domain: "layout", layoutRevision: 1 },
    committedRevision: 1,
  });
  const saved = runtime.home.read("room", actor.id).layout.astralBlueprint;
  assert.deepEqual(saved, accepted.proposal.parameters.operations[0].value);
  assert.equal(saved.objects[0].name, "摆件 1");
  assert.deepEqual(
    saved.objects[0].at,
    astralDesignGuide.example.objects[0].at,
  );
  assert.equal(saved.objects[0].ref, saved.definitions[0].id);
  assert.equal(saved.definitions[0].parts[0].fill, "$wc-1");
  assert.equal(saved.palette["wc-1"], astralDesignGuide.example.palette.amber);
  assert.ok(subject.privateRead.has("context:group:20000"));
  const replay = await executeWorldProposal(
    runtime,
    subject,
    structuredClone(accepted),
  );
  assert.deepEqual(replay, first);
  const stale = bind(proposal("room_scene_patch", layout));
  assert.match(
    (await executeWorldProposal(runtime, subject, stale)).error,
    /HOME_READ_REQUIRED|HOME_REVISION_CONFLICT/,
  );
  subject.privateRead.add("operations:fixture");
  assert.equal(
    currentWorldProposalState(runtime, subject, accepted),
    undefined,
  );
  assert.equal(
    (await executeWorldProposal(runtime, subject, accepted)).status,
    "failed",
  );
});

test("a real ordinary QQ wake can propose projected geometry and the subject can execute it while retaining chat provenance", async (t) => {
  const agentId = "agent-0",
    group = "group:20000",
    subject = "@subject";
  const cfg = config(1);
  const a = cfg.agents[0];
  a.home.enabled = true;
  a.subject.enabled = true;
  a.tools.push("room_scene_read", "room_scene_patch");
  const operation = { action: "blueprint", value: astralDesignGuide.example };
  let prepared, result, retained;
  const f = fixture(t, {
    cfg,
    run: async () => {
      const r = f.runtime;
      const chat = r.running.get(agentId + "|" + group);
      if (chat) {
        assert.ok(chat.privateRead.has("context:" + group));
        r.home.rooms.assertNoProtectedSource(chat);
        const proposal = validateWorldProposal(r, chat, {
          kind: "world-action",
          tool: "room_scene_patch",
          parameters: { expectedLayoutRevision: 0, operations: [operation] },
        });
        prepared = {
          id: "world:" + randomUUID(),
          executionNonce: randomUUID(),
          identityGeneration: r.home.generation(agentId),
          worldId: r.gaia.publicWorld().clockState().worldId,
          proposal,
        };
        return;
      }
      const owner = r.running.get(agentId + "|" + subject);
      owner.privateRead.add("context:" + group);
      await r.executeTool(owner, "room_scene_read", { type: "room" });
      // Direct blueprint dryRun also succeeds with ordinary chat provenance.
      const preview = await r.executeTool(owner, "room_scene_patch", {
        identityGeneration: prepared.identityGeneration,
        requestId: randomUUID(),
        expectedLayoutRevision: 0,
        operations: [operation],
        dryRun: true,
      });
      assert.equal(preview.preview, true);
      result = await executeWorldProposal(r, owner, prepared);
      retained = owner.privateRead.has("context:" + group);
    },
  });
  assert.equal(
    (await f.runtime.wake(agentId, group)).status,
    "completed-no-send",
  );
  assert.ok(prepared);
  assert.doesNotMatch(
    JSON.stringify(prepared.proposal),
    /暖黄小地毯|amber-mat/,
  );
  assert.equal(
    (await f.runtime.wake(agentId, subject)).status,
    "completed-no-send",
  );
  assert.equal(result.status, "executed");
  assert.equal(retained, true);
});

test("running native care resumes through the real receipt without a second action", async (t) => {
  let now = 1000;
  const { runtime, world, subject, proposal, bind, actor } = setup(
    t,
    () => new Date(now),
  );
  seedGenesisPlant(world);
  const affordance = world
    .observe(actor.id)
    .availableActions.find((option) => option.action === "start-care");
  const item = bind(proposal("gaia_act", affordance));
  assert.equal(
    (await executeWorldProposal(runtime, subject, item)).status,
    "running",
  );
  assert.equal(
    (await executeWorldProposal(runtime, subject, item)).status,
    "running",
  );
  now += 2000;
  world.advance();
  assert.equal(
    (await executeWorldProposal(runtime, subject, item)).status,
    "executed",
  );
  assert.equal(
    world.events().filter((event) => event.type === "activity.started").length,
    1,
  );
  assert.equal(
    world.events().filter((event) => event.type === "activity.completed")
      .length,
    1,
  );
});

test("the own-room Gaia service uses the matching geometry grant and can recover after leaving the room", async (t) => {
  const { runtime, world, subject, proposal, bind, actor } = setup(t);
  for (const destination of ["living", "room"]) {
    const view = runtime.gaia.observeFor(actor.id);
    const move = view.availableActions.find(
      ({ action, target }) =>
        action === "move" &&
        (destination === "room"
          ? target.startsWith("room:")
          : target === destination),
    );
    assert.equal(
      (
        await runtime.executeTool(subject, "gaia_act", {
          ...move,
          requestId: randomUUID(),
        })
      ).status,
      "succeeded",
    );
  }
  const service = runtime.gaia
    .observeFor(actor.id)
    .services.find(({ id }) => id === "service:layout");
  const item = bind(
    proposal("gaia_act", {
      action: "use-service",
      target: "service:layout",
      expectedVersion: service.version,
      operation: "room_scene_patch",
      parameters: {
        operations: [{ action: "blueprint", value: astralDesignGuide.example }],
      },
    }),
  );
  subject.privateRead.add("context:group:20000");
  assert.equal(
    (await executeWorldProposal(runtime, subject, item)).status,
    "executed",
  );
  const move = world
    .observe(actor.id)
    .availableActions.find(({ target }) => target === "living");
  assert.equal(
    (
      await runtime.executeTool(subject, "gaia_act", {
        ...move,
        requestId: randomUUID(),
      })
    ).status,
    "succeeded",
  );
  const replay = await executeWorldProposal(
    runtime,
    subject,
    structuredClone(item),
  );
  assert.equal(replay.status, "executed");
  assert.equal(replay.committedRevision, 1);
  assert.equal(runtime.home.read("room", actor.id).layoutRevision, 1);
});

test("only the original source can refresh a running native receipt without invoking or advancing the world", async (t) => {
  let now = 1000;
  const { runtime, world, subject, source, proposal, bind, actor } = setup(
    t,
    () => new Date(now),
  );
  seedGenesisPlant(world);
  const affordance = world
    .observe(actor.id)
    .availableActions.find((option) => option.action === "start-care");
  const item = {
    ...bind(proposal("gaia_act", affordance)),
    source: source.conversation,
  };
  const receipt = await executeWorldProposal(runtime, subject, item);
  assert.equal(receipt.status, "running");
  assert.equal(receipt.action, "start-care");
  assert.equal(
    refreshWorldProposalReceipt(runtime, source, item, receipt),
    undefined,
  );
  now += 2000;
  assert.equal(
    refreshWorldProposalReceipt(runtime, source, item, receipt),
    undefined,
  );
  assert.equal(
    pollWorldProposalReceipt(runtime, actor, item, receipt),
    undefined,
  );
  assert.equal(
    world.events().filter(({ type }) => type === "activity.completed").length,
    0,
  );
  world.advance();
  const other = context(runtime, actor.id, "group:20001");
  assert.equal(
    refreshWorldProposalReceipt(runtime, other, item, receipt),
    undefined,
  );
  assert.equal(
    refreshWorldProposalReceipt(
      runtime,
      source,
      { ...item, worldId: randomUUID() },
      receipt,
    ),
    undefined,
  );
  assert.equal(
    refreshWorldProposalReceipt(
      runtime,
      source,
      { ...item, identityGeneration: randomUUID() },
      receipt,
    ),
    undefined,
  );
  assert.equal(
    refreshWorldProposalReceipt(
      runtime,
      source,
      { ...item, executionNonce: randomUUID() },
      receipt,
    ),
    undefined,
  );
  assert.equal(
    refreshWorldProposalReceipt(runtime, source, item, {
      ...receipt,
      worldEventSeq: receipt.worldEventSeq + 1,
    }),
    undefined,
  );
  assert.equal(
    refreshWorldProposalReceipt(runtime, source, item, {
      ...receipt,
      action: undefined,
    }),
    undefined,
  );

  const capabilityCount = runtime.capabilities.size;
  const updated = refreshWorldProposalReceipt(runtime, source, item, receipt);
  assert.deepEqual(
    pollWorldProposalReceipt(runtime, actor, item, receipt),
    updated,
  );
  assert.equal(runtime.capabilities.size, capabilityCount);
  const current = runtime.agent(actor.id);
  const prior = current.allow.groups;
  current.allow.groups = prior.filter((id) => id !== "20000");
  assert.equal(
    pollWorldProposalReceipt(runtime, actor, item, receipt),
    undefined,
  );
  current.allow.groups = prior;
  current.subject.enabled = false;
  assert.equal(
    pollWorldProposalReceipt(runtime, actor, item, receipt),
    undefined,
  );
  current.subject.enabled = true;
  assert.equal(updated.status, "executed");
  assert.equal(updated.action, "start-care");
  assert.notEqual(updated.worldEventSeq, receipt.worldEventSeq);
  assert.equal(updated.currentState.place.placeId, "garden");
  runtime.agent(actor.id).tools = runtime
    .agent(actor.id)
    .tools.filter((tool) => tool !== "gaia_action_status");
  assert.equal(
    refreshWorldProposalReceipt(runtime, source, item, receipt),
    undefined,
  );
  assert.equal(
    pollWorldProposalReceipt(runtime, actor, item, receipt),
    undefined,
  );
  assert.equal(
    world.events().filter(({ type }) => type === "activity.started").length,
    1,
  );
});

test("approval reasons carry private provenance into feedback, direct reads and submission retries", async (t) => {
  const { runtime, world, subject, source, actor } = setup(t);
  const inbox = runtime.subjectInbox;
  const args = {
    requestId: "provenance",
    proposal: {
      kind: "world-action",
      tool: "gaia_act",
      parameters: {
        action: "move",
        target: "living",
        expectedVersion: 1,
      },
    },
  };
  const proposal = inbox.worldProposals.submit(source, actor, args, 0);
  subject.privateRead.add("context:private:30000");
  const reason = "先去客厅坐一会儿。";
  const result = await inbox.worldProposals.decide(subject, actor, {
    action: "accept",
    id: proposal.id,
    expectedRevision: proposal.revision,
    reason,
  });
  assert.equal(result.status, "executed");
  assert.equal(world.observe(actor.id).avatar.placeId, "living");
  const deliveries = [
    (ctx) => inbox.feedback(ctx, actor)[0],
    (ctx) => inbox.list(ctx, { offset: 0 }).items[0],
    (ctx) => inbox.list(ctx, { id: proposal.id }).items[0],
    (ctx) => inbox.worldProposals.submit(ctx, actor, args, 0),
  ];
  for (const receive of deliveries) {
    const ctx = context(runtime, actor.id, source.conversation);
    ctx.allowedTools = ["subject_inbox_list", "subject_mail"];
    assert.equal(receive(ctx).reason, reason);
    assert.ok(ctx.privateRead.has("context:private:30000"));
    assert.doesNotThrow(() => runtime.assertDisclosure(ctx));
    assert.deepEqual(
      runtime.subjectMail.safeTextSources(ctx, {
        requestId: "unrelated-note",
        text: "今天外面阳光很好。",
      }),
      ["private:30000"],
    );
  }
});
