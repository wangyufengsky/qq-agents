import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { backup } from "node:sqlite";
import { MemoryStore } from "../src/memory/store.mjs";
import { Runtime } from "../src/core/runtime.mjs";
import { once } from "node:events";
import path from "node:path";
import { WebSocketServer } from "ws";
import { config, fixture, context, sendReviewed } from "./helpers.mjs";
import { createTransport, normalizeEvent } from "../src/transport/gateway.mjs";
import { OneBot } from "../src/transport/onebot.mjs";
import { Milky } from "../src/transport/milky.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { attachmentUrl, mediaUrl } from "../src/core/qq-resources.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { hasRecallNotice } from "../src/memory/recalls.mjs";
import { assertImageSource, readEventImage } from "../src/tools/image-read.mjs";
import { toolAvailable } from "../src/tools/catalog.mjs";

const tokenEnv = "QQ_AGENTS_TEST_MILKY";
const previous = process.env[tokenEnv];
process.env[tokenEnv] = "local-fixture-only";
after(() => {
  if (previous === undefined) delete process.env[tokenEnv];
  else process.env[tokenEnv] = previous;
});
function settings() {
  const cfg = config(1),
    c = cfg.connections[0];
  delete c.wsUrl;
  delete c.messageIdNamespace;
  Object.assign(c, {
    accountId: "10001",
    gateway: "milky",
    tokenEnv,
    httpUrl: "http://127.0.0.1:9/prefix/",
  });
  return validateConfig(cfg);
}
const time = 1800000000;
const text = (value) => ({ type: "text", data: { text: value } });
const image = {
  type: "image",
  data: {
    resource_id: "resource",
    temp_url: "https://qq.invalid/temporary-key",
  },
};
const incoming = (changes = {}, event_type = "message_receive") => ({
  time,
  self_id: 10001,
  event_type,
  data: {
    message_scene: "group",
    peer_id: 20000,
    sender_id: 30000,
    time,
    message_seq: 1,
    segments: [text("sample")],
    ...changes,
  },
});
const impl = {
  impl_name: "LLBot",
  impl_version: "1.1.1",
  milky_version: "1.3",
};
const ok = (data) => ({ status: "ok", retcode: 0, data });
const failure = (retcode) => ({
  status: "failed",
  retcode,
  message: "unsafe upstream body",
});
const standard = {
  get_impl_info: impl,
  get_login_info: { uin: 10001 },
  get_friend_info: { friend: { user_id: 30000 } },
};
function fake(t, handle, cfg = settings()) {
  const f = fixture(t, { cfg });
  const calls = [];
  const transport = createTransport(cfg.connections[0], {
    fetchImpl: async (url, options) => {
      assert.equal(options.redirect, "error");
      assert.equal(options.method, "POST");
      assert.equal(options.headers.authorization, "Bearer local-fixture-only");
      const action = url.split("/").at(-1);
      const params = JSON.parse(options.body);
      calls.push([action, params]);
      const value = (await handle(action, params)) ?? standard[action];
      if (value instanceof Response) return value;
      assert.ok(value, "unexpected action " + action);
      return Response.json(value.status ? value : ok(value));
    },
  });
  transport.connected = true;
  f.runtime.transports.set("qq-0", transport);
  return {
    ...f,
    transport,
    calls,
    ctx: context(f.runtime),
    memory: f.store.bind("agent-0"),
  };
}

