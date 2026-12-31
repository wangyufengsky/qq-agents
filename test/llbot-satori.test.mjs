import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as flush } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";
import { config, fixture, context } from "./helpers.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { assertCredentials } from "../src/core/outbound-policy.mjs";
import { startTypingIndicator } from "../src/core/typing-indicator.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { createTransport } from "../src/transport/gateway.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { mcpResult, toolSpecs } from "../src/tools/index.mjs";
import { referencedSecrets } from "../src/cli/doctor.mjs";

const owner = "private:30000";
const satori = { port: 5601, tokenEnv: "QQ_TEST_SUPPLEMENT_A" };
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const methods = [
  "qzone_read",
  "qq_peer_qzone_read",
  "qzone_post",
  "qq_official_sticker_collect",
];
const settings = (n = 1) => {
  const cfg = config(n);
  for (const [i, c] of cfg.connections.entries()) {
    delete c.wsUrl;
    Object.assign(c, {
      gateway: "milky",
      messageIdNamespace: "milky",
      tokenEnv: "QQ_TEST_PRIMARY_" + i,
      accountId: String(10001 + i),
    });
    const a = cfg.agents[i];
    a.ownerIds = ["30000"];
    Object.assign(a.behavior.actions, {
      qzone: true,
      peerQzone: true,
      react: true,
    });
    a.tools.push(
      ...methods,
      "qq_react",
      "qq_official_sticker_remark",
      "qq_official_stickers",
      "qq_official_sticker_read",
      "sticker_collect",
      "sticker_list",
    );
  }
  return cfg;
};

class Socket extends EventEmitter {
  constructor() {
    super();
    queueMicrotask(() => this.emit("open"));
  }
  close() {
    this.closed = true;
  }
}
async function setup(t, handle = () => {}, cfg = settings()) {
  const calls = [];
  const f = fixture(t, { cfg: validateConfig(cfg) });
  f.runtime.media = new MediaAssetStore(path.join(f.root, "media"));
  let list = 0;
  const channels = [];
  for (const c of f.runtime.config.connections) {
    for (const env of [c.tokenEnv, satori.tokenEnv]) {
      if (channels.length && env === satori.tokenEnv) continue;
      const old = process.env[env];
      process.env[env] = "fixture-" + env;
      t.after(() => {
        if (old === undefined) delete process.env[env];
        else process.env[env] = old;
      });
    }
    const channel = createTransport(c, {
      WebSocketImpl: Socket,
      fetchImpl: async (url, opts) => {
        const u = new URL(url),
          body = JSON.parse(opts.body),
          method = u.pathname.split("/").at(-1);
        const call = {
          url,
          method,
          body,
          headers: opts.headers,
          signal: opts.signal,
          redirect: opts.redirect,
          verb: opts.method,
        };
        calls.push(call);
        const result = await handle(call);
        if (result instanceof Response) return result;
        if (u.pathname.startsWith("/v1/"))
          return Response.json(
            result ??
              (method === "login.get"
                ? { platform: "ntqq", status: 1, user: { id: c.accountId } }
                : {}),
          );
        const basic = {
          get_impl_info: {
            impl_name: "LLBot",
            impl_version: "1.1.1",
            milky_version: "1.3",
          },
          get_login_info: { uin: Number(c.accountId) },
          get_friend_info: { friend: { user_id: body.user_id } },
          get_group_member_info: {
            member: { user_id: body.user_id, group_id: body.group_id },
          },
          get_custom_face_url_list: {
            urls: ["https://example.invalid/transient-" + list++],
          },
          send_group_message: { message_seq: 1, time: 1800000000 },
        };
        return Response.json({
          status: "ok",
          retcode: 0,
          data: result ?? basic[method],
        });
      },
    });
    f.runtime.transports.set(c.id, channel);
    await channel.connect();
    channels.push(channel);
  }
  await flush();
  const ctx = context(f.runtime, "agent-0", owner);
  const change = async (value) => {
    const next = structuredClone(f.runtime.config);
    if (value) next.connections[0].satori = value;
    else delete next.connections[0].satori;
    return f.runtime.changeConfig(next, f.configStore.revision);
  };
  return {
    ...f,
    channels,
    ctx,
    change,
    calls,
    channel: channels[0],
    memory: f.store.bind(ctx.agentId),
    call: (name, args = {}, at = ctx) => f.runtime.callTool(at, name, args),
    attempts: (name) => calls.filter((c) => c.method === name),
  };
}
const enabled = (n = 1) => {
  const cfg = settings(n);
  cfg.connections[0].satori = { ...satori };
  return cfg;
};

