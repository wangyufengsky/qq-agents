import { join } from "node:path";
import {
  importWorldSocial,
  reconcileWorldSocial,
} from "../src/gaia/habitat-social-import.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { SocialStore } from "../src/home/social-store.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { allDreamSources, dreamSources } from "../src/dream/source-filter.mjs";
import {
  habitatVisitGrants,
  withHabitatVisitGrant,
} from "../src/gaia/habitat-visit.mjs";
import { installWorldPack } from "../src/gaia/world-packs.mjs";
import { SOCIAL_ADMIN_PRINCIPAL } from "../src/home/social-policy.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { config, context, fixture } from "./helpers.mjs";

function setup(t) {
  const cfg = config();
  cfg.homeSocial.enabled = true;
  for (const agent of cfg.agents) {
    agent.home.enabled = true;
    agent.home.social.enabled = true;
    agent.subject.enabled = true;
  }
  const f = fixture(t, { cfg });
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

const enter = (f, call, requestId = "synthetic-admission") =>
  withHabitatVisitGrant(
    f.runtime,
    f.guestId,
    f.visitId,
    f.ownerId,
    call,
    requestId,
  );

test("Habitat admits the current visit and serializes it before a later revocation", (t) => {
  const f = setup(t);
  const [grant] = habitatVisitGrants(f.runtime, f.guestId);
  assert.equal(grant.ownerGeneration, f.owner);
  assert.equal(grant.guestGeneration, f.guest);
  assert.deepEqual(habitatVisitGrants(f.runtime, f.ownerId), []);
  const contender = new DatabaseSync(join(f.root, "gaia", "gaia.sqlite"));
  try {
    assert.deepEqual(
      enter(f, (current) => {
        assert.equal(f.runtime.homeSocial.db.isTransaction, true);
        assert.throws(() => contender.exec("BEGIN IMMEDIATE"), /locked/);
        return current;
      }),
      grant,
    );
  } finally {
    contender.close();
  }
  assert.equal(
    enter(f, ({ visitId }) => visitId),
    f.visitId,
  );
  assert.equal(
    f.runtime.homeSocial.db
      .prepare("SELECT count(*) n FROM habitat_visit_grant_receipts")
      .get().n,
    1,
  );
  assert.equal(
    f.home.habitatScene("room", {
      ownerAgentId: f.ownerId,
      viewerAgentId: f.guestId,
      visitId: f.visitId,
    }).identityGeneration,
    f.owner,
  );
  f.terminate();
  assert.deepEqual(habitatVisitGrants(f.runtime, f.guestId), []);
  assert.throws(
    () =>
      f.home.habitatScene("room", {
        ownerAgentId: f.ownerId,
        viewerAgentId: f.guestId,
        visitId: f.visitId,
      }),
    /GAIA_TARGET_UNAVAILABLE/,
  );
});

test("Habitat does not call Gaia when revocation wins the gate lock", (t) => {
  const f = setup(t);
  f.terminate();
  assert.throws(
    () => enter(f, () => assert.fail("revoked visit reached Gaia")),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  assert.equal(
    f.store.db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name='habitat_visit_grant_receipts'",
      )
      .get(),
    undefined,
  );
});

test("Habitat rejects a layout visit after the guest identity is recreated", async (t) => {
  const f = setup(t);
  const before = structuredClone(f.runtime.config);
  const smaller = structuredClone(before);
  smaller.agents = smaller.agents.filter(({ id }) => id !== f.guestId);
  await f.runtime.changeConfig(smaller, f.configStore.revision);
  await f.runtime.changeConfig(before, f.configStore.revision);
  assert.notEqual(f.social.identity(f.guestId).generation, f.guest);
  assert.deepEqual(habitatVisitGrants(f.runtime, f.guestId), []);
  assert.throws(
    () => enter(f, () => assert.fail("obsolete visit reached Gaia")),
    /GAIA_TARGET_UNAVAILABLE/,
  );
});

test("a real visit preserves its grant across Gaia departure while old moves stay historical", async (t) => {
  const f = setup(t);
  for (const role of f.runtime.config.agents) role.tools.push(...GAIA_TOOLS);
  const updateResidents = (avatarRoles) =>
    f.runtime.changeConfig(
      {
        ...structuredClone(f.runtime.config),
        gaia: { avatarRoles },
      },
      f.configStore.revision,
    );
  await updateResidents([f.ownerId, f.guestId]);
  installWorldPack(
    f.runtime.gaia.boundWorld(f.ownerId),
    JSON.parse(
      readFileSync(
        new URL("../src/gaia/packs/rose.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  function create(name, target, fields = {}) {
    const action = f.runtime.gaia
      .observeFor(f.ownerId)
      .availableActions.find(
        ({ action, target: selected }) =>
          action === name && (target === undefined || selected === target),
      );
    assert.ok(action, name);
    const result = f.runtime.gaia.creationActFor(f.ownerId, {
      ...action,
      requestId: name,
      ...fields,
    });
    assert.equal(result.status, "succeeded");
    return result;
  }
  const privateName = "珍藏花园摆件";
  create("materials.claim");
  const work = create("item.craft", undefined, { name: privateName });
  const owner = f.runtime.gaia.observeFor(f.ownerId);
  const guest = f.runtime.gaia.observeFor(f.guestId);
  assert.ok(owner.avatar.id !== guest.avatar.id);
  const move = (agentId, target, requestId) => {
    const view = f.runtime.gaia.observeFor(agentId);
    const affordance = view.availableActions.find(
      ({ action, target: q }) => action === "move" && target === q,
    );
    assert.ok(affordance, target);
    const request = { ...affordance, requestId };
    const receipt = f.runtime.gaia.actFor(agentId, request);
    assert.equal(receipt.status, "succeeded");
    return { request, receipt };
  };
  move(f.ownerId, "hall", "owner-hall");
  const hall = f.runtime.gaia.observeFor(f.ownerId);
  const room = hall.exits.find(({ id }) => id.startsWith("room:")).id;
  move(f.ownerId, room, "owner-room");
  create("item.display", work.target);
  const ownerCtx = context(f.runtime, f.ownerId, "@subject");
  const guestCtx = context(f.runtime, f.guestId, "@subject");
  await f.runtime.callTool(ownerCtx, "gaia_observe", {});
  const query = {
    conversation: "@gaia",
    query: privateName,
    kind: "gaia.experience",
  };
  const found = await f.runtime.callTool(ownerCtx, "memory_search", query);
  assert.equal(found.items.length, 1);
  move(f.guestId, "hall", "guest-hall");
  const door = f.runtime.gaia
    .observeFor(f.guestId)
    .availableActions.find(
      ({ action, target }) => action === "move" && target === room,
    );
  assert.ok(door);
  const stale = f.runtime.gaia.actFor(f.guestId, {
    ...door,
    expectedVersion: door.expectedVersion + 1,
    requestId: "stale-door",
  });
  assert.equal(stale.reason, "GAIA_VERSION_CONFLICT");
  const receipt = (requestId) =>
    f.runtime.homeSocial.db
      .prepare(
        "SELECT visit_id FROM habitat_visit_grant_receipts WHERE request_id=?",
      )
      .get(requestId);
  assert.equal(receipt("stale-door"), undefined);
  const original = move(f.guestId, room, "guest-visit");
  const world = f.runtime.gaia.worldFor(f.guestId);
  assert.equal(world.currentVisit(f.guestId), f.visitId);
  assert.equal(receipt("guest-visit").visit_id, f.visitId);
  const shown = await f.runtime.callTool(guestCtx, "gaia_observe", {});
  assert.equal(shown.place.id, room);
  assert.equal(shown.place.ownerAgentId, f.ownerId);
  assert.equal(shown.place.visited, true);
  assert(shown.entities.some(({ kind }) => kind === "furniture"));
  assert.deepEqual(shown.services, []);
  assert.ok(!JSON.stringify(shown).includes(privateName));
  assert.deepEqual(
    (await f.runtime.callTool(guestCtx, "memory_search", query)).items,
    [],
  );
  const guestDream = dreamSources(
    f.runtime,
    { agentId: f.guestId, conversation: "@dream" },
    allDreamSources,
  );
  assert.equal(guestDream.readLineage(found.items[0].id), null);

  const legacyGrant = habitatVisitGrants(f.runtime, f.guestId);
  assert.equal(legacyGrant.length, 1);
  await updateResidents([f.ownerId]);
  assert.equal(world.currentVisit(f.guestId), null);
  assert.throws(() => f.runtime.gaia.worldFor(f.guestId), /TOOL_DISABLED/);
  assert.deepEqual(habitatVisitGrants(f.runtime, f.guestId), legacyGrant);

  await updateResidents([f.ownerId, f.guestId]);
  const rejoined = f.runtime.gaia.observeFor(f.guestId);
  assert.equal(rejoined.avatar.id, guest.avatar.id);
  assert.equal(rejoined.place.id, "hall");
  assert.deepEqual(
    f.runtime.gaia.actFor(f.guestId, original.request),
    original.receipt,
  );
  assert.equal(world.currentVisit(f.guestId), null);
  assert.equal(f.runtime.gaia.observeFor(f.guestId).place.id, "hall");
  move(f.guestId, room, "guest-visit-again");
  assert.equal(world.currentVisit(f.guestId), f.visitId);
  assert.equal(f.runtime.gaia.observeFor(f.guestId).place.id, room);

  f.terminate();
  assert.throws(
    () => f.runtime.gaia.observeFor(f.guestId),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  f.runtime.syncGaia();
  const denied = f.runtime.gaia.actFor(f.guestId, {
    ...door,
    requestId: "revoked-door",
  });
  assert.equal(denied.reason, "GAIA_TARGET_UNAVAILABLE");
  assert.equal(receipt("revoked-door"), undefined);
  assert.throws(
    () =>
      f.home.habitatScene("room", {
        ownerAgentId: f.ownerId,
        viewerAgentId: f.guestId,
        visitId: f.visitId,
      }),
    /GAIA_TARGET_UNAVAILABLE/,
  );
  const after = f.runtime.gaia.observeFor(f.guestId);
  assert.equal(after.place.id, "hall");
  assert(!after.exits.some(({ id }) => id === room));
});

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
