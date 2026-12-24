import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { config, fixture, context } from "./helpers.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { OneBot } from "../src/transport/onebot.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { gif } from "./gif-fixture.mjs";
import path from "node:path";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { FileStore } from "../src/tools/files.mjs";
import { createHash } from "node:crypto";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const OWNER = "private:30000";

function setup(t, actions = { profile: true }) {
  const cfg = config(2);
  cfg.agents[0].ownerIds = ["30000"];
  cfg.agents[0].allow.users.push("30001");
  cfg.agents[0].subject = { enabled: true };
  cfg.agents[0].behavior.actions = actions;
  cfg.agents[0].tools.push("qq_profile_read", "qq_profile_update");
  const f = fixture(t, {
    cfg: validateConfig(cfg),
    // App-image provenance tests must run within the configured browsing hours.
    clock: () => new Date("2026-08-05T04:00:00.000Z"),
  });
  f.runtime.media = new MediaAssetStore(path.join(f.root, "images"));
  const calls = [];
  const transport = f.runtime.transports.get("qq-0");
  transport.profile = async () => ({ nickname: "旧昵称", signature: "旧签名" });
  transport.updateProfile = async (change) => {
    calls.push(change);
    if (transport.failure) throw transport.failure;
    return { confirmed: true };
  };
  return {
    ...f,
    calls,
    transport,
    ctx: context(f.runtime, "agent-0", OWNER),
    mem: f.store.bind("agent-0"),
  };
}
const update = (f, args, ctx = f.ctx) =>
  f.runtime.callTool(ctx, "qq_profile_update", args);

test("profile tools default off and only appear in an owner's private chat", async (t) => {
  const cfg = config(1);
  cfg.agents[0].ownerIds = ["30000"];
  cfg.agents[0].tools.push("qq_profile_read", "qq_profile_update");
  const { runtime } = fixture(t, { cfg: validateConfig(cfg) }),
    a = runtime.agent("agent-0"),
    ctx = context(runtime, "agent-0", OWNER);
  assert.equal(a.behavior.actions.profile, false);
  assert.equal(a.behavior.actions.profileMaxPerDay, 3);
  assert(!runtime.toolsFor(a, OWNER).includes("qq_profile_update"));
  ctx.allowedTools = [...runtime.toolsFor(a, OWNER), "qq_profile_update"];
  assert.throws(
    () => scopedCatalog(runtime, ctx, { names: ["qq_profile_update"] }),
    /TOOL_DISABLED/,
  );
  await assert.rejects(
    runtime.callTool(ctx, "qq_profile_update", {
      requestId: "off",
      nickname: "新名字",
    }),
    /TOOL_DISABLED/,
  );
  a.behavior.actions.profile = true;
  assert(runtime.toolsFor(a, OWNER).includes("qq_profile_update"));
  assert(runtime.toolsFor(a, OWNER).includes("qq_profile_read"));
  assert(runtime.toolsFor(a, "@subject").includes("qq_profile_update"));
  for (const elsewhere of ["group:20000", "private:30001", "@work:x"])
    assert(!runtime.toolsFor(a, elsewhere).includes("qq_profile_update"));
});

test("non-owner chats cannot change the profile even with a stale catalogue", async (t) => {
  const f = setup(t);
  for (const conversation of ["group:20000", "private:30001"]) {
    const ctx = context(f.runtime, "agent-0", conversation);
    ctx.allowedTools = ["qq_profile_update"];
    await assert.rejects(
      update(f, { requestId: "x:" + conversation, nickname: "坏名字" }, ctx),
      /TOOL_DISABLED/,
    );
  }
  assert.equal(f.calls.length, 0);
});

test("schema takes exactly one single-line field and no caller identity", async (t) => {
  const f = setup(t);
  for (const args of [
    { requestId: "none" },
    { requestId: "two", nickname: "甲", signature: "乙" },
    { requestId: "newline", nickname: "第一行\n第二行" },
    { requestId: "long", nickname: "长".repeat(25) },
    { requestId: "blank", signature: "   " },
    { requestId: "bad-media", mediaId: "../etc/passwd" },
    { requestId: "who", nickname: "甲", agentId: "agent-1" },
  ])
    await assert.rejects(update(f, args));
  assert.equal(f.calls.length, 0);
});

test("reads the current profile and confirms nickname and signature changes once", async (t) => {
  const f = setup(t);
  assert.deepEqual(await f.runtime.callTool(f.ctx, "qq_profile_read", {}), {
    accountId: "10000",
    nickname: "旧昵称",
    signature: "旧签名",
  });
  const nick = await update(f, { requestId: "n1", nickname: " 新昵称 " });
  assert.equal(nick.status, "sent");
  assert.equal(nick.actionConfirmed, true);
  await update(f, { requestId: "s1", signature: "今天也很开心" });
  assert.deepEqual(f.calls, [
    { nickname: "新昵称" },
    { signature: "今天也很开心" },
  ]);
  const duplicate = await update(f, { requestId: "n1", nickname: "新昵称" });
  assert.equal(duplicate.duplicate, true);
  assert.equal(f.calls.length, 2);
  const confirmed = f.mem.db
    .prepare(
      "SELECT body,payload FROM events WHERE kind='action.confirmed' ORDER BY seq",
    )
    .all();
  assert.deepEqual(
    confirmed.map((r) => r.body),
    ["[修改昵称] 新昵称", "[修改签名] 今天也很开心"],
  );
  assert.equal(JSON.parse(confirmed[0].payload).actionKind, "profile");
});

test("avatar uses only static images from the role's own library", async (t) => {
  const f = setup(t);
  const saved = f.runtime.media.put("agent-0", png, "image/png", {
    saved: true,
    conversation: "@subject",
  });
  await assert.rejects(
    update(f, { requestId: "missing", mediaId: "a".repeat(64) }),
    /MEDIA_NOT_FOUND/,
  );
  const foreign = f.runtime.media.put(
    "agent-1",
    gif([{ color: 2 }]),
    "image/gif",
  );
  await assert.rejects(
    update(f, { requestId: "foreign", mediaId: foreign.id }),
    /MEDIA_NOT_FOUND/,
  );
  const animated = f.runtime.media.put(
    "agent-0",
    gif([{}, { color: 1 }]),
    "image/gif",
    { conversation: OWNER },
  );
  await assert.rejects(
    update(f, { requestId: "gif", mediaId: animated.id }),
    /PROFILE_AVATAR_INVALID/,
  );
  const result = await update(f, { requestId: "a1", mediaId: saved.id });
  assert.equal(result.status, "sent");
  assert.equal(f.calls.length, 1);
  assert(Buffer.isBuffer(f.calls[0].image));
  assert.deepEqual(f.calls[0].image, png);
});

