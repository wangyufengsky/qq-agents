import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { config, FakeTransport } from "../helpers.mjs";
import { FrameworkKnowledge } from "../../src/core/framework-knowledge.mjs";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const fixedTime = Date.UTC(2026, 10, 5, 4);

export async function createLegacyHomeFixture({
  baseline,
  destination,
  paired = false,
  wallMs = fixedTime,
  agentCount = 2,
}) {
  const current = new FrameworkKnowledge({
    root: path.resolve(import.meta.dirname, "../.."),
  }).version;
  const legacy = new FrameworkKnowledge({ root: baseline }).version;
  assert.ok(current.commit && legacy.commit);
  assert.equal(legacy.modified, false);
  assert.notEqual(legacy.commit, current.commit);
  assert.notEqual(legacy.buildDigest, current.buildDigest);
  fs.mkdirSync(destination, { mode: 0o700 });

  const load = (file) => import(pathToFileURL(path.join(baseline, file)).href);
  const [
    { ConfigStore },
    { MemoryStore },
    { Runtime },
    { MediaStore },
    { saveHomeSceneMedia },
    { homeTemplate },
    { SocialStore },
    { storyInput, storyAdmin },
    { createWorldIntention },
    { defaultGardenSettings },
    { performGardenAction },
  ] = await Promise.all([
    load("src/core/config.mjs"),
    load("src/memory/store.mjs"),
    load("src/core/runtime.mjs"),
    load("src/tools/media.mjs"),
    load("src/home/scene-media.mjs"),
    load("src/home/layout.mjs"),
    load("src/home/social-store.mjs"),
    load("src/home/story-circle.mjs"),
    load("src/memory/world-intentions.mjs"),
    load("src/home/garden-rules.mjs"),
    load("src/home/garden-console.mjs"),
  ]);
  const settings = config(agentCount);
  // Keep this configuration within the frozen source schema.
  delete settings.sharedWorkspaces;
  delete settings.workspaceCreation;
  settings.board.enabled = true;
  settings.homeSocial = { ...settings.homeSocial, enabled: true };
  settings.gaia = {
    enabled: paired,
    avatarRoles: settings.agents.map(({ id }) => id),
    lifeEnabled: true,
    lifeRoles: { "agent-0": "world" },
  };
  for (const a of settings.agents) {
    // Keep this configuration within the frozen source schema.
    delete a.apps.bilibiliReader;
    delete a.workDailyLimit;
    delete a.subject.staminaTier;
    delete a.subject.staminaRules;
    Object.assign(a.behavior.imageInput, {
      timeoutMs: 6000,
      maxBytes: 4194304,
      maxImages: 4,
    });
    a.subject.enabled = true;
    a.home = {
      enabled: true,
      publishing: true,
      social: { enabled: true },
      maxWritesPerDay: 13,
    };
  }
  settings.agents[0].home.intents = { enabled: true };
  settings.agents[0].home.sceneView = { enabled: true };
  const memory = new MemoryStore(path.join(destination, "memory.sqlite"));
  let runtime;
  try {
    const configStore = new ConfigStore(
      path.join(destination, "config.json"),
      settings,
    );
    runtime = new Runtime({
      memory,
      configStore,
      clock: () => wallMs,
      backendFactory: () => {
        throw Error("SYNTHETIC_FIXTURE_BACKEND_DISABLED");
      },
    });
    for (const c of settings.connections)
      runtime.transports.set(c.id, new FakeTransport());
    runtime.initializeRuntime();
    const intention = paired
      ? createWorldIntention(
          memory.bind("agent-0"),
          runtime.gaia.boundWorld("agent-0").status().worldId,
          { goal: "留意花园新开的活动", eventType: "society.activity.created" },
          wallMs,
        )
      : undefined;
    runtime.media = new MediaStore(path.join(destination, "media"));

    const owner = runtime.makeContext("agent-0", "@subject");
    const guest = runtime.makeContext("agent-1", "@subject");
    const call = (ctx, tool, input = {}) =>
      runtime.executeTool(ctx, tool, input);
    const first = await call(owner, "room_read");
    const generation = first.identityGeneration;
    const guestGeneration = runtime.home.generation(guest.agentId);
    let flower;
    if (paired) {
      const garden = runtime.home.garden;
      const policy = defaultGardenSettings();
      policy.roles = {
        [owner.agentId]: generation,
        [guest.agentId]: guestGeneration,
      };
      policy.giftBudgets = { total: 30, roles: { [owner.agentId]: 20 } };
      policy.giftBudgetGenerations = { [owner.agentId]: generation };
      policy.turnLimit = 20;
      policy.events.rate = 0;
      policy.weather.fallback = "sun";
      for (const preset of Object.values(policy.weather.entries))
        preset.weight = 0;
      policy.crops.sunflower.hours = 2;
      policy.crops.sunflower.dailyWater = 0;
      garden.initialize(wallMs, policy);
      garden.syncClock(wallMs, true);
      const admin = { kind: "admin", id: "administrator" };
      const resident = (agentId) => ({
        kind: "agent",
        id: agentId,
        turnId: "legacy-care-" + agentId,
      });
      const act = (actor, requestId, action) =>
        performGardenAction(runtime, actor, { requestId, action });
      const plot = 1;
      const cropId = "sunflower";
      const { plantId } = act(
        resident(owner.agentId),
        "legacy-flower-planted",
        {
          kind: "plant",
          plot,
          cropId,
          buyPrice: policy.crops[cropId].seedPrice,
        },
      );
      const waterRequestId = "legacy-flower-water";
      const care = act(resident(guest.agentId), waterRequestId, {
        kind: "water",
        plot,
        plantId,
      });
      act(admin, "legacy-flower-fertilizer-stock", {
        kind: "buy_fertilizer",
        quantity: 1,
        price: policy.fertilizerPrice,
      });
      act(resident(guest.agentId), "legacy-flower-fed", {
        kind: "fertilize",
        plot,
        plantId,
      });
      const plotState = garden.requireState().plots[plot - 1].plant;
      assert.equal(plotState.id, plantId);
      assert.equal(plotState.status, "growing");
      assert.equal(care.plantId, plantId);
      const careIntention = createWorldIntention(
        memory.bind(owner.agentId),
        runtime.gaia.boundWorld(owner.agentId).status().worldId,
        {
          goal: "等同一株花成熟时回来看",
          eventType: "mature",
          entityId: "garden-plant:" + plantId,
        },
        wallMs,
      );
      flower = {
        plot,
        cropId,
        plantId,
        intentionId: careIntention.id,
        waterRequestId,
        care,
      };
    }
    const intro = await call(owner, "room_publish", {
      identityGeneration: generation,
      slot: "intro",
      expectedItemRevision: 0,
      title: "合成旧介绍",
      body: "旧装验收的原创介绍。",
      source: "original-text",
      requestId: "legacy-room-intro",
    });
    await call(owner, "room_scene_read");
    const layout = await call(owner, "room_scene_patch", {
      identityGeneration: generation,
      expectedLayoutRevision: 0,
      requestId: "legacy-room-layout",
      operations: [{ action: "palette", palette: "blue" }],
    });
    const pending = await call(owner, "room_intent_submit", {
      identityGeneration: generation,
      requestId: "legacy-pending-intent",
      proposal: {
        kind: "room_scene_patch",
        operations: [{ action: "palette", palette: "rose" }],
      },
    });
    const post = await call(owner, "board_post", {
      title: "合成旧便签",
      body: "用于核对留言板和原已读。",
      requestId: "legacy-board-post",
    });
    await call(guest, "board_read");
    const story = runtime.home.stories.perform(
      storyAdmin,
      storyInput.parse({
        kind: "open",
        title: "合成旧小册",
        text: "旧装验收第一段。",
        requestId: "legacy-story-open",
      }),
      wallMs,
    );

    const mediaStore = runtime.media;
    mediaStore.put(owner.agentId, png, "image/png", {
      sourceEventId: "fixture-protected-source",
      sourceIndex: 0,
      sourceType: "image",
      conversation: "@work:fixture",
      protectedOperations: true,
    });
    const photo = saveHomeSceneMedia(
      runtime,
      owner,
      {
        type: "room",
        view: runtime.home.read("room", owner.agentId),
        template: homeTemplate("room"),
        identityGeneration: generation,
        residents: runtime.home.overview(owner.agentId).residents,
        roomContent: runtime.home.rooms.display(owner.agentId),
      },
      png,
      new Date(wallMs).toISOString(),
    );

    let inFlight;
    if (paired) {
      const media = mediaStore.put(
        owner.agentId,
        Buffer.concat([png, Buffer.from("fixture")]),
        "image/png",
      );
      const memoryOwner = memory.bind(owner.agentId);
      const requestId = "legacy-unconfirmed-attachment";
      const conversation = "private:30000";
      const timestamp = new Date(wallMs).toISOString();
      memory.transaction(() => {
        memoryOwner.reserveDelivery(requestId, conversation, {
          mediaId: media.id,
        });
        memoryOwner.append({
          dedupe: "send:" + requestId + ":pending",
          kind: "message.send-attempt",
          direction: "out",
          status: "pending",
          origin: "onebot",
          conversation,
          connectionId: settings.agents[0].connectionId,
          body: "",
          payload: { requestId, mediaId: media.id },
          occurredAt: timestamp,
          observedAt: timestamp,
        });
        memoryOwner.completeDelivery(requestId, "unknown");
      });
      inFlight = { mediaId: media.id, requestId };
    }

    const social = new SocialStore(memory.db, { clock: () => wallMs });
    const invitationId = "52a9dfbc-5cf5-4e7b-9afc-27e90e9a4001";
    const visitId = "52a9dfbc-5cf5-4e7b-9afc-27e90e9a4002";
    const messageId = "52a9dfbc-5cf5-4e7b-9afc-27e90e9a4003";
    const room = "room:" + generation;
    const expires = wallMs + 86400000;
    const audience = JSON.stringify([generation, guestGeneration]);
    social.transaction(() => {
      memory.db
        .prepare(
          `INSERT INTO home_social_invitations
       (id,host_agent_id,host_generation,guest_agent_id,guest_generation,initiator_generation,recipient_generation,
       room_id,audience,requested_scope,status,policy_revision,created_at,expires_at)
       VALUES(?,'agent-0',?,'agent-1',?,?,?, ?,?,'{"scope":["layout"],"selectedItems":[]}','accepted',1,?,?)`,
        )
        .run(
          invitationId,
          generation,
          guestGeneration,
          generation,
          guestGeneration,
          room,
          audience,
          wallMs,
          expires,
        );
      memory.db
        .prepare(
          `INSERT INTO home_social_visits
       (id,invitation_id,host_agent_id,host_generation,guest_agent_id,guest_generation,
       room_id,pair_key,status,policy_revision,started_at,expires_at)
       VALUES(?,?,'agent-0',?,'agent-1',?,?,'fixture-old-pair','active',1,?,?)`,
        )
        .run(
          visitId,
          invitationId,
          generation,
          guestGeneration,
          room,
          wallMs,
          expires,
        );
      memory.db
        .prepare(
          `INSERT INTO home_social_grants
       (visit_id,invitation_id,room_id,host_generation,guest_generation,scope,policy_revision,expires_at)
       VALUES(?,?,?,?,?,'["layout"]',1,?)`,
        )
        .run(visitId, invitationId, room, generation, guestGeneration, expires);
    });
    const receipt = social.execute({
      actorIdentity: { agentId: "agent-0", generation },
      requestId: "legacy-social-send",
      kind: "send",
      payload: { visitId },
      apply: () => {
        memory.db
          .prepare(
            `INSERT INTO home_social_messages
         (id,visit_id,author_agent_id,author_generation,sequence,body,source_labels,audience,created_at)
         VALUES(?,?,'agent-0',?,1,'合成旧信件','[]',?,?)`,
          )
          .run(messageId, visitId, generation, audience, wallMs);
        memory.db
          .prepare(
            "INSERT INTO home_social_usage VALUES(?,'2026-11-05',?,'messages',1,0)",
          )
          .run(generation, visitId);
        return { messageId, sequence: 1 };
      },
    });
    assert.ok(
      [...runtime.transports.values()].every(
        (transport) => transport.sent.length === 0,
      ),
    );
    return {
      synthetic: true,
      sourceCommit: legacy.commit,
      paired,
      wallMs,
      intentionId: intention?.id,
      flower,
      inFlight,
      generations: { owner: generation, guest: guestGeneration },
      intro: {
        requestId: "legacy-room-intro",
        itemRevision: intro.itemRevision,
      },
      layout: {
        requestId: "legacy-room-layout",
        revision: layout.layoutRevision,
        palette: "blue",
      },
      pendingIntentId: pending.intentId,
      boardPostId: post.id,
      storyId: story.bookId,
      mediaId: photo.mediaId,
      social: {
        invitationId,
        visitId,
        messageId,
        operationId: receipt.operationId,
      },
    };
  } finally {
    await runtime?.close();
    memory.close();
  }
}

