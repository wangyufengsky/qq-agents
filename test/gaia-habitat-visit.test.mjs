import {
  importWorldSocial,
  reconcileWorldSocial,
} from "../src/gaia/habitat-social-import.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { updateWorldMembership } from "../src/gaia/membership.mjs";
import { savePrivateRoomDoor } from "../src/gaia/astral-world.mjs";
import { SocialStore } from "../src/home/social-store.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { SOCIAL_ADMIN_PRINCIPAL } from "../src/home/social-policy.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture, settle } from "./helpers.mjs";

function setup(t, { desktop = false, ...options } = {}) {
  const cfg = config();
  cfg.homeSocial.enabled = true;
  cfg.gaia.avatarRoles = cfg.agents.map(({ id }) => id);
  cfg.gaia.lifeEnabled = true;
  cfg.gaia.lifeRoles = { "agent-0": "subject" };
  if (desktop) {
    cfg.desktopHome.enabled = true;
    cfg.desktopHome.toolRoles = ["agent-1"];
    cfg.agents[1].tools.push("desktop_screen_view");
  }
  for (const agent of cfg.agents) {
    agent.home.enabled = true;
    agent.home.social.enabled = true;
    agent.subject.enabled = true;
    agent.tools.push(...GAIA_TOOLS);
  }
  const f = fixture(t, { cfg, ...options });
  const home = f.runtime.home,
    social = home.social,
    db = f.runtime.homeSocial.db;
  const guestId = "agent-1",
    ownerId = "agent-0";
  const guest = social.identity(guestId).generation,
    owner = social.identity(ownerId).generation;
  const visitId = randomUUID(),
    invitationId = randomUUID();
  const now = f.runtime.now(),
    expires = now + 86400000;
  db.prepare(
    `INSERT INTO habitat_social_invitations(id,host_agent_id,host_generation,guest_agent_id,guest_generation,initiator_generation,recipient_generation,room_id,audience,requested_scope,status,policy_revision,created_at,expires_at)
    VALUES(?,?,?,?,?,?,?,?, '[]','{}','accepted',1,?,?)`,
  ).run(
    invitationId,
    ownerId,
    owner,
    guestId,
    guest,
    owner,
    guest,
    "room:" + owner,
    now,
    expires,
  );
  db.prepare(
    `INSERT INTO habitat_social_visits(id,invitation_id,host_agent_id,host_generation,guest_agent_id,guest_generation,room_id,pair_key,status,policy_revision,started_at,expires_at)
    VALUES(?,?,?,?,?,?,?,?,'active',1,?,?)`,
  ).run(
    visitId,
    invitationId,
    ownerId,
    owner,
    guestId,
    guest,
    "room:" + owner,
    "synthetic-pair",
    now,
    expires,
  );
  db.prepare(
    `INSERT INTO habitat_social_grants(visit_id,invitation_id,room_id,host_generation,guest_generation,scope,policy_revision,expires_at)
    VALUES(?,?,?,?,?,'["layout"]',1,?)`,
  ).run(visitId, invitationId, "room:" + owner, owner, guest, expires);
  function terminate() {
    return social.moderate(SOCIAL_ADMIN_PRINCIPAL, {
      requestId: randomUUID(),
      policyRevision: social.policy().revision,
      action: "terminate-visit",
      targetId: visitId,
      expectedRevision: 1,
    });
  }
  return {
    ...f,
    home,
    social,
    guestId,
    ownerId,
    guest,
    owner,
    visitId,
    terminate,
  };
}

function roomFixture(f) {
  const { runtime, ownerId, guestId } = f;
  const third = "agent-2";
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(ownerId);
  const view = (id) => runtime.gaia.observeFor(id);
  const run = (id, cmd) => runtime.gaia.actFor(id, cmd);
  const askMove = (id, target, requestId) => {
    const action = view(id).availableActions.find(
      (a) => a.action === "move" && a.target === target,
    );
    assert.ok(action, target);
    return { ...action, requestId };
  };
  const move = (id, target, requestId) => {
    const result = run(id, askMove(id, target, requestId));
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    return result;
  };
  const room = world.db
    .prepare("SELECT room_id FROM avatars WHERE agent_id=?")
    .get(ownerId).room_id;
  for (const id of [ownerId, guestId, third]) move(id, "hall", "hall-" + id);
  const mode = (mode, requestId = mode) =>
    run(ownerId, { action: "room.door", requestId, mode });
  const knocks = () => world.roomKnocks(ownerId);
  const answer = (
    accept,
    requestId,
    knockId = knocks().find(({ guestAgentId }) => guestAgentId === guestId)
      ?.knockId,
  ) =>
    run(ownerId, {
      action: "room.answer",
      requestId,
      target: guestId,
      accept,
      knockId,
    });
  const dismiss = (target, requestId) =>
    run(ownerId, { action: "room.dismiss", target, requestId });
  return {
    ...f,
    third,
    world,
    view,
    run,
    move,
    askMove,
    room,
    mode,
    knocks,
    answer,
    dismiss,
  };
}

