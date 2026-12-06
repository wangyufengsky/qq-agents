import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { randomUUID } from "node:crypto";
import { astralDesignGuide } from "../public/home-space/astral-blueprint.mjs";
import { config, fixture, context } from "./helpers.mjs";
import { DesktopStatusCards } from "../src/home/desktop-status-card.mjs";
import { DesktopBrowser } from "../src/home/desktop-browser.mjs";
import { createDesktopBrowserDriver } from "../src/home/desktop-browser-driver.mjs";
import { runDesktopTurn } from "../src/home/desktop-unified-turn.mjs";
import { DESKTOP_ADMINISTRATOR } from "../src/home/desktop-archive.mjs";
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
import {
  sourceHandoff,
  rememberSources,
} from "../src/core/context-handoff.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import {
  DESKTOP_BROWSER_CONTROL,
  DESKTOP_ROLE_MAIL,
  DESKTOP_SCREEN_VIEW,
} from "../src/tools/names.mjs";
import { grantExternal } from "../src/core/outbound-policy.mjs";
import { attachDesktopBrowserNetwork } from "../src/home/desktop-browser-network.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { toolSpecs } from "../src/tools/specs.mjs";
import { chatHandoff } from "../src/core/chat-context.mjs";
import { VoiceTranscription } from "../src/core/voice-transcription.mjs";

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

    // DesktopBrowser blocks protected sources with exact HOME_SOURCE_DENIED code
    const browser = new DesktopBrowser({ runtime: f.runtime });
    assert.throws(
      () => browser.assertManagedTextSource(ctx),
      (err) =>
        err instanceof HomeSourceDenied &&
        err.message === "HOME_SOURCE_DENIED" &&
        err.reason === "protected-source",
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
        const strongMatch = /<strong>([\s\S]*?)<\/strong>/.exec(inner);
        const firstP = /<p>([\s\S]*?)<\/p>/.exec(inner);
        const paragraph = { textContent: firstP ? firstP[1] : "" };
        const btnMatch = /<button data-do="([^"]+)" data-id="([^"]+)">/.exec(
          inner,
        );
        const grantBtn = /<button data-do="grant" data-id="(\d+)">/.exec(inner);
        const card = {
          inner,
          strong: strongMatch ? strongMatch[1] : "",
          buttonDo: btnMatch ? btnMatch[1] : null,
          buttonId: btnMatch ? btnMatch[2] : null,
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
      agents: [{ id: "agent-0", name: "大肥鱼", allow: { groups: [], users: [] } }],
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
        {
          agentId: "agent-0",
          conversation: "private:30000",
          reason: "external-service",
          records: ["evt-owner-img"],
          request: {
            tool: "qq_profile_update",
            args: {
              action: "public-avatar",
              agentId: "agent-0",
              mediaId: "a".repeat(64),
              sha256: "b".repeat(64),
              sources: ["evt-owner-img"],
            },
          },
          sourceClasses: {},
        },
      ],
      recentErrors: [],
    };
    render();
    `,
    sandbox,
  );

  // Expect 2 Qzone approval cards + 4 disclosure cards = 6 .record cards in order.
  assert.equal(contentNode.cards.length, 6);
  // Verify exact reason, scope/account, and action button match for every card.
  assert.match(contentNode.cards[0].strong, /大肥鱼 · 待发布说说/);
  assert.match(contentNode.cards[0].paragraph.textContent, /账号 10000/);
  assert.doesNotMatch(contentNode.cards[0].paragraph.textContent, /自主联网/);
  assert.equal(contentNode.cards[0].buttonDo, "qzone-approve");
  assert.equal(contentNode.cards[0].buttonId, "qz-1");

  assert.match(contentNode.cards[1].strong, /大肥鱼 · 待发布说说/);
  assert.match(contentNode.cards[1].paragraph.textContent, /账号 10000/);
  assert.doesNotMatch(contentNode.cards[1].paragraph.textContent, /自主联网/);
  assert.equal(contentNode.cards[1].buttonDo, "qzone-approve");
  assert.equal(contentNode.cards[1].buttonId, "qz-2");

  // disclosureRequests[0] (operations-content) keeps operations wording.
  assert.match(contentNode.cards[2].strong, /大肥鱼 → group:20000/);
  assert.match(contentNode.cards[2].paragraph.textContent, /本地运维内容/);
  assert.doesNotMatch(contentNode.cards[2].paragraph.textContent, /自主联网/);
  assert.equal(contentNode.cards[2].buttonDo, "grant");
  assert.equal(contentNode.cards[2].buttonId, "0");

  // disclosureRequests[1] (autonomous-network-disabled) gets exact autonomous network wording.
  assert.match(contentNode.cards[3].strong, /大肥鱼 → group:20000/);
  assert.match(
    contentNode.cards[3].paragraph.textContent,
    /当前角色未开启自主联网权限/,
  );
  assert.equal(contentNode.cards[3].buttonDo, "grant");
  assert.equal(contentNode.cards[3].buttonId, "1");

  // disclosureRequests[2] (external-service web_fetch) keeps external-service wording.
  assert.match(contentNode.cards[4].strong, /大肥鱼 → group:20000/);
  assert.match(contentNode.cards[4].paragraph.textContent, /外部服务调用/);
  assert.doesNotMatch(contentNode.cards[4].paragraph.textContent, /自主联网/);
  assert.equal(contentNode.cards[4].buttonDo, "grant");
  assert.equal(contentNode.cards[4].buttonId, "2");

  // disclosureRequests[3] (qq_profile_update public-avatar) gets exact-image public avatar wording.
  assert.match(contentNode.cards[5].strong, /大肥鱼 → private:30000/);
  assert.match(
    contentNode.cards[5].paragraph.textContent,
    /公开头像上传涉及受限聊天附件或受保护来源/,
  );
  assert.match(
    contentNode.cards[5].paragraph.textContent,
    /精确图片摘要及完整来源集合有效/,
  );
  assert.equal(contentNode.cards[5].buttonDo, "grant");
  assert.equal(contentNode.cards[5].buttonId, "3");
});

test("universal disclosure and external authorization (including fixed reads) reject direct and frozen private social sources with zero transport calls", async (t) => {
  const f = setupFull(t);
  const mem = f.store.bind("agent-0");
  const directMarker = socialMarker(SOCIAL_VISIT, SOCIAL_MSG);
  const frozenMarker = socialMarker(SOCIAL_OTHER, SOCIAL_MSG);

  // Create a mind record carrying a frozen social marker inside evidenceSnapshot metadata
  // (simulating a deleted original source whose frozen provenance still carries social protection).
  const frozenDiary = mem.diaryWrite(
    { title: "含冻结私密社交来源", body: "摘要" },
    "ai-diary",
    { conversation: "@subject" },
  );
  mem.db.prepare("UPDATE diaries SET metadata=? WHERE agent_id=? AND id=?").run(
    JSON.stringify({
      evidenceSnapshot: {
        references: [
          {
            id: "deleted-social-event",
            metadata: { protectedSocialSources: [frozenMarker] },
          },
        ],
      },
    }),
    "agent-0",
    frozenDiary.id,
  );

  let fetchCalls = 0;
  f.runtime.fetchPublicPage = async () => {
    fetchCalls++;
    return { text: "should not fetch", url: "https://example.org" };
  };

  for (const [label, seedId] of [
    ["direct-social", directMarker],
    ["frozen-social", frozenDiary.id],
  ]) {
    mem.setState("group:20000", { disclosureTaint: [] });
    const ctx = context(f.runtime, "agent-0", "group:20000");
    ctx.privateRead.add(seedId);

    assert.throws(
      () => f.runtime.assertDisclosure(ctx),
      /SOCIAL_SOURCE_DENIED/,
      label,
    );
    assert.throws(
      () => f.runtime.assertDisclosure(ctx, { external: true }),
      /SOCIAL_SOURCE_DENIED/,
      label,
    );
    assert.throws(
      () =>
        f.runtime.authorizeExternal(ctx, {
          tool: "web_fetch",
          args: { url: "https://example.org/public" },
        }),
      /SOCIAL_SOURCE_DENIED/,
      label,
    );
    // Fixed public reads must also obey private social boundaries.
    assert.throws(
      () =>
        f.runtime.authorizeExternal(
          ctx,
          {
            tool: "app_browse",
            args: { platform: "zhihu", entry: "recommend" },
          },
          { fixed: true },
        ),
      /SOCIAL_SOURCE_DENIED/,
      label,
    );
    await assert.rejects(
      f.runtime.callTool(ctx, "qq_send", {
        requestId: "social-blocked-send-" + label,
        text: "不应发出",
      }),
      /SOCIAL_SOURCE_DENIED/,
    );
  }
  assert.equal(fetchCalls, 0);
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 0);

  // Cross-window frozen social marker still fails assertSocialSend.
  const hostGen = f.runtime.home.generation("agent-0");
  const crossWindowCtx = {
    agentId: "agent-0",
    conversation: "@social:test-frozen",
    runtimeKind: "subject-social",
    privateRead: new Set([frozenDiary.id]),
    socialBinding: {
      actorIdentity: { agentId: "agent-0", generation: hostGen },
      target: { kind: "visit", id: SOCIAL_VISIT },
    },
    socialSendingClosed: false,
  };
  assert.throws(
    () =>
      assertSocialSend(f.runtime, crossWindowCtx, {
        kind: "visit",
        id: SOCIAL_VISIT,
      }),
    /SOCIAL_SOURCE_DENIED/,
  );
  assert.equal(crossWindowCtx.socialSendingClosed, true);
});

test("@world managed browser honors configured network.publicUrls and network.autonomous via formal desktop_browser_control tool entry while enforcing denials", async (t) => {
  const f = setupFull(t);
  const agent = f.runtime.agent("agent-0");
  f.runtime.config.desktopHome.enabled = true;
  f.runtime.config.desktopHome.toolRoles = ["agent-0"];
  f.runtime.config.desktopHome.browserControl = { enabled: true };
  agent.tools.push(DESKTOP_BROWSER_CONTROL);
  agent.network.autonomous = false;
  agent.network.publicUrls = [];
  f.runtime.backendConnections.adapter(agent).worldPrivateToolResults = true;

  // Initialize a real world resident presence and live desktop visit for @world.
  const presence = {
    worldId: "fixture-world",
    generation: f.runtime.home.generation("agent-0"),
  };
  const visit = {
    agentId: "agent-0",
    visitId: randomUUID(),
    worldId: presence.worldId,
    generation: presence.generation,
  };
  const roomEpoch = randomUUID();
  f.runtime.desktopVisits.client = { id: "fixture-client", close() {} };
  f.runtime.desktopVisits.connected = () => true;
  f.runtime.desktopVisits.live = {
    room: { epoch: roomEpoch },
    visits: new Map([["agent-0", visit]]),
    here: () => [{ id: "agent-0" }],
    close() {},
  };
  f.runtime.desktopVisits.notify = () => {};
  f.runtime.worldResidents.desktopCurrent = (c) =>
    Boolean(c.worldTurn) &&
    c.worldTurn.presence?.generation === presence.generation &&
    f.runtime.desktopVisits.live?.visits.get("agent-0") === visit;

  const navigations = [];
  const fills = [];
  const clicks = [];
  const posts = [];
  let currentUrl = "https://public.example/page";
  let driverOpens = 0;
  const fakeManagedDriver = {
    async open() {
      driverOpens++;
      return {
        async navigate(url, _signal, authorize) {
          authorize?.(url, undefined, "network");
          currentUrl = url;
          navigations.push(url);
          return { title: "Public Fixture", url };
        },
        async observe(_signal, authorize) {
          authorize?.(currentUrl);
          return { title: "Public Fixture", url: currentUrl };
        },
        async fill(ref, text, _signal, authorize) {
          authorize?.(currentUrl, text);
          fills.push({ url: currentUrl, ref, text });
          return { title: "Filled Fixture", url: currentUrl };
        },
        async click(ref, _signal, authorize) {
          authorize?.(currentUrl);
          if (ref === "submit-post") {
            authorize?.post?.({
              url: currentUrl,
              method: "POST",
              body: "message=hello",
            });
            posts.push({ url: currentUrl, body: "message=hello" });
          }
          clicks.push({ url: currentUrl, ref });
          return { title: "Clicked Fixture", url: currentUrl };
        },
        async close() {},
      };
    },
  };
  const browser = new DesktopBrowser(f.runtime.desktopVisits, {
    managedDriver: fakeManagedDriver,
  });
  f.runtime.desktopVisits.browser = browser;

  const grantRecord = {
    grantId: randomUUID(),
    targetId: randomUUID(),
    agentId: "agent-0",
    origin: "https://public.example",
    roomEpoch,
  };
  browser.change("browser-grant", grantRecord);

  const makeWorldCtx = (extra = {}) => {
    const ctx = context(f.runtime, "agent-0", WORLD);
    ctx.worldTurn = { presence };
    ctx.inputEpoch = 1;
    Object.assign(ctx, extra);
    ctx.turnId = randomUUID();
    f.store.bind(agent.id).identity.put("model_turns", {
      id: ctx.turnId,
      conversation: WORLD,
      status: "running",
      restrictedWorldRead: false,
    });
    return ctx;
  };

  // 1. Without autonomous network or configured publicUrl -> AUTONOMOUS_NETWORK_REQUIRED (0 driver calls),
  // and failure receipt must NOT lock a normal @world turn into worldRestrictedRead: retrying after approval succeeds via formal callTool!
  const retryCtx = makeWorldCtx();
  await assert.rejects(
    f.runtime.callTool(retryCtx, DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://public.example/retry-page",
      grantId: grantRecord.grantId,
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  assert.equal(driverOpens, 0);
  assert.equal(navigations.length, 0);
  assert.ok(
    !retryCtx.worldRestrictedRead,
    "failed browser authorization must not restrict a normal @world turn",
  );
  const retryReq = retryCtx.disclosureRequest;
  f.runtime.grant({
    approvalId: retryReq.approvalId,
    agentId: "agent-0",
    conversation: WORLD,
    ids: retryReq.records,
    requestId: retryReq.requestId,
  });
  const retryNav = await f.runtime.callTool(retryCtx, DESKTOP_BROWSER_CONTROL, {
    action: "navigate",
    url: "https://public.example/retry-page",
    grantId: grantRecord.grantId,
  });
  assert.equal(retryNav.title, "Public Fixture");
  assert.equal(driverOpens, 1);
  assert.deepEqual(navigations, ["https://public.example/retry-page"]);
  assert.ok(
    !retryCtx.worldRestrictedRead,
    "normal managed public web browser navigate must not restrict a normal @world turn",
  );

  // 2. Configured exact publicUrl authorizes read-only navigate/observe only (even with ordinary chat history).
  agent.network.publicUrls = ["https://public.example/page"];
  const withOrdinaryChat = makeWorldCtx();
  withOrdinaryChat.privateRead.add("context:group:20000");
  const nav1 = await f.runtime.callTool(
    withOrdinaryChat,
    DESKTOP_BROWSER_CONTROL,
    {
      action: "navigate",
      url: "https://public.example/page",
      grantId: grantRecord.grantId,
    },
  );
  assert.equal(nav1.title, "Public Fixture");
  assert.equal(driverOpens, 1);
  assert.deepEqual(navigations, [
    "https://public.example/retry-page",
    "https://public.example/page",
  ]);
  const obs1 = await f.runtime.callTool(
    withOrdinaryChat,
    DESKTOP_BROWSER_CONTROL,
    {
      action: "observe",
      grantId: grantRecord.grantId,
    },
  );
  assert.equal(obs1.title, "Public Fixture");

  // 2b. Body-carrying writes (fill and POST click) on the SAME exact publicUrl are rejected
  // via formal Runtime.callTool when network.autonomous=false and no exact per-request grant exists (0 executions / 0 POSTs).
  await assert.rejects(
    f.runtime.callTool(withOrdinaryChat, DESKTOP_BROWSER_CONTROL, {
      action: "fill",
      ref: "box-1",
      text: "hello public",
      grantId: grantRecord.grantId,
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  assert.equal(fills.length, 0);
  const fillRequest = withOrdinaryChat.disclosureRequest;
  assert.equal(fillRequest?.reason, "autonomous-network-disabled");
  assert.equal(fillRequest?.request?.args?.action, "fill");
  assert.equal(fillRequest?.request?.args?.text, "hello public");

  await assert.rejects(
    f.runtime.callTool(withOrdinaryChat, DESKTOP_BROWSER_CONTROL, {
      action: "click",
      ref: "submit-post",
      grantId: grantRecord.grantId,
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  assert.equal(clicks.length, 0);
  assert.equal(posts.length, 0);
  assert.throws(
    () =>
      browser.authorizeManagedMutation(
        withOrdinaryChat,
        "https://public.example",
        {
          url: "https://public.example/page",
          method: "POST",
          body: "message=hello",
        },
      ),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  const postRequest = withOrdinaryChat.disclosureRequest;
  assert.equal(postRequest?.request?.args?.method, "POST");
  assert.equal(postRequest?.request?.args?.body, "message=hello");

  // 2c. Exact per-request grants authorize the specific fill and POST click via formal Runtime.callTool without enabling autonomous network.
  withOrdinaryChat.disclosureRequest = fillRequest;
  grantExternal(withOrdinaryChat, fillRequest.records, fillRequest.requestId);
  const fillOk = await f.runtime.callTool(
    withOrdinaryChat,
    DESKTOP_BROWSER_CONTROL,
    {
      action: "fill",
      ref: "box-1",
      text: "hello public",
      grantId: grantRecord.grantId,
    },
  );
  assert.equal(fillOk.title, "Filled Fixture");
  assert.deepEqual(fills, [
    { url: "https://public.example/page", ref: "box-1", text: "hello public" },
  ]);
  // Re-trigger click via formal callTool to capture click grant, then grant both click and POST exact request IDs.
  await assert.rejects(
    f.runtime.callTool(withOrdinaryChat, DESKTOP_BROWSER_CONTROL, {
      action: "click",
      ref: "submit-post",
      grantId: grantRecord.grantId,
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  grantExternal(
    withOrdinaryChat,
    withOrdinaryChat.disclosureRequest.records,
    withOrdinaryChat.disclosureRequest.requestId,
  );
  withOrdinaryChat.disclosureRequest = postRequest;
  grantExternal(withOrdinaryChat, postRequest.records, postRequest.requestId);
  const clickGrantOk = await f.runtime.callTool(
    withOrdinaryChat,
    DESKTOP_BROWSER_CONTROL,
    {
      action: "click",
      ref: "submit-post",
      grantId: grantRecord.grantId,
    },
  );
  assert.equal(clickGrantOk.title, "Clicked Fixture");
  assert.equal(posts.length, 1);

  // 3. Another URL still denied when autonomous=false, then navigate + fill + POST click succeed via formal Runtime.callTool on ONE @world turn when autonomous=true.
  await assert.rejects(
    f.runtime.callTool(makeWorldCtx(), DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://public.example/other",
      grantId: grantRecord.grantId,
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  assert.equal(navigations.length, 2);

  agent.network.autonomous = true;
  const autoTurnCtx = makeWorldCtx();
  const nav2 = await f.runtime.callTool(autoTurnCtx, DESKTOP_BROWSER_CONTROL, {
    action: "navigate",
    url: "https://public.example/other",
    grantId: grantRecord.grantId,
  });
  assert.equal(nav2.title, "Public Fixture");
  assert.deepEqual(navigations, [
    "https://public.example/retry-page",
    "https://public.example/page",
    "https://public.example/other",
  ]);
  const autoFill = await f.runtime.callTool(
    autoTurnCtx,
    DESKTOP_BROWSER_CONTROL,
    {
      action: "fill",
      ref: "box-2",
      text: "autonomous fill",
      grantId: grantRecord.grantId,
    },
  );
  assert.equal(autoFill.title, "Filled Fixture");
  const autoPost = await f.runtime.callTool(
    autoTurnCtx,
    DESKTOP_BROWSER_CONTROL,
    {
      action: "click",
      ref: "submit-post",
      grantId: grantRecord.grantId,
    },
  );
  assert.equal(autoPost.title, "Clicked Fixture");
  assert.equal(posts.length, 2);

  // 3b. After a genuinely restricted screen observation on the SAME turn, formal callTool blocks browser navigate/fill with GAIA_WORLD_PRIVATE_UNAVAILABLE.
  agent.tools.push(DESKTOP_SCREEN_VIEW);
  f.runtime.backendConnections.adapter(agent).config = { vision: true };
  f.runtime.desktopVisits.fullDesktop = {
    isEnabled: () => true,
    view: async () => ({ mediaId: "screen-frame", ok: true }),
    clear() {},
  };
  autoTurnCtx.allowedTools = [
    ...f.runtime.toolsForContext(agent, autoTurnCtx),
    DESKTOP_SCREEN_VIEW,
  ];
  await f.runtime.callTool(autoTurnCtx, DESKTOP_SCREEN_VIEW, {});
  assert.equal(autoTurnCtx.worldRestrictedRead, true);
  assert.equal(
    f.store.bind(agent.id).identity.get("model_turns", autoTurnCtx.turnId)
      .restrictedWorldRead,
    true,
  );
  await assert.rejects(
    f.runtime.callTool(autoTurnCtx, DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://public.example/after-screen",
      grantId: grantRecord.grantId,
    }),
    /GAIA_WORLD_PRIVATE_UNAVAILABLE/,
  );
  await assert.rejects(
    f.runtime.callTool(autoTurnCtx, DESKTOP_BROWSER_CONTROL, {
      action: "fill",
      ref: "box-3",
      text: "must-not-leak-screen",
      grantId: grantRecord.grantId,
    }),
    /GAIA_WORLD_PRIVATE_UNAVAILABLE/,
  );

  // 4. Protected operations source still blocks with PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED.
  const opsCtx = makeWorldCtx();
  opsCtx.privateRead.add("operations:world-browser-test");
  await assert.rejects(
    f.runtime.callTool(opsCtx, DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://public.example/blocked-ops",
      grantId: grantRecord.grantId,
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(navigations.length, 3);

  // 5. Restricted world read denies both formal navigate (GAIA_WORLD_PRIVATE_UNAVAILABLE)
  // and direct external network authorization (AUTONOMOUS_NETWORK_REQUIRED) even when autonomous=true.
  f.store.bind("agent-0").setState(WORLD, { disclosureTaint: [] });
  const restrictedCtx = makeWorldCtx({
    worldRestrictedRead: true,
    worldPrivateSources: new Map(),
    worldPrivateLease: () => true,
    worldPrivateGrants: new Map([
      [
        DESKTOP_BROWSER_CONTROL,
        [browser.unified.get(grantRecord.grantId, "agent-0")],
      ],
    ]),
  });
  await assert.rejects(
    f.runtime.callTool(restrictedCtx, DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://public.example/restricted",
      grantId: grantRecord.grantId,
    }),
    /GAIA_WORLD_PRIVATE_UNAVAILABLE/,
  );
  assert.throws(
    () =>
      f.runtime.authorizeExternal(restrictedCtx, {
        tool: DESKTOP_BROWSER_CONTROL,
        args: { url: "https://public.example/restricted" },
      }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  assert.equal(navigations.length, 3);

  // 6. Stale identity generation denies with DESKTOP_VISIT_UNAVAILABLE (0 driver calls).
  const staleCtx = makeWorldCtx({
    worldTurn: { presence: { ...presence, generation: "stale-gen" } },
  });
  await assert.rejects(
    f.runtime.callTool(staleCtx, DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://public.example/stale",
      grantId: grantRecord.grantId,
    }),
    /DESKTOP_VISIT_UNAVAILABLE/,
  );
  assert.equal(navigations.length, 3);
});

test("@desktop managed browser uses one canonical approval across preflight and synthetic CDP network, honors server-verified current human URL, and checks redirects hop-by-hop", async (t) => {
  const f = setupFull(t);
  const agent = f.runtime.agent("agent-0");
  f.runtime.config.desktopHome.enabled = true;
  f.runtime.config.desktopHome.toolRoles = ["agent-0"];
  f.runtime.config.desktopHome.browserControl = { enabled: true };
  agent.tools.push(DESKTOP_BROWSER_CONTROL);
  agent.network.autonomous = false;
  agent.network.publicUrls = [];

  const roomEpoch = randomUUID();
  const visit = { agentId: "agent-0", visitId: randomUUID() };
  f.runtime.desktopVisits.client = { id: "desktop-client", close() {} };
  f.runtime.desktopVisits.connected = () => true;
  f.runtime.desktopVisits.live = {
    room: { epoch: roomEpoch },
    visits: new Map([["agent-0", visit]]),
    here: () => [{ id: "agent-0" }],
    close() {},
  };
  f.runtime.desktopVisits.notify = () => {};

  // Build a synthetic CDP session wired to the REAL attachDesktopBrowserNetwork interceptor.
  const cdpHandlers = new Map();
  const cdpSent = [];
  const httpRequests = [];
  const cdp = {
    on(event, handler) {
      cdpHandlers.set(event, handler);
    },
    off(event) {
      cdpHandlers.delete(event);
    },
    async send(method, params) {
      cdpSent.push({ method, params });
      return {};
    },
  };
  const network = attachDesktopBrowserNetwork(cdp, {
    validate: async () => ({ addresses: ["93.184.216.34"] }),
    request: async (url) => {
      httpRequests.push(url.href);
      return {
        status: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from("<html><title>CDP OK</title><body>ok</body></html>"),
      };
    },
  });
  await network.ready;
  t.after(() => network.close());

  async function fireCdpGet(reqId, url) {
    const before = cdpSent.length;
    const paused = cdpHandlers.get("Fetch.requestPaused");
    paused({
      requestId: reqId,
      request: { url, method: "GET", headers: {} },
    });
    for (let i = 0; i < 40 && cdpSent.length === before; i++)
      await new Promise((r) => setTimeout(r, 5));
    return cdpSent[cdpSent.length - 1];
  }

  let nextRedirectUrl = null;
  const syntheticDriver = {
    async open() {
      return {
        async navigate(url, _signal, authorize) {
          network.authorize(authorize);
          try {
            const first = await fireCdpGet("cdp-1", new URL(url).href);
            if (first?.method !== "Fetch.fulfillRequest")
              throw Error("DESKTOP_BROWSER_DENIED");
            if (nextRedirectUrl) {
              const hop = await fireCdpGet("cdp-hop", nextRedirectUrl);
              if (hop?.method !== "Fetch.fulfillRequest")
                throw Error("DESKTOP_BROWSER_DENIED");
            }
            return { title: "CDP OK", url: new URL(url).href };
          } finally {
            network.authorize(undefined);
          }
        },
        async fill(ref, text, _signal, authorize) {
          authorize?.("https://human.example/doc", text);
          return { title: "Filled", url: "https://human.example/doc" };
        },
        async close() {},
      };
    },
  };
  const browser = new DesktopBrowser(f.runtime.desktopVisits, {
    managedDriver: syntheticDriver,
  });
  f.runtime.desktopVisits.browser = browser;
  const grantRecord = {
    grantId: randomUUID(),
    targetId: randomUUID(),
    agentId: "agent-0",
    origin: "https://single.example",
    roomEpoch,
  };
  browser.change("browser-grant", grantRecord);

  const makeDesktopCtx = (extra = {}) => {
    const ctx = f.runtime.makeContext("agent-0", DESKTOP_CONVERSATION, {
      visitId: visit.visitId,
      unified: true,
      current: () => true,
      tools: [DESKTOP_BROWSER_CONTROL],
      controller: new AbortController(),
    });
    ctx.inputEpoch = 1;
    Object.assign(ctx, extra);
    return ctx;
  };

  // 1. Single approval covers BOTH preflight AND synthetic CDP network fetch (even when input URL omits trailing slash).
  const singleCtx = makeDesktopCtx();
  await assert.rejects(
    f.runtime.callTool(singleCtx, DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://single.example",
      grantId: grantRecord.grantId,
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  assert.equal(httpRequests.length, 0);
  const pending = singleCtx.disclosureRequest;
  assert.equal(pending?.request?.args?.url, "https://single.example/");
  assert.equal(pending?.request?.args?.action, "navigate");
  f.runtime.grant({
    approvalId: pending.approvalId,
    agentId: "agent-0",
    conversation: DESKTOP_CONVERSATION,
    ids: pending.records,
    requestId: pending.requestId,
  });
  const okSingle = await f.runtime.callTool(
    singleCtx,
    DESKTOP_BROWSER_CONTROL,
    {
      action: "navigate",
      url: "https://single.example",
      grantId: grantRecord.grantId,
    },
  );
  assert.equal(okSingle.title, "CDP OK");
  assert.deepEqual(httpRequests, ["https://single.example/"]);
  assert.equal(
    singleCtx.disclosureRequest,
    undefined,
    "single approval must complete navigation without requesting a second approval",
  );

  // 2. Server-verified current human message URL authorizes read-only navigate without approval,
  // while unverified requestEventId and write actions (fill) remain blocked.
  const humanCtx = makeDesktopCtx({
    desktopHumanMessages: new Map([
      ["admin-msg-1", "请帮我看一下 https://human.example/doc 这篇文章"],
    ]),
  });
  await assert.rejects(
    f.runtime.callTool(humanCtx, DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://human.example/doc",
      requestEventId: "spoofed-msg-id",
      grantId: grantRecord.grantId,
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  const okHuman = await f.runtime.callTool(humanCtx, DESKTOP_BROWSER_CONTROL, {
    action: "navigate",
    url: "https://human.example/doc",
    requestEventId: "admin-msg-1",
    grantId: grantRecord.grantId,
  });
  assert.equal(okHuman.title, "CDP OK");
  assert.deepEqual(httpRequests, [
    "https://single.example/",
    "https://human.example/doc",
  ]);
  await assert.rejects(
    f.runtime.callTool(humanCtx, DESKTOP_BROWSER_CONTROL, {
      action: "fill",
      ref: "input-1",
      text: "body write",
      grantId: grantRecord.grantId,
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );

  // 3. Redirect hop to an unapproved URL is rejected by synthetic CDP hop-by-hop check (0 HTTP requests to redirect target).
  nextRedirectUrl = "https://redirected.example/secret";
  await assert.rejects(
    f.runtime.callTool(humanCtx, DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://human.example/doc",
      requestEventId: "admin-msg-1",
      grantId: grantRecord.grantId,
    }),
    /DESKTOP_BROWSER_DENIED/,
  );
  assert.ok(!httpRequests.includes("https://redirected.example/secret"));
  assert.equal(cdpSent.at(-1)?.method, "Fetch.failRequest");
  assert.equal(cdpSent.at(-1)?.params?.errorReason, "BlockedByClient");
});

test("authenticated unified @desktop turn (runDesktopTurn) wires presented administrator messages into desktopHumanMessages without manual ctx injection", async (t) => {
  const f = setupFull(t);
  const agent = f.runtime.agent("agent-0");
  f.runtime.config.desktopHome.enabled = true;
  f.runtime.config.desktopHome.toolRoles = ["agent-0"];
  f.runtime.config.desktopHome.browserControl = { enabled: true };
  agent.tools.push(DESKTOP_BROWSER_CONTROL);
  agent.network.autonomous = false;
  agent.network.publicUrls = [];

  const roomEpoch = randomUUID();
  const visit = { agentId: "agent-0", visitId: randomUUID() };
  const host = f.runtime.desktopVisits;
  host.client = { id: "unified-desktop-client", close() {} };
  host.connected = () => true;
  host.live = {
    room: { epoch: roomEpoch },
    visits: new Map([["agent-0", visit]]),
    here: () => [{ id: "agent-0" }],
    say: () => ({ status: "published" }),
    close() {},
  };
  host.notify = () => {};

  const navigated = [];
  const filled = [];
  const fakeDriver = {
    async open() {
      return {
        async navigate(url, _signal, authorize) {
          authorize?.(url, undefined, "network");
          navigated.push(url);
          return { title: "Unified Human Guide", url };
        },
        async fill(ref, text, _signal, authorize) {
          authorize?.("https://unified-human.example/guide", text);
          filled.push({ ref, text });
          return {
            title: "Filled",
            url: "https://unified-human.example/guide",
          };
        },
        async close() {},
      };
    },
  };
  const browser = new DesktopBrowser(host, { managedDriver: fakeDriver });
  host.browser = browser;
  const grantRecord = {
    grantId: randomUUID(),
    targetId: randomUUID(),
    agentId: "agent-0",
    origin: "https://unified-human.example",
    roomEpoch,
  };
  browser.change("browser-grant", grantRecord);

  // Archive an authenticated administrator message containing a public URL and load it through real opening messages.
  const published = host.archive.publish({
    actor: DESKTOP_ADMINISTRATOR,
    speakerType: "administrator",
    speaker: "管理员",
    text: "请只读看一下 https://unified-human.example/guide 的内容",
    now: f.runtime.now(),
    present: ["agent-0"],
    identities: { "agent-0": "10000" },
    targets: ["agent-0"],
    attachments: [],
    turnId: randomUUID(),
  });
  const pendingMessages = host.archive.pending("agent-0", published.messageId);
  assert.equal(pendingMessages.length, 1);

  let forgedError = null;
  let fillError = null;
  let navResult = null;
  const backend = f.runtime.backendConnections.adapter(agent);
  backend.runDesktop = async ({ prompt, socialContextToken }) => {
    const turnCtx = f.runtime.capabilities.get(socialContextToken);
    assert.ok(
      turnCtx,
      "unified desktop turn must register live capability ctx",
    );
    // Extract the presented administrator message id directly from the prompt delivered to the model.
    assert.match(prompt, /https:\/\/unified-human\.example\/guide/);
    const presentedId = pendingMessages[0].id;
    assert.ok(prompt.includes(presentedId));

    // 1. Forged / non-current requestEventId is rejected (0 navigations).
    try {
      await f.runtime.callTool(turnCtx, DESKTOP_BROWSER_CONTROL, {
        action: "navigate",
        url: "https://unified-human.example/guide",
        requestEventId: "forged-not-presented",
        grantId: grantRecord.grantId,
      });
    } catch (error) {
      forgedError = error;
    }
    assert.equal(navigated.length, 0);

    // 2. Presented authenticated administrator message ID authorizes read-only navigate (1 navigation).
    navResult = await f.runtime.callTool(turnCtx, DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://unified-human.example/guide",
      requestEventId: presentedId,
      grantId: grantRecord.grantId,
    });

    // 3. Write action (fill) on the SAME URL still requires autonomous network or exact grant (0 fills).
    try {
      await f.runtime.callTool(turnCtx, DESKTOP_BROWSER_CONTROL, {
        action: "fill",
        ref: "input-1",
        text: "attempt write",
        grantId: grantRecord.grantId,
      });
    } catch (error) {
      fillError = error;
    }
  };

  await runDesktopTurn(
    host,
    {
      actor: "agent-0",
      kind: "chat",
      desktopUnified: true,
      startedAt: f.runtime.now(),
      people: [{ id: "agent-0", name: agent.name }],
      messages: pendingMessages,
      events: [{ kind: "message", speaker: "administrator" }],
      isCurrent: () => true,
    },
    new AbortController().signal,
  );

  assert.match(forgedError?.message || "", /AUTONOMOUS_NETWORK_REQUIRED/);
  assert.equal(navResult?.title, "Unified Human Guide");
  assert.deepEqual(navigated, ["https://unified-human.example/guide"]);
  assert.match(fillError?.message || "", /AUTONOMOUS_NETWORK_REQUIRED/);
  assert.equal(filled.length, 0);
});

test("legacy static @desktop HTTP browser driver enforces canonical per-hop role authorization across redirects", async (t) => {
  const f = setupFull(t);
  const agent = f.runtime.agent("agent-0");
  f.runtime.config.desktopHome.enabled = true;
  f.runtime.config.desktopHome.toolRoles = ["agent-0"];
  f.runtime.config.desktopHome.browserControl = { enabled: true };
  agent.tools.push(DESKTOP_BROWSER_CONTROL);
  agent.network.autonomous = false;
  agent.network.publicUrls = ["https://approved.example/start"];

  const roomEpoch = randomUUID();
  const visit = { agentId: "agent-0", visitId: randomUUID() };
  const host = f.runtime.desktopVisits;
  host.client = { id: "legacy-desktop-client", close() {} };
  host.connected = () => true;
  host.live = {
    room: { epoch: roomEpoch },
    visits: new Map([["agent-0", visit]]),
    here: () => [{ id: "agent-0" }],
    close() {},
  };
  host.notify = () => {};

  // Build the REAL createDesktopBrowserDriver with a lightweight stub Playwright page
  // and synthetic request broker so every redirect hop exercises the real broker() loop.
  const fetchedUrls = [];
  let redirectTarget = "https://approved.example/unapproved-hop";
  let routeHandler;
  const fakePage = {
    _url: "about:blank",
    url() {
      return this._url;
    },
    mainFrame() {
      return "main-frame";
    },
    async goto(rendered) {
      this._url = rendered;
      let fulfilled = false;
      await routeHandler({
        request: () => ({
          url: () => rendered,
          method: () => "GET",
          isNavigationRequest: () => true,
          frame: () => "main-frame",
          resourceType: () => "document",
        }),
        async fulfill() {
          fulfilled = true;
        },
        async abort() {},
      });
      return { ok: () => fulfilled };
    },
    async evaluate() {
      return { title: "Static OK", text: "Redirected Body", elements: [] };
    },
  };
  const fakeLaunch = async () => ({
    async newContext() {
      return {
        async route(_pat, handler) {
          routeHandler = handler;
        },
        async routeWebSocket() {},
        async newPage() {
          return fakePage;
        },
        on() {},
      };
    },
    async close() {},
  });

  const legacyDriver = createDesktopBrowserDriver({
    launch: fakeLaunch,
    validate: async () => ({ addresses: ["93.184.216.34"] }),
    request: async (url) => {
      fetchedUrls.push(url.href);
      if (url.href === "https://approved.example/start")
        return { redirect: redirectTarget };
      return {
        contentType: "text/html; charset=utf-8",
        buffer: Buffer.from(
          "<html><title>Static OK</title><body>ok</body></html>",
        ),
      };
    },
  });

  const browser = new DesktopBrowser(host, { driver: legacyDriver });
  host.browser = browser;
  const grantRecord = {
    roomEpoch,
    grantId: randomUUID(),
    agentId: "agent-0",
    origin: "https://approved.example",
  };
  browser.change("browser-grant", grantRecord);

  const makeLegacyCtx = (extra = {}) => {
    const ctx = f.runtime.makeContext("agent-0", DESKTOP_CONVERSATION, {
      visitId: visit.visitId,
      unified: false,
      current: () => true,
      tools: [DESKTOP_BROWSER_CONTROL],
      controller: new AbortController(),
    });
    ctx.inputEpoch = 1;
    Object.assign(ctx, extra);
    return ctx;
  };

  // 1. Same-origin 302 redirect to an unapproved URL is rejected BEFORE DNS/HTTP fetch of the target hop.
  await assert.rejects(
    f.runtime.callTool(makeLegacyCtx(), DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://approved.example/start",
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  assert.deepEqual(fetchedUrls, ["https://approved.example/start"]);
  assert.ok(
    !fetchedUrls.includes("https://approved.example/unapproved-hop"),
    "unapproved same-origin redirect hop must have 0 HTTP requests",
  );

  // 2. Cross-origin 302 redirect is rejected with DESKTOP_BROWSER_DENIED (0 HTTP requests to foreign origin).
  redirectTarget = "https://foreign.example/escape";
  await assert.rejects(
    f.runtime.callTool(makeLegacyCtx(), DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://approved.example/start",
    }),
    /DESKTOP_BROWSER_DENIED/,
  );
  assert.ok(!fetchedUrls.includes("https://foreign.example/escape"));

  // 3. Human-message requestEventId authorizes initial URL only, NOT an unapproved redirect hop.
  redirectTarget = "https://approved.example/unapproved-human-hop";
  const humanCtx = makeLegacyCtx({
    desktopHumanMessages: new Map([
      ["legacy-admin-1", "请看 https://approved.example/start"],
    ]),
  });
  agent.network.publicUrls = [];
  await assert.rejects(
    f.runtime.callTool(humanCtx, DESKTOP_BROWSER_CONTROL, {
      action: "navigate",
      url: "https://approved.example/start",
      requestEventId: "legacy-admin-1",
    }),
    /AUTONOMOUS_NETWORK_REQUIRED/,
  );
  assert.ok(
    !fetchedUrls.includes("https://approved.example/unapproved-human-hop"),
  );

  // 4. When the redirect target IS ALSO explicitly authorized (e.g. listed in network.publicUrls),
  // the static browser completes the redirect and returns the observation.
  redirectTarget = "https://approved.example/allowed-hop";
  agent.network.publicUrls = [
    "https://approved.example/start",
    "https://approved.example/allowed-hop",
  ];
  const okRedirect = await f.runtime.callTool(
    makeLegacyCtx(),
    DESKTOP_BROWSER_CONTROL,
    {
      action: "navigate",
      url: "https://approved.example/start",
    },
  );
  assert.equal(okRedirect.title, "Static OK");
  assert.equal(okRedirect.url, "https://approved.example/allowed-hop");
  assert.ok(fetchedUrls.includes("https://approved.example/allowed-hop"));
  await browser.clear();
});

test("Qzone approval binds resolved recursive operations sources, publishes once after approval, and rejects newly upgraded protected ancestry", async (t) => {
  const f = setupFull(t);
  const mem = f.store.bind("agent-0");
  const qzonePosts = [];
  f.runtime.transports.get("qq-0").qzonePost = async (payload) => {
    qzonePosts.push(payload);
    return { confirmed: true, tid: "tid-" + qzonePosts.length };
  };

  const opsEvent = mem.append({
    dedupe: "qz-recursive-ops",
    conversation: "@work:fixture",
    kind: "message.received",
    direction: "in",
    body: "运维记录",
    payload: { protectedOperations: true },
  });
  const ordinaryEvent = mem.append({
    dedupe: "qz-ordinary-sibling",
    conversation: "group:20000",
    kind: "message.received",
    direction: "in",
    body: "普通群消息",
    payload: { trustedInput: true },
  });
  const derivedDiary = mem.diaryWrite(
    {
      title: "引用运维与普通消息的日记",
      body: "整理笔记",
      evidence: [opsEvent.id, ordinaryEvent.id],
    },
    "ai-diary",
    { conversation: "@subject" },
  );

  // 1. Draft with recursive operations evidence enters awaiting_approval and publishes ONCE when approved.
  mem.setState("@subject", { disclosureTaint: [] });
  const ctx1 = context(f.runtime, "agent-0", "@subject");
  ctx1.privateRead.add(derivedDiary.id);
  const pending1 = await f.runtime.callTool(ctx1, "qzone_post", {
    requestId: "qz-rec-1",
    content: "整理完今天的小记。",
  });
  assert.equal(pending1.status, "awaiting_approval");
  assert.equal(qzonePosts.length, 0);

  const [listed1] = f.runtime.qzoneApprovals.list();
  const approved1 = await f.runtime.qzoneApprovals.act({
    approvalId: listed1.approvalId,
    agentId: "agent-0",
    digest: listed1.digest,
    action: "approve",
  });
  assert.equal(approved1.status, "sent");
  assert.equal(qzonePosts.length, 1);
  // Second approval on the same draft must be rejected (delivered strictly once).
  await assert.rejects(
    f.runtime.qzoneApprovals.act({
      approvalId: listed1.approvalId,
      agentId: "agent-0",
      digest: listed1.digest,
      action: "approve",
    }),
    /QZONE_APPROVAL_CLOSED/,
  );
  assert.equal(qzonePosts.length, 1);

  // 2. Second draft queued, then ordinaryEvent is upgraded to protectedOperations before approval -> MUST REJECT.
  const ctx2 = context(f.runtime, "agent-0", "@subject");
  ctx2.privateRead.add(derivedDiary.id);
  const pending2 = await f.runtime.callTool(ctx2, "qzone_post", {
    requestId: "qz-rec-2",
    content: "第二条待审说说。",
  });
  assert.equal(pending2.status, "awaiting_approval");
  const listed2 = f.runtime.qzoneApprovals
    .list()
    .find((row) => row.approvalId === pending2.approvalId);

  mem.db
    .prepare("UPDATE events SET payload=? WHERE agent_id=? AND id=?")
    .run(
      JSON.stringify({ trustedInput: true, protectedOperations: true }),
      "agent-0",
      ordinaryEvent.id,
    );

  await assert.rejects(
    f.runtime.qzoneApprovals.act({
      approvalId: listed2.approvalId,
      agentId: "agent-0",
      digest: listed2.digest,
      action: "approve",
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(qzonePosts.length, 1);
});

test("persisted cross-table long chain, cyclic references, and fresh session recovery enforce explicit protected-source denial with zero side effects", async (t) => {
  const f = setupFull(t);
  const mem = f.store.bind("agent-0");

  // 1. Persisted cyclic diary references (A <-> B) without protected ancestry never hang or block.
  const cycleA = mem.diaryWrite(
    { title: "循环日记 A", body: "普通内容 A" },
    "ai-diary",
    { conversation: "@subject" },
  );
  const cycleB = mem.diaryWrite(
    { title: "循环日记 B", body: "普通内容 B", evidence: [cycleA.id] },
    "ai-diary",
    { conversation: "@subject" },
  );
  mem.db
    .prepare("UPDATE diaries SET metadata=? WHERE agent_id=? AND id=?")
    .run(JSON.stringify({ evidence: [cycleB.id] }), "agent-0", cycleA.id);

  mem.setState("@subject", { disclosureTaint: [cycleA.id] });
  const recoveredCycle = context(f.runtime, "agent-0", "@subject");
  assert.equal(restrictedSources(f.runtime, recoveredCycle).restricted, false);

  // 2. Persisted cross-table chain: event(protectedOperations) -> diary -> work_note -> intention -> self_candidate.
  const opsRoot = mem.append({
    dedupe: "chain-ops-root",
    conversation: "@work:chain",
    kind: "message.received",
    direction: "in",
    body: "运维输出",
    payload: { protectedOperations: true },
  });
  const chainDiary = mem.diaryWrite(
    { title: "链日记", body: "派生", evidence: [opsRoot.id] },
    "ai-diary",
    { conversation: "@subject" },
  );
  const chainNote = mem.identity.saveNote(
    {
      body: "链笔记",
      uncertainty: "待核实",
      evidence: [chainDiary.id],
      status: "open",
    },
    "@subject",
    f.runtime.now(),
  );
  const chainIntent = {
    id: randomUUID(),
    revision: 1,
    status: "waiting",
    target: "group:20000",
    topic: "链意图",
    reason: "test",
    evidence: [chainNote.id],
    createdAt: f.runtime.now(),
    expiresAt: f.runtime.now() + 60000,
  };
  mem.identity.put("intentions", chainIntent);
  const chainCandidate = {
    id: randomUUID(),
    status: "pending",
    body: "链候选",
    evidence: [chainIntent.id],
    createdAt: f.runtime.now(),
  };
  mem.identity.put("self_candidates", chainCandidate);

  // Persist ONLY the leaf self_candidate ID in disclosureTaint, then recover in a fresh context.
  mem.setState("@subject", { disclosureTaint: [chainCandidate.id] });
  const recovered = context(f.runtime, "agent-0", "@subject");
  const state = restrictedSources(f.runtime, recovered);
  assert.equal(state.restricted, true);
  assert.deepEqual(state.reasons, ["operations"]);

  const roomBefore = await f.runtime.callTool(recovered, "room_read", {});
  assert.equal(roomBefore.capabilities.publish, false);
  await assert.rejects(
    f.runtime.callTool(recovered, "room_publish", {
      identityGeneration: roomBefore.identityGeneration,
      requestId: "chain-blocked-pub",
      slot: "intro",
      expectedItemRevision: 0,
      title: "跨表受限",
      body: "不应落盘",
      source: "original-text",
    }),
    (err) =>
      err instanceof HomeSourceDenied &&
      err.message === "HOME_SOURCE_DENIED" &&
      err.reason === "protected-source" &&
      Array.isArray(err.details) &&
      err.details.includes("operations"),
  );
  // Zero side effects: room slot remains empty and no deliveries were created.
  const roomAfter = await f.runtime.callTool(recovered, "room_read", {});
  assert.equal(roomAfter.items.intro ?? null, null);
  assert.equal(
    f.store.db.prepare("SELECT count(*) AS n FROM deliveries").get().n,
    0,
  );
});

test("derived archived peer-Qzone records and automatic session handoff retain provenance/audience and surface soft notice without blocking", async (t) => {
  const f = setupFull(t);
  const mem = f.store.bind("agent-0");

  const peerRecord = mem.append({
    dedupe: "peer-qzone-handoff-1",
    conversation: "group:20000",
    kind: "external.read",
    direction: "internal",
    senderId: "30001",
    body: "好友空间旧说说正文",
    payload: {
      protectedPeerQzoneTargets: ["30001"],
      source: { targetUserId: "30001" },
    },
  });
  const derivedDiary = mem.diaryWrite(
    {
      title: "看到好友空间后的随想",
      body: "记录一下自己的想法",
      evidence: [peerRecord.id],
    },
    "ai-diary",
    { conversation: "@subject" },
  );

  // Reading the derived diary surfaces the soft notice while keeping unrelated actions unblocked.
  const ctx = context(f.runtime, "agent-0", "@subject");
  const readDerived = await f.runtime.callTool(ctx, "memory_read", {
    id: derivedDiary.id,
  });
  assert.match(readDerived.notice || "", new RegExp(PEER_QZONE_NOTICE));
  const searched = await f.runtime.callTool(ctx, "memory_search", {
    query: "看到好友空间后的随想",
  });
  assert.match(searched.notice || "", new RegExp(PEER_QZONE_NOTICE));
  assert.equal(restrictedSources(f.runtime, ctx).restricted, false);

  // Evidence-only derived event (no direct protectedPeerQzoneTargets on its own payload)
  // MUST also retain audience and PEER_QZONE_NOTICE through sourceHandoff, chatHandoff(replay),
  // and ContextLifecycle.prepare().
  const evidenceOnlyDerived = mem.append({
    dedupe: "peer-qzone-evidence-only-derived",
    conversation: "group:20000",
    kind: "external.read",
    direction: "internal",
    senderId: "30001",
    body: "仅保留证据引用的衍生摘要",
    payload: { evidence: [peerRecord.id] },
  });

  // Automatic session handoff preserves provenance/audience and surfaces the soft notice
  // even when only the evidence-only derived record is retained.
  rememberSources(mem, "group:20000", [
    {
      id: evidenceOnlyDerived.id,
      conversation: "group:20000",
      direction: "internal",
    },
  ]);
  const handoff = sourceHandoff(mem, "group:20000");
  const handedSource = handoff.sources.find(
    (s) => s.id === evidenceOnlyDerived.id,
  );
  assert.ok(handedSource);
  assert.deepEqual(handedSource.protectedPeerQzoneTargets, ["30001"]);
  assert.match(handedSource.notice || "", new RegExp(PEER_QZONE_NOTICE));
  assert.match(handoff.notice || "", new RegExp(PEER_QZONE_NOTICE));

  // Replay projection in chatHandoff() and full ContextLifecycle.prepare() opening prompt
  // preserve protectedPeerQzoneTargets and PEER_QZONE_NOTICE for the evidence-only derived record.
  const fullHandoff = f.runtime.contexts.handoff("agent-0", "group:20000");
  const projected = chatHandoff(fullHandoff, { replay: true });
  const projectedSource = projected.continuity.sources.find(
    (s) => s.id === evidenceOnlyDerived.id,
  );
  assert.ok(projectedSource);
  assert.deepEqual(projectedSource.protectedPeerQzoneTargets, ["30001"]);
  assert.match(projectedSource.notice || "", new RegExp(PEER_QZONE_NOTICE));
  assert.match(
    projected.continuity.notice || "",
    new RegExp(PEER_QZONE_NOTICE),
  );

  mem.append({
    dedupe: "group-chat-for-replay-1",
    conversation: "group:20000",
    kind: "message.received",
    direction: "in",
    status: "observed",
    senderId: "30001",
    body: "最近怎么样",
    payload: { segments: [{ type: "text", data: { text: "最近怎么样" } }] },
  });
  // Simulate a prior retired session so ContextLifecycle.prepare() runs the real
  // chatHandoff(handoff, { replay: true }) opening projection path.
  mem.setState("group:20000", {
    readThroughSeq: evidenceOnlyDerived.seq,
    seenThroughSeq: evidenceOnlyDerived.seq,
    session: { id: "old-session", backendType: "codex" },
  });
  f.runtime.contexts.retire("agent-0", "group:20000", "test-replay");
  const groupCtx = context(f.runtime, "agent-0", "group:20000");
  const backend = f.runtime.backendConnections.adapter(
    f.runtime.agent("agent-0"),
  );
  const prepared = f.runtime.contexts.prepare(
    groupCtx,
    backend,
    ["message"],
    [],
  );
  assert.match(prepared.prompt || "", /程序交接状态：\{.*"continuity":/);
  assert.match(prepared.prompt || "", new RegExp(PEER_QZONE_NOTICE));
  assert.match(prepared.prompt || "", /protectedPeerQzoneTargets/);
});

test("model-exported tool discovery specs match synced network, profile, qzone, and desktop browser policy wording", async (t) => {
  const f = setupFull(t);
  const agent = f.runtime.agent("agent-0");
  agent.behavior.actions.profile = true;
  agent.behavior.actions.qzone = true;
  agent.tools.push(
    DESKTOP_BROWSER_CONTROL,
    "web_fetch",
    "qq_profile_update",
    "qzone_post",
  );

  // @world (desktopUnified=true) exports the updated DESKTOP_BROWSER_CONTROL description.
  const worldSpecs = toolSpecs([DESKTOP_BROWSER_CONTROL], {
    desktopUnified: true,
    context: false,
  });
  const worldBrowser = worldSpecs.find(
    (s) => s.name === DESKTOP_BROWSER_CONTROL,
  );
  assert.ok(worldBrowser);
  assert.match(worldBrowser.description, /network\.publicUrls/);
  assert.match(worldBrowser.description, /requestEventId/);
  assert.match(worldBrowser.description, /只读 navigate\/observe/);
  assert.match(worldBrowser.description, /fill 或触发 POST 的 click/);
  assert.match(worldBrowser.description, /普通聊天与个人日记不阻断联网/);
  const worldNavigateBranch = (
    worldBrowser.inputSchema.anyOf ||
    worldBrowser.inputSchema.oneOf ||
    []
  ).find((branch) => branch?.properties?.action?.const === "navigate");
  assert.ok(
    worldNavigateBranch?.properties?.requestEventId,
    "desktop_browser_control navigate schema must expose requestEventId",
  );

  // Non-unified DESKTOP_BROWSER_CONTROL spec matches the same read-only publicUrls, requestEventId, and write rule.
  const legacyBrowserSpecs = toolSpecs([DESKTOP_BROWSER_CONTROL], {
    desktopUnified: false,
    context: false,
  });
  const legacyBrowser = legacyBrowserSpecs.find(
    (s) => s.name === DESKTOP_BROWSER_CONTROL,
  );
  assert.ok(legacyBrowser);
  assert.match(legacyBrowser.description, /requestEventId/);
  assert.match(legacyBrowser.description, /只读 navigate\/observe/);
  assert.match(legacyBrowser.description, /fill 或触发 POST 的 click/);
  const legacyNavigateBranch = (
    legacyBrowser.inputSchema.anyOf ||
    legacyBrowser.inputSchema.oneOf ||
    []
  ).find((branch) => branch?.properties?.action?.const === "navigate");
  assert.ok(
    legacyNavigateBranch?.properties?.requestEventId,
    "legacy desktop_browser_control navigate schema must expose requestEventId",
  );

  // @world / privateMail DESKTOP_ROLE_MAIL specs align with ordinary chat/desktop observation non-blocking wording.
  const worldMailSpec = toolSpecs([DESKTOP_ROLE_MAIL], {
    worldMail: true,
    context: false,
  })[0];
  const privateMailSpec = toolSpecs([DESKTOP_ROLE_MAIL], {
    privateMail: true,
    context: false,
  })[0];
  assert.match(worldMailSpec.description, /读过普通聊天或桌面观察不阻断嘱托/);
  assert.match(privateMailSpec.description, /读过普通聊天或桌面观察不阻断嘱托/);

  // @subject and private:<owner> formal scopedCatalog export synced web_fetch, qq_profile_update, and qzone_post specs.
  for (const conv of ["@subject", "private:30000"]) {
    const ctx = context(f.runtime, "agent-0", conv);
    ctx.allowedTools = ["web_fetch", "qq_profile_update", "qzone_post"];
    const catalog = scopedCatalog(f.runtime, ctx, {
      names: ["web_fetch", "qq_profile_update", "qzone_post"],
    });
    const byName = new Map(catalog.tools.map((s) => [s.name, s.description]));

    const webFetch = byName.get("web_fetch") || "";
    assert.doesNotMatch(webFetch, /回想自己的普通群聊认知/);
    assert.match(webFetch, /普通聊天、个人日记或好友 QQ 空间归档/);
    assert.match(webFetch, /AUTONOMOUS_NETWORK_REQUIRED/);

    const profileUpdate = byName.get("qq_profile_update") || "";
    assert.doesNotMatch(profileUpdate, /仅回想自己的普通群聊认知/);
    assert.match(profileUpdate, /普通聊天、个人日记或好友 QQ 空间归档/);
    assert.match(profileUpdate, /私聊或群聊的附件图片仍须明确披露授权/);

    const qzonePost = byName.get("qzone_post") || "";
    assert.doesNotMatch(qzonePost, /仅回想自己的普通群聊认知/);
    assert.match(qzonePost, /普通聊天、个人日记或好友 QQ 空间归档/);
    assert.match(
      qzonePost,
      /仅受保护运维或私有仓库来源会返回 awaiting_approval/,
    );
    assert.match(qzonePost, /受保护工作与私密社交来源直接拒绝/);
  }
});

test("VoiceTranscription blocks recursive protected ancestry in disclosureTaint and content-addressed audio before external ASR", async (t) => {
  const f = setupFull(t);
  const agent = f.runtime.agent("agent-0");
  const backendCfg = f.runtime.config.backends.find(
    (b) => b.id === agent.backendId,
  );
  backendCfg.toolServers.push({
    id: "asr-srv",
    command: "fake",
    args: [],
    allowedTools: ["transcribe"],
    env: {},
    headers: {},
  });
  agent.voice.asr = {
    enabled: true,
    serverId: "asr-srv",
    tool: "transcribe",
    audioArgument: "audio",
    mimeArgument: "mime",
    arguments: {},
    maxBytes: 1024 * 1024,
    maxSeconds: 60,
    maxPerHour: 10,
    timeoutMs: 5000,
  };
  const mem = f.store.bind("agent-0");
  const vt = new VoiceTranscription(f.runtime);

  // Ordinary chat/diary taint does NOT block ASR.
  const ordinaryEvt = mem.append({
    dedupe: "asr-ordinary-1",
    conversation: "group:20000",
    kind: "message.received",
    direction: "in",
    status: "observed",
    senderId: "30001",
    body: "普通消息",
    payload: {},
  });
  mem.setState("group:20000", { disclosureTaint: [ordinaryEvt.id] });
  assert.equal(vt.blocked(agent, "group:20000"), null);

  // 2-hop recursive protected operations ancestor in disclosureTaint blocks ASR.
  const deepOps = mem.append({
    dedupe: "asr-deep-ops",
    conversation: "@subject",
    kind: "external.read",
    direction: "internal",
    body: "运维敏感输出",
    payload: { protectedOperations: true },
  });
  const middleNote = mem.append({
    dedupe: "asr-middle-note",
    conversation: "@subject",
    kind: "external.read",
    direction: "internal",
    body: "中间衍生记录",
    payload: { evidence: [deepOps.id] },
  });
  mem.setState("group:20000", { disclosureTaint: [middleNote.id] });
  assert.equal(vt.blocked(agent, "group:20000"), "VOICE_TRANSCRIPTION_DENIED");

  // Clear conversation taint; a voice event carrying recursive protected operations ancestry
  // must be blocked BEFORE triggering ANY QQ download (get_record) or external ASR call.
  mem.setState("group:20000", { disclosureTaint: [] });
  const protectedVoiceEvent = mem.append({
    dedupe: "asr-protected-voice-msg",
    conversation: "group:20000",
    kind: "message.received",
    direction: "in",
    status: "observed",
    senderId: "30001",
    body: "[语音]",
    payload: {
      evidence: [middleNote.id],
      segments: [{ type: "record", data: { file: "ops.wav" } }],
    },
  });
  let downloadCalls = 0;
  let asrCalls = 0;
  f.runtime.voices = {
    async fromMessage(_agentId, event, _idx, _limits, getRecord) {
      downloadCalls++;
      await getRecord?.({ file: "ops.wav" });
      return {
        id: "audio-hash-recursive",
        duration: 2,
        bytes: 128,
        sourceEventId:
          event.id === protectedVoiceEvent.id ? middleNote.id : middleNote.id,
      };
    },
    read() {
      return { data: "AAAA", mimeType: "audio/wav" };
    },
  };
  f.runtime.backendConnections.adapter(agent).external = {
    async call() {
      asrCalls++;
      return { text: "should not run" };
    },
  };
  const observedProtected = vt.observe(
    agent,
    {
      kind: "message.received",
      conversation: "group:20000",
      senderId: "30001",
      segments: [{ type: "record", data: { file: "ops.wav" } }],
    },
    protectedVoiceEvent,
  );
  assert.equal(observedProtected, null);
  await vt.run({
    key: "agent-0|" + protectedVoiceEvent.id,
    agentId: "agent-0",
    conversation: "group:20000",
    eventId: protectedVoiceEvent.id,
    seq: protectedVoiceEvent.seq,
    senderId: "30001",
    controller: new AbortController(),
  });
  assert.equal(
    downloadCalls,
    0,
    "protected voice event must be rejected before QQ audio download",
  );
  assert.equal(asrCalls, 0);

  // Post-download re-check still catches content-addressed cached audio retaining protected ancestry
  // even when the new voice event itself has clean metadata.
  const voiceEvent = mem.append({
    dedupe: "asr-voice-msg",
    conversation: "group:20000",
    kind: "message.received",
    direction: "in",
    status: "observed",
    senderId: "30001",
    body: "[语音]",
    payload: { segments: [{ type: "record", data: { file: "a.wav" } }] },
  });
  f.runtime.voices = {
    async fromMessage() {
      return {
        id: "audio-hash-recursive",
        duration: 2,
        bytes: 128,
        sourceEventId: middleNote.id,
      };
    },
    read() {
      return { data: "AAAA", mimeType: "audio/wav" };
    },
  };
  await vt.run({
    key: "agent-0|" + voiceEvent.id,
    agentId: "agent-0",
    conversation: "group:20000",
    eventId: voiceEvent.id,
    seq: voiceEvent.seq,
    senderId: "30001",
    controller: new AbortController(),
  });
  assert.equal(asrCalls, 0);
});

test("App local recall (app_record and app_history) enforces deep multi-hop protected ancestry upgrades", async (t) => {
  const f = setupFull(t);
  const agent = f.runtime.agent("agent-0");
  agent.apps.enabled = true;
  agent.apps.platforms = ["zhihu"];
  agent.tools.push("app_record", "app_history");
  const mem = f.store.bind("agent-0");
  const cases = [
    {
      name: "operations",
      upgrade: { protectedOperations: true },
    },
    {
      name: "private-repository",
      upgrade: { protectedRepositories: ["org/deep-secret"] },
    },
    {
      name: "social-private",
      upgrade: {
        protectedSocialSources: [socialMarker(SOCIAL_VISIT, SOCIAL_MSG)],
      },
    },
  ];
  for (const c of cases) {
    const deepAncestor = mem.append({
      dedupe: `app-deep-ancestor-${c.name}`,
      conversation: "group:20000",
      kind: "message.received",
      direction: "in",
      status: "observed",
      senderId: "30001",
      body: "最初普通消息",
      payload: {},
    });
    const middleEvent = mem.append({
      dedupe: `app-middle-event-${c.name}`,
      conversation: "group:20000",
      kind: "external.read",
      direction: "internal",
      body: "中间引用记录",
      payload: { evidence: [deepAncestor.id] },
    });
    const appObs = mem.append({
      dedupe: `app-obs-deep-${c.name}`,
      conversation: "group:20000",
      kind: "app.observation",
      direction: "internal",
      status: "observed",
      body: "知乎文章标题",
      payload: {
        app: {
          platform: "zhihu",
          kind: "article",
          title: "知乎文章标题",
          text: "公开正文内容",
          source: { eventId: middleEvent.id, conversation: "group:20000" },
        },
      },
      origin: "app-browser",
    });

    const beforeCtx = context(f.runtime, "agent-0", "group:20000");
    beforeCtx.allowedTools = ["app_record", "app_history"];
    const okRead = await f.runtime.callTool(beforeCtx, "app_record", {
      recordId: appObs.id,
      offset: 0,
    });
    assert.equal(okRead.recordId, appObs.id);

    // Upgrade the 2-hop deep ancestor to a protected source.
    mem.db
      .prepare("UPDATE events SET payload=? WHERE agent_id=? AND id=?")
      .run(JSON.stringify(c.upgrade), "agent-0", deepAncestor.id);

    const afterCtx = context(f.runtime, "agent-0", "group:20000");
    afterCtx.allowedTools = ["app_record", "app_history"];
    await assert.rejects(
      f.runtime.callTool(afterCtx, "app_record", {
        recordId: appObs.id,
        offset: 0,
      }),
      /RECALL_SOURCE_NOT_ALLOWED/,
      `${c.name}: app_record must block deep protected ancestor`,
    );
    await assert.rejects(
      f.runtime.callTool(afterCtx, "app_history", { offset: 0 }),
      /RECALL_SOURCE_NOT_ALLOWED/,
      `${c.name}: app_history must block deep protected ancestor`,
    );

    // Reset ancestor back to neutral before next case so app_history doesn't trip on prior case's row.
    mem.db
      .prepare("UPDATE events SET payload=? WHERE agent_id=? AND id=?")
      .run("{}", "agent-0", deepAncestor.id);
  }
});