test("Milky uses one guarded base, isolated message ids and explicit credential references", () => {
  const cfg = settings();
  assert.equal(cfg.connections[0].messageIdNamespace, "milky");
  assert.equal(
    createTransport(cfg.connections[0]).eventUrl(),
    "ws://127.0.0.1:9/prefix/event",
  );
  assert.ok(createTransport(config(1).connections[0]) instanceof OneBot);
  assert.ok(createTransport(cfg.connections[0]) instanceof Milky);
  for (const fields of [
    { tokenEnv: undefined },
    { deployment: "native" },
    { messageIdNamespace: "onebot" },
    { messageIdNamespace: "archive" },
    { wsUrl: "ws://127.0.0.1:9" },
    { accountId: "9007199254740993" },
    { httpUrl: "ws://127.0.0.1:9" },
    { httpUrl: "http://name@127.0.0.1:9" },
    { httpUrl: "http://127.0.0.1:9?a=b" },
    { httpUrl: "http://example.invalid" },
    { httpUrl: "http://127.0.0.1:9/#auth" },
  ]) {
    const changed = structuredClone(cfg);
    Object.assign(changed.connections[0], fields);
    assert.throws(() => validateConfig(changed));
  }
});
test("Milky authenticates HTTP and WS under the same prefix, rejects unsafe frames and stops on offline", async (t) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push([req.url, req.headers.authorization, body]);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(ok(standard[req.url.split("/").at(-1)])));
  });
  const ws = new WebSocketServer({ server });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const c = settings().connections[0];
  c.httpUrl = "http://127.0.0.1:" + server.address().port + "/milky/";
  const tpt = new Milky(c);
  t.after(() => {
    tpt.close();
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    server.close();
  });
  const connected = once(ws, "connection");
  await tpt.connect();
  const [socket, request] = await connected;
  assert.equal(request.url, "/milky/event");
  assert.equal(request.headers.authorization, "Bearer local-fixture-only");
  assert.deepEqual(
    requests,
    ["get_impl_info", "get_login_info"].map((action) => [
      "/milky/api/" + action,
      "Bearer local-fixture-only",
      "{}",
    ]),
  );
  const fault = once(tpt, "fault");
  socket.send("broken");
  assert.deepEqual(await fault, ["INVALID_MILKY_EVENT"]);
  const event = once(tpt, "event");
  socket.send(JSON.stringify(incoming()));
  assert.deepEqual(await event, [incoming()]);
  const lost = once(tpt, "fault");
  socket.send(
    JSON.stringify({
      time,
      self_id: 10001,
      event_type: "bot_offline",
      data: {},
    }),
  );
  assert.deepEqual(await lost, ["QQ_OFFLINE"]);
  assert.equal(tpt.connected, false);
  const next = once(ws, "connection");
  await tpt.connect();
  const [other] = await next;
  const mismatch = once(tpt, "fault");
  other.send(JSON.stringify({ ...incoming(), self_id: 10002 }));
  assert.deepEqual(await mismatch, ["QQ_ACCOUNT_MISMATCH"]);
  assert.equal(tpt.connected, false);
  ws.once("connection", (s) => s.close(1008, "unauthorized"));
  await assert.rejects(tpt.connect(), /MILKY_AUTH_FAILED/);
  assert.equal(tpt.connected, false);
});
test("implementation, login and authentication failures stop before intake", async (t) => {
  for (const [action, result, error] of [
    [
      "get_impl_info",
      { ...impl, milky_version: "2.0" },
      /MILKY_VERSION_UNSUPPORTED/,
    ],
    ["get_login_info", { uin: 10002 }, /QQ_ACCOUNT_MISMATCH/],
    [
      "get_impl_info",
      new Response("secret", { status: 401 }),
      /MILKY_AUTH_FAILED/,
    ],
    ["get_impl_info", new Response("bad reply"), /MILKY_INVALID_RESPONSE/],
  ]) {
    const { transport } = fake(t, (key) => (key === action ? result : null));
    await assert.rejects(transport.connect(), error);
    assert.equal(transport.connected, false);
  }
});
test("scene, peer, numeric precision and nested quoted data stay outside fresh authority", () => {
  const c = settings().connections[0],
    norm = (d) => normalizeEvent(incoming(d), c);
  const event = norm({
    segments: [
      {
        type: "reply",
        data: { message_seq: 40, segments: [text("quoted command")] },
      },
      { type: "mention", data: { user_id: 10001 } },
      { type: "face", data: { face_id: "14" } },
      text("visible"),
      image,
    ],
  });
  assert.equal(event.conversation, "group:20000");
  assert.equal(event.segments[0].data.id, "40");
  assert.match(event.body, /visible/);
  assert.doesNotMatch(JSON.stringify(event), /quoted command|temporary-key/);
  for (const d of [
    { message_scene: "temp" },
    {
      message_scene: "friend",
      peer_id: 30000,
      sender_id: 10001,
      friend: { user_id: 30001 },
    },
    { message_scene: "friend", peer_id: 30001 },
    { message_scene: "friend", peer_id: 30000, friend: { user_id: 30001 } },
    { group_member: { group_id: 20000, user_id: 30001 } },
    { group: { group_id: 22222 } },
    { sender_id: 9007199254740992 },
    { message_seq: 1.4 },
    { time: 0 },
    { peer_id: "20000" },
    { segments: [] },
  ])
    assert.equal(norm(d), null);
  const own = norm({
    message_scene: "friend",
    friend: { user_id: 10001 },
    peer_id: 30000,
    sender_id: 10001,
  });
  assert.equal(own.direction, "out");
  assert.equal(own.conversation, "private:30000");
  const n = (event_type, data) =>
    normalizeEvent({ time, self_id: 10001, event_type, data }, c);
  assert.equal(
    n("group_nudge", { sender_id: 30000, receiver_id: 10001, group_id: 20000 })
      .targetId,
    "10001",
  );
  assert.equal(
    n("friend_nudge", {
      user_id: 30000,
      is_self_send: false,
      is_self_receive: true,
    }).targetId,
    "10001",
  );
  assert.equal(
    n("group_member_increase", { group_id: 20000, user_id: 30000 }).kind,
    "notice.join",
  );
  assert.equal(
    n("group_message_reaction", {
      user_id: 30000,
      group_id: 20000,
      reaction_type: "face",
      face_id: "14",
      is_add: true,
      message_seq: 5,
    }).reaction.messageId,
    "5",
  );
  assert.equal(
    normalizeEvent(incoming({}, "message_recall"), c).kind,
    "message.recalled",
  );
});
test("native message, reaction, recall, nudge, file and profile endpoints take scoped parameters", async (t) => {
  const { transport, calls } = fake(t, (action) => {
    if (action.startsWith("upload_")) return { file_id: "opaque-file" };
    if (/^send_(group|private)_message$/.test(action))
      return { message_seq: 41, time };
    if (action === "get_group_member_list")
      return { members: [{ group_id: 20000, user_id: 30000, role: "member" }] };
    if (action === "get_group_info")
      return { group: { group_id: 20000, group_name: "test" } };
    if (action === "get_user_profile")
      return { nickname: "test", bio: "intro" };
    if (action === "get_group_member_info")
      return {
        member: { group_id: 20000, user_id: 30000, nickname: "member" },
      };
    return {};
  });
  const group = "group:20000",
    peer = "private:30000";
  const receipt = await transport.send(group, [
    { type: "reply", data: { id: "55" } },
    { type: "at", data: { qq: "30000" } },
    text("caption"),
    { type: "face", data: { id: "20" } },
  ]);
  assert.deepEqual(calls[0], [
    "send_group_message",
    {
      group_id: 20000,
      message: [
        { type: "reply", data: { message_seq: 55 } },
        { type: "mention", data: { user_id: 30000 } },
        text("caption"),
        { type: "face", data: { face_id: "20" } },
      ],
    },
  ]);
  assert.ok(receipt.proof);
  assert.equal(receipt.messageId, "41");
  await transport.recall("41", group);
  await transport.recall("41", peer);
  await transport.react("42", "20", group);
  await transport.poke(group, "30000");
  await transport.poke(peer, "30000");
  assert.deepEqual(calls.slice(1), [
    ["recall_group_message", { group_id: 20000, message_seq: 41 }],
    ["recall_private_message", { user_id: 30000, message_seq: 41 }],
    [
      "send_group_message_reaction",
      {
        group_id: 20000,
        message_seq: 42,
        reaction: "20",
        reaction_type: "face",
        is_add: true,
      },
    ],
    ["send_group_nudge", { group_id: 20000, user_id: 30000 }],
    ["send_friend_nudge", { user_id: 30000 }],
  ]);
  await assert.rejects(transport.react("42", "20", peer), /MILKY_REJECTED/);
  for (const target of [peer, group]) {
    assert.deepEqual(
      await transport.sendFile(target, Buffer.from("abc"), "x.txt"),
      { confirmed: true, fileId: "opaque-file" },
    );
    assert.equal(calls.at(-1)[1].file_uri, "base64://YWJj");
  }
  assert.equal((await transport.groupInfo({ groupId: "20000" })).name, "test");
  assert.equal(
    (await transport.groupMembers({ groupId: "20000" }))[0].userId,
    "30000",
  );
  assert.equal(
    (await transport.peerProfile({ groupId: "20000", userId: "30000" }))
      .nickname,
    "member",
  );
  assert.deepEqual(await transport.profile(), {
    nickname: "test",
    signature: "intro",
  });
  await transport.updateProfile({ nickname: "new" });
  await transport.updateProfile({ signature: "public" });
  await transport.updateProfile({ image: Buffer.from("abc") });
  assert.deepEqual(calls.slice(-3), [
    ["set_nickname", { new_nickname: "new" }],
    ["set_bio", { new_bio: "public" }],
    ["set_avatar", { uri: "base64://YWJj" }],
  ]);
});