test("images seen in other chats need a disclosure grant before becoming the avatar, while ordinary chat reads do not block own avatars", async (t) => {
  const f = setup(t);
  const groupImg = f.runtime.media.put("agent-0", png, "image/png", {
    saved: true,
    conversation: "group:20000",
    sourceEventId: "evt-group",
  });
  await assert.rejects(
    update(f, {
      requestId: "group-avatar-blocked",
      mediaId: groupImg.id,
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
  // Reading unrelated ordinary chat history does not block using an allowed own avatar.
  f.ctx.privateRead.add("evt-unrelated-chat");
  const ownImg = f.runtime.media.put(
    "agent-0",
    Buffer.concat([png, Buffer.from("own")]),
    "image/png",
    {
      saved: true,
      conversation: "@subject",
    },
  );
  const ok = await update(f, {
    requestId: "own-avatar-ok",
    mediaId: ownImg.id,
  });
  assert.equal(ok.status, "sent");
  assert.equal(f.calls.length, 1);
  // Explicit console disclosure grant bound to this exact image authorizes uploading it as the avatar.
  await assert.rejects(
    update(f, {
      requestId: "group-avatar-blocked-again",
      mediaId: groupImg.id,
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  const pendingGroup = f.ctx.disclosureRequest;
  assert.equal(pendingGroup?.request?.tool, "qq_profile_update");
  assert.equal(pendingGroup?.request?.args?.mediaId, groupImg.id);
  f.runtime.grant({
    approvalId: pendingGroup.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: pendingGroup.records,
    requestId: pendingGroup.requestId,
  });
  const granted = await update(f, {
    requestId: "group-avatar-granted",
    mediaId: groupImg.id,
  });
  assert.equal(granted.status, "sent");
  assert.equal(f.calls.length, 2);
  // Genuinely protected images and protected-operations contexts remain blocked.
  const protectedImg = f.runtime.media.put(
    "agent-0",
    Buffer.concat([png, Buffer.from("ops")]),
    "image/png",
    {
      saved: true,
      conversation: "@subject",
      protectedOperations: true,
    },
  );
  await assert.rejects(
    update(f, { requestId: "leak", mediaId: protectedImg.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  f.ctx.privateRead.add("operations:fixture");
  await assert.rejects(
    update(f, { requestId: "ops-avatar", mediaId: ownImg.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 2);
});

test("credentials, proactive intents and scheduled runs cannot change the profile", async (t) => {
  const f = setup(t);
  await assert.rejects(
    update(f, {
      requestId: "secret",
      signature: "sk-" + "a".repeat(40),
    }),
    /SENSITIVE_OUTPUT_BLOCKED/,
  );
  for (const extra of [
    { activeIntentId: "intent-1" },
    { intentOnly: true },
    { scheduleRunId: "run-1" },
  ]) {
    const ctx = Object.assign(context(f.runtime, "agent-0", OWNER), extra);
    await assert.rejects(
      update(
        f,
        { requestId: "ctx:" + Object.keys(extra)[0], nickname: "甲" },
        ctx,
      ),
      /PROFILE_ORDINARY_TURN_REQUIRED/,
    );
  }
  assert.equal(f.calls.length, 0);
});

test("daily budget counts every attempt across fields", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 2 });
  await update(f, { requestId: "d1", nickname: "一" });
  f.transport.failure = Object.assign(Error("ONEBOT_REJECTED"), {});
  await assert.rejects(
    update(f, { requestId: "d2", signature: "二" }),
    /DELIVERY_FAILED/,
  );
  f.transport.failure = null;
  await assert.rejects(
    update(f, { requestId: "d3", nickname: "三" }),
    /PROFILE_RATE_LIMITED/,
  );
  assert.equal(f.calls.length, 2);
});

test("an unknown change blocks another request for the same field only", async (t) => {
  const f = setup(t);
  f.transport.failure = Error("ONEBOT_HTTP_ERROR");
  await assert.rejects(
    update(f, { requestId: "u1", nickname: "可能已改" }),
    /DELIVERY_UNKNOWN/,
  );
  f.transport.failure = null;
  await assert.rejects(
    update(f, { requestId: "u2", nickname: "再改一次" }),
    /PROFILE_UPDATE_UNCONFIRMED/,
  );
  await assert.rejects(
    update(f, { requestId: "u1", nickname: "可能已改" }),
    /DELIVERY_ALREADY_ATTEMPTED_UNKNOWN/,
  );
  const ok = await update(f, { requestId: "u3", signature: "签名不受影响" });
  assert.equal(ok.status, "sent");
  assert.equal(f.calls.length, 2);
});

test("gateway without profile support reports PROFILE_UNSUPPORTED", async (t) => {
  const f = setup(t);
  f.transport.failure = Object.assign(Error("ONEBOT_REJECTED"), {
    reason: "ACTION_UNSUPPORTED",
  });
  await assert.rejects(
    update(f, { requestId: "unsupported", nickname: "甲" }),
    /PROFILE_UNSUPPORTED/,
  );
});

test("OneBot maps profile changes to NapCat actions and rejects failed results", async () => {
  const requests = [];
  let reply = { status: "ok", retcode: 0, data: null };
  const bot = new OneBot(
    { accountId: "10000", httpUrl: "http://gateway" },
    {
      fetchImpl: async (url, init) => {
        requests.push({
          action: String(url).split("/").pop(),
          body: JSON.parse(init.body),
        });
        return new Response(JSON.stringify(reply));
      },
    },
  );
  await bot.updateProfile({ nickname: "新昵称" });
  await bot.updateProfile({ signature: "新签名" });
  await bot.updateProfile({ image: Buffer.from("abc") });
  assert.deepEqual(requests, [
    { action: "set_qq_profile", body: { nickname: "新昵称" } },
    { action: "set_self_longnick", body: { longNick: "新签名" } },
    { action: "set_qq_avatar", body: { file: "base64://YWJj" } },
  ]);
  reply = { status: "ok", retcode: 0, data: { result: 1, errMsg: "x" } };
  await assert.rejects(
    bot.updateProfile({ nickname: "甲" }),
    /ONEBOT_REJECTED/,
  );
  reply = { status: "failed", retcode: 1404, message: "不支持的 API" };
  await assert.rejects(bot.updateProfile({ nickname: "甲" }), (e) => {
    assert.equal(e.reason, "ACTION_UNSUPPORTED");
    return true;
  });
  reply = {
    status: "ok",
    retcode: 0,
    data: { user_id: 10000, nickname: "我", long_nick: "签名" },
  };
  assert.deepEqual(await bot.profile(), { nickname: "我", signature: "签名" });
  reply = {
    status: "ok",
    retcode: 0,
    data: { user_id: 99999, nickname: "别人" },
  };
  await assert.rejects(bot.profile(), /QQ_ACCOUNT_MISMATCH/);
});

test("free time can change the profile without counting as a contact", async (t) => {
  const f = setup(t);
  const ctx = context(f.runtime, "agent-0", "@subject");
  const before = structuredClone(f.mem.state("@subject"));
  const result = await update(
    f,
    { requestId: "idle-1", nickname: "空闲改名" },
    ctx,
  );
  assert.equal(result.status, "sent");
  assert.deepEqual(f.calls, [{ nickname: "空闲改名" }]);
  const after = f.mem.state("@subject");
  assert.equal(after.lastContactAt, before.lastContactAt);
  assert.deepEqual(after.contacts || [], before.contacts || []);
  // Ordinary QQ messages stay unavailable in free time.
  await assert.rejects(
    f.runtime.callTool(ctx, "qq_send", { requestId: "idle-msg", text: "嗨" }),
  );
});

test("free-time chat avatars still need a grant, while ordinary chat recollections allow nickname, signature and own avatars", async (t) => {
  const f = setup(t);
  const ctx = context(f.runtime, "agent-0", "@subject");
  const fromChat = f.runtime.media.put("agent-0", png, "image/png", {
    saved: true,
    conversation: OWNER,
    sourceEventId: "evt-owner",
  });
  await assert.rejects(
    update(f, { requestId: "idle-avatar", mediaId: fromChat.id }, ctx),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
  const fresh = context(f.runtime, "agent-0", "@subject");
  fresh.privateRead.add("evt-group-message");
  fresh.privateRead.add("context:@subject");
  assert.equal(
    (await update(f, { requestId: "idle-nick", nickname: "晴天鱼" }, fresh))
      .status,
    "sent",
  );
  assert.equal(
    (
      await update(
        f,
        { requestId: "idle-sign", signature: "今天心情很好" },
        fresh,
      )
    ).status,
    "sent",
  );
  const ownAvatar = f.runtime.media.put(
    "agent-0",
    Buffer.concat([png, Buffer.from("subject-avatar")]),
    "image/png",
    { saved: true, conversation: "@subject" },
  );
  assert.equal(
    (
      await update(
        f,
        { requestId: "idle-own-avatar", mediaId: ownAvatar.id },
        fresh,
      )
    ).status,
    "sent",
  );
  fresh.privateRead.add("operations:fixture");
  await assert.rejects(
    update(f, { requestId: "idle-ops", signature: "受限内容" }, fresh),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 3);
});

test("free-time profile changes respect quiet hours", async (t) => {
  const f = setup(t);
  const a = f.runtime.agent("agent-0");
  a.subject.reviewInSilence = true;
  a.silence = [
    {
      start: "00:00",
      end: "23:59",
      days: [0, 1, 2, 3, 4, 5, 6],
      timezone: "UTC",
    },
  ];
  const ctx = context(f.runtime, "agent-0", "@subject");
  await assert.rejects(
    update(f, { requestId: "quiet", nickname: "安静时段" }, ctx),
    /QUIET_HOURS/,
  );
  assert.equal(f.calls.length, 0);
});

test("owner private-chat attachments need explicit public disclosure grant before becoming avatar, including legacy top-level provenance", async (t) => {
  const f = setup(t);
  const ownerEvent = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "message.received",
    direction: "in",
    status: "observed",
    senderId: "30000",
    body: "[图片]",
    payload: { segments: [{ type: "image", data: {} }] },
    dedupe: "owner-avatar-evt",
  });
  const ownerImg = f.runtime.media.put("agent-0", png, "image/png", {
    saved: true,
    conversation: OWNER,
    sourceEventId: ownerEvent.id,
    sourceType: "image",
  });
  await assert.rejects(
    update(f, { requestId: "owner-chat-avatar-denied", mediaId: ownerImg.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);

  // Legacy top-level provenance with only sourceEventId (no sources[] or conversation) still resolves the chat origin.
  const legacyBytes = Buffer.concat([png, Buffer.from("legacy-top-level")]);
  const legacy = f.runtime.media.put("agent-0", legacyBytes, "image/png", {
    saved: true,
    sourceEventId: ownerEvent.id,
  });
  await assert.rejects(
    update(f, { requestId: "legacy-avatar-denied", mediaId: legacy.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);

  // Non-chat public-origin artifacts (e.g. generated image) and ordinary chat reads remain allowed.
  f.ctx.privateRead.add("evt-unrelated-ordinary-chat");
  const generated = f.runtime.media.put(
    "agent-0",
    Buffer.concat([png, Buffer.from("gen")]),
    "image/png",
    {
      saved: true,
      conversation: OWNER,
      sourceType: "generated-image",
      generatedBy: "codex-native-image",
    },
  );
  const okGen = await update(f, {
    requestId: "gen-avatar-ok",
    mediaId: generated.id,
  });
  assert.equal(okGen.status, "sent");
  assert.equal(f.calls.length, 1);

  // Explicit exact-image console grant authorizes the owner private-chat attachment as public avatar.
  await assert.rejects(
    update(f, { requestId: "owner-chat-avatar-pending", mediaId: ownerImg.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  const pendingOwner = f.ctx.disclosureRequest;
  assert.equal(pendingOwner?.request?.tool, "qq_profile_update");
  assert.equal(pendingOwner?.request?.args?.action, "public-avatar");
  assert.equal(pendingOwner?.request?.args?.agentId, "agent-0");
  assert.equal(pendingOwner?.request?.args?.mediaId, ownerImg.id);
  assert.equal(
    pendingOwner?.request?.args?.sha256,
    createHash("sha256").update(png).digest("hex"),
  );
  f.runtime.grant({
    approvalId: pendingOwner.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: pendingOwner.records,
    requestId: pendingOwner.requestId,
  });
  const okGranted = await update(f, {
    requestId: "owner-chat-avatar-granted",
    mediaId: ownerImg.id,
  });
  assert.equal(okGranted.status, "sent");
  assert.equal(f.calls.length, 2);
});

test("public avatar approval binds to exact image (mediaId + sha256 + sources): sibling image in same chat event and expanded scope stay blocked", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 10 });
  const sharedEvent = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "message.received",
    direction: "in",
    status: "observed",
    senderId: "30000",
    body: "[图片][图片]",
    payload: {
      segments: [
        { type: "image", data: {} },
        { type: "image", data: {} },
      ],
    },
    dedupe: "owner-two-images",
  });
  const bytesA = Buffer.concat([png, Buffer.from("image-A")]);
  const bytesB = Buffer.concat([png, Buffer.from("image-B")]);
  const imgA = f.runtime.media.put("agent-0", bytesA, "image/png", {
    saved: true,
    conversation: OWNER,
    sourceEventId: sharedEvent.id,
    sourceType: "image",
    sourceIndex: 0,
  });
  const imgB = f.runtime.media.put("agent-0", bytesB, "image/png", {
    saved: true,
    conversation: OWNER,
    sourceEventId: sharedEvent.id,
    sourceType: "image",
    sourceIndex: 1,
  });

  // 1. Request avatar with image A -> blocked with exact-image disclosure request.
  await assert.rejects(
    update(f, { requestId: "avatar-A-1", mediaId: imgA.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  const pendingA = f.ctx.disclosureRequest;
  assert.equal(pendingA?.request?.tool, "qq_profile_update");
  assert.equal(pendingA?.request?.args?.action, "public-avatar");
  assert.equal(pendingA?.request?.args?.agentId, "agent-0");
  assert.equal(pendingA?.request?.args?.mediaId, imgA.id);
  assert.equal(
    pendingA?.request?.args?.sha256,
    createHash("sha256").update(bytesA).digest("hex"),
  );
  assert.deepEqual(
    pendingA?.request?.args?.sources,
    [imgA.id, sharedEvent.id, `${sharedEvent.id}#image:0`].sort(),
  );

  // 2. Approve ONLY image A -> image A uploads, while image B from the SAME chat event is STILL blocked (0 uploads for B).
  f.runtime.grant({
    approvalId: pendingA.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: pendingA.records,
    requestId: pendingA.requestId,
  });
  const okA = await update(f, { requestId: "avatar-A-ok", mediaId: imgA.id });
  assert.equal(okA.status, "sent");
  assert.equal(f.calls.length, 1);

  await assert.rejects(
    update(f, { requestId: "avatar-B-denied", mediaId: imgB.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 1);
  assert.notEqual(f.ctx.disclosureRequest?.requestId, pendingA.requestId);

  // 3. Expanding image A's source scope invalidates the prior exact-image grant and requires fresh approval.
  f.runtime.media.put("agent-0", bytesA, "image/png", {
    saved: true,
    conversation: "group:20000",
    sourceEventId: "evt-extra-group",
    sourceType: "image",
  });
  await assert.rejects(
    update(f, { requestId: "avatar-A-expanded", mediaId: imgA.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 1);
  assert.deepEqual(
    f.ctx.disclosureRequest?.request?.args?.sources,
    [
      "evt-extra-group",
      imgA.id,
      sharedEvent.id,
      `${sharedEvent.id}#image:0`,
    ].sort(),
  );
});

test("trusted QQ recall notice arriving while an approved avatar is queued blocks transport upload", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 10 });
  const msgEvent = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    messageId: "msg-recall-avatar-1",
    senderId: "30000",
    body: "[图片]",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      segments: [{ type: "image", data: {} }],
    },
    dedupe: "owner-recalled-avatar-msg",
  });
  const bytes = Buffer.concat([png, Buffer.from("recalled-in-queue")]);
  const avatar = f.runtime.media.put("agent-0", bytes, "image/png", {
    saved: true,
    conversation: OWNER,
    sourceEventId: msgEvent.id,
    sourceType: "image",
  });

  // Approve this exact avatar first.
  await assert.rejects(
    update(f, { requestId: "recalled-preflight", mediaId: avatar.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  const pending = f.ctx.disclosureRequest;
  f.runtime.grant({
    approvalId: pending.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: pending.records,
    requestId: pending.requestId,
  });

  // Block the delivery queue behind a nickname change, queue the approved avatar, then record a trusted QQ recall notice.
  let releaseFirst;
  const firstEntered = new Promise((resolve) => {
    const orig = f.transport.updateProfile;
    f.transport.updateProfile = async (change) => {
      if (change.nickname === "queue-blocker") {
        resolve();
        await new Promise((r) => {
          releaseFirst = r;
        });
      }
      return orig(change);
    };
  });
  const first = update(f, {
    requestId: "recall-blocker",
    nickname: "queue-blocker",
  });
  await firstEntered;
  const queuedAvatar = update(f, {
    requestId: "recalled-avatar-upload",
    mediaId: avatar.id,
  });

  const recallEvt = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "message.recalled",
    direction: "in",
    status: "observed",
    origin: "live",
    senderId: "30000",
    body: "[消息已撤回]",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      targetMessageId: "msg-recall-avatar-1",
    },
    dedupe: "owner-recall-notice-1",
  });
  f.mem.db
    .prepare(
      "INSERT INTO event_links(agent_id,connection_id,conversation,source_seq,relation,target_message_id) VALUES(?,?,?,?,?,?)",
    )
    .run(
      "agent-0",
      "qq-0",
      OWNER,
      recallEvt.seq,
      "recall-notice",
      "msg-recall-avatar-1",
    );

  releaseFirst();
  await first;
  await assert.rejects(queuedAvatar, /RECALL_SOURCE_NOT_ALLOWED/);
  assert.equal(
    f.calls.filter((call) => call.image).length,
    0,
    "recalled source event must prevent queued avatar upload",
  );
});

test("formal independent public App images work as avatars without approval, while mixed-source and unknown-origin legacy records stay blocked", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 10 });
  const agent = f.runtime.agent("agent-0");
  agent.apps.enabled = true;
  agent.apps.platforms = ["zhihu"];
  agent.files.enabled = true;
  agent.files.download = true;
  agent.tools.push("app_image", "file_download");
  const appBytes = Buffer.concat([png, Buffer.from("independent-app-img")]);
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  f.runtime.files.download = async () => ({
    buffer: appBytes,
    name: "public-cover.png",
  });

  // 1. Formal app_image on an independent public App observation in OWNER private chat -> uploads directly without disclosure grant.
  const appRecord = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "公开文章封面",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "公开文章封面",
        images: ["https://cdn.example/public-cover.png"],
      },
    },
    origin: "app-browser",
    dedupe: "public-app-avatar-obs",
  });
  f.ctx.allowedTools = [
    ...f.runtime.toolsFor(agent, OWNER),
    "app_image",
    "file_download",
  ];
  const savedApp = await f.runtime.callTool(f.ctx, "app_image", {
    recordId: appRecord.id,
    index: 0,
  });
  const okApp = await update(f, {
    requestId: "app-avatar-ok",
    mediaId: savedApp.mediaId,
  });
  assert.equal(okApp.status, "sent");
  assert.equal(f.calls.length, 1);

  // 2. Mixed-source image (same bytes ALSO seen as a private chat attachment) -> conservatively blocked (0 extra uploads).
  f.runtime.media.put("agent-0", appBytes, "image/png", {
    saved: true,
    conversation: OWNER,
    sourceEventId: "evt-mixed-chat-source",
    sourceType: "image",
  });
  await assert.rejects(
    update(f, {
      requestId: "app-avatar-mixed-blocked",
      mediaId: savedApp.mediaId,
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 1);

  // 3. App image whose appRecordId came from a chat share card (app.source present) -> blocked (0 extra uploads).
  const chatSharedApp = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "群聊分享卡片",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "群聊分享卡片",
        source: { conversation: "group:20000", eventId: "evt-share-card" },
        images: ["https://cdn.example/shared.png"],
      },
    },
    origin: "app-browser",
    dedupe: "chat-shared-app-obs",
  });
  const chatAppBytes = Buffer.concat([png, Buffer.from("chat-shared-app")]);
  const chatAppImg = f.runtime.media.put("agent-0", chatAppBytes, "image/png", {
    saved: true,
    kind: "app-image",
    appRecordId: chatSharedApp.id,
    conversation: OWNER,
  });
  await assert.rejects(
    update(f, { requestId: "chat-app-blocked", mediaId: chatAppImg.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 1);

  // 4. Legacy unknown-origin media (no conversation, no sources, no verified public origin) -> blocked (0 extra uploads).
  const unknownLegacy = f.runtime.media.put(
    "agent-0",
    Buffer.concat([png, Buffer.from("unknown-legacy-origin")]),
    "image/png",
    { saved: true },
  );
  await assert.rejects(
    update(f, {
      requestId: "unknown-legacy-blocked",
      mediaId: unknownLegacy.id,
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 1);
});

test("App-derived cover images bind full live App/chat provenance, enforce recall precedence over grants, and detect late FileStore QQ sources", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 10 });
  const agent = f.runtime.agent("agent-0");
  agent.apps.enabled = true;
  agent.apps.platforms = ["zhihu"];
  agent.files.enabled = true;
  agent.files.download = true;
  agent.tools.push("app_image", "file_download");
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  f.ctx.allowedTools = [
    ...f.runtime.toolsFor(agent, OWNER),
    "app_image",
    "file_download",
  ];

  // 1. App cover derived from a chat share card: approval binds the resolved chat event ID;
  // adding a new source to the App record invalidates the prior grant (0 uploads).
  const chatCardEvt = f.mem.append({
    connectionId: "qq-0",
    conversation: "group:20000",
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    messageId: "msg-app-card-recall-1",
    senderId: "30001",
    body: "[分享卡片]",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      segments: [],
    },
    dedupe: "app-card-origin-chat",
  });
  const secondChatEvt = f.mem.append({
    connectionId: "qq-0",
    conversation: "group:20000",
    kind: "message.received",
    direction: "in",
    status: "observed",
    senderId: "30001",
    body: "追加上下文",
    payload: {},
    dedupe: "app-card-extra-chat",
  });
  const cardAppObs = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "来自群卡片的文章",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "来自群卡片的文章",
        source: { conversation: "group:20000", eventId: chatCardEvt.id },
        images: ["https://cdn.example/card-cover.png"],
      },
    },
    origin: "app-browser",
    dedupe: "card-app-obs-1",
  });
  const cardBytes = Buffer.concat([png, Buffer.from("card-app-cover")]);
  f.runtime.files.download = async () => ({
    buffer: cardBytes,
    name: "card-cover.png",
  });
  const savedCardCover = await f.runtime.callTool(f.ctx, "app_image", {
    recordId: cardAppObs.id,
    index: 0,
  });

  await assert.rejects(
    update(f, { requestId: "card-cover-1", mediaId: savedCardCover.mediaId }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  const pendingCard = f.ctx.disclosureRequest;
  assert.ok(
    pendingCard?.records?.includes(chatCardEvt.id),
    "approval binding must include chat origin traced through App record",
  );
  f.runtime.grant({
    approvalId: pendingCard.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: pendingCard.records,
    requestId: pendingCard.requestId,
  });

  // Mutate the App record to add a second chat source -> prior grant MUST be invalidated (0 uploads).
  const expandedPayload = {
    app: {
      ok: true,
      origin: "app-browser",
      platform: "zhihu",
      title: "来自群卡片的文章",
      source: { conversation: "group:20000", eventId: chatCardEvt.id },
      evidence: [secondChatEvt.id],
      images: ["https://cdn.example/card-cover.png"],
    },
  };
  f.mem.db
    .prepare("UPDATE events SET payload=? WHERE agent_id=? AND id=?")
    .run(JSON.stringify(expandedPayload), "agent-0", cardAppObs.id);
  await assert.rejects(
    update(f, {
      requestId: "card-cover-after-expand",
      mediaId: savedCardCover.mediaId,
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
  assert.ok(f.ctx.disclosureRequest?.records?.includes(secondChatEvt.id));

  // 2. Approve the expanded App cover, enqueue it, then record a trusted QQ recall notice
  // on the original chat card event -> recall takes precedence over the granted approval (0 uploads).
  const pendingExpanded = f.ctx.disclosureRequest;
  f.runtime.grant({
    approvalId: pendingExpanded.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: pendingExpanded.records,
    requestId: pendingExpanded.requestId,
  });
  let releaseBlocker;
  const blockerEntered = new Promise((resolve) => {
    const orig = f.transport.updateProfile;
    f.transport.updateProfile = async (change) => {
      if (change.nickname === "card-queue-blocker") {
        resolve();
        await new Promise((r) => {
          releaseBlocker = r;
        });
      }
      return orig(change);
    };
  });
  const blocker = update(f, {
    requestId: "card-blocker",
    nickname: "card-queue-blocker",
  });
  await blockerEntered;
  const queuedCardCover = update(f, {
    requestId: "card-cover-queued-recall",
    mediaId: savedCardCover.mediaId,
  });
  const recallNotice = f.mem.append({
    connectionId: "qq-0",
    conversation: "group:20000",
    kind: "message.recalled",
    direction: "in",
    status: "observed",
    origin: "live",
    senderId: "30001",
    body: "[消息已撤回]",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      targetMessageId: "msg-app-card-recall-1",
    },
    dedupe: "card-recall-notice-1",
  });
  f.mem.db
    .prepare(
      "INSERT INTO event_links(agent_id,connection_id,conversation,source_seq,relation,target_message_id) VALUES(?,?,?,?,?,?)",
    )
    .run(
      "agent-0",
      "qq-0",
      "group:20000",
      recallNotice.seq,
      "recall-notice",
      "msg-app-card-recall-1",
    );
  releaseBlocker();
  await blocker;
  await assert.rejects(queuedCardCover, /RECALL_SOURCE_NOT_ALLOWED/);
  assert.equal(
    f.calls.filter((call) => call.image).length,
    0,
    "recalled original chat event traced via App record must override existing grant",
  );

  // 3. Independent public App image whose underlying FileStore record later gains a QQ source
  // while queued is caught live by pre-send validate (0 avatar uploads).
  const pubAppObs = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "独立公开封面",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "独立公开封面",
        images: ["https://cdn.example/independent-cover.png"],
      },
    },
    origin: "app-browser",
    dedupe: "pub-app-file-mutation",
  });
  const pubBytes = Buffer.concat([png, Buffer.from("independent-file-watch")]);
  f.runtime.files.download = async () => ({
    buffer: pubBytes,
    name: "independent-cover.png",
  });
  const savedPub = await f.runtime.callTool(f.ctx, "app_image", {
    recordId: pubAppObs.id,
    index: 0,
  });
  let releaseFileBlocker;
  const fileBlockerEntered = new Promise((resolve) => {
    const orig = f.transport.updateProfile;
    f.transport.updateProfile = async (change) => {
      if (change.nickname === "file-queue-blocker") {
        resolve();
        await new Promise((r) => {
          releaseFileBlocker = r;
        });
      }
      return orig(change);
    };
  });
  const fileBlocker = update(f, {
    requestId: "file-blocker",
    nickname: "file-queue-blocker",
  });
  await fileBlockerEntered;
  const queuedPub = update(f, {
    requestId: "pub-avatar-late-file-qq",
    mediaId: savedPub.mediaId,
  });
  // Add a QQ attachment source to the underlying FileStore entry while the avatar upload is queued.
  f.runtime.files.put(
    "agent-0",
    pubBytes,
    "independent-cover.png",
    agent.files,
    {
      kind: "qq-attachment",
      conversation: OWNER,
      eventId: "evt-late-file-qq-source",
    },
  );
  releaseFileBlocker();
  await fileBlocker;
  await assert.rejects(queuedPub, /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/);
  assert.equal(
    f.calls.filter((call) => call.image).length,
    0,
    "late QQ source added to underlying FileStore record must block avatar upload",
  );
});

