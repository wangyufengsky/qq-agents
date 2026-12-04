import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { randomUUID } from "node:crypto";
import { astralDesignGuide } from "../public/home-space/astral-blueprint.mjs";
import { config, fixture, context } from "./helpers.mjs";
import { DesktopStatusCards } from "../src/home/desktop-status-card.mjs";
import { DesktopBrowser } from "../src/home/desktop-browser.mjs";
import { assertHomeSceneMedia } from "../src/home/scene-media.mjs";
import { HomeSourceDenied } from "../src/home/rooms.mjs";
import { safeToolFailure } from "../src/tools/errors.mjs";
import {
  assertRoomItemShareable,
  assertSocialSend,
  socialMarker,
} from "../src/core/social-protection.mjs";
import { restrictedSources } from "../src/core/protected-mind.mjs";
import { PEER_QZONE_NOTICE } from "../src/core/peer-qzone-protection.mjs";
import { DESKTOP_CONVERSATION } from "../src/home/desktop-decision.mjs";
import { participateInProject } from "../src/core/project-participation.mjs";
import { gaiaTool } from "../src/tools/gaia.mjs";

const SOCIAL_VISIT = "00000000-0000-4000-8000-000000000011";
const SOCIAL_OTHER = "00000000-0000-4000-8000-000000000022";
const SOCIAL_MSG = "00000000-0000-4000-8000-000000000033";

function setupFull(t) {
  const cfg = config(2);
  cfg.desktopHome.enabled = true;
  cfg.homeSocial.enabled = true;
  cfg.board.enabled = true;
  cfg.gaia = { ...cfg.gaia, avatarRoles: ["agent-0"] };
  for (const a of cfg.agents) {
    a.ownerIds = ["30000"];
    a.subject.enabled = true;
    a.subject.inboxEnabled = true;
    a.subject.maxToolCallsPerTurn = 30;
    a.subject.readTools = ["web_fetch"];
    a.network.autonomous = true;
    a.behavior.actions.profile = true;
    a.behavior.actions.qzone = true;
    a.home = {
      enabled: true,
      publishing: true,
      maxWritesPerDay: 50,
      social: { enabled: true },
      projectSnapshots: { enabled: true },
      sceneView: { enabled: true },
      intents: {
        enabled: true,
        hints: true,
        ttlDays: 7,
        maxPending: 20,
        maxSubmissionsPerDay: 20,
      },
    };
    a.tools.push(
      "web_fetch",
      "qq_profile_update",
      "qzone_post",
      "subject_mail",
      "desktop_role_mail_send",
      "project",
      "projects",
      "diary_write",
      "gaia_act",
    );
  }
  const f = fixture(t, { cfg });
  for (const conn of f.runtime.config.connections) {
    const transport = f.runtime.transports.get(conn.id);
    if (transport) {
      transport.updateProfile = async () => ({ confirmed: true });
      transport.qzonePost = async () => ({ confirmed: true });
    }
  }
  f.runtime.fetchPublicPage = async (url) => ({ url, body: "public-page" });
  return f;
}

function seedRealisticHistory(f, agentId = "agent-0") {
  const mem = f.store.bind(agentId);
  const groupEvent = mem.append({
    dedupe: "real-group-msg",
    conversation: "group:20000",
    connectionId: "qq-0",
    senderId: "30000",
    kind: "message.received",
    direction: "in",
    status: "observed",
    body: "今天在群里聊了海边画画。",
    payload: {},
  });
  const privateEvent = mem.append({
    dedupe: "real-private-msg",
    conversation: "private:30000",
    connectionId: "qq-0",
    senderId: "30000",
    kind: "message.received",
    direction: "in",
    status: "observed",
    body: "私聊约定周末去散步。",
    payload: {},
  });
  const chatDiary = mem.diaryWrite({
    title: "群聊后的随记",
    body: "记下今天在群里聊起的水彩。",
    evidence: [groupEvent.id, privateEvent.id],
  });
  const peerQzoneEvent = mem.append({
    dedupe: "archived-peer-qzone",
    conversation: "group:20000",
    connectionId: "qq-0",
    kind: "external.read",
    direction: "internal",
    status: "observed",
    body: JSON.stringify([{ id: "post-1", text: "今天喝了桂花拿铁" }]),
    payload: {
      protectedPeerQzoneTargets: ["30000"],
      epistemic: "external-source-claim",
    },
  });
  return { groupEvent, privateEvent, chatDiary, peerQzoneEvent };
}