test("Satori is an optional local Milky credential, separate from chat and other accounts", () => {
  for (const extra of [
    { port: 0 },
    { port: 65536 },
    { tokenEnv: "QQ_TEST_PRIMARY_0" },
    { tokenEnv: "bad" },
    { url: "https://example.invalid" },
  ]) {
    const cfg = enabled();
    Object.assign(cfg.connections[0].satori, extra);
    assert.throws(() => validateConfig(cfg));
  }
  const old = config(1);
  old.connections[0].satori = satori;
  assert.throws(() => validateConfig(old));
  const remote = enabled();
  Object.assign(remote.connections[0], {
    allowPrivateNetwork: true,
    httpUrl: "http://192.168.1.5:3100",
  });
  assert.throws(() => validateConfig(remote));
  const mixed = enabled(2);
  Object.assign(mixed.connections[1], {
    gateway: "onebot",
    messageIdNamespace: "onebot",
    allowPrivateNetwork: true,
    httpUrl: "http://gateway:5601",
    wsUrl: "ws://gateway:5601",
  });
  assert.doesNotThrow(() => validateConfig(mixed));
  mixed.connections[1].httpUrl = "http://localhost:5601";
  assert.throws(() => validateConfig(mixed), /SATORI_CONFIG_CONFLICT/);
  for (const other of [
    { ...satori, port: 5602 },
    { ...satori, tokenEnv: "QQ_TEST_SUPPLEMENT_B" },
  ]) {
    const cfg = enabled(2);
    cfg.connections[1].satori = other;
    assert.throws(() => validateConfig(cfg), /SATORI_CONFIG_CONFLICT/);
  }
  assert.ok(new Set(referencedSecrets(enabled())).has(satori.tokenEnv));
  assert.ok(
    !new Set(referencedSecrets(enabled(), { includeCapabilities: false })).has(
      satori.tokenEnv,
    ),
  );
});

test("saving one optional client never reconnects three live channels or changes another tool set", async (t) => {
  const f = await setup(t, undefined, settings(3));
  const sockets = f.channels.map((c) => c.socket);
  const tools = (i) => f.runtime.toolsFor(f.runtime.agent("agent-" + i), owner);
  assert.equal(f.attempts("login.get").length, 0);
  assert.equal(f.channel.setTyping, undefined);
  assert.ok(!methods.some((n) => tools(0).includes(n)));
  const fault = t.mock.method(f.configStore, "save", () => {
    throw Error("test-save");
  });
  await assert.rejects(f.change(satori), /test-save/);
  fault.mock.restore();
  assert.equal(f.attempts("login.get").length, 0);
  const update = await f.change(satori);
  await flush();
  assert.deepEqual(update.affectedAgents, []);
  assert.equal(f.runtime.status().connections[0].satori.verified, true);
  for (const name of methods) assert.ok(tools(0).includes(name), name);
  assert.ok(!tools(0).includes("qq_official_sticker_remark"));
  assert.ok(!tools(0).includes("qq_react"));
  for (const i of [1, 2]) assert.ok(!methods.some((n) => tools(i).includes(n)));
  const ctx = context(f.runtime, "agent-0", owner);
  const names = [...methods, "sticker_collect", "qq_official_sticker_read"];
  const specs = scopedCatalog(f.runtime, ctx, { names }).tools;
  assert.deepEqual(specs, toolSpecs(names));
  assert.match(
    specs.find((s) => s.name === "sticker_collect").description,
    /本地备注/,
  );
  await f.change({ ...satori, port: 5602 });
  await flush();
  assert.deepEqual(
    f.attempts("login.get").map((c) => c.url),
    [
      "http://127.0.0.1:5601/v1/login.get",
      "http://127.0.0.1:5602/v1/login.get",
    ],
  );
  await f.change();
  assert.equal(f.channel.setTyping, undefined);
  await assert.rejects(
    f.call("qzone_read", {}, ctx),
    /TOOL_DISABLED|TOOL_NOT_ALLOWED/,
  );
  for (const [i, channel] of f.channels.entries()) {
    assert.equal(f.runtime.transports.get("qq-" + i), channel);
    assert.equal(channel.socket, sockets[i]);
    assert.ok(channel.connected && !channel.socket.closed);
  }
});