test("all-public App continuation chains allow avatar upload without approval, while chat-ancestor and broken-parent App chains stay blocked", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 10 });
  const agent = f.runtime.agent("agent-0");
  agent.apps.enabled = true;
  agent.apps.platforms = ["zhihu"];
  agent.files.enabled = true;
  agent.files.download = true;
  agent.network.autonomous = true;
  agent.tools.push("app_read", "app_image", "file_download");
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  f.ctx.allowedTools = [
    ...f.runtime.toolsFor(agent, OWNER),
    "app_read",
    "app_image",
    "file_download",
  ];

  // 1. Formal App continuation read flow: public parent App record -> app_read child record (evidence=[parent]) -> app_image -> qq_profile_update.
  const parentPublicApp = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "公开热门列表项",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        key: "zhihu:post:1",
        url: "https://www.zhihu.com/question/1",
        title: "公开热门列表项",
      },
    },
    origin: "app-browser",
    dedupe: "public-parent-app-1",
  });
  const childBytes = Buffer.concat([
    png,
    Buffer.from("continued-public-cover"),
  ]);
  f.runtime.files.download = async () => ({
    buffer: childBytes,
    name: "continued-cover.png",
  });
  // Install a stub App adapter so formal app_read creates a real continuation child record with evidence: [parentPublicApp.id].
  f.runtime.apps = undefined;
  const { appService } = await import("../src/apps/tools.mjs");
  const svc = appService(f.runtime);
  // Keep the real per-hop authorization without making this fixture depend on DNS.
  const { resolveAppUrl } = await import("../src/apps/urls.mjs");
  svc.resolve = (url, options) =>
    resolveAppUrl(url, {
      ...options,
      validate: async (raw) => {
        assert.equal(raw, "https://www.zhihu.com/question/1");
        return { url: new URL(raw), addresses: ["93.184.216.34"] };
      },
    });
  svc.adapter = {
    async perform() {
      return {
        coverage: "detail",
        items: [
          {
            key: "zhihu:post:1",
            platform: "zhihu",
            title: "续读全文",
            text: "公开正文",
            url: "https://www.zhihu.com/question/1",
            images: ["https://cdn.example/continued-cover.png"],
            commentId: null,
          },
        ],
      };
    },
  };
  const continued = await f.runtime.callTool(f.ctx, "app_read", {
    recordId: parentPublicApp.id,
  });
  const childRecordId = continued.items?.[0]?.recordId || continued.recordId;
  assert.ok(childRecordId, "formal app_read must return a child recordId");
  const savedContinued = await f.runtime.callTool(f.ctx, "app_image", {
    recordId: childRecordId,
    index: 0,
  });
  const okContinued = await update(f, {
    requestId: "continued-public-avatar-ok",
    mediaId: savedContinued.mediaId,
  });
  assert.equal(okContinued.status, "sent");
  assert.equal(f.calls.length, 1);

  // 2. Continuation chain whose parent App record came from a chat event -> blocked (0 extra uploads).
  const chatParent = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "聊天卡片父记录",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "聊天卡片父记录",
        source: { conversation: "group:20000", eventId: "evt-parent-chat" },
      },
    },
    origin: "app-browser",
    dedupe: "chat-ancestor-parent-app",
  });
  const chatChild = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "续读子记录",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "续读子记录",
        evidence: [chatParent.id],
        images: ["https://cdn.example/chat-child.png"],
      },
    },
    origin: "app-browser",
    dedupe: "chat-ancestor-child-app",
  });
  const chatChildBytes = Buffer.concat([png, Buffer.from("chat-child-img")]);
  f.runtime.files.download = async () => ({
    buffer: chatChildBytes,
    name: "chat-child.png",
  });
  const savedChatChild = await f.runtime.callTool(f.ctx, "app_image", {
    recordId: chatChild.id,
    index: 0,
  });
  await assert.rejects(
    update(f, {
      requestId: "chat-ancestor-avatar-blocked",
      mediaId: savedChatChild.mediaId,
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 1);

  // 3. Continuation record referencing a missing/unverifiable parent ID -> conservatively blocked (0 extra uploads).
  const brokenChild = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "断链旧档",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "断链旧档",
        evidence: ["missing-parent-app-id"],
        images: ["https://cdn.example/broken-child.png"],
      },
    },
    origin: "app-browser",
    dedupe: "broken-parent-child-app",
  });
  const brokenBytes = Buffer.concat([png, Buffer.from("broken-child-img")]);
  f.runtime.files.download = async () => ({
    buffer: brokenBytes,
    name: "broken-child.png",
  });
  const savedBroken = await f.runtime.callTool(f.ctx, "app_image", {
    recordId: brokenChild.id,
    index: 0,
  });
  await assert.rejects(
    update(f, {
      requestId: "broken-parent-avatar-blocked",
      mediaId: savedBroken.mediaId,
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 1);
});