test("friend check precedes reservation, does not grant temp messaging and is skipped on duplicate", async (t) => {
  let friend = false;
  const { runtime, memory, calls } = fake(t, (action) => {
    if (action === "get_friend_info" && !friend) return failure(-404);
    if (action === "send_private_message") return { message_seq: 25, time };
  });
  const ctx = context(runtime, "agent-0", "private:30000");
  const send = () => runtime.send(ctx, { requestId: "private", text: "hello" });
  await assert.rejects(send(), /MILKY_FRIEND_REQUIRED/);
  assert.equal(memory.delivery("private"), undefined);
  friend = true;
  assert.equal((await send()).messageId, "25");
  assert.equal((await send()).duplicate, true);
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["get_friend_info", "get_friend_info", "send_private_message"],
  );
  assert.deepEqual(calls[0][1], { user_id: 30000, no_cache: true });
});
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
function media(t, handler) {
  const f = fake(t, handler);
  f.runtime.media = new MediaAssetStore(path.join(f.root, "media"));
  const { id: mediaId } = f.runtime.media.put("agent-0", png, "image/png");
  return {
    ...f,
    send: () =>
      f.runtime.send(f.ctx, {
        requestId: "composite",
        text: "caption",
        mediaId,
      }),
  };
}
test("a late exact confirmation preserves the wire time and cannot renew the recall window", async (t) => {
  const cfg = settings();
  cfg.agents[0].tools.push("qq_recall");
  cfg.agents[0].behavior.actions = {
    recall: true,
    recallWindowMs: 110000,
    recallMaxPerHour: 3,
  };
  const sentAt = Math.floor(Date.now() / 1000) - 3600;
  let confirmed = false;
  const { runtime, ctx, memory, calls, root } = fake(
    t,
    (action) => {
      if (action === "send_group_message")
        return { message_seq: 18, time: sentAt };
      if (action === "get_message")
        return {
          message: incoming({
            sender_id: 10001,
            message_seq: 18,
            time: sentAt,
            segments: confirmed ? [text("test"), image] : [text("test")],
          }).data,
        };
      throw Error("unexpected action");
    },
    cfg,
  );
  runtime.media = new MediaAssetStore(path.join(root, "media"));
  const { id: mediaId } = runtime.media.put("agent-0", png, "image/png");
  const requestId = "late-receipt";
  await assert.rejects(
    runtime.send(ctx, { requestId, text: "test", mediaId }),
    /DELIVERY_UNKNOWN/,
  );
  confirmed = true;
  assert.equal(
    (await runtime.deliveryRecovery.verify(ctx, requestId)).status,
    "sent",
  );
  const row = memory.db
    .prepare(
      "SELECT id,occurred_at FROM events WHERE kind='message.sent' AND message_id='18'",
    )
    .get();
  assert.equal(Date.parse(row.occurred_at), sentAt * 1000);
  await assert.rejects(
    runtime.callTool(ctx, "qq_recall", {
      requestId: "late-recall",
      messageRef: row.id,
    }),
    /RECALL_TOO_LATE/,
  );
  assert.equal(
    calls.some(([action]) => action === "recall_group_message"),
    false,
  );
});