test("missing credentials and rejected requests recover by rechecking only the auxiliary login", async (t) => {
  let reject = true;
  const f = await setup(t, ({ method }) => {
    if (method === "getQzoneUserFeeds")
      return reject
        ? new Response("hidden", { status: 401 })
        : { uin: "10001", feeds: [] };
  });
  const socket = f.channel.socket;
  delete process.env[satori.tokenEnv];
  await f.change(satori);
  await flush();
  assert.equal(f.channel.satori.status.error, "SATORI_TOKEN_ENV_MISSING");
  assert.equal(f.attempts("login.get").length, 0);
  process.env[satori.tokenEnv] = "fixture-replacement";
  assert.throws(
    () =>
      assertCredentials(f.runtime, f.ctx, {
        text: process.env[satori.tokenEnv],
      }),
    /SENSITIVE_OUTPUT_BLOCKED/,
  );
  await assert.rejects(f.call("qzone_read"), /QZONE_READ_FAILED/);
  assert.equal(f.channel.satori.status.verified, false);
  assert.equal(f.channel.satori.status.error, "SATORI_ACCESS_DENIED");
  reject = false;
  assert.deepEqual((await f.call("qzone_read")).posts, []);
  assert.equal(f.attempts("login.get").length, 2);
  assert.equal(f.channel.socket, socket);
  assert.ok(f.channel.connected);
});

const feed = (uin) => ({
  uin,
  feeds: [
    {
      uin,
      feedId: "post",
      createdAt: 1800000000,
      content: "x".repeat(1100),
      commentCount: 2,
      comments: [{ content: "hidden" }],
      media: [{ type: "image", originUrl: "hidden" }, { type: "video" }],
    },
  ],
});
test("self and peer Qzone bind the current target and drop extra fields without blocking other actions", async (t) => {
  let wrong = false;
  const f = await setup(
    t,
    ({ method, body }) => {
      if (method === "getQzoneUserFeeds") {
        const list = feed(body[0].uin);
        if (wrong) list.feeds[0].uin = "30002";
        return list;
      }
    },
    enabled(),
  );
  const mine = await f.call("qzone_read");
  assert.deepEqual(mine.posts, [
    {
      id: "post",
      text: "x".repeat(1000),
      createdAt: new Date(1800000000000).toISOString(),
      images: 1,
      comments: 2,
    },
  ]);
  const [first] = f.attempts("getQzoneUserFeeds");
  assert.equal(
    first.url,
    "http://127.0.0.1:5601/v1/internal/web/getQzoneUserFeeds",
  );
  assert.deepEqual(first.body, [{ uin: "10001", count: 5, filterAds: true }]);
  assert.equal(
    first.headers.authorization,
    "Bearer fixture-" + satori.tokenEnv,
  );
  assert.equal(first.headers["Satori-User-ID"], "10001");
  assert.equal(first.headers["Satori-Platform"], "ntqq");
  assert.equal(first.redirect, "error");
  assert.equal(first.verb, "POST");
  await assert.rejects(
    f.call("qq_peer_qzone_read", { userId: "30001" }),
    /TARGET_DENIED/,
  );
  assert.equal(f.attempts("getQzoneUserFeeds").length, 1);
  const peer = await f.call("qq_peer_qzone_read");
  assert.equal(peer.userId, "30000");
  assert.ok(!JSON.stringify(peer).includes("hidden"));
  const group = context(f.runtime);
  await f.call("qq_peer_qzone_read", { userId: "30001", limit: 1 }, group);
  assert.deepEqual(f.attempts("get_group_member_info")[0].body, {
    group_id: 20000,
    user_id: 30001,
    no_cache: true,
  });
  assert.equal(f.attempts("getQzoneUserFeeds").at(-1).body[0].uin, "30001");
  wrong = true;
  await assert.rejects(f.call("qq_peer_qzone_read"), /QZONE_TARGET_MISMATCH/);
  await f.call("qq_official_stickers");
});