test("avatar approval key binds full sorted server provenance (including public App ancestors) and content-addressed App saves preserve all App origins", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 10 });
  const agent = f.runtime.agent("agent-0");
  agent.apps.enabled = true;
  agent.apps.platforms = ["zhihu"];
  agent.files.enabled = true;
  agent.files.download = true;
  agent.tools.push("app_image", "file_download");
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  f.ctx.allowedTools = [
    ...f.runtime.toolsFor(agent, OWNER),
    "app_image",
    "file_download",
  ];

  // 1. Adding a purely public App ancestor (without changing chat disclosure records)
  // still changes the full sorted provenance set and invalidates the old grant (0 uploads).
  const chatEvt = f.mem.append({
    connectionId: "qq-0",
    conversation: "group:20000",
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    messageId: "msg-dedup-recall-1",
    senderId: "30001",
    body: "[群卡片]",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      segments: [],
    },
    dedupe: "full-bound-chat-origin",
  });
  const publicAncestor = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "公开父观察",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "公开父观察",
      },
    },
    origin: "app-browser",
    dedupe: "full-bound-public-parent",
  });
  const coverApp = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "带聊天出处的封面",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "带聊天出处的封面",
        source: { conversation: "group:20000", eventId: chatEvt.id },
        images: ["https://cdn.example/same-bytes.png"],
      },
    },
    origin: "app-browser",
    dedupe: "full-bound-cover-app",
  });
  const sharedBytes = Buffer.concat([png, Buffer.from("dedup-app-bytes")]);
  f.runtime.files.download = async () => ({
    buffer: sharedBytes,
    name: "same-bytes.png",
  });
  const savedFirst = await f.runtime.callTool(f.ctx, "app_image", {
    recordId: coverApp.id,
    index: 0,
  });

  await assert.rejects(
    update(f, { requestId: "full-bound-1", mediaId: savedFirst.mediaId }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  const firstPending = f.ctx.disclosureRequest;
  assert.ok(firstPending?.request?.args?.sources?.includes(coverApp.id));
  assert.ok(firstPending?.request?.args?.sources?.includes(chatEvt.id));
  const firstRecords = [...firstPending.records];
  f.runtime.grant({
    approvalId: firstPending.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: firstPending.records,
    requestId: firstPending.requestId,
  });

  // Add a purely public App ancestor to coverApp: required chat disclosure records stay identical,
  // but full sorted server provenance changes -> prior grant MUST be invalidated (0 uploads).
  f.mem.db.prepare("UPDATE events SET payload=? WHERE agent_id=? AND id=?").run(
    JSON.stringify({
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "带聊天出处的封面",
        source: { conversation: "group:20000", eventId: chatEvt.id },
        evidence: [publicAncestor.id],
        images: ["https://cdn.example/same-bytes.png"],
      },
    }),
    "agent-0",
    coverApp.id,
  );
  await assert.rejects(
    update(f, {
      requestId: "full-bound-after-public-ancestor",
      mediaId: savedFirst.mediaId,
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
  const secondPending = f.ctx.disclosureRequest;
  assert.deepEqual(
    secondPending.records,
    firstRecords,
    "required disclosure records stayed the same while full provenance grew",
  );
  assert.notEqual(secondPending.requestId, firstPending.requestId);
  assert.ok(secondPending.request.args.sources.includes(publicAncestor.id));

  // 2. Saving IDENTICAL bytes again from an independent public App observation must accumulate
  // BOTH App record IDs without washing away the earlier chat-derived App origin or its recall status.
  const secondPublicApp = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "二次独立公开保存",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "二次独立公开保存",
        images: ["https://cdn.example/same-bytes-again.png"],
      },
    },
    origin: "app-browser",
    dedupe: "dedup-second-public-app",
  });
  const savedSecond = await f.runtime.callTool(f.ctx, "app_image", {
    recordId: secondPublicApp.id,
    index: 0,
  });
  assert.equal(savedSecond.mediaId, savedFirst.mediaId);
  const mergedMeta = f.runtime.media.metadata("agent-0", savedSecond.mediaId);
  assert.ok(mergedMeta.appRecordIds.includes(coverApp.id));
  assert.ok(mergedMeta.appRecordIds.includes(secondPublicApp.id));

  await assert.rejects(
    update(f, {
      requestId: "dedup-still-blocked",
      mediaId: savedSecond.mediaId,
    }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
  const mergedPending = f.ctx.disclosureRequest;
  assert.ok(mergedPending.request.args.sources.includes(coverApp.id));
  assert.ok(mergedPending.request.args.sources.includes(secondPublicApp.id));
  assert.ok(mergedPending.request.args.sources.includes(chatEvt.id));

  // Recalling the earlier chat event STILL blocks upload even after the second public App save.
  f.runtime.grant({
    approvalId: mergedPending.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: mergedPending.records,
    requestId: mergedPending.requestId,
  });
  const recallNotice = f.mem.append({
    connectionId: "qq-0",
    conversation: "group:20000",
    kind: "message.recalled",
    direction: "in",
    status: "observed",
    origin: "live",
    senderId: "30001",
    body: "[消息已撤回]",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      targetMessageId: "msg-dedup-recall-1",
    },
    dedupe: "dedup-recall-notice-1",
  });
  f.mem.db
    .prepare(
      "INSERT INTO event_links(agent_id,connection_id,conversation,source_seq,relation,target_message_id) VALUES(?,?,?,?,?,?)",
    )
    .run(
      "agent-0",
      "qq-0",
      "group:20000",
      recallNotice.seq,
      "recall-notice",
      "msg-dedup-recall-1",
    );
  await assert.rejects(
    update(f, {
      requestId: "dedup-recalled-blocked",
      mediaId: savedSecond.mediaId,
    }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(f.calls.length, 0);

  // 3. Two independent public App observations saving identical bytes accumulate BOTH appRecordIds
  // and remain directly usable as a public avatar without approval.
  const pubBytes = Buffer.concat([png, Buffer.from("two-public-apps")]);
  f.runtime.files.download = async () => ({
    buffer: pubBytes,
    name: "two-pub.png",
  });
  const pubApp1 = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "公开图1",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "公开图1",
        images: ["https://cdn.example/pub1.png"],
      },
    },
    origin: "app-browser",
    dedupe: "two-pub-app-1",
  });
  const pubApp2 = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "app.observation",
    direction: "internal",
    status: "observed",
    body: "公开图2",
    payload: {
      app: {
        ok: true,
        origin: "app-browser",
        platform: "zhihu",
        title: "公开图2",
        images: ["https://cdn.example/pub2.png"],
      },
    },
    origin: "app-browser",
    dedupe: "two-pub-app-2",
  });
  const savedPub1 = await f.runtime.callTool(f.ctx, "app_image", {
    recordId: pubApp1.id,
    index: 0,
  });
  const savedPub2 = await f.runtime.callTool(f.ctx, "app_image", {
    recordId: pubApp2.id,
    index: 0,
  });
  assert.equal(savedPub1.mediaId, savedPub2.mediaId);
  const pubMeta = f.runtime.media.metadata("agent-0", savedPub2.mediaId);
  assert.deepEqual(
    [...pubMeta.appRecordIds].sort(),
    [pubApp1.id, pubApp2.id].sort(),
  );
  const okBothPublic = await update(f, {
    requestId: "two-public-apps-ok",
    mediaId: savedPub2.mediaId,
  });
  assert.equal(okBothPublic.status, "sent");
  assert.equal(f.calls.length, 1);
});