function injectRealisticOpeningAndTaint(f, ctx, seeded) {
  // Run the real lifecycle prompt assembly (adds context:<conv>, subjectMaterials, etc.).
  f.runtime.contexts.prepare(ctx, {}, [], []);
  assert.ok(ctx.privateRead.has("context:" + ctx.conversation));
  // Add ordinary chat IDs, chat-citing diary, >500 legacy handles, unknown-legacy & archived peer-qzone.
  ctx.privateRead.add(seeded.groupEvent.id);
  ctx.privateRead.add(seeded.privateEvent.id);
  ctx.privateRead.add(seeded.chatDiary.id);
  ctx.privateRead.add("unknown-legacy-handle");
  ctx.privateRead.add("peer-qzone:30000");
  for (let i = 0; i < 510; i++) ctx.privateRead.add("context:fixture-" + i);
  ctx.persistTaint?.();
}

test("realistic continuous session with opening injection, chats, diaries, >500 provenance, unknown-legacy and archived peer-qzone succeeds across all ordinary actions", async (t) => {
  const f = setupFull(t);
  const seeded = seedRealisticHistory(f);

  // 1. @subject turn with full realistic lifecycle opening + heavy ordinary provenance
  const subjectCtx = context(f.runtime, "agent-0", "@subject");
  injectRealisticOpeningAndTaint(f, subjectCtx, seeded);

  // 1a. room_read & room_scene_read report full write capabilities
  const room = await f.runtime.callTool(subjectCtx, "room_read", {});
  assert.equal(room.capabilities.layout, true);
  assert.equal(room.capabilities.publish, true);
  assert.equal(room.capabilities.publishSnapshot, true);
  assert.equal(room.capabilities.blockedByProtectedSource, undefined);

  const sceneRead = await f.runtime.callTool(subjectCtx, "room_scene_read", {
    type: "room",
  });
  assert.equal(sceneRead.capabilities.write, true);

  // 1b. room_publish (tagline & intro) succeeds (大肥鱼 scenario)
  const tagline = await f.runtime.callTool(subjectCtx, "room_publish", {
    identityGeneration: room.identityGeneration,
    requestId: "real-tagline-0001",
    slot: "tagline",
    expectedItemRevision: room.items.find((i) => i.slot === "tagline")
      .itemRevision,
    title: "门牌",
    body: "海风吹过窗台",
    source: "original-text",
  });
  assert.equal(tagline.itemRevision, 1);

  const intro = await f.runtime.callTool(subjectCtx, "room_publish", {
    identityGeneration: room.identityGeneration,
    requestId: "real-intro-0001",
    slot: "intro",
    expectedItemRevision: room.items.find((i) => i.slot === "intro")
      .itemRevision,
    title: "小窝介绍",
    body: "欢迎来到这里坐坐。",
    source: "original-text",
  });
  assert.equal(intro.itemRevision, 1);

  // 1c. room_scene_patch with astral blueprint dryRun AND commit succeeds (哈基米 scenario)
  const blueprintOp = {
    action: "blueprint",
    value: astralDesignGuide.example,
  };
  const preview = await f.runtime.callTool(subjectCtx, "room_scene_patch", {
    identityGeneration: sceneRead.identityGeneration,
    requestId: "real-blueprint-dry-1",
    expectedLayoutRevision: sceneRead.layoutRevision,
    operations: [blueprintOp],
    dryRun: true,
  });
  assert.equal(preview.preview, true);
  assert.equal(preview.committed, false);

  const savedLayout = await f.runtime.callTool(subjectCtx, "room_scene_patch", {
    identityGeneration: sceneRead.identityGeneration,
    requestId: "real-blueprint-save-1",
    expectedLayoutRevision: sceneRead.layoutRevision,
    operations: [blueprintOp],
    dryRun: false,
  });
  assert.equal(savedLayout.layoutRevision, 1);

  // 1d. room_publish_snapshot created under realistic chat provenance succeeds
  const createdProject = await f.runtime.callTool(subjectCtx, "project", {
    title: "星屿手记",
    why: "整理创作灵感",
  });
  assert.equal(createdProject.homeSnapshotProvenance.version, 1);
  const joined = participateInProject(f.runtime, "agent-0", {
    id: createdProject.id,
    expectedRevision: 1,
    submissionId: randomUUID(),
    action: "join",
  }).project;
  await f.runtime.callTool(subjectCtx, "projects", { id: createdProject.id });
  const drafted = await f.runtime.callTool(subjectCtx, "project", {
    id: createdProject.id,
    expectedRevision: joined.revision,
    draft: { title: "手记第一章", text: "窗外的星光落在纸页上。" },
  });
  const roomBeforeSnap = await f.runtime.callTool(subjectCtx, "room_read", {});
  const snapped = await f.runtime.callTool(
    subjectCtx,
    "room_publish_snapshot",
    {
      identityGeneration: roomBeforeSnap.identityGeneration,
      requestId: "real-snap-0001",
      slot: "work-1",
      expectedItemRevision: roomBeforeSnap.items.find(
        (i) => i.slot === "work-1",
      ).itemRevision,
      source: {
        type: "project-draft",
        id: drafted.id,
        revision: drafted.revision,
      },
    },
  );
  assert.equal(snapped.itemRevision, 1);

  // 1e. assertRoomItemShareable & QQ sharing room photo with tagline both pass
  assert.doesNotThrow(() =>
    assertRoomItemShareable(f.runtime, subjectCtx, {
      hostGeneration: room.identityGeneration,
      slot: "tagline",
      itemId: tagline.itemId,
      itemRevision: tagline.itemRevision,
    }),
  );
  assert.doesNotThrow(() =>
    assertHomeSceneMedia(
      f.runtime,
      subjectCtx,
      {
        homeScene: {
          version: 1,
          ownerAgentId: "agent-0",
          identityGeneration: room.identityGeneration,
          layoutRevision: savedLayout.layoutRevision,
          tagline: {
            itemId: tagline.itemId,
            itemRevision: tagline.itemRevision,
          },
        },
      },
      { sharing: true },
    ),
  );

  // 1f. qq_profile_update & qzone_post succeed after realistic opening (including context:@subject)
  assert.equal(
    (
      await f.runtime.callTool(subjectCtx, "qq_profile_update", {
        requestId: "real-profile-1",
        signature: "今天也在看云",
      })
    ).status,
    "sent",
  );
  assert.equal(
    (
      await f.runtime.callTool(subjectCtx, "qzone_post", {
        requestId: "real-qzone-1",
        content: "傍晚的晚霞很漂亮。",
      })
    ).status,
    "sent",
  );

  // 1g. web_fetch succeeds when autonomous=true, and returns AUTONOMOUS_NETWORK_REQUIRED (not chat-source) when false
  const webRes = await f.runtime.callTool(subjectCtx, "web_fetch", {
    url: "https://example.org/public",
  });
  assert.ok(webRes.sourceRecordId);
  f.runtime.agent("agent-0").network.autonomous = false;
  await assert.rejects(
    f.runtime.callTool(subjectCtx, "web_fetch", {
      url: "https://example.org/another",
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  f.runtime.agent("agent-0").network.autonomous = true;

  // 1h. Re-reading archived peer-qzone record succeeds with soft reminder
  const peerRead = await f.runtime.callTool(subjectCtx, "memory_read", {
    id: seeded.peerQzoneEvent.id,
  });
  assert.ok((peerRead.notice || "").includes(PEER_QZONE_NOTICE));

  // 1i. desktop_role_mail_send & subject_mail succeed even after desktop observation + chat provenance
  subjectCtx.desktopScreenObserved = true;
  subjectCtx.desktopPrivateObservation = true;
  const roleMail = await f.runtime.callTool(
    subjectCtx,
    "desktop_role_mail_send",
    {
      requestId: "real-role-mail-1",
      text: "桌边回来记得喝水。",
    },
  );
  assert.equal(roleMail.status, "queued");
  const subjMail = await f.runtime.callTool(subjectCtx, "subject_mail", {
    action: "send",
    requestId: "real-subj-mail-1",
    target: DESKTOP_CONVERSATION,
    text: "今天写完了第一章。",
  });
  assert.equal(subjMail.status, "queued");

  // 1j. DesktopBrowser.assertManagedTextSource succeeds with chat provenance
  const browser = new DesktopBrowser({ runtime: f.runtime });
  assert.doesNotThrow(() => browser.assertManagedTextSource(subjectCtx));

  // 1k. DesktopStatusCards displays diary written during chat-provenance @subject turn
  const fakeVisit = { id: "visit-1" };
  const fakeLive = { visits: new Map([["agent-0", fakeVisit]]) };
  const cards = new DesktopStatusCards({
    runtime: f.runtime,
    live: fakeLive,
    connected: () => true,
    notify: () => {},
  });
  const onDiary = cards.capture(subjectCtx, "diary_write");
  const diary = await f.runtime.callTool(subjectCtx, "diary_write", {
    title: "傍晚小记",
    body: "喝了一杯热茶。",
    evidence: [seeded.groupEvent.id],
  });
  onDiary(diary);
  assert.ok(cards.snapshot("agent-0", fakeVisit));

  // 2. Ordinary group chat submitting room_intent_submit(room_publish) succeeds (was deadlocked!)
  const groupCtx = context(f.runtime, "agent-0", "group:20000");
  injectRealisticOpeningAndTaint(f, groupCtx, seeded);
  const groupRoom = await f.runtime.callTool(groupCtx, "room_read", {});
  const textIntent = await f.runtime.callTool(groupCtx, "room_intent_submit", {
    identityGeneration: groupRoom.identityGeneration,
    requestId: "group-text-intent-1",
    proposal: {
      kind: "room_publish",
      slot: "intro",
      title: "群聊灵感",
      body: "想把今天画的草图写进介绍。",
      source: "original-text",
    },
  });
  assert.equal(textIntent.status, "pending");

  // 2b. gaia_act item.craft passes source check under ordinary chat provenance
  f.runtime.agent("agent-0").gaia = { enabled: true };
  f.runtime.gaia.creationActFor = (_agentId, command) => ({
    requestId: command.requestId,
    status: "completed",
  });
  f.runtime.gaia.creationStatus = () => ({ status: "completed" });
  const crafted = gaiaTool(f.runtime, subjectCtx, "gaia_act", {
    action: "item.craft",
    requestId: "craft-chat-ok-1",
    packId: "fixture-pack",
    version: 1,
    recipeId: "fixture-cup",
    name: "海风茶杯",
    description: "带着海边灵感的小杯子",
  });
  assert.equal(crafted.status, "completed");

  // 3. subject-social session after reading ordinary chat/mind records can still send in its visit
  const socialCtx = {
    agentId: "agent-0",
    conversation: "@social:test-run",
    runtimeKind: "subject-social",
    privateRead: new Set([
      seeded.groupEvent.id,
      seeded.chatDiary.id,
      "unknown-legacy-handle",
      "peer-qzone:30000",
    ]),
    socialBinding: {
      actorIdentity: {
        agentId: "agent-0",
        generation: room.identityGeneration,
      },
      target: { kind: "visit", id: SOCIAL_VISIT },
    },
    socialSendingClosed: false,
  };
  assert.doesNotThrow(() =>
    assertSocialSend(f.runtime, socialCtx, {
      kind: "visit",
      id: SOCIAL_VISIT,
    }),
  );
});

test("security red lines stay strictly enforced across protected work, operations, private repos, cross-visit social and credentials, with accurate capabilities and hints", async (t) => {
  const f = setupFull(t);
  f.runtime.agent("agent-0").operations.enabled = true;
  const hostGen = f.runtime.home.generation("agent-0");
  const crossVisitMarker = socialMarker(SOCIAL_OTHER, SOCIAL_MSG);

  // Verify each genuinely protected source category blocks writes & surfaces in capabilities + tool error hints
  for (const [label, marker, expectedReason] of [
    ["operations", "operations:host-cmd-1", "operations"],
    ["private-repo", "github-private:org/secret-repo", "private-repository"],
    ["social-private", crossVisitMarker, "social-private"],
  ]) {
    const ctx = context(f.runtime, "agent-0", "@subject");
    ctx.privateRead = new Set([marker]);
    const state = restrictedSources(f.runtime, ctx);
    assert.equal(state.restricted, true, label);
    assert.ok(state.reasons.includes(expectedReason), label);

    // room_read & room_scene_read capabilities reflect the restriction accurately
    const room = await f.runtime.callTool(ctx, "room_read", {});
    assert.equal(room.capabilities.layout, false, label);
    assert.equal(room.capabilities.publish, false, label);
    assert.equal(room.capabilities.publishSnapshot, false, label);
    assert.equal(room.capabilities.blockedByProtectedSource, true, label);
    assert.ok(room.capabilities.blockedReasons.includes(expectedReason), label);

    const scene = await f.runtime.callTool(ctx, "room_scene_read", {
      type: "room",
    });
    assert.equal(scene.capabilities.write, false, label);
    assert.equal(scene.capabilities.blockedByProtectedSource, true, label);

    // room_publish & room_scene_patch (even dryRun blueprint) fail with HomeSourceDenied
    await assert.rejects(
      f.runtime.callTool(ctx, "room_publish", {
        identityGeneration: hostGen,
        requestId: "blocked-pub-" + label,
        slot: "intro",
        expectedItemRevision: 0,
        title: "受限",
        body: "不应发布",
        source: "original-text",
      }),
      (err) => {
        assert.ok(err instanceof HomeSourceDenied);
        assert.equal(err.reason, "protected-source");
        assert.ok(err.details.includes(expectedReason));
        const formatted = safeToolFailure(err);
        assert.equal(formatted.code, "HOME_SOURCE_DENIED");
        assert.equal(formatted.reason, "protected-source");
        assert.ok(formatted.details.includes(expectedReason));
        assert.match(formatted.hint, /protected sources/);
        return true;
      },
    );

    await assert.rejects(
      f.runtime.callTool(ctx, "room_scene_patch", {
        identityGeneration: hostGen,
        requestId: "blocked-bp-" + label,
        expectedLayoutRevision: 0,
        operations: [{ action: "blueprint", value: astralDesignGuide.example }],
        dryRun: true,
      }),
      /HOME_SOURCE_DENIED/,
    );

    // desktop_role_mail_send & subject_mail block protected sources
    await assert.rejects(
      f.runtime.callTool(ctx, "desktop_role_mail_send", {
        requestId: "blocked-rm-" + label,
        text: "不应流转",
      }),
      /HOME_SOURCE_DENIED/,
    );
    f.runtime.agent("agent-0").gaia = { enabled: true };
    assert.throws(
      () =>
        gaiaTool(f.runtime, ctx, "gaia_act", {
          action: "item.craft",
          requestId: "blocked-craft-" + label,
          packId: "fixture-pack",
          version: 1,
          recipeId: "fixture-cup",
          name: "受限物品",
        }),
      /HOME_SOURCE_DENIED/,
    );
    await assert.rejects(
      f.runtime.callTool(ctx, "subject_mail", {
        action: "send",
        requestId: "blocked-sm-" + label,
        target: DESKTOP_CONVERSATION,
        text: "不应流转",
      }),
      /HOME_SOURCE_DENIED/,
    );

    // DesktopBrowser blocks protected sources
    const browser = new DesktopBrowser({ runtime: f.runtime });
    assert.throws(
      () => browser.assertManagedTextSource(ctx),
      /HOME_SOURCE_DENIED|RECALL_SOURCE_NOT_ALLOWED/,
    );

    // qq_profile_update, qzone_post & web_fetch block protected sources
    await assert.rejects(
      f.runtime.callTool(ctx, "qq_profile_update", {
        requestId: "blocked-prof-" + label,
        signature: "不应更新",
      }),
      label === "social-private"
        ? /SOCIAL_SOURCE_DENIED/
        : /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
    );
    if (label === "social-private") {
      await assert.rejects(
        f.runtime.callTool(ctx, "qzone_post", {
          requestId: "blocked-qz-" + label,
          content: "不应发说说",
        }),
        /SOCIAL_SOURCE_DENIED/,
      );
    } else {
      assert.equal(
        (
          await f.runtime.callTool(ctx, "qzone_post", {
            requestId: "blocked-qz-" + label,
            content: "受限说说",
          })
        ).status,
        "awaiting_approval",
      );
    }
    await assert.rejects(
      f.runtime.callTool(ctx, "web_fetch", {
        url: "https://example.org/leak",
      }),
      label === "social-private"
        ? /SOCIAL_SOURCE_DENIED/
        : /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
    );
  }

  // Protected work task (@work:*) stays strictly isolated
  const task = f.runtime.protectedWork.create({
    agentId: "agent-0",
    instruction: "ops inspection",
    operations: true,
  });
  const workCtx = context(f.runtime, "agent-0", "@work:" + task.id);
  assert.throws(
    () => f.runtime.home.rooms.assertNoProtectedSource(workCtx),
    /HOME_SOURCE_DENIED/,
  );
  assert.throws(
    () => f.runtime.assertDisclosure(workCtx),
    /PROTECTED_WORK_OUTBOUND_DENIED/,
  );

  // Credential output scanning stays strictly enforced
  f.store.bind("agent-0").setState("@subject", { disclosureTaint: [] });
  const cleanCtx = context(f.runtime, "agent-0", "@subject");
  const cleanRoom = await f.runtime.callTool(cleanCtx, "room_read", {});
  await assert.rejects(
    f.runtime.callTool(cleanCtx, "room_publish", {
      identityGeneration: cleanRoom.identityGeneration,
      requestId: "cred-pub-1",
      slot: "intro",
      expectedItemRevision: 0,
      title: "凭据",
      body: "sk-" + "a".repeat(40),
      source: "original-text",
    }),
    /SENSITIVE_OUTPUT_BLOCKED/,
  );

  // Cross-visit social marker still closes assertSocialSend
  const socialCtx = {
    agentId: "agent-0",
    conversation: "@social:test-run",
    runtimeKind: "subject-social",
    privateRead: new Set([crossVisitMarker]),
    socialBinding: {
      actorIdentity: { agentId: "agent-0", generation: hostGen },
      target: { kind: "visit", id: SOCIAL_VISIT },
    },
    socialSendingClosed: false,
  };
  assert.throws(
    () =>
      assertSocialSend(f.runtime, socialCtx, {
        kind: "visit",
        id: SOCIAL_VISIT,
      }),
    /SOCIAL_SOURCE_DENIED/,
  );
  assert.equal(socialCtx.socialSendingClosed, true);

  // AUTONOMOUS_NETWORK_REQUIRED error hint is clear and distinct
  const autoHint = safeToolFailure(Error("AUTONOMOUS_NETWORK_REQUIRED"));
  assert.equal(autoHint.code, "AUTONOMOUS_NETWORK_REQUIRED");
  assert.match(autoHint.hint, /Ordinary chat history did not cause this block/);
});

test("nested app record provenance (app.source.eventId and app.evidence) catches later upgrades to protected operations or private repos", async (t) => {
  const f = setupFull(t);
  const mem = f.store.bind("agent-0");

  for (const [label, upgradeField, expectedReason] of [
    ["operations", { protectedOperations: true }, "operations"],
    [
      "private-repo",
      { protectedRepositories: ["fixture/private-repo"] },
      "private-repository",
    ],
  ]) {
    const forwardNode = mem.append({
      dedupe: `app-nested-src-${label}`,
      conversation: "group:20000",
      kind: "forward.node",
      direction: "in",
      senderId: "30001",
      body: "普通转发卡片来源",
      payload: { trustedInput: true },
    });
    const appViaSource = mem.append({
      dedupe: `app-via-source-${label}`,
      conversation: "@subject",
      kind: "app.observation",
      direction: "internal",
      body: "卡片来源引用",
      payload: {
        app: {
          origin: "app-browser",
          source: {
            eventId: forwardNode.id,
            conversation: "group:20000",
          },
        },
      },
    });
    const appViaEvidence = mem.append({
      dedupe: `app-via-evidence-${label}`,
      conversation: "@subject",
      kind: "app.observation",
      direction: "internal",
      body: "卡片 evidence 引用",
      payload: {
        app: {
          origin: "app-browser",
          evidence: [forwardNode.id],
        },
      },
    });

    // Before upgrade, reading either app record is unrestricted.
    for (const appRec of [appViaSource, appViaEvidence]) {
      mem.setState("@subject", { disclosureTaint: [] });
      const ctx = context(f.runtime, "agent-0", "@subject");
      ctx.privateRead.add(appRec.id);
      assert.equal(restrictedSources(f.runtime, ctx).restricted, false);
    }

    // Monotonically upgrade the underlying forward node after the app records were created.
    mem.db
      .prepare("UPDATE events SET payload=? WHERE agent_id=? AND id=?")
      .run(
        JSON.stringify({ trustedInput: true, ...upgradeField }),
        "agent-0",
        forwardNode.id,
      );

    // A fresh session that holds ONLY the app observation ID in privateRead must still be blocked.
    for (const [tag, appRec] of [
      ["source", appViaSource],
      ["evidence", appViaEvidence],
    ]) {
      mem.setState("@subject", { disclosureTaint: [] });
      const ctx = context(f.runtime, "agent-0", "@subject");
      ctx.privateRead.add(appRec.id);
      const check = restrictedSources(f.runtime, ctx);
      assert.equal(check.restricted, true);
      assert.ok(check.reasons.includes(expectedReason));

      const room = await f.runtime.callTool(ctx, "room_read", {});
      assert.equal(room.capabilities.publish, false);
      assert.equal(room.capabilities.blockedByProtectedSource, true);
      assert.ok(room.capabilities.blockedReasons.includes(expectedReason));

      await assert.rejects(
        f.runtime.callTool(ctx, "room_publish", {
          identityGeneration: room.identityGeneration,
          requestId: `app-upgraded-pub-${label}-${tag}`,
          slot: "intro",
          expectedItemRevision: 0,
          title: "受保护卡片派生",
          body: "不应发布",
          source: "original-text",
        }),
        /HOME_SOURCE_DENIED/,
      );
      await assert.rejects(
        f.runtime.callTool(ctx, "web_fetch", {
          url: "https://example.org/app-upgraded-leak",
        }),
        /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
      );
    }
  }
});

test("console overview keeps Qzone approval cards intact and updates only autonomous-network-disabled disclosure cards", () => {
  // Parse the rendered .record cards into lightweight DOM nodes supporting
  // querySelector('button[data-do="grant"][data-id="..."]'), closest('.record') and querySelector('p').
  function buildContentNode() {
    let html = "";
    let cards = [];
    function parseCards(markup) {
      const parsed = [];
      const recordRe = /<div class="record">([\s\S]*?)<\/div>/g;
      let match;
      while ((match = recordRe.exec(markup))) {
        const inner = match[1];
        const firstP = /<p>([\s\S]*?)<\/p>/.exec(inner);
        const paragraph = { textContent: firstP ? firstP[1] : "" };
        const grantBtn = /<button data-do="grant" data-id="(\d+)">/.exec(inner);
        const card = {
          inner,
          grantId: grantBtn ? grantBtn[1] : null,
          paragraph,
          querySelector(sel) {
            return sel === "p" ? paragraph : null;
          },
        };
        parsed.push(card);
      }
      return parsed;
    }
    return {
      get innerHTML() {
        return html;
      },
      set innerHTML(value) {
        html = String(value);
        cards = parseCards(html);
      },
      get cards() {
        return cards;
      },
      insertAdjacentHTML() {},
      querySelector(selector) {
        const m = /^button\[data-do="grant"\]\[data-id="(\d+)"\]$/.exec(
          selector,
        );
        if (!m) return null;
        const card = cards.find((c) => c.grantId === m[1]);
        if (!card) return null;
        return {
          closest(sel) {
            return sel === ".record" ? card : null;
          },
        };
      },
      querySelectorAll(selector) {
        if (selector === ".card .record > p:first-of-type")
          return cards.map((c) => c.paragraph);
        return [];
      },
    };
  }

  const contentNode = buildContentNode();
  const nodes = new Map([["#content", contentNode]]);
  const makeStub = () => ({
    addEventListener() {},
    classList: { toggle() {}, add() {}, remove() {} },
    querySelector: () => null,
    querySelectorAll: () => [],
    setAttribute() {},
    innerHTML: "",
    textContent: "",
    value: "",
  });
  const sandbox = vm.createContext({
    console,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    setInterval() {},
    document: {
      body: makeStub(),
      documentElement: makeStub(),
      querySelector(sel) {
        if (!nodes.has(sel)) nodes.set(sel, makeStub());
        return nodes.get(sel);
      },
      querySelectorAll: () => [],
    },
    window: { location: { hash: "", search: "" }, addEventListener() {} },
    location: { hash: "", search: "" },
    sessionStorage: { getItem: () => "", setItem() {} },
    localStorage: { getItem: () => "", setItem() {} },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  });
  vm.runInContext(
    fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8"),
    sandbox,
  );
  vm.runInContext(
    `
    tab = "overview";
    loadHome = () => {};
    renderOnboarding = () => {};
    config = {
      agents: [{ id: "agent-0", name: "大肥鱼" }],
      connections: [],
      backends: [],
    };
    status = {
      mode: "live",
      globalPaused: false,
      agents: [{ id: "agent-0", blockers: [], unresolvedDeliveries: 0 }],
      connections: [],
      backends: [],
      qzoneApprovals: [
        {
          approvalId: "qz-1",
          agentId: "agent-0",
          accountId: "10000",
          digest: "d1",
          conversation: "@subject",
          content: "今日份小窝阳光很好",
          sources: ["operations:qz-1"],
          expiresAt: Date.now() + 600000,
          status: "pending",
        },
        {
          approvalId: "qz-2",
          agentId: "agent-0",
          accountId: "10000",
          digest: "d2",
          conversation: "@subject",
          content: "第二条待审批说说",
          sources: ["operations:qz-2"],
          expiresAt: Date.now() + 600000,
          status: "pending",
        },
      ],
      disclosureRequests: [
        {
          agentId: "agent-0",
          conversation: "group:20000",
          reason: "operations-content",
          records: ["operations:ops-1"],
        },
        {
          agentId: "agent-0",
          conversation: "group:20000",
          reason: "autonomous-network-disabled",
          records: [],
          request: { tool: "web_fetch", args: { url: "https://example.org" } },
          sourceClasses: {},
        },
        {
          agentId: "agent-0",
          conversation: "group:20000",
          reason: "external-service",
          records: ["github-private:fixture/repo"],
          request: { tool: "web_fetch", args: { url: "https://example.org/2" } },
          sourceClasses: { "github-private:fixture/repo": "private-repository" },
        },
      ],
      recentErrors: [],
    };
    render();
    `,
    sandbox,
  );

  // Expect 2 Qzone approval cards + 3 disclosure cards = 5 .record cards in order.
  assert.equal(contentNode.cards.length, 5);
  // Both Qzone approval cards must keep their original Qzone copy (never overwritten).
  assert.doesNotMatch(contentNode.cards[0].paragraph.textContent, /自主联网/);
  assert.doesNotMatch(contentNode.cards[1].paragraph.textContent, /自主联网/);
  // disclosureRequests[0] (operations-content) keeps operations wording.
  assert.match(contentNode.cards[2].paragraph.textContent, /本地运维内容/);
  assert.doesNotMatch(contentNode.cards[2].paragraph.textContent, /自主联网/);
  // disclosureRequests[1] (autonomous-network-disabled) gets exact autonomous network wording.
  assert.match(
    contentNode.cards[3].paragraph.textContent,
    /当前角色未开启自主联网权限/,
  );
  // disclosureRequests[2] (external-service) keeps external-service wording.
  assert.match(contentNode.cards[4].paragraph.textContent, /外部服务调用/);
  assert.doesNotMatch(contentNode.cards[4].paragraph.textContent, /自主联网/);
});