test("a revoked space permission cannot release a pending response", async (t) => {
  const f = await setup(
    t,
    ({ method }) => {
      if (method === "getQzoneUserFeeds") {
        f.runtime.agent("agent-0").behavior.actions.qzone = false;
        return feed("10001");
      }
    },
    enabled(),
  );
  await assert.rejects(f.call("qzone_read"), /TOOL_DISABLED|QZONE_READ_FAILED/);
  assert.equal(f.attempts("getQzoneUserFeeds").length, 1);
});

test("login mismatch or Satori rejection cannot leak an actor's credentials, send an action, or drop Milky", async (t) => {
  for (const result of [
    { platform: "ntqq", status: 1, user: { id: "10002" } },
    new Response("private", { status: 403 }),
  ]) {
    const f = await setup(
      t,
      ({ method }) => (method === "login.get" ? result : undefined),
      enabled(),
    );
    assert.equal(f.channel.satori.status.verified, false);
    await assert.rejects(
      f.call("qzone_post", { content: "draft", requestId: "wrong" }),
      /QZONE_LOGIN_REQUIRED|QQ_ACCOUNT_MISMATCH/,
    );
    assert.equal(f.memory.delivery("wrong").status, "failed");
    assert.equal(f.attempts("publishQzoneMood").length, 0);
    const primary = await f.channel.send("group:20000", [
      { type: "text", data: { text: "ok" } },
    ]);
    assert.ok(primary.messageId);
    assert.equal(f.attempts("send_group_message").length, 1);
    assert.ok(f.channel.connected);
    assert.ok(
      !JSON.stringify(f.runtime.status().connections).includes("private"),
    );
  }
});

test("only the reviewed public text is posted, once, on its original delivery ledger", async (t) => {
  const f = await setup(
    t,
    ({ method }) =>
      method === "publishQzoneMood"
        ? { ok: true, code: 0, feedId: "sent" }
        : undefined,
    enabled(),
  );
  f.ctx.privateRead.add("operations:synthetic");
  const args = { requestId: "review", content: "approved words" };
  const proposal = await f.call("qzone_post", args);
  assert.equal(proposal.status, "awaiting_approval");
  assert.equal(f.attempts("publishQzoneMood").length, 0);
  const [{ approvalId, agentId, digest }] = f.runtime.qzoneApprovals.list();
  const result = await f.runtime.qzoneApprovals.act({
    approvalId,
    agentId,
    digest,
    action: "approve",
  });
  assert.equal(result.status, "sent");
  assert.equal(f.memory.delivery("review").status, "sent");
  assert.deepEqual(
    f.attempts("publishQzoneMood").map((c) => c.body),
    [[{ content: args.content, visibility: "public" }]],
  );
});

test("only explicit refusal is failed, ambiguous publication blocks a second public post", async (t) => {
  for (const [value, unknown] of [
    [{ ok: false, code: 42 }, false],
    [{ ok: false, code: -1 }, true],
    [{ ok: true, code: 0 }, true],
    [new Response("private", { status: 500 }), true],
    [new Response("not json"), true],
  ]) {
    const f = await setup(
      t,
      ({ method }) => (method === "publishQzoneMood" ? value : undefined),
      enabled(),
    );
    const post = (requestId) =>
      f.call("qzone_post", { requestId, content: "body" });
    await assert.rejects(
      post("initial"),
      unknown ? /DELIVERY_UNKNOWN/ : /QZONE_REJECTED/,
    );
    assert.equal(
      f.memory.delivery("initial").status,
      unknown ? "unknown" : "failed",
    );
    if (unknown) await assert.rejects(post("new-id"), /QZONE_POST_UNCONFIRMED/);
    assert.equal(f.attempts("publishQzoneMood").length, 1);
    assert.ok(f.channel.connected);
  }
});