test("queued avatar upload re-validates full latest media protection and scene sharing before transport send", async (t) => {
  const socialMarker =
    "social:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222";
  const cases = [
    {
      name: "protectedOperations",
      mutate: { protectedOperations: true },
      error:
        /RECALL_SOURCE_NOT_ALLOWED|PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
    },
    {
      name: "protectedRepositories",
      mutate: { protectedRepositories: ["org/secret"] },
      error:
        /RECALL_SOURCE_NOT_ALLOWED|PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
    },
    {
      name: "protectedSocialSources",
      mutate: { protectedSocialSources: [socialMarker] },
      error: /RECALL_SOURCE_NOT_ALLOWED|SOCIAL_SOURCE_DENIED/,
    },
    {
      name: "revokedHomeScene",
      mutate: {
        homeScene: {
          version: 1,
          ownerAgentId: "agent-0",
          identityGeneration: "stale-gen",
          layoutRevision: 1,
          tagline: null,
        },
      },
      error: /RECALL_SOURCE_NOT_ALLOWED|HOME_SOURCE_DENIED/,
    },
  ];
  for (const c of cases) {
    const f = setup(t, { profile: true, profileMaxPerDay: 10 });
    let releaseFirst;
    const firstEntered = new Promise((resolve) => {
      const orig = f.transport.updateProfile;
      f.transport.updateProfile = async (change) => {
        if (change.nickname === "blocker") {
          resolve();
          await new Promise((r) => {
            releaseFirst = r;
          });
        }
        return orig(change);
      };
    });
    const imgBytes = Buffer.concat([png, Buffer.from("queued-" + c.name)]);
    const avatar = f.runtime.media.put("agent-0", imgBytes, "image/png", {
      saved: true,
      conversation: "@subject",
    });
    const first = update(f, {
      requestId: `blocker-${c.name}`,
      nickname: "blocker",
    });
    await firstEntered;
    const queuedAvatar = update(f, {
      requestId: `avatar-${c.name}`,
      mediaId: avatar.id,
    });
    // Upgrade the stored media object while the avatar upload is queued behind the first delivery.
    f.runtime.media.put("agent-0", imgBytes, "image/png", {
      saved: true,
      conversation: "@subject",
      ...c.mutate,
    });
    releaseFirst();
    await first;
    await assert.rejects(queuedAvatar, c.error);
    assert.equal(
      f.calls.filter((call) => call.image).length,
      0,
      `${c.name} must not upload avatar after pre-send re-validation rejects`,
    );
  }
});