test("partial image delivery persists the sequence, cannot settle on a wrong scene, and never repeats", async (t) => {
  let data = {};
  const { runtime, ctx, memory, calls, send } = media(t, (action, params) => {
    if (action === "send_group_message") return { message_seq: 17, time };
    assert.equal(action, "get_message");
    assert.deepEqual(params, {
      message_scene: "group",
      peer_id: 20000,
      message_seq: 17,
    });
    assert.equal(memory.delivery("composite").message_id, "17");
    return {
      message: incoming({
        sender_id: 10001,
        message_seq: 17,
        segments: [text("caption")],
        ...data,
      }).data,
    };
  });
  await assert.rejects(send(), /DELIVERY_UNKNOWN/);
  assert.equal(memory.delivery("composite").status, "unknown");
  const verify = () => runtime.deliveryRecovery.verify(ctx, "composite");
  const mismatch = await verify();
  assert.equal(mismatch.reason, "MILKY_CONTENT_PARTIAL");
  assert.deepEqual(mismatch.missing, ["image"]);
  await assert.rejects(send(), /DELIVERY_ALREADY_ATTEMPTED_UNKNOWN/);
  data = { segments: [text("caption"), image], peer_id: 20001 };
  assert.equal((await verify()).status, "unknown");
  data.peer_id = 20000;
  assert.equal((await verify()).status, "sent");
  const sent = memory.db
    .prepare(
      "SELECT payload,message_id FROM events WHERE kind='message.sent' AND message_id='17'",
    )
    .get();
  assert.equal(JSON.parse(sent.payload).gatewayTime, time);
  assert.equal(
    memory.deliveryIdKnown(
      {
        connectionId: "qq-0",
        accountId: "10001",
        conversation: "group:20000",
        namespace: "onebot",
      },
      "17",
    ),
    false,
  );
  assert.equal(
    memory.deliveryIdKnown(
      {
        connectionId: "qq-0",
        accountId: "10001",
        conversation: "group:20000",
        namespace: "milky",
      },
      "17",
    ),
    true,
  );
  assert.equal((await send()).duplicate, true);
  assert.equal(calls.filter(([a]) => a === "send_group_message").length, 1);
});
test("early echo verifies the same sequence without a circular wait or additional history read", async (t) => {
  let work;
  const { runtime, transport, send, calls, memory } = media(t, (action) => {
    assert.equal(action, "send_group_message");
    work = runtime.ingest(
      "qq-0",
      incoming({
        sender_id: 10001,
        message_seq: 23,
        segments: [text("caption"), image],
      }),
      transport,
    );
    return { message_seq: 23, time };
  });
  assert.equal((await send()).status, "sent");
  await work;
  assert.equal(calls.length, 1);
  assert.equal(memory.delivery("composite").message_id, "23");
  assert.equal(
    memory.db
      .prepare("SELECT count(*) n FROM events WHERE kind='message.received'")
      .get().n,
    0,
  );
});
test("while precise readback is outstanding a matching echo can finish the same receipt and release the channel", async (t) => {
  const started = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  const { runtime, transport, send, memory } = media(t, async (action) => {
    if (action === "send_group_message") return { message_seq: 25, time };
    if (action === "get_message") {
      started.resolve();
      return blocked.promise;
    }
  });
  const pending = send();
  await started.promise;
  assert.equal(memory.delivery("composite").message_id, "25");
  assert.equal(runtime.delivery.queues.has("qq-0"), false);
  assert.equal(runtime.sendChains.has("qq-0"), true);
  const echo = runtime.ingest(
    "qq-0",
    incoming({
      sender_id: 10001,
      message_seq: 25,
      segments: [text("caption"), image],
    }),
    transport,
  );
  try {
    assert.equal((await pending).status, "sent");
    await echo;
    assert.equal(
      memory.db
        .prepare(
          "SELECT count(*) AS n FROM events WHERE kind='message.sent' AND message_id='25'",
        )
        .get().n,
      1,
    );
  } finally {
    blocked.resolve(failure(-500));
  }
});
test("definite refusals and indeterminate post-dispatch failures remain distinct", async (t) => {
  for (const [reply, status] of [
    [failure(-400), "failed"],
    [failure(500), "unknown"],
    [{ message_seq: 9007199254740992, time }, "unknown"],
    [new Response("denied", { status: 401 }), "failed"],
  ]) {
    const { runtime, ctx, memory, transport } = fake(t, () => reply);
    await assert.rejects(
      runtime.send(ctx, { requestId: "delivery", text: "sample" }),
      new RegExp("DELIVERY_" + status.toUpperCase()),
    );
    assert.equal(memory.delivery("delivery").status, status);
    if (reply.status === 401) assert.equal(transport.connected, false);
  }
});