test("an in-flight read is cancelled on detach but a published action may still settle", async (t) => {
  const started = Promise.withResolvers(),
    read = Promise.withResolvers(),
    receipt = Promise.withResolvers();
  const f = await setup(
    t,
    ({ method, signal }) => {
      if (method === "getQzoneUserFeeds") {
        read.resolve();
        return new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(Error("cancelled")), {
            once: true,
          }),
        );
      }
      if (method === "publishQzoneMood") {
        started.resolve();
        return receipt.promise;
      }
    },
    enabled(),
  );
  const pendingRead = assert.rejects(f.call("qzone_read"), /QZONE_READ_FAILED/);
  await read.promise;
  const pendingWrite = f.call("qzone_post", {
    content: "body",
    requestId: "writing",
  });
  await started.promise;
  await f.change();
  receipt.resolve({ ok: true, code: 0, feedId: "published" });
  await pendingRead;
  await pendingWrite;
  assert.equal(f.memory.delivery("writing").status, "sent");
  assert.equal(f.attempts("publishQzoneMood").length, 1);
  assert.ok(f.channel.connected);
});

test("only a role-owned image may be collected, temp files disappear even after an ambiguous upload", async (t) => {
  const paths = [],
    readable = [];
  const cfg = enabled(2);
  cfg.agents[0].maxConsecutiveSends = 4;
  const f = await setup(
    t,
    ({ method, body }) => {
      if (method === "addCustomFace") {
        paths.push(body[0]);
        readable.push(fs.readFileSync(body[0]).equals(png));
        if (paths.length === 3)
          throw new DOMException("hidden", "TimeoutError");
        if (paths.length === 4) return { retCode: 7, errMsg: "hidden" };
        return paths.length === 1
          ? { retCode: 0, emojiId: "collected" }
          : { retCode: 0, emojiId: "" };
      }
    },
    cfg,
  );
  const { id } = f.runtime.media.put("agent-1", png, "image/png");
  const collect = (requestId) =>
    f.call("qq_official_sticker_collect", { mediaId: id, requestId });
  await assert.rejects(collect("other"), /MEDIA_NOT_FOUND/);
  assert.equal(paths.length, 0);
  f.runtime.media.put("agent-0", png, "image/png");
  await collect("ok");
  await collect("ok");
  assert.equal(f.memory.delivery("ok").status, "sent");
  await assert.rejects(collect("uncertain"), /DELIVERY_UNKNOWN/);
  assert.equal(f.memory.delivery("uncertain").status, "unknown");
  await assert.rejects(collect("timeout"), /DELIVERY_UNKNOWN/);
  assert.equal(f.memory.delivery("timeout").status, "unknown");
  await assert.rejects(collect("refused"), /DELIVERY_FAILED/);
  assert.equal(f.memory.delivery("refused").status, "failed");
  assert.deepEqual(readable, [true, true, true, true]);
  assert.ok(paths.every((file) => !fs.existsSync(path.dirname(file))));
  assert.ok(paths[0] !== paths[1]);
});

