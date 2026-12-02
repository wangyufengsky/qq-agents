import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigStore } from "../../src/core/config.mjs";
import { Runtime } from "../../src/core/runtime.mjs";
import {
  allDreamSources,
  dreamSources,
} from "../../src/dream/source-filter.mjs";
import { installWorldPack } from "../../src/gaia/world-packs.mjs";
import { SOCIAL_ADMIN_PRINCIPAL } from "../../src/home/social-policy.mjs";
import { MemoryStore } from "../../src/memory/store.mjs";
import { readWorldIntention } from "../../src/memory/world-intentions.mjs";

/** Run real role protocols against the selected persistent generation without a model or QQ. */
export async function continueMigratedResidents(root, old, worldId) {
  const configStore = new ConfigStore(path.join(root, "config.json"));
  configStore.value.globalPaused = false;
  for (const role of configStore.value.agents) {
    role.paused = false;
    role.subject.offlineReview = true;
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
    const [owner, peer, other] = configStore.value.agents.map(({ id }) =>
      runtime.makeContext(id, "@subject"),
    );
    const world = runtime.gaia.boundWorld(owner.agentId);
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
    return { giftId: gift.target, activityId: created.target };
  } finally {
    await runtime?.close();
    memory.close();
  }
}