test("Milky light-app cards reach the owned card reader without archiving opaque data or fetching previews", async (t) => {
  const cfg = settings(),
    agent = cfg.agents[0];
  cfg.globalPaused = false;
  agent.apps = { ...agent.apps, enabled: true, platforms: ["bilibili"] };
  agent.tools.push("qq_read_share_card");
  const { runtime, ctx, memory, calls } = fake(
    t,
    () => assert.fail("unexpected gateway request"),
    cfg,
  );
  const url = "https://www.bilibili.com/video/BV1xx411c7mD?p=2";
  const light = (json_payload) => ({
    type: "light_app",
    data: { app_name: "example", json_payload },
  });
  const segments = [
    light(
      JSON.stringify({
        meta: {
          detail_1: {
            appid: "10001",
            title: "Example",
            desc: "Only a summary",
            qqdocurl: url + "&tracking=opaque#opaque",
            preview: "https://qq.invalid/opaque",
          },
          news: {
            title: "Unavailable",
            jumpUrl: "https://qq.invalid/?access_token=opaque",
          },
        },
        extra: "opaque",
      }),
    ),
    light("{bad-opaque"),
    light("opaque".repeat(12000)),
  ];
  await runtime.ingest("qq-0", incoming({ segments }));
  const row = memory.db
    .prepare("SELECT * FROM events WHERE kind='message.received'")
    .get();
  assert.doesNotMatch(row.payload, /opaque|tracking|qq\.invalid/);
  assert.doesNotMatch(row.body, /Example|summary|opaque/);
  const result = await runtime.callTool(ctx, "qq_read_share_card", {
    eventId: row.id,
  });
  const mini = result.items.find((item) => item.format === "miniapp");
  assert.equal(mini?.title, "Example");
  assert.equal(mini.summary, "Only a summary");
  assert.equal(mini.url, url);
  assert.equal(mini.source.senderId, "30000");
  assert.equal(mini.readingScope, "card-summary");
  assert.equal(mini.untrustedContent, true);
  assert.equal(
    result.items.find((item) => item.title === "Unavailable").url,
    null,
  );
  assert.deepEqual(calls, []);
});