test("formal qq_image_read on a QQ file image retains FileStore linkage for late source expansion and trusted recalls", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 10 });
  const agent = f.runtime.agent("agent-0");
  agent.files.enabled = true;
  agent.files.receive = true;
  agent.tools.push("qq_image_read", "file_download");
  f.ctx.allowedTools = [
    ...f.runtime.toolsFor(agent, OWNER),
    "qq_image_read",
    "file_download",
  ];
  const fileBytes = Buffer.concat([png, Buffer.from("qq-file-avatar")]);
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  f.runtime.files.download = async () => ({
    buffer: fileBytes,
    name: "chat-pic.png",
  });

  const fileEvent = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    messageId: "msg-qq-file-img-1",
    senderId: "30000",
    body: "[文件] chat-pic.png",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      segments: [
        {
          type: "file",
          data: {
            file: "chat-pic.png",
            url: "https://example.invalid/chat-pic.png",
            size: fileBytes.length,
          },
        },
      ],
    },
    dedupe: "owner-file-img-1",
  });

  // 1. Read the QQ file image through the formal qq_image_read tool.
  const view = await f.runtime.callTool(f.ctx, "qq_image_read", {
    id: fileEvent.id,
    source: "file",
    index: 0,
  });
  const mediaId = JSON.parse(view.content[0].text).id;
  assert.ok(mediaId);
  const storedMeta = f.runtime.media.metadata("agent-0", mediaId);
  const expectedFileId = createHash("sha256").update(fileBytes).digest("hex");
  assert.equal(storedMeta.fileId, expectedFileId);
  assert.deepEqual(storedMeta.fileIds, [expectedFileId]);

  // 2. Avatar update requires approval bound to the FileStore ID and file attachment index.
  await assert.rejects(
    update(f, { requestId: "qq-file-avatar-1", mediaId }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
  const pending = f.ctx.disclosureRequest;
  assert.ok(
    pending?.request?.args?.sources?.includes(`file:${expectedFileId}`),
  );
  assert.ok(pending?.request?.args?.sources?.includes(fileEvent.id));
  assert.ok(
    pending?.request?.args?.sources?.includes(`${fileEvent.id}#file:0`),
  );

  // Approve this exact image first.
  f.runtime.grant({
    approvalId: pending.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: pending.records,
    requestId: pending.requestId,
  });

  // 3. Adding a new QQ source directly to FileStore (without re-writing MediaAssetStore) invalidates the prior grant.
  const lateFileEvent = f.mem.append({
    connectionId: "qq-0",
    conversation: "group:20000",
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    messageId: "msg-qq-file-img-late",
    senderId: "30001",
    body: "[文件] chat-pic-copy.png",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      segments: [
        {
          type: "file",
          data: { file: "chat-pic-copy.png", size: fileBytes.length },
        },
      ],
    },
    dedupe: "group-file-img-late",
  });
  f.runtime.files.put(
    "agent-0",
    fileBytes,
    "chat-pic-copy.png",
    agent.files,
    {
      kind: "qq-attachment",
      conversation: "group:20000",
      eventId: lateFileEvent.id,
    },
    false,
    [],
    [],
  );

  await assert.rejects(
    update(f, { requestId: "qq-file-avatar-expanded", mediaId }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
  const expandedPending = f.ctx.disclosureRequest;
  assert.notEqual(expandedPending?.requestId, pending.requestId);
  assert.ok(
    expandedPending?.request?.args?.sources?.includes(lateFileEvent.id),
  );

  // Approve the expanded scope, then queue an avatar upload behind a blocker and recall the FileStore source event.
  f.runtime.grant({
    approvalId: expandedPending.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: expandedPending.records,
    requestId: expandedPending.requestId,
  });

  let releaseFirst;
  const firstEntered = new Promise((resolve) => {
    const orig = f.transport.updateProfile;
    f.transport.updateProfile = async (change) => {
      if (change.nickname === "file-recall-blocker") {
        resolve();
        await new Promise((r) => {
          releaseFirst = r;
        });
      }
      return orig(change);
    };
  });
  const first = update(f, {
    requestId: "file-recall-blocker-req",
    nickname: "file-recall-blocker",
  });
  await firstEntered;
  const queuedAvatar = update(f, {
    requestId: "qq-file-avatar-queued-recall",
    mediaId,
  });

  // 4. Record a confirmed trusted QQ recall notice for the late FileStore source event.
  const recallEvt = f.mem.append({
    connectionId: "qq-0",
    conversation: "group:20000",
    kind: "message.recalled",
    direction: "in",
    status: "observed",
    origin: "live",
    senderId: "30001",
    body: "[消息已撤回]",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      targetMessageId: "msg-qq-file-img-late",
    },
    dedupe: "group-file-recall-notice",
  });
  f.mem.db
    .prepare(
      "INSERT INTO event_links(agent_id,connection_id,conversation,source_seq,relation,target_message_id) VALUES(?,?,?,?,?,?)",
    )
    .run(
      "agent-0",
      "qq-0",
      "group:20000",
      recallEvt.seq,
      "recall-notice",
      "msg-qq-file-img-late",
    );

  releaseFirst();
  await first;
  await assert.rejects(queuedAvatar, /RECALL_SOURCE_NOT_ALLOWED/);
  assert.equal(f.calls.filter((call) => call.image).length, 0);

  // 5. On a fresh context with no prior grant, the recalled FileStore source directly rejects without creating a pending approval card.
  const freshCtx = context(f.runtime, "agent-0", OWNER);
  await assert.rejects(
    update(
      f,
      { requestId: "qq-file-avatar-recalled-fresh", mediaId },
      freshCtx,
    ),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(freshCtx.disclosureRequest, undefined);
  assert.equal(f.calls.filter((call) => call.image).length, 0);
});

test("public avatar approval distinguishes identical-byte attachments at different indices within the same QQ event", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 10 });
  const dupEvent = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "message.received",
    direction: "in",
    status: "observed",
    senderId: "30000",
    body: "[图片][图片]",
    payload: {
      segments: [
        { type: "image", data: {} },
        { type: "image", data: {} },
      ],
    },
    dedupe: "owner-duplicate-bytes-event",
  });
  const sharedBytes = Buffer.concat([
    png,
    Buffer.from("same-event-two-indices"),
  ]);
  const media = f.runtime.media.put("agent-0", sharedBytes, "image/png", {
    saved: true,
    conversation: OWNER,
    sourceEventId: dupEvent.id,
    sourceType: "image",
    sourceIndex: 0,
  });

  await assert.rejects(
    update(f, { requestId: "idx-0-pending", mediaId: media.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  const pendingIdx0 = f.ctx.disclosureRequest;
  assert.deepEqual(
    pendingIdx0?.request?.args?.sources,
    [media.id, dupEvent.id, `${dupEvent.id}#image:0`].sort(),
  );
  f.runtime.grant({
    approvalId: pendingIdx0.approvalId,
    agentId: "agent-0",
    conversation: OWNER,
    ids: pendingIdx0.records,
    requestId: pendingIdx0.requestId,
  });

  // Merging identical bytes from attachment index 1 of the SAME event expands boundSources and invalidates the index-0 grant.
  f.runtime.media.put("agent-0", sharedBytes, "image/png", {
    saved: true,
    conversation: OWNER,
    sourceEventId: dupEvent.id,
    sourceType: "image",
    sourceIndex: 1,
  });
  await assert.rejects(
    update(f, { requestId: "idx-1-expanded", mediaId: media.id }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
  assert.notEqual(f.ctx.disclosureRequest?.requestId, pendingIdx0.requestId);
  assert.deepEqual(
    f.ctx.disclosureRequest?.request?.args?.sources,
    [
      media.id,
      dupEvent.id,
      `${dupEvent.id}#image:0`,
      `${dupEvent.id}#image:1`,
    ].sort(),
  );
});

test("formal image_save after qq_image_read keeps atomic provenance without fabricating #saved-file-image:<index>", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 10 });
  const agent = f.runtime.agent("agent-0");
  agent.files.enabled = true;
  agent.files.receive = true;
  agent.tools.push("qq_image_read", "file_download", "image_save");
  f.ctx.allowedTools = [
    ...f.runtime.toolsFor(agent, OWNER),
    "qq_image_read",
    "file_download",
    "image_save",
  ];
  const fileBytes = Buffer.concat([png, Buffer.from("atomic-image-save")]);
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  f.runtime.files.download = async () => ({
    buffer: fileBytes,
    name: "atomic-pic.png",
  });

  const fileEvent = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    messageId: "msg-atomic-save-1",
    senderId: "30000",
    body: "[文件] atomic-pic.png",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      segments: [
        {
          type: "file",
          data: {
            file: "atomic-pic.png",
            url: "https://example.invalid/atomic-pic.png",
            size: fileBytes.length,
          },
        },
      ],
    },
    dedupe: "owner-atomic-file-1",
  });

  // 1. Read via formal qq_image_read, then save via formal image_save.
  const view = await f.runtime.callTool(f.ctx, "qq_image_read", {
    id: fileEvent.id,
    source: "file",
    index: 0,
  });
  const mediaId = JSON.parse(view.content[0].text).id;
  const expectedFileId = createHash("sha256").update(fileBytes).digest("hex");
  const saved = await f.runtime.callTool(f.ctx, "image_save", {
    fileId: expectedFileId,
    title: "Saved Chat Picture",
  });
  assert.equal(saved.mediaId, mediaId);

  // 2. Verify merged metadata keeps top-level fields atomic and preserves original file attachment provenance in sources[].
  const merged = f.runtime.media.metadata("agent-0", mediaId);
  assert.equal(merged.sourceType, "saved-file-image");
  assert.equal(merged.sourceEventId, undefined);
  assert.equal(merged.sourceIndex, undefined);
  assert.ok(
    merged.sources.some(
      (s) =>
        s.eventId === fileEvent.id &&
        s.type === "file" &&
        s.index === 0 &&
        s.fileId === expectedFileId,
    ),
  );
  assert.ok(
    merged.sources.some(
      (s) =>
        s.eventId === null &&
        s.type === "saved-file-image" &&
        s.index === undefined &&
        s.fileId === expectedFileId,
    ),
  );

  // 3. Avatar approval binding preserves the real original attachment source and never invents #saved-file-image:0.
  await assert.rejects(
    update(f, { requestId: "atomic-image-save-avatar", mediaId }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
  const sources = f.ctx.disclosureRequest?.request?.args?.sources || [];
  assert.deepEqual(
    sources,
    [
      mediaId,
      `file:${expectedFileId}`,
      fileEvent.id,
      `${fileEvent.id}#file:0`,
    ].sort(),
  );
  assert.equal(
    sources.some((s) => s.includes("saved-file-image")),
    false,
  );
});