test("private-room knocks wake the host, and world speech follows actual occupants", async (t) => {
  let f;
  let now = Date.UTC(2026, 7, 5, 10);
  let turn = "knock";
  const prompts = [];
  const effects = [];
  f = roomFixture(
    setup(t, {
      desktop: true,
      clock: () => new Date(now),
      run: async ({ agent, conversation, prompt, callTool }) => {
        assert.equal(conversation, WORLD);
        prompts.push([agent.id, prompt]);
        if (agent.id === f.ownerId && turn === "knock") {
          const obs = await callTool("gaia_observe", {});
          assert.deepEqual(
            obs.roomKnocks.map(({ guestAgentId }) => guestAgentId),
            [f.guestId],
          );
          effects.push(
            await callTool("gaia_act", {
              action: "room.answer",
              requestId: "actual-answer",
              target: f.guestId,
              knockId: obs.roomKnocks[0].knockId,
              accept: true,
            }),
          );
          effects.push(
            await callTool("gaia_say", {
              requestId: "before-third",
              text: "A greeting heard through actual presence",
            }),
          );
        }
        if (agent.id === f.guestId && turn === "guest-reply") {
          await assert.rejects(
            callTool("desktop_screen_view", {}),
            /TOOL_DISABLED|DESKTOP_VISIT_UNAVAILABLE/,
          );
          effects.push(
            await callTool("gaia_say", {
              requestId: "guest-reply",
              text: "A reply from the guest",
            }),
          );
        }
        if (agent.id === f.guestId && turn === "dismiss") {
          assert.equal(
            f.dismiss(f.guestId, "dismiss-during-turn").status,
            "succeeded",
          );
          await assert.rejects(
            callTool("gaia_say", {
              requestId: "guest-stale",
              text: "A stale reply",
            }),
            /GAIA_VERSION_CONFLICT/,
          );
          effects.push("stale-rejected");
        }
        return { text: "Unpublished draft" };
      },
    }),
  );
  f.move(f.ownerId, f.room, "owner-home");
  assert.equal(f.mode("knock").status, "succeeded");
  const request = f.askMove(f.guestId, f.room, "knock-once");
  const wakes = t.mock.method(f.runtime.worldResidents, "wake");
  const receipt = await f.runtime.callTool(
    context(f.runtime, f.guestId, "@subject"),
    "gaia_act",
    request,
  );
  assert.equal(receipt.status, "pending");
  assert.deepEqual(f.run(f.guestId, request), receipt);
  assert.equal(wakes.mock.callCount(), 0);
  assert.equal(f.view(f.guestId).place.id, "hall");
  f.runtime.worldResidents.tick();
  await settle(f.runtime);
  assert.match(
    prompts.find(([id]) => id === f.ownerId)[1],
    /"kind":"room-knock","guests":\[\{"guestAgentId":"agent-1","knockId":"[0-9a-f]{64}"\}\]/,
  );
  assert.deepEqual(
    effects.map(({ status }) => status),
    ["succeeded", "succeeded"],
  );
  assert.equal(f.view(f.guestId).place.id, f.room);
  assert.deepEqual(f.knocks(), []);
  assert.equal(f.mode("open").status, "succeeded");
  f.move(f.third, f.room, "late-third");
  assert.deepEqual(
    f.view(f.guestId).residents.map(({ agentId }) => agentId),
    [f.ownerId, f.third],
  );
  const heard = (id) =>
    f.world
      .pendingResidentSignals(id, f.runtime.home.generation(id))
      .heard.map(({ text }) => text);
  assert.deepEqual(heard(f.third), []);
  assert.deepEqual(heard(f.guestId), [
    "A greeting heard through actual presence",
  ]);
  const admin = f.runtime.desktopVisits.publishAstralMessage({
    placeId: f.room,
    requestId: "admin-private-room",
    text: "An administrator joins the same place",
    mentions: [],
  });
  assert.equal(admin.delivery.deliveredCount, 3);
  assert.equal(heard(f.third).at(-1), "An administrator joins the same place");
  turn = "guest-reply";
  const before = f.world.residentPresence(f.guestId).visitEpoch;
  now += 7000;
  f.runtime.worldResidents.wake(f.guestId, { kind: "fixture" });
  f.runtime.worldResidents.tick();
  await settle(f.runtime);
  turn = "dismiss";
  now += 7000;
  f.runtime.worldResidents.wake(f.guestId, { kind: "fixture-dismiss" });
  f.runtime.worldResidents.tick();
  await settle(f.runtime);
  assert.deepEqual(
    effects.slice(2).map((x) => x.status ?? x),
    ["succeeded", "stale-rejected"],
  );
  assert.equal(f.world.residentPresence(f.guestId).visitEpoch, before + 1);
  assert.equal(f.view(f.guestId).place.id, "hall");
  assert.deepEqual(
    f.world.placeChat(f.room, { limit: 20 }).messages.map(({ text }) => text),
    [
      "A greeting heard through actual presence",
      "An administrator joins the same place",
      "A reply from the guest",
    ],
  );
  assert(
    !prompts
      .filter(([id]) => id === f.third)
      .some(([, prompt]) => prompt.includes("A greeting heard")),
  );
});