/** Check a synthetic generation after ordinary startup or explicit disaster recovery. */
export function assertMigratedHomeFixture(
  runtime,
  expected,
  { recovered = false } = {},
) {
  assert.equal(expected.synthetic, true);
  assert.equal(runtime.home.generation("agent-0"), expected.generations.owner);
  assert.equal(runtime.home.generation("agent-1"), expected.generations.guest);
  const room = runtime.home.rooms.display("agent-0");
  const intro = room.items.find(({ slot }) => slot === "intro");
  assert.equal(intro.itemRevision, expected.intro.itemRevision);
  assert.equal(intro.body, "旧装验收的原创介绍。");
  assert.equal(room.layoutRevision, expected.layout.revision);
  assert.equal(
    runtime.home.read("room", "agent-0").layout.palette,
    expected.layout.palette,
  );
  assert.equal(
    runtime.home.rooms.store.receipt(
      expected.generations.owner,
      expected.intro.requestId,
    ).itemRevision,
    expected.intro.itemRevision,
  );
  assert.equal(
    runtime.home.rooms.store.receipt(
      expected.generations.owner,
      expected.layout.requestId,
    ).layoutRevision,
    expected.layout.revision,
  );
  assert.equal(runtime.agent("agent-0").home.maxWritesPerDay, 13);
  for (const field of ["sceneView", "projectSnapshots", "intents"])
    assert.equal(runtime.agent("agent-1").home[field].enabled, false);
  if (!expected.paired) {
    assert.deepEqual(runtime.config.gaia.avatarRoles, []);
    assert.equal(runtime.config.gaia.lifeEnabled, false);
  }

  const db = runtime.gaia.layoutDatabase();
  assert.equal(
    db
      .prepare("SELECT state FROM habitat_room_intents WHERE id=?")
      .get(expected.pendingIntentId).state,
    "pending",
  );
  const post = db
    .prepare("SELECT seq,body FROM habitat_board_entries WHERE id=?")
    .get(expected.boardPostId);
  assert.equal(post.body, "用于核对留言板和原已读。");
  assert.equal(
    db
      .prepare("SELECT seq FROM habitat_board_reads WHERE agent_id='agent-1'")
      .get().seq,
    post.seq,
  );
  assert.equal(runtime.home.stories.book(expected.storyId).title, "合成旧小册");
  const photo = runtime.media.metadata("agent-0", expected.mediaId);
  assert.equal(photo.homeScene.identityGeneration, expected.generations.owner);
  assert.equal(photo.protectedOperations, true);

  const visit = db
    .prepare("SELECT status FROM habitat_social_visits WHERE id=?")
    .get(expected.social.visitId);
  assert.equal(visit.status, recovered ? "invalidated" : "active");
  const message = db
    .prepare("SELECT author_generation FROM habitat_social_messages WHERE id=?")
    .get(expected.social.messageId);
  assert.equal(message.author_generation, expected.generations.owner);
  const receipt = db
    .prepare(
      "SELECT operation_id FROM habitat_social_operations WHERE request_id='legacy-social-send'",
    )
    .get();
  assert.equal(receipt.operation_id, expected.social.operationId);
  assert.equal(
    db
      .prepare("SELECT used FROM habitat_social_usage WHERE scope=?")
      .get(expected.social.visitId).used,
    1,
  );
  assert.equal(runtime.config.homeSocial.enabled, undefined);
  assert.equal(runtime.jobs.size, 0);
  assert.ok(
    [...runtime.transports.values()].every(
      (transport) => transport.sent.length === 0,
    ),
  );
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  const { values } = parseArgs({
    options: {
      baseline: { type: "string" },
      destination: { type: "string" },
      paired: { type: "boolean" },
    },
  });
  if (!values.baseline || !values.destination)
    throw Error("GAIA_INVALID_ARGUMENTS");
  console.log(JSON.stringify(await createLegacyHomeFixture(values)));
}
