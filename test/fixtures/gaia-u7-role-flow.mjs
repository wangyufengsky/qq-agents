import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigStore } from "../../src/core/config.mjs";
import { Runtime } from "../../src/core/runtime.mjs";
import {
  allDreamSources,
  dreamSources,
} from "../../src/dream/source-filter.mjs";
import { commitDream, startDream } from "../../src/dream/store.mjs";
import { installWorldPack } from "../../src/gaia/world-packs.mjs";
import { SOCIAL_ADMIN_PRINCIPAL } from "../../src/home/social-policy.mjs";
import { MemoryStore } from "../../src/memory/store.mjs";
import { readWorldIntention } from "../../src/memory/world-intentions.mjs";
import { MediaAssetStore } from "../../src/multimodal/asset-store.mjs";

/** Run real role protocols against the selected persistent generation without a model or QQ. */
export async function continueMigratedResidents(root, old, worldId) {
  const configStore = new ConfigStore(path.join(root, "config.json"));
  configStore.value.globalPaused = false;
  for (const role of configStore.value.agents) {
    role.paused = false;
    role.subject.offlineReview = true;
    role.dream.enabled = true;
    role.dream.cognitive.enabled = true;
    if (!role.tools.includes("sticker_read")) role.tools.push("sticker_read");
  }
  const memory = new MemoryStore(path.join(root, "memory.sqlite"));
  let wall = Date.now();
  let runtime;
  try {
    runtime = new Runtime({
      configStore,
      memory,
      clock: () => wall,
      backendFactory() {
        throw Error("UNEXPECTED_SYNTHETIC_BACKEND");
      },
    });
    runtime.initializeRuntime();
    runtime.media = new MediaAssetStore(path.join(root, "media"));
    const [owner, peer, other] = configStore.value.agents.map(({ id }) =>
      runtime.makeContext(id, "@subject"),
    );
    const world = runtime.gaia.boundWorld(owner.agentId);
    const readImage = (id) =>
      runtime.callModelTool(
        runtime.makeContext(owner.agentId, "private:30000"),
        "sticker_read",
        { mediaId: id },
      );
    // The room photo was also used in a protected context in the old install.
    await assert.rejects(readImage(old.mediaId), /RECALL_SOURCE_NOT_ALLOWED/);
    const photo = await readImage(old.inFlight.mediaId);
    assert.ok(
      photo.content.some(
        ({ type, mimeType, data }) =>
          type === "image" && mimeType === "image/png" && data.length > 0,
      ),
    );
    const board = await runtime.callModelTool(peer, "board_read", {
      postId: old.boardPostId,
    });
    assert.equal(board.post.body, "用于核对留言板和原已读。");

    const { snapshot } = startDream(runtime, peer.agentId, {
      backendId: "no-model-fixture",
      model: "no-model-fixture",
      batchSize: 100,
    });
    const source = snapshot.items.find(
      ({ type, board }) =>
        type === "board" && board?.entryId === old.boardPostId,
    );
    assert.ok(source);
    const cognitionText = "旧装留言在封存后仍可作为新确认的阅读依据。";
    const committed = commitDream(
      runtime,
      snapshot,
      {
        schemaVersion: 1,
        operations: [
          {
            op: "ADD",
            category: "topic_thread",
            scopeId: "global",
            subjectKey: "shared:u7-retired-board",
            content: cognitionText,
            epistemicStatus: "reported",
            importance: 0.4,
            confidence: 0.5,
            evidenceIds: [source.id],
            reason: "本次确认读到了旧装迁入的原帖。",
          },
        ],
        awakeningSummary: "",
        noChangesReason: null,
      },
      {
        privateRead: new Set([source.id]),
        fingerprints: new Map([[source.id, source.fingerprint]]),
        maxOps: 10,
      },
    );
    assert.equal(committed.changesCount, 1);
    const dreams = await runtime.callModelTool(peer, "dream_search", {
      query: "旧装留言在封存后",
      kind: "cognition",
    });
    assert.equal(dreams.items.length, 1);
    const cognition = await runtime.callModelTool(peer, "dream_read", {
      id: dreams.items[0].id,
    });
    assert.equal(cognition.body, cognitionText);
    assert.ok(cognition.evidenceIds.includes(source.id));
    const view = (who) => runtime.gaia.observeFor(who.agentId, who);
    const offer = (who, action, test = () => true) => {
      const result = view(who).availableActions.find(
        (entry) => entry.action === action && test(entry),
      );
      assert.ok(result, action);
      return result;
    };
    const send = (who, requestId, draft) =>
      runtime.callTool(
        runtime.makeContext(who.agentId, "@subject"),
        "gaia_act",
        { requestId, ...draft },
      );
    const perform = async (who, requestId, draft) => {
      const receipt = await send(who, requestId, draft);
      assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
      return receipt;
    };
    const move = (who, place, requestId) =>
      perform(
        who,
        requestId,
        offer(who, "move", ({ target }) => target === place),
      );
    const ownerRole = runtime.agent(owner.agentId);
    const layouts = () =>
      runtime.home.habitatScene("room", {
        ownerAgentId: owner.agentId,
        viewerAgentId: peer.agentId,
        visitId: old.social.visitId,
      });
    await move(owner, "hall", "u7-owner-hall");
    await move(peer, "hall", "u7-peer-hall");
    const room = view(owner).exits.find(({ id }) => id.startsWith("room:")).id;
    const door = () => offer(peer, "move", ({ target }) => target === room);
    assert.equal(layouts().identityGeneration, old.generations.owner);
    await perform(peer, "u7-enter", door());
    assert.equal(world.currentVisit(peer.agentId), old.social.visitId);
    await move(peer, "hall", "u7-leave");
    const stale = door();
    const social = runtime.home.social;
    social.moderate(SOCIAL_ADMIN_PRINCIPAL, {
      requestId: "u7-revoke",
      policyRevision: social.policy().revision,
      action: "terminate-visit",
      targetId: old.social.visitId,
      expectedRevision: 1,
    });
    assert.throws(layouts, /GAIA_TARGET_UNAVAILABLE/);
    const denied = await send(peer, "u7-denied", stale);
    assert.equal(denied.reason, "GAIA_TARGET_UNAVAILABLE");
    await move(owner, "garden", "u7-owner-garden");
    await move(peer, "garden", "u7-peer-garden");

    const intent = readWorldIntention(
      memory.bind(owner.agentId),
      worldId,
      old.intentionId,
    ).intention;
    assert.equal(intent.status, "active");
    runtime.gaiaLife.tick(ownerRole);
    const created = await perform(owner, "u7-activity", {
      ...offer(owner, "activity.create"),
      access: "public",
      capacity: 2,
    });
    runtime.gaiaLife.tick(ownerRole);
    const queued = runtime.gaiaLife.next(ownerRole);
    assert.ok(queued);
    const opportunity = runtime.gaiaLife.begin(ownerRole, queued.id);
    assert.ok(opportunity.intentIds.includes(old.intentionId));
    assert.equal(JSON.stringify(opportunity).includes(intent.goal), false);
    await perform(
      owner,
      "u7-invite",
      offer(
        owner,
        "activity.invite",
        ({ recipient }) => recipient === peer.agentId,
      ),
    );
    const accept = offer(
      peer,
      "activity.respond",
      ({ decision }) => decision === "accept",
    );
    const join = offer(
      other,
      "activity.join",
      ({ target }) => target === created.target,
    );
    const replies = await Promise.all([
      send(peer, "u7-seat-invite", accept),
      send(other, "u7-seat-open", join),
    ]);
    assert.equal(
      replies.filter(({ status }) => status === "succeeded").length,
      1,
    );
    assert.equal(
      view(owner).society.activities.find(({ id }) => id === created.target)
        .occupied,
      2,
    );

    assert.equal(
      runtime.gaiaLife.submitted(
        owner.agentId,
        opportunity.id,
        "u7-model-fixture",
      ),
      true,
    );
    const { plot, plantId, cropId, intentionId: flowerIntention } = old.flower;
    const oldPlant = runtime.home.garden.requireState().plots[plot - 1].plant;
    assert.equal(oldPlant.id, plantId);
    assert.equal(oldPlant.status, "growing");
    assert.equal(oldPlant.cropId, cropId);
    wall += 3 * 60 * 60 * 1000;
    runtime.syncGaia();
    assert.equal(
      runtime.home.garden.requireState().plots[plot - 1].plant.status,
      "mature",
    );
    runtime.gaiaLife.tick(ownerRole);
    const flowering = runtime.gaiaLife.next(ownerRole);
    assert.ok(flowering);
    const bloom = runtime.gaiaLife.begin(ownerRole, flowering.id);
    assert.ok(bloom.intentIds.includes(flowerIntention));
    assert.equal(bloom.sourceRefs[0].type, "garden.fact");
    let requestSequence = 0;
    const gardenTool = async (actor, method, args) => {
      const turn = runtime.makeContext(actor.agentId, "@subject");
      turn.turnId = "u7-garden-" + requestSequence++;
      const scope = turn.agentId + "|" + turn.conversation;
      runtime.running.set(scope, turn);
      try {
        return await runtime.callTool(turn, method, args);
      } finally {
        runtime.running.delete(scope);
      }
    };
    const gardenAct = (actor, requestId, kind, args) =>
      gardenTool(actor, "garden_act", { requestId, kind, args });
    const revision = runtime.home.garden.requireState().revision;
    const gardenExperiences = memory.db.prepare(
      "SELECT count(*) AS n FROM events WHERE agent_id=? AND kind='gaia.experience'",
    );
    const originalExperiences = gardenExperiences.get(peer.agentId).n;
    await assert.rejects(
      gardenAct(peer, old.flower.waterRequestId, "water", {
        plot: plot + 1,
        plantId,
      }),
      /GARDEN_REQUEST_CONFLICT/,
    );
    const repeated = await gardenAct(peer, old.flower.waterRequestId, "water", {
      plot,
      plantId,
    });
    assert.deepEqual(repeated, { ...old.flower.care, replayed: true });
    assert.equal(gardenExperiences.get(peer.agentId).n, originalExperiences);
    assert.equal(
      world.db
        .prepare(
          "SELECT actor_generation FROM property_garden_actions WHERE actor_id=? AND request_id=?",
        )
        .get(peer.agentId, old.flower.waterRequestId).actor_generation,
      null,
    );
    assert.equal(runtime.home.garden.requireState().revision, revision);
    const harvest = await gardenAct(owner, "u7-legacy-harvest", "harvest", {
      plot,
      plantId,
    });
    assert.ok(harvest.harvestId);
    const pressed = await gardenAct(owner, "u7-legacy-craft", "craft_gift", {
      recipeId: "craft-pressed-flower",
      harvestIds: [harvest.harvestId],
      price: 10,
    });
    assert.ok(pressed.itemId);
    const passed = await gardenAct(owner, "u7-legacy-send", "send_gift", {
      itemId: pressed.itemId,
      recipient: { kind: "agent", id: peer.agentId },
    });
    assert.ok(passed.transferId);
    const evidenceSql = memory.db.prepare(
      "SELECT id FROM events WHERE agent_id=? AND json_extract(payload,'$.propertyGift.id')=?",
    );
    assert.deepEqual(evidenceSql.all(peer.agentId, passed.transferId), []);
    const giftShelf = await gardenTool(peer, "garden_read", { view: "gifts" });
    const received = giftShelf.personalGifts.received.find(
      ({ id }) => id === passed.transferId,
    );
    assert.ok(received);
    const [giftEvidence] = evidenceSql.all(peer.agentId, passed.transferId);
    assert.ok(giftEvidence);
    const legacyDream = dreamSources(
      runtime,
      { agentId: peer.agentId, conversation: "@dream" },
      allDreamSources,
    );
    assert.ok(legacyDream.readLineage(giftEvidence.id));
    const oldGiftMemory = await runtime.callTool(peer, "memory_search", {
      conversation: "@gaia",
      query: received.name,
      kind: "gaia.experience",
    });
    assert.ok(oldGiftMemory.items.some(({ id }) => id === giftEvidence.id));
    const display = await gardenAct(peer, "u7-legacy-display", "display_gift", {
      itemId: pressed.itemId,
      slot: 1,
    });
    assert.equal(display.itemId, pressed.itemId);
    const shelf = runtime.home.rooms.display(peer.agentId).giftShelf;
    assert.equal(shelf[0].giftId, "craft-pressed-flower");
    assert.equal(shelf[0].craftMeta.ingredients[0].plantId, plantId);

    installWorldPack(
      world,
      JSON.parse(
        fs.readFileSync(
          new URL("../../src/gaia/packs/rose.json", import.meta.url),
        ),
      ),
    );
    await perform(owner, "u7-materials", offer(owner, "materials.claim"));
    const name = "封存后养成的合成花";
    const craft = await perform(owner, "u7-craft", {
      ...offer(owner, "item.craft"),
      name,
      description: "切换验收用花。",
    });
    const flower = ({ target }) => target === craft.target;
    await perform(owner, "u7-plant", offer(owner, "item.plant", flower));
    const staged = await runtime.callModelTool(
      peer,
      "gaia_observe",
      {},
      { deferInput: true },
    );
    const presented = await runtime.finalizeToolOutput(peer, staged, {
      encode(value) {
        const text = JSON.stringify(value);
        return { text, wire: text };
      },
    });
    assert.ok(presented.receipt);
    assert.equal(
      runtime.commitToolOutput(peer, presented.receipt, presented.wire),
      true,
    );
    assert.equal(
      runtime.commitToolOutput(peer, presented.receipt, presented.wire),
      false,
    );
    await perform(peer, "u7-water", offer(peer, "item.water", flower));
    wall += 60000;
    runtime.syncGaia();
    await perform(owner, "u7-harvest", offer(owner, "item.harvest", flower));
    const gift = await perform(
      owner,
      "u7-gift",
      offer(
        owner,
        "item.offer",
        (item) => flower(item) && item.recipient === peer.agentId,
      ),
    );
    assert.equal(
      view(peer).society.gifts.find(({ id }) => id === gift.target).status,
      "delivered",
    );
    assert.ok(
      view(peer).creation.items.some(
        ({ id, owned }) => id === craft.target && owned,
      ),
    );
    assert.ok(
      !view(owner).creation.items.some(({ id }) => id === craft.target),
    );
    const recalled = await runtime.callTool(peer, "memory_search", {
      conversation: "@gaia",
      query: name,
      kind: "gaia.experience",
    });
    const sources = dreamSources(
      runtime,
      { agentId: peer.agentId, conversation: "@dream" },
      allDreamSources,
    );
    assert.ok(recalled.items.some(({ id }) => sources.readLineage(id)));
    assert.equal(runtime.transports.size, 0);
    return {
      giftId: gift.target,
      activityId: created.target,
      legacyGift: passed.transferId,
    };
  } finally {
    await runtime?.close();
    memory.close();
  }
}