test("private-room seating is independent of legacy grants and hides sources, memory, desktop and edits", async (t) => {
  const f = roomFixture(setup(t));
  const { runtime, world, ownerId, guestId, room } = f;
  installWorldPack(
    world,
    JSON.parse(
      readFileSync(
        new URL("../src/gaia/packs/rose.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const layout = () =>
    runtime.home.habitatScene("room", {
      ownerAgentId: ownerId,
      viewerAgentId: guestId,
    });
  assert.throws(layout, /AUDIENCE_DENIED/);
  assert.equal(f.mode("dnd").status, "succeeded");
  assert.equal(
    f.run(guestId, f.askMove(guestId, room, "old-grant-cannot-enter")).reason,
    "GAIA_ROOM_DND",
  );
  f.move(ownerId, "garden", "owner-collect");
  function create(action, extra = {}) {
    const input = f
      .view(ownerId)
      .availableActions.find((a) => a.action === action);
    assert.ok(input, action);
    const receipt = runtime.gaia.creationActFor(ownerId, {
      ...input,
      requestId: action,
      ...extra,
    });
    assert.equal(receipt.status, "succeeded");
    return receipt;
  }
  create("materials.claim");
  const name = "Fixture rose on display",
    secret = "Private display provenance";
  const work = create("item.craft", { name, description: secret });
  f.move(ownerId, "hall", "owner-returns");
  f.move(ownerId, room, "owner-ignores-own-dnd");
  create("item.display");
  const ownCtx = context(runtime, ownerId, "@subject");
  const guestCtx = context(runtime, guestId, "@subject");
  await runtime.callTool(ownCtx, "gaia_observe", {});
  const query = { conversation: "@gaia", query: name, kind: "gaia.experience" };
  const found = await runtime.callTool(ownCtx, "memory_search", query);
  assert.equal(found.items.length, 1);
  assert.equal(f.mode("open").status, "succeeded");
  f.move(ownerId, "hall", "owner-out");
  const original = f.askMove(guestId, room, "independent-guest");
  assert.equal(f.run(guestId, original).status, "succeeded");
  f.terminate();
  const observed = await runtime.callTool(guestCtx, "gaia_observe", {});
  assert.equal(observed.place.ownerAgentId, ownerId);
  assert.equal(observed.place.isOwner, false);
  assert.equal(layout().capabilities.write, false);
  assert.ok(observed.entities.some(({ kind }) => kind === "furniture"));
  const display = observed.entities.find(({ id }) => id === work.target);
  assert.equal(display.label, name);
  assert.equal(display.source, undefined);
  assert.equal(display.creatorAvatarId, undefined);
  assert.ok(!JSON.stringify(observed).includes(secret));
  assert.deepEqual(observed.services, []);
  assert.deepEqual(
    (await runtime.callTool(guestCtx, "memory_search", query)).items,
    [],
  );
  assert.equal(
    dreamSources(
      runtime,
      { agentId: guestId, conversation: "@dream" },
      allDreamSources,
    ).readLineage(found.items[0].id),
    null,
  );
  await assert.rejects(
    runtime.callTool(guestCtx, "gaia_act", {
      action: "use-service",
      requestId: "foreign-edit",
      target: "service:layout",
      expectedVersion: 1,
      operation: "room_scene_patch",
      parameters: {},
    }),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  await assert.rejects(
    runtime.callTool(guestCtx, "desktop_screen_view", {}),
    /TOOL_DISABLED|NOT_ALLOWED/,
  );
  f.move(guestId, "hall", "unrestricted-departure");
  assert.throws(layout, /AUDIENCE_DENIED/);
  assert.equal(f.run(guestId, original).status, "succeeded");
  assert.equal(f.view(guestId).place.id, "hall");
});

test("the original guest move reports the outcome of accepting or declining a knock", async (t) => {
  const f = roomFixture(setup(t));
  const { runtime, world, ownerId, guestId, room } = f;
  const ownerCtx = context(runtime, ownerId, "@subject");
  const guestCtx = context(runtime, guestId, "@subject");
  f.move(ownerId, room, "owner-home");
  f.mode("knock");
  for (const accept of [false, true]) {
    const requestId = accept ? "knock-to-accept" : "knock-to-decline";
    const move = f.askMove(guestId, room, requestId);
    assert.equal(
      (await runtime.callTool(guestCtx, "gaia_act", move)).status,
      "pending",
    );
    const state = () =>
      runtime.callTool(guestCtx, "gaia_action_status", { requestId });
    assert.equal((await state()).status, "pending");
    const [{ knockId }] = f.view(ownerId).roomKnocks;
    const answer = await runtime.callTool(ownerCtx, "gaia_act", {
      action: "room.answer",
      requestId: "answer-" + requestId,
      target: guestId,
      accept,
      knockId,
    });
    assert.equal(answer.status, "succeeded");
    const result = await state();
    assert.equal(result.action, "move");
    assert.equal(result.requestId, requestId);
    assert.equal(f.view(guestId).place.id, accept ? room : "hall");
    if (accept) {
      assert.equal(result.status, "succeeded");
      assert.equal(result.eventSeq, answer.eventSeq);
      const [event] = world.events(result.eventSeq - 1, 1);
      assert.equal(event.type, "avatar.moved");
      assert.equal(event.entityId, f.view(guestId).avatar.id);
      assert.equal(event.placeId, room);
    } else {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason, "GAIA_ROOM_DECLINED");
      assert.equal(result.eventSeq, undefined);
    }
    assert.deepEqual(
      await runtime.callTool(guestCtx, "gaia_act", move),
      result,
    );
  }
});

test("knocks expire with presence, and departure or replacement clears guests", async (t) => {
  const f = roomFixture(setup(t));
  const { runtime, world, ownerId, guestId, room } = f;
  f.mode("knock");
  const knock = (id) => f.run(guestId, f.askMove(guestId, room, id));
  const status = (id, requestId) =>
    runtime.callTool(context(runtime, id, "@subject"), "gaia_action_status", {
      requestId,
    });
  assert.equal(knock("no-host").reason, "GAIA_ROOM_NO_ANSWER");
  assert.deepEqual(f.knocks(), []);
  f.move(ownerId, room, "owner-home");
  await runtime.pause(ownerId, true);
  assert.equal(knock("paused-host").reason, "GAIA_ROOM_NO_ANSWER");
  assert.deepEqual(f.knocks(), []);
  await runtime.pause(ownerId, false);
  const original = f.askMove(guestId, room, "first");
  assert.equal(f.run(guestId, original).status, "pending");
  assert.equal(knock("latest").status, "pending");
  assert.deepEqual(
    f.knocks().map(({ requestId }) => requestId),
    ["latest"],
  );
  const replaced = await status(guestId, "first");
  assert.equal(replaced.status, "rejected");
  assert.deepEqual(f.run(guestId, original), replaced);
  assert.deepEqual(
    f.knocks().map(({ requestId }) => requestId),
    ["latest"],
  );
  assert.equal(f.answer(false, "decline").status, "succeeded");
  assert.deepEqual(f.knocks(), []);
  assert.equal(f.view(guestId).place.id, "hall");
  knock("guest-walks");
  const firstKnock = f.view(ownerId).roomKnocks[0].knockId;
  f.move(guestId, "garden", "guest-back");
  assert.equal((await status(guestId, "guest-walks")).status, "rejected");
  f.move(guestId, "hall", "guest-hall-again");
  assert.equal(knock("after-return").status, "pending");
  for (const accept of [true, false]) {
    assert.equal(
      f.answer(accept, "past-visit-" + accept, firstKnock).status,
      "rejected",
    );
    assert.equal(f.view(guestId).place.id, "hall");
    assert.deepEqual(
      f.knocks().map(({ requestId }) => requestId),
      ["after-return"],
    );
  }
  assert.equal((await status(guestId, "after-return")).status, "pending");
  assert.equal(f.answer(true, "current-visit").status, "succeeded");
  f.move(guestId, "hall", "leave-after-current");

  knock("host-walks");
  const staleKnock = f.view(ownerId).roomKnocks[0].knockId;
  f.move(ownerId, "hall", "host-out");
  assert.equal((await status(guestId, "host-walks")).status, "rejected");
  f.move(ownerId, room, "host-back");
  assert.equal(f.answer(true, "host-stale", staleKnock).status, "rejected");
  knock("accepted");
  const acceptedKnock = f.view(ownerId).roomKnocks[0].knockId;
  const accepted = f.answer(true, "accept");
  assert.equal(accepted.status, "succeeded");
  assert.deepEqual(f.answer(true, "accept", acceptedKnock), accepted);
  const other = f.run(f.third, f.askMove(f.third, room, "pending-third"));
  assert.equal(other.status, "pending");
  assert.equal(f.mode("knock", "keep-same-mode").status, "succeeded");
  assert.equal(
    savePrivateRoomDoor(runtime, {
      placeId: room,
      requestId: "admin-keep-mode",
      mode: "knock",
    }).status,
    "succeeded",
  );
  assert.deepEqual(
    f.knocks().map(({ requestId }) => requestId),
    ["pending-third"],
  );
  assert.equal((await status(f.third, "pending-third")).status, "pending");
  assert.equal(f.mode("dnd").status, "succeeded");
  assert.equal((await status(f.third, "pending-third")).status, "rejected");
  assert.equal((await status(guestId, "accepted")).eventSeq, accepted.eventSeq);
  assert.deepEqual(f.knocks(), []);
  assert.equal(f.view(guestId).place.id, room);
  assert.equal(knockRequestCount(world), 0);
  await runtime.changeConfig(
    {
      ...structuredClone(runtime.config),
      gaia: { avatarRoles: [guestId, f.third] },
    },
    runtime.configStore.revision,
  );
  assert.equal(f.view(guestId).place.id, "hall");
  await runtime.changeConfig(
    {
      ...structuredClone(runtime.config),
      gaia: { avatarRoles: [ownerId, guestId, f.third] },
    },
    runtime.configStore.revision,
  );
  f.mode("open");
  f.move(guestId, room, "guest-before-owner-replacement");
  world.bindAvatar(ownerId, randomUUID());
  assert.equal(f.view(guestId).place.id, "hall");
});

test("reusing the guest request ID after identity replacement requires the new knock ID", async (t) => {
  const f = roomFixture(setup(t));
  const { runtime, ownerId, guestId, room } = f;
  f.move(ownerId, room, "owner-home");
  f.mode("knock");
  const knock = () =>
    f.run(guestId, f.askMove(guestId, room, "guest-local-request"));
  assert.equal(knock().status, "pending");
  const oldId = f.view(ownerId).roomKnocks[0].knockId;
  const oldAvatar = f.view(guestId).avatar.id;
  const oldGeneration = runtime.home.generation(guestId);
  const full = structuredClone(runtime.config);
  const fewer = structuredClone(full);
  fewer.agents = fewer.agents.filter(({ id }) => id !== guestId);
  fewer.gaia.avatarRoles = fewer.gaia.avatarRoles.filter(
    (id) => id !== guestId,
  );
  await runtime.changeConfig(fewer, runtime.configStore.revision);
  assert.equal(
    f.world.db
      .prepare(
        `
      SELECT json_extract(result,'$.status') AS status FROM avatar_receipts
      WHERE avatar_id=? AND request_id='guest-local-request'
    `,
      )
      .get(oldAvatar).status,
    "rejected",
  );
  await runtime.changeConfig(full, runtime.configStore.revision);
  assert.notEqual(runtime.home.generation(guestId), oldGeneration);
  f.move(guestId, "hall", "replacement-hall");
  assert.equal(knock().status, "pending");
  const newId = f.view(ownerId).roomKnocks[0].knockId;
  assert.notEqual(newId, oldId);
  assert.equal(f.answer(true, "reject-old-knock", oldId).status, "rejected");
  assert.equal(f.view(guestId).place.id, "hall");
  assert.equal(f.view(ownerId).roomKnocks[0].knockId, newId);
  assert.equal(f.answer(true, "admit-new-knock", newId).status, "succeeded");
});

test("a private-room owner with observe-only world tools cannot receive a knock", async (t) => {
  const f = roomFixture(setup(t));
  const { runtime, ownerId, guestId, room, world } = f;
  f.move(ownerId, room, "host-is-home");
  f.mode("knock");
  await updateWorldMembership(runtime, {
    revision: runtime.configStore.revision,
    residents: [{ id: ownerId, access: "observe" }],
  });
  const tools = runtime.toolsFor(runtime.agent(ownerId), WORLD);
  assert.ok(tools.includes("gaia_observe"));
  assert.ok(!tools.includes("gaia_act"));
  const wake = t.mock.method(runtime.worldResidents, "wake");
  const result = await runtime.callTool(
    context(runtime, guestId, "@subject"),
    "gaia_act",
    f.askMove(guestId, room, "knock-for-observer"),
  );
  assert.equal(result.reason, "GAIA_ROOM_NO_ANSWER");
  assert.equal(knockRequestCount(world), 0);
  assert.equal(wake.mock.callCount(), 0);
});

function knockRequestCount(world) {
  return world.db
    .prepare("SELECT COUNT(*) AS count FROM private_room_knocks")
    .get().count;
}

test("a valid old invitation, visit and grant keep their authority at the world cut", (t) => {
  const f = setup(t);
  const old = new DatabaseSync(":memory:");
  const candidate = new WorldKernel(":memory:", {
    create: true,
    clock: () => f.runtime.now(),
  });
  t.after(() => {
    old.close();
    candidate.close();
  });
  candidate.initialize();
  const running = f.runtime.homeSocial.db;
  for (const [native, legacy] of [
    ["habitat_residents", "home_identities"],
    ["habitat_social_policy", "home_social_policy"],
    ["habitat_social_invitations", "home_social_invitations"],
    ["habitat_social_visits", "home_social_visits"],
    ["habitat_social_grants", "home_social_grants"],
    ["habitat_social_recovery_state", "home_social_recovery_state"],
  ]) {
    const fields = running
      .prepare(`PRAGMA table_info(${native})`)
      .all()
      .map(({ name }) => name);
    const rows = running.prepare(`SELECT * FROM ${native}`).all();
    old.exec(`CREATE TABLE ${legacy}(${fields.join(",")})`);
    for (const row of rows)
      old
        .prepare(
          `INSERT INTO ${legacy} VALUES(${fields.map(() => "?").join(",")})`,
        )
        .run(...fields.map((field) => row[field]));
  }
  const before = candidate.events();
  const counts = importWorldSocial(old, candidate.db);
  assert.deepEqual(importWorldSocial(old, candidate.db), counts);
  candidate.db.exec("PRAGMA query_only=ON");
  assert.deepEqual(reconcileWorldSocial(old, candidate.db), counts);
  candidate.db.exec("PRAGMA query_only=OFF");
  assert.equal(counts.habitat_residents, f.runtime.config.agents.length);
  assert.equal(counts.habitat_social_grants, 1);
  assert.deepEqual(candidate.events(), before);
  const changed = new SocialStore(candidate.db, {
    clock: () => f.runtime.now(),
  });
  changed.interruptRuntime("fixture-restart");
  const visit = candidate.db
    .prepare("SELECT id,status FROM habitat_social_visits")
    .get();
  assert.equal(visit.id, f.visitId);
  assert.equal(visit.status, "active");
  assert.equal(
    candidate.db.prepare("SELECT revoked_at FROM habitat_social_grants").get()
      .revoked_at,
    null,
  );
  assert.equal(
    f.store.db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name IN ('home_identities','home_social_grants','home_social_visits')",
      )
      .all().length,
    0,
  );
});