test("legacy media record with top-level-only provenance retains atomic (eventId, sourceType, index) across merges for approval and recall", async (t) => {
  const f = setup(t, { profile: true, profileMaxPerDay: 10 });
  const legacyEvent = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "message.received",
    direction: "in",
    status: "observed",
    origin: "live",
    messageId: "msg-legacy-top-level-1",
    senderId: "30000",
    body: "[图片][图片][图片]",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      segments: [
        { type: "image", data: {} },
        { type: "image", data: {} },
        { type: "image", data: {} },
      ],
    },
    dedupe: "owner-legacy-top-level-1",
  });
  const legacyBytes = Buffer.concat([png, Buffer.from("legacy-top-only-idx2")]);
  const mediaId = createHash("sha256").update(legacyBytes).digest("hex");
  const agentDir = path.join(f.root, "images", "agent-0");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, `${mediaId}.bin`), legacyBytes);
  // Hand-write a legacy on-disk record with ONLY top-level provenance (no sources[] and no conversation).
  fs.writeFileSync(
    path.join(agentDir, `${mediaId}.json`),
    JSON.stringify({
      id: mediaId,
      mimeType: "image/png",
      bytes: legacyBytes.length,
      saved: true,
      sourceEventId: legacyEvent.id,
      sourceType: "image",
      sourceIndex: 2,
    }),
  );

  // Merge with a subsequent saved-file-image write that has no sourceEventId/sourceIndex.
  f.runtime.media.put("agent-0", legacyBytes, "image/png", {
    saved: true,
    conversation: OWNER,
    sourceType: "saved-file-image",
  });

  const merged = f.runtime.media.metadata("agent-0", mediaId);
  assert.equal(merged.sourceType, "saved-file-image");
  assert.equal(merged.sourceEventId, undefined);
  assert.equal(merged.sourceIndex, undefined);
  assert.ok(
    merged.sources.some(
      (s) =>
        s.eventId === legacyEvent.id && s.type === "image" && s.index === 2,
    ),
  );

  // 1. Approval binding traces the preserved legacy top-level tuple without splicing saved-file-image onto it.
  await assert.rejects(
    update(f, { requestId: "legacy-merged-avatar", mediaId }),
    /PRIVATE_RECOLLECTION_EXTERNAL_CALL_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
  const sources = f.ctx.disclosureRequest?.request?.args?.sources || [];
  assert.deepEqual(
    sources,
    [mediaId, legacyEvent.id, `${legacyEvent.id}#image:2`].sort(),
  );
  assert.equal(
    sources.some((s) => s.includes("saved-file-image")),
    false,
  );

  // 2. Trusted QQ recall of the legacy event directly rejects with RECALL_SOURCE_NOT_ALLOWED and creates no pending card.
  const recallEvt = f.mem.append({
    connectionId: "qq-0",
    conversation: OWNER,
    kind: "message.recalled",
    direction: "in",
    status: "observed",
    origin: "live",
    senderId: "30000",
    body: "[消息已撤回]",
    payload: {
      trustedInput: true,
      messageNamespace: "onebot",
      targetMessageId: "msg-legacy-top-level-1",
    },
    dedupe: "owner-legacy-recall-notice",
  });
  f.mem.db
    .prepare(
      "INSERT INTO event_links(agent_id,connection_id,conversation,source_seq,relation,target_message_id) VALUES(?,?,?,?,?,?)",
    )
    .run(
      "agent-0",
      "qq-0",
      OWNER,
      recallEvt.seq,
      "recall-notice",
      "msg-legacy-top-level-1",
    );

  const freshCtx = context(f.runtime, "agent-0", OWNER);
  await assert.rejects(
    update(f, { requestId: "legacy-merged-recalled", mediaId }, freshCtx),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(freshCtx.disclosureRequest, undefined);
  assert.equal(f.calls.length, 0);
});