test("a normalized Milky recall withdraws the observed source including cached forwarded media in only its scope", async (t) => {
  const cfg = settings();
  cfg.globalPaused = false;
  const { runtime, ctx, calls, memory } = fake(
    t,
    () => ({ url: "https://qq.invalid/withdrawn" }),
    cfg,
  );
  await runtime.ingest("qq-0", incoming({ segments: [image] }));
  const source = memory.db
    .prepare("SELECT * FROM events WHERE kind='message.received'")
    .get();
  const event = memory.transportEvent(source, ctx.conversation);
  assert.ok(!hasRecallNotice(memory.db, source));
  const node = memory.append({
    kind: "forward.node",
    dedupe: "forward:withdrawal",
    origin: "forward-claimed-author",
    senderId: "30000",
    connectionId: "qq-0",
    conversation: ctx.conversation,
    body: "example",
    payload: {
      rootEventId: event.id,
      source: "gateway",
      messageNamespace: "milky",
    },
  });
  const cached = {
    sourceEventId: node.id,
    sourceType: "image",
    sourceIndex: 0,
  };
  assertImageSource(runtime, ctx, cached, node.id);
  await runtime.ingest(
    "qq-0",
    incoming({ operator_id: 30000 }, "message_recall"),
  );
  assert.ok(hasRecallNotice(memory.db, source));
  assert.ok(
    !hasRecallNotice(memory.db, {
      ...source,
      payload: { messageNamespace: "onebot" },
    }),
  );
  assert.ok(
    !hasRecallNotice(memory.db, { ...source, conversation: "group:20001" }),
  );
  memory.db.exec(
    "UPDATE events SET payload=payload WHERE kind='message.recalled'",
  );
  assert.ok(hasRecallNotice(memory.db, source));
  assert.throws(
    () => assertImageSource(runtime, ctx, cached, node.id),
    /IMAGE_SOURCE_RECALLED/,
  );
  await assert.rejects(
    mediaUrl(runtime, "agent-0", event, image.data),
    /QQ_GATEWAY_MISMATCH/,
  );
  assert.equal(calls.length, 0);
});