test("local titles survive a rotating official URL with byte identity, independent per role and without Satori", async (t) => {
  const f = await setup(t, undefined, settings(2));
  f.runtime.fetchOfficialStickerImage = async () => png;
  const read = async (at) => {
    const { items } = await f.call("qq_official_stickers", {}, at);
    assert.deepEqual(Object.keys(items[0]), ["id"]);
    return f.call("qq_official_sticker_read", { id: items[0].id }, at);
  };
  const image = await read();
  const collect = (args) =>
    f.call("sticker_collect", { mediaId: image.id, ...args });
  await collect({ title: "first", tags: ["tagged"] });
  await collect({ title: "renamed" });
  const again = await read();
  assert.equal(again.id, image.id);
  assert.deepEqual(again.tags, ["tagged"]);
  assert.equal(again.localRemark, "renamed");
  const delivered = JSON.parse(mcpResult(again).content[0].text);
  assert.equal(delivered.localRemark, "renamed");
  assert.deepEqual(delivered.tags, ["tagged"]);
  const limited = context(f.runtime, "agent-0", owner);
  limited.allowedTools = ["qq_official_stickers", "qq_official_sticker_read"];
  const restricted = JSON.parse(mcpResult(await read(limited)).content[0].text);
  assert.equal(restricted.localRemark, undefined);
  assert.equal(restricted.tags, undefined);
  const matches = await f.call("sticker_list", { query: "tagged" });
  assert.equal(matches[0].title, "renamed");
  const second = await read(context(f.runtime, "agent-1", owner));
  assert.equal(second.localRemark, undefined);
  await collect({ title: "last", tags: [] });
  assert.deepEqual((await read()).tags, []);
  assert.equal(f.attempts("login.get").length, 0);
  assert.equal(f.attempts("addCustomFace").length, 0);
});

test("typing uses only the current private target once and cannot outlive its active turn", async (t) => {
  const f = await setup(
    t,
    ({ method }) => {
      if (method === "getUidByUin") return "u_fixture";
      if (method === "setPrivateInputStatus") return { retCode: 0 };
    },
    enabled(),
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stop = startTypingIndicator(f.runtime, f.ctx);
  startTypingIndicator(f.runtime, context(f.runtime));
  t.mock.timers.tick(499);
  assert.equal(f.attempts("getUidByUin").length, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(
    f.attempts("getUidByUin").map((c) => c.body),
    [[30000]],
  );
  assert.deepEqual(
    f.attempts("setPrivateInputStatus").map((c) => c.body),
    [["u_fixture", 1]],
  );
  stop();
  const short = startTypingIndicator(f.runtime, f.ctx);
  short();
  t.mock.timers.tick(5000);
  assert.equal(f.attempts("getUidByUin").length, 1);
});

test("cancelling a slow UID lookup suppresses typing and leaves normal delivery available", async (t) => {
  const resolving = Promise.withResolvers(),
    value = Promise.withResolvers();
  const f = await setup(
    t,
    ({ method }) => {
      if (method === "getUidByUin") {
        resolving.resolve();
        return value.promise;
      }
    },
    enabled(),
  );
  const controller = new AbortController();
  const typing = f.channel.setTyping(owner, { signal: controller.signal });
  await resolving.promise;
  controller.abort();
  value.resolve("u_fixture");
  await assert.rejects(typing);
  assert.equal(f.attempts("setPrivateInputStatus").length, 0);
  assert.ok(
    (
      await f.channel.send("group:20000", [
        { type: "text", data: { text: "still connected" } },
      ])
    ).messageId,
  );
});

test("Satori distinguishes offline, unreachable and account mismatch despite a live socket", async (t) => {
  let result = { platform: "ntqq", status: 0, user: { id: "10001" } };
  const f = await setup(
    t,
    ({ method }) => (method === "login.get" ? result : undefined),
    enabled(),
  );
  const login = () => f.runtime.status().connections[0].login;
  assert.equal(f.channel.connected, true);
  assert.equal(login().online, false);
  assert.ok(login().checkedAt);
  for (const response of [
    new Response("private", { status: 503 }),
    { platform: "ntqq", status: 0, user: { id: "10002" } },
    { platform: "ntqq", status: 2, user: { id: "10001" } },
  ]) {
    result = response;
    await f.channel.satori.checkLogin();
    assert.equal(login().online, null);
  }
  result = { platform: "ntqq", status: 1, user: { id: "10001" } };
  await Promise.all([
    f.channel.satori.checkLogin(),
    f.channel.satori.checkLogin(),
  ]);
  assert.equal(login().online, true);
  assert.equal(f.attempts("login.get").length, 5);
  assert.equal(f.channel.connected, true);
});
