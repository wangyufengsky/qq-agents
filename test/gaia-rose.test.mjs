import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { validateConfig } from "../src/core/config.mjs";
import { Runtime } from "../src/core/runtime.mjs";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import { desktopToken } from "../src/home/desktop-auth.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { createServer } from "../src/server.mjs";
import { GAIA_INTENTION, GAIA_TOOLS } from "../src/tools/names.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { config, context, fixture, settle } from "./helpers.mjs";

const gardener = "agent-0";
const neighbor = "agent-1";
const subject = "@subject";
const waterType = "creation.item.watered";
const bloomType = "creation.item.bloomed";
const roseName = "晨光纪念玫瑰";
const roseDescription = "花瓣记着雨后的清晨。";

function configured() {
  const cfg = config(2);
  cfg.gaia = {
    lifeEnabled: true,
    avatarRoles: [gardener, neighbor],
  };
  cfg.desktopHome.enabled = true;
  cfg.desktopHome.toolRoles = [gardener, neighbor];
  for (const agent of cfg.agents) {
    agent.dream.enabled = true;
    agent.dream.cognitive.enabled = true;
    agent.subject.enabled = true;
    agent.subject.offlineReview = true;
    agent.subject.maxToolCallsPerTurn = 16;
    agent.tools.push(...GAIA_TOOLS, GAIA_INTENTION);
  }
  const role = cfg.agents[0];
  role.tools.push("memory_recall");
  role.functionalAgents = {
    qq: { kind: "qq-dialogue", delegatesTo: ["memory"] },
    memory: {
      kind: "memory",
      enabled: true,
      backendId: "fixture-memory",
      pilot: { groups: ["20000"] },
    },
  };
  cfg.backends.push({
    id: "fixture-memory",
    label: "Fixture recall",
    type: "dsh",
    baseUrl: "http://127.0.0.1:9",
    functionalAgentOnly: true,
    provider: "fixture",
    model: "fixture-fast",
  });
  return validateConfig(cfg);
}

function historyFact(view, type, entityId) {
  return view.society.history.find(
    (item) => item.type === type && item.entityId === entityId,
  );
}

function experience(store, agentId, worldType) {
  const row = store.db
    .prepare(
      "SELECT id,payload FROM events WHERE agent_id=? AND kind='gaia.experience' AND json_extract(payload,'$.societyFact.type')=? ORDER BY seq DESC LIMIT 1",
    )
    .get(agentId, worldType);
  return row && { id: row.id, ...JSON.parse(row.payload) };
}

function affordance(view, action, isTarget = () => true) {
  const allowed = view.availableActions.find(
    (entry) => entry.action === action && isTarget(entry),
  );
  assert.ok(allowed, "missing affordance for " + action);
  return allowed;
}

async function perform(call, view, action, where, parameters = {}) {
  const result = await call("gaia_act", {
    ...affordance(view, action, where),
    ...parameters,
    requestId: randomUUID(),
  });
  assert.equal(
    result.status,
    "succeeded",
    action + ": " + JSON.stringify(result),
  );
  return result;
}

async function authenticatedViews(t, runtime, agentId) {
  const admin = randomUUID();
  const app = createServer({ runtime, token: admin, allowLive: true });
  const base = "http://127.0.0.1:" + (await app.listen());
  t.after(() => app.close());
  const response = await fetch(
    base + "/api/home/habitat?agentId=" + encodeURIComponent(agentId),
    {
      headers: { "x-admin-token": admin },
    },
  );
  assert.equal(response.status, 200);
  const web = await response.json();
  assert.equal(web.available, true);
  const client = randomUUID();
  const { room } = runtime.desktopVisits.command({ client, action: "sync" });
  const desktop = await fetch(base + "/api/desktop-home/habitat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-desktop-home-token": desktopToken(admin),
    },
    body: JSON.stringify({ client, roomEpoch: room.roomEpoch, agentId }),
  });
  assert.equal(desktop.status, 200);
  const projected = await desktop.json();
  assert.equal(projected.available, true);
  assert.deepEqual(projected.view, web.view);
  await app.close();
  return web.view;
}