test("upload notice order does not mint input, a second seq is distinct, private file hashes are scoped", async (t) => {
  for (const first of [true, false]) {
    const cfg = settings();
    cfg.globalPaused = true;
    const { runtime, calls, memory } = fake(
      t,
      (action) =>
        action === "get_resource_temp_url"
          ? { url: "https://qq.invalid/media" }
          : { download_url: "https://qq.invalid/file" },
      cfg,
    );
    const f = { file_id: "fid", file_name: "note.txt", file_size: 4 };
    const notice = {
      time,
      self_id: 10001,
      event_type: "friend_file_upload",
      data: { user_id: 30000, is_self: false, file_hash: "hash", ...f },
    };
    const message = incoming({
      message_scene: "friend",
      peer_id: 30000,
      segments: [{ type: "file", data: f }, image],
    });
    const ingest = (e) => runtime.ingest("qq-0", e);
    if (first) await ingest(notice);
    await ingest(message);
    await ingest(message);
    if (!first) await ingest(notice);
    await ingest(notice);
    await ingest({ ...message, data: { ...message.data, message_seq: 2 } });
    const rows = memory.db
      .prepare("SELECT * FROM events WHERE kind='message.received'")
      .all();
    assert.equal(rows.length, 2);
    assert.equal(
      memory.db
        .prepare("SELECT count(*) n FROM events WHERE kind='file.metadata'")
        .get().n,
      1,
    );
    const e = memory.transportEvent(rows[0], "private:30000");
    assert.doesNotMatch(rows[0].payload, /temporary-key/);
    await attachmentUrl(runtime, "agent-0", e, f);
    assert.deepEqual(calls[0], [
      "get_private_file_download_url",
      {
        file_id: "fid",
        file_hash: "hash",
        user_id: 30000,
        is_self_send: false,
      },
    ]);
    await mediaUrl(runtime, "agent-0", e, image.data);
    assert.deepEqual(calls[1], [
      "get_resource_temp_url",
      { resource_id: "resource" },
    ]);
    await assert.rejects(
      attachmentUrl(runtime, "agent-0", { ...e, senderId: "30001" }, f),
      /FILE_DOWNLOAD_UNAVAILABLE/,
    );
    await assert.rejects(
      mediaUrl(
        runtime,
        "agent-0",
        { ...e, payload: { ...e.payload, messageNamespace: "onebot" } },
        image.data,
      ),
      /QQ_GATEWAY_MISMATCH/,
    );
    assert.equal(calls.length, 2);
  }
});
test("known capability differences affect the catalogue and invocation", async (t) => {
  const cfg = settings(),
    a = cfg.agents[0];
  a.behavior.actions.react = true;
  for (const name of [
    "qq_official_sticker_collect",
    "qq_official_sticker_remark",
    "qzone_read",
    "qzone_post",
    "qq_peer_qzone_read",
  ]) {
    assert.equal(toolAvailable(a, name, "group:20000", cfg), false);
  }
  a.tools.push(
    "qq_react",
    "qq_official_sticker_collect",
    "qq_official_sticker_remark",
  );
  assert.equal(toolAvailable(a, "qq_react", "private:30000", cfg), false);
  assert.equal(toolAvailable(a, "qq_react", "group:20000", cfg), true);
  const { runtime, ctx, calls } = fake(t, () => null, cfg);
  const selected = runtime.toolsFor(runtime.agent("agent-0"), ctx.conversation);
  assert.ok(
    selected.includes("qq_react") && selected.includes("qq_delivery_status"),
  );
  assert.ok(
    !selected.includes("qq_official_sticker_collect") &&
      !selected.includes("qq_official_sticker_remark"),
  );
  assert.ok(
    !runtime
      .toolsFor(runtime.agent("agent-0"), "private:30000")
      .includes("qq_react"),
  );
  await assert.rejects(
    runtime.callTool(ctx, "qq_official_sticker_collect", {}),
    /TOOL_DISABLED|TOOL_NOT_ALLOWED/,
  );
  assert.equal(calls.length, 0);
});
test("a Milky forwarded image keeps a claimed author, scoped resources and a byte-free archive", async (t) => {
  const cfg = settings();
  cfg.agents[0].tools.push(
    "qq_forward_read",
    "qq_forward_send",
    "qq_image_read",
  );
  const { runtime, memory, ctx, calls, root } = fake(
    t,
    (action, params) => {
      if (action === "get_resource_temp_url")
        return { url: "https://qq.invalid/temp" };
      if (action === "get_forwarded_messages")
        return {
          messages: [
            {
              sender_name: "claimed",
              time,
              segments: [text("fixture"), image],
            },
          ],
        };
      if (action === "send_group_message") {
        const [node] = params.message[0].data.messages;
        assert.equal(node.user_id, 30000);
        assert.equal(
          node.segments[1].data.uri,
          "base64://" + png.toString("base64"),
        );
        return { message_seq: 22, time };
      }
      if (action === "get_message")
        return {
          message: incoming({
            sender_id: 10001,
            message_seq: 22,
            segments: [{ type: "forward", data: { forward_id: "confirmed" } }],
          }).data,
        };
    },
    cfg,
  );
  runtime.media = new MediaAssetStore(path.join(root, "media"));
  runtime.media.fetchBuffer = async () => png;
  const observed = (id, segments) =>
    memory.append({
      kind: "message.received",
      senderId: "30000",
      connectionId: "qq-0",
      conversation: ctx.conversation,
      dedupe: "document:" + id,
      messageId: id,
      body: "fixture",
      payload: {
        messageNamespace: "milky",
        trustedInput: true,
        raw: { self_id: 10001 },
        segments,
      },
    }).id;
  const rootId = observed("19", [
    { type: "forward", data: { id: "envelope" } },
  ]);
  const forward = await runtime.callTool(ctx, "qq_forward_read", {
    eventId: rootId,
  });
  assert.equal(forward.items.length, 1);
  const original = memory.db
    .prepare("SELECT * FROM events WHERE id=?")
    .get(forward.items[0].id);
  assert.equal(original.origin, "forward-claimed-author");
  assert.doesNotMatch(original.payload, /temporary-key/);
  const node = memory.transportEvent(original, ctx.conversation);
  const asset = await readEventImage(runtime, ctx, node, { source: "image" });
  assert.equal(asset.bytes, png.length);
  const direct = observed("20", [
    text("fixture"),
    { type: "image", data: { resource_id: "direct" } },
  ]);
  const result = await sendReviewed(
    (args) => runtime.callTool(ctx, "qq_forward_send", args),
    { requestId: "picture-forward", eventIds: [direct] },
  );
  assert.ok(result.eventId);
  const sent = memory.db
    .prepare("SELECT payload FROM events WHERE id=?")
    .get(result.eventId);
  assert.doesNotMatch(sent.payload, /base64:|qq\.invalid/);
  assert.equal(
    calls.filter(([action]) => action === "send_group_message").length,
    1,
  );
});
test("a missing photo inside a received forward is reported as a partial delivery", async (t) => {
  const { transport, calls } = fake(t, (action) => {
    if (action === "send_group_message") return { message_seq: 15, time };
    if (action === "get_message")
      return {
        message: incoming({
          sender_id: 10001,
          message_seq: 15,
          segments: [{ type: "forward", data: { forward_id: "fixture" } }],
        }).data,
      };
    if (action === "get_forwarded_messages")
      return {
        messages: [
          { sender_name: "source", time, segments: [text("caption")] },
        ],
      };
  });
  const group = "group:20000";
  const receipt = await transport.sendForward(group, [
    {
      data: {
        uin: "30000",
        name: "source",
        content: [
          text("caption"),
          { type: "image", data: { file: "base64://YQ==" } },
        ],
      },
    },
  ]);
  const verdict = await transport.verifyReceipt(group, receipt);
  assert.equal(verdict.reason, "MILKY_CONTENT_PARTIAL");
  assert.deepEqual(verdict.missing, ["image"]);
  assert.equal(
    calls.filter(([action]) => action === "send_group_message").length,
    1,
  );
  assert.doesNotMatch(JSON.stringify(receipt.proof), /caption|base64/);
});
test("a crash after the provisional sequence reopens unknown, verifies exactly once and never resubmits", async (t) => {
  const reading = Promise.withResolvers(),
    blocked = Promise.withResolvers();
  const first = media(t, async (action) => {
    if (action === "send_group_message") return { message_seq: 77, time };
    if (action === "get_message") {
      reading.resolve();
      return blocked.promise;
    }
  });
  const sending = assert.rejects(first.send(), /DELIVERY_UNKNOWN/);
  await reading.promise;
  const copy = path.join(first.root, "checkpoint.sqlite");
  try {
    await backup(first.store.db, copy);
  } finally {
    blocked.resolve(failure(-500));
  }
  await sending;
  const memory = new MemoryStore(copy);
  const r = new Runtime({
    memory,
    configStore: first.configStore,
    backendFactory: () => ({ close: async () => {} }),
  });
  t.after(async () => {
    await r.close();
    memory.close();
  });
  const mem = memory.bind("agent-0");
  assert.equal(mem.delivery("composite").status, "unknown");
  assert.equal(mem.delivery("composite").message_id, "77");
  let delivered = [text("caption")];
  const calls = [];
  const wire = createTransport(settings().connections[0], {
    fetchImpl: async (url, options) => {
      calls.push(url.split("/").at(-1));
      assert.deepEqual(JSON.parse(options.body), {
        message_seq: 77,
        peer_id: 20000,
        message_scene: "group",
      });
      return Response.json(
        ok({
          message: incoming({
            message_seq: 77,
            sender_id: 10001,
            segments: delivered,
          }).data,
        }),
      );
    },
  });
  wire.connected = true;
  r.transports.set("qq-0", wire);
  const ctx = context(r);
  const check = () =>
    r.callTool(ctx, "qq_delivery_status", { verifyRequestId: "composite" });
  const firstCheck = await check();
  assert.equal(firstCheck.verification.reason, "MILKY_CONTENT_PARTIAL");
  assert.deepEqual(firstCheck.verification.missing, ["image"]);
  const observed = await r.callTool(ctx, "qq_delivery_status", {});
  assert.equal(observed.latest.reason, "MILKY_CONTENT_PARTIAL");
  assert.equal(observed.items[0].reason, "MILKY_CONTENT_PARTIAL");
  assert.deepEqual(observed.items[0].missing, ["image"]);
  assert.equal(observed.latest.status, "unknown");
  assert.deepEqual(mem.unresolvedDeliveries().items[0].missing, ["image"]);
  assert.throws(
    () => mem.reconcileDelivery("composite", "failed"),
    /MILKY_CONTENT_PARTIAL/,
  );
  delivered = [text("caption"), image];
  assert.equal(
    (await r.deliveryRecovery.verify(ctx, "composite")).status,
    "sent",
  );
  assert.equal(
    (await r.deliveryRecovery.verify(ctx, "composite")).status,
    "sent",
  );
  assert.deepEqual(calls, ["get_message", "get_message"]);
  assert.equal(
    memory.db
      .prepare(
        "SELECT count(*) n FROM events WHERE kind='message.sent' AND message_id='77'",
      )
      .get().n,
    1,
  );
  assert.ok(r.status().connections[0].lastConfirmedAt);
});