test("two controlled agents grow, remember, gift and display one persistent rose", async (t) => {
  const manifest = JSON.parse(
    readFileSync(
      new URL("../src/gaia/packs/rose.json", import.meta.url),
      "utf8",
    ),
  );
  let now = 1000,
    plantId,
    intentionId,
    giftId,
    roseId,
    phase = "plant";
  let notice, waterProof, memoryProof, dreamProof, displayed, linked;
  let keepsakeProof, keepsakeDream;
  const cfg = configured();
  const f = fixture(t, {
    cfg,
    async run(p) {
      const call = p.callTool;
      if (p.dream && phase === "display") {
        const registered = await call("memory_read", { id: keepsakeProof });
        assert.match(registered.text, new RegExp(roseDescription));
        keepsakeDream = registered;
        await call("dream_cognition_submit", {
          schemaVersion: 1,
          awakeningSummary: "想起摆在房里的晨光纪念玫瑰。",
          noChangesReason: null,
          operations: [
            {
              op: "ADD",
              category: "world_context",
              scopeId: "global",
              subjectKey: "rose:keepsake",
              content: "在模拟世界自己的房间看见晨光纪念玫瑰。",
              epistemicStatus: "observed",
              evidenceIds: [keepsakeProof],
              confidence: 0.6,
              importance: 0.7,
              reason: "本人实际收到的模拟世界作品观察。",
            },
          ],
        });
        return;
      }
      if (p.dream) {
        const registered = await call("memory_read", { id: waterProof.id });
        assert.match(
          registered.text ?? registered.body ?? registered.chunk ?? "",
          /creation\.item\.watered/,
        );
        dreamProof = registered;
        await call("dream_cognition_submit", {
          schemaVersion: 1,
          awakeningSummary: "想起了温室的浇水。",
          noChangesReason: null,
          operations: [
            {
              op: "ADD",
              category: "world_context",
              scopeId: "global",
              subjectKey: "rose:watering",
              content: "在模拟世界观察到这株玫瑰得到照料。",
              epistemicStatus: "observed",
              evidenceIds: [waterProof.id],
              confidence: 0.6,
              importance: 0.7,
              reason: "本人接收的模拟世界事实。",
            },
          ],
        });
        return;
      }
      if (p.modelSelection) {
        const found = await call("memory_search", {
          conversation: "@gaia",
          kind: "gaia.experience",
          limit: 20,
        });
        const witnessed = found.items.find(({ id }) => id === waterProof.id);
        assert.equal(witnessed.sourceKind, "world-experience");
        memoryProof = await call("memory_read", { id: witnessed.id });
        await call("functional_agent_result", {
          evidenceIds: [witnessed.id],
          contribution: "已核对本人收到的世界记录。",
        });
        return;
      }
      const view = () => call("gaia_observe", {});
      if (phase === "plant") {
        await perform(call, await view(), "materials.claim");
        await perform(call, await view(), "item.craft", undefined, {
          name: roseName,
          description: roseDescription,
        });
        const plant = await perform(call, await view(), "item.plant");
        plantId = plant.target;
        const roomView = await view();
        const intent = await call(GAIA_INTENTION, {
          operation: "create",
          worldId: roomView.worldId,
          goal: "玫瑰开花后送给一起照料它的伙伴。",
          eventType: bloomType,
          entityId: plantId,
        });
        intentionId = intent.id;
      } else if (phase === "water") {
        await perform(
          call,
          await view(),
          "item.water",
          ({ target }) => target === plantId,
        );
      } else if (phase === "witness") {
        assert.ok(historyFact(await view(), waterType, plantId));
      } else if (phase === "bloom") {
        notice = p.prompt;
        assert.match(p.prompt, /世界意愿.*相关变化/);
        const current = await call(GAIA_INTENTION, {
          operation: "read",
          id: intentionId,
        });
        assert.equal(current.intention.entityId, plantId);
        assert.ok(historyFact(await view(), bloomType, plantId));
        const harvest = await perform(
          call,
          await view(),
          "item.harvest",
          ({ target }) => target === plantId,
        );
        roseId = harvest.target;
        assert.equal(roseId, plantId);
        const plantedIntent = await call(GAIA_INTENTION, {
          operation: "link-action",
          id: intentionId,
          expectedRevision: current.intention.revision,
          requestId: harvest.requestId,
        });
        assert.equal(plantedIntent.action.eventSeq, harvest.eventSeq);
        const offered = await perform(
          call,
          await view(),
          "item.offer",
          ({ target, recipient }) =>
            target === roseId && recipient === neighbor,
        );
        giftId = offered.target;
        linked = await call(GAIA_INTENTION, {
          operation: "link-action",
          id: intentionId,
          expectedRevision: plantedIntent.revision,
          requestId: offered.requestId,
        });
      } else if (phase === "display") {
        assert.equal(
          (await view()).society.gifts.find(({ id }) => id === giftId).status,
          "delivered",
        );
        await perform(
          call,
          await view(),
          "move",
          ({ target }) => target === "hall",
        );
        const hall = await view();
        const ownRoom = hall.exits.find(
          ({ ownerAgentId }) => ownerAgentId === neighbor,
        );
        await perform(
          call,
          hall,
          "move",
          ({ target }) => target === ownRoom.id,
        );
        displayed = await perform(
          call,
          await view(),
          "item.display",
          ({ target }) => target === roseId,
        );
        const object = (await view()).entities.find(({ id }) => id === roseId);
        assert.equal(object.label, roseName);
        assert.equal(object.description, roseDescription);
        assert.equal(object.state.displayed, true);
        const found = await call("memory_search", {
          conversation: "@gaia",
          kind: "gaia.experience",
          query: roseName,
        });
        const keepsake = found.items.find(({ body }) => body.includes("陈列"));
        assert.ok(keepsake);
        keepsakeProof = keepsake.id;
      }
    },
  });
  const runtime = f.runtime;
  runtime.clock = () => new Date(now);
  for (const transport of runtime.transports.values()) transport.close();
  runtime.initializeRuntime();
  const world = runtime.gaia.boundWorld(gardener);
  installWorldPack(world, manifest);
  const worldId = world.status().worldId;

  async function roleTurn(agentId) {
    const result = await runtime.runTurn(agentId, subject);
    assert.equal(result?.status, "completed-no-send", phase);
  }
  await roleTurn(gardener);
  phase = "water";
  await roleTurn(neighbor);
  assert.ok(experience(f.store, neighbor, waterType));
  assert.equal(experience(f.store, gardener, waterType), undefined);
  phase = "witness";
  await roleTurn(gardener);
  waterProof = experience(f.store, gardener, waterType);
  assert.ok(waterProof.turnId);
  assert.equal(
    waterProof.societyFact.rootSeq,
    experience(f.store, neighbor, waterType).societyFact.rootSeq,
  );

  const parent = context(runtime, gardener, "group:20000");
  const recalled = await runtime.functionalDelegation.run(parent, "memory", {
    prompt: "用自己已接收的模拟世界经历核对玫瑰浇水。",
    evidenceBeforeSeq: Number.MAX_SAFE_INTEGER,
    resultOnReceipt: true,
  });
  assert.equal(recalled.status, "completed");
  assert.ok(memoryProof);
  const dream = await runtime.dreams.run(gardener, {
    idempotencyKey: "rose-water-dream",
  });
  assert.equal(dream.status, "COMMITTED");
  assert.ok(dreamProof);
  assert.ok(
    f.store.db
      .prepare(
        "SELECT 1 FROM cognition_evidence WHERE agent_id=? AND source_id=?",
      )
      .get(gardener, waterProof.id),
  );

  const actor = runtime.agent(gardener);
  runtime.gaiaLife.tick(actor);
  phase = "bloom";
  now += 1_000;
  runtime.syncGaia();
  runtime.subject.tick();
  await settle(runtime);
  assert.ok(notice);
  assert.ok(giftId);
  assert.equal(linked?.action.status, "succeeded");
  assert.ok(experience(f.store, gardener, bloomType));
  phase = "display";
  await roleTurn(neighbor);
  assert.ok(displayed);
  assert.equal(displayed.target, roseId);
  assert.ok(keepsakeProof);
  const dreamOfKeepsake = await runtime.dreams.run(neighbor, {
    idempotencyKey: "rose-keepsake-dream",
  });
  assert.equal(dreamOfKeepsake.status, "COMMITTED");
  assert.ok(keepsakeDream);
  assert.ok(
    f.store.db
      .prepare(
        "SELECT 1 FROM cognition_evidence WHERE agent_id=? AND source_id=?",
      )
      .get(neighbor, keepsakeProof),
  );

  const view = await authenticatedViews(t, runtime, neighbor);
  assert.equal(
    view.entities.find(({ id }) => id === roseId)?.state.displayed,
    true,
  );
  const leftBehind = await runtime.callTool(
    context(runtime, gardener, subject),
    "gaia_observe",
    {},
  );
  assert.ok(!leftBehind.society.items.some(({ id }) => id === roseId));
  await runtime.close();

  const reopenedMemory = new MemoryStore(f.store.file);
  const restored = new Runtime({
    memory: reopenedMemory,
    configStore: f.configStore,
  });
  t.after(async () => {
    await restored.close();
    reopenedMemory.close();
  });
  restored.clock = () => new Date(now);
  restored.initializeRuntime();
  const restoredView = await authenticatedViews(t, restored, neighbor);
  assert.equal(restoredView.worldId, worldId);
  assert.equal(
    restoredView.entities.find(({ id }) => id === roseId)?.state.displayed,
    true,
  );
  const restoredKeepsake = await restored.callTool(
    context(restored, neighbor, subject),
    "memory_search",
    { conversation: "@gaia", kind: "gaia.experience", query: roseName },
  );
  assert.ok(restoredKeepsake.items.some(({ id }) => id === keepsakeProof));
  const restoredIntent = await restored.callTool(
    context(restored, gardener, subject),
    GAIA_INTENTION,
    { operation: "read", id: intentionId },
  );
  assert.equal(restoredIntent.intention.entityId, plantId);
  assert.equal(restoredIntent.intention.action.status, "succeeded");
  const restoredWatering = await restored.callTool(
    context(restored, gardener, subject),
    "memory_read",
    { id: waterProof.id },
  );
  assert.match(
    JSON.parse(restoredWatering.chunk).body,
    /creation\.item\.watered/,
  );
  for (const gaia of [
    { ...restored.config.gaia, avatarRoles: [gardener] },
    { ...restored.config.gaia, avatarRoles: [] },
  ]) {
    await restored.changeConfig(
      { ...restored.config, gaia },
      restored.configStore.revision,
    );
    restored.syncGaia();
    assert.equal(restored.gaia.boundWorld(neighbor), undefined);
    const subjectCtx = context(restored, neighbor, subject);
    const historicalWork = await restored.callTool(
      subjectCtx,
      "memory_search",
      {
        conversation: "@gaia",
        kind: "gaia.experience",
        query: roseName,
      },
    );
    assert.ok(historicalWork.items.some(({ id }) => id === keepsakeProof));
    const dream = dreamSources(
      restored,
      { agentId: neighbor, conversation: "@dream" },
      allDreamSources,
    );
    assert.ok(dream.readLineage(keepsakeProof));
  }
  const worldFile = join(dirname(f.configStore.file), "gaia", "gaia.sqlite");
  const keptFact = JSON.parse(
    reopenedMemory.db
      .prepare("SELECT payload FROM events WHERE id=?")
      .get(keepsakeProof).payload,
  ).objectSource;
  await restored.close();

  const offlineMemory = new MemoryStore(f.store.file);
  const offline = new Runtime({
    memory: offlineMemory,
    configStore: f.configStore,
  });
  t.after(async () => {
    await offline.close();
    offlineMemory.close();
  });
  offline.clock = () => new Date(now + 60_000);
  offline.initializeRuntime();
  assert.deepEqual(offline.config.gaia.avatarRoles, []);
  const worldRead = new DatabaseSync(worldFile);
  t.after(() => {
    if (worldRead.isOpen) worldRead.close();
  });
  const clock = () => worldRead.prepare("SELECT * FROM world").get();
  const clockAtRestart = clock();
  const offlineCtx = context(offline, neighbor, subject);
  const readKeepsake = () =>
    offline.callTool(offlineCtx, "memory_read", { id: keepsakeProof });
  const lineage = () =>
    dreamSources(
      offline,
      { agentId: neighbor, conversation: "@dream" },
      allDreamSources,
    ).readLineage(keepsakeProof);
  assert.match(
    JSON.parse((await readKeepsake()).chunk).body,
    new RegExp(roseName),
  );
  assert.ok(lineage());
  assert.deepEqual(clock(), clockAtRestart);

  worldRead
    .prepare("DELETE FROM society_event_members WHERE seq=?")
    .run(keptFact.seq);
  await assert.rejects(readKeepsake(), /RECALL_SOURCE_NOT_ALLOWED/);
  assert.equal(lineage(), null);
  worldRead.close();
  // Windows requires every host handle to close before simulating an offline file loss.
  offline.gaia.close();
  renameSync(worldFile, worldFile + ".moved");
  await assert.rejects(readKeepsake(), /RECALL_SOURCE_NOT_ALLOWED/);
  assert.equal(existsSync(worldFile), false);
  for (const transport of runtime.transports.values())
    assert.equal(transport.sent.length, 0);
});
