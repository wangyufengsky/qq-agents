import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gzipSync, brotliCompressSync } from "node:zlib";
import { FileStore, fileName } from "../src/tools/files.mjs";
import { downloadFile, requestFile } from "../src/multimodal/download.mjs";
import { FILE_TOOL_NAMES } from "../src/tools/file-tools.mjs";
import { filesSchema } from "../src/core/policy.mjs";
import { OneBot, normalizeEvent } from "../src/transport/onebot.mjs";
import { createServer } from "../src/server.mjs";
import { ConfigStore } from "../src/core/config.mjs";
import { config, fixture, temp, raw } from "./helpers.mjs";

test("local directory grants cannot import another agent's library", (t) => {
  const root = temp(t),
    library = new FileStore(path.join(root, "files")),
    policy = filesSchema.parse({ localRoots: [root] });
  const file = library.put(
    "agent-b",
    Buffer.from("other agent"),
    "other.txt",
    policy,
  );
  assert.throws(
    () =>
      library.import("agent-a", 0, `files/agent-b/${file.fileId}.bin`, policy),
    /FILE_PATH_DENIED/,
  );
});

test("local directory grants cannot import relay credentials or temporary credential files", (t) => {
  const root = temp(t);
  const library = new FileStore(path.join(root, "files"));
  const policy = filesSchema.parse({ localRoots: [root] });
  for (const name of ["relay-token", "relay-token.copy.tmp"]) {
    fs.writeFileSync(path.join(root, name), "synthetic-private-relay");
    assert.throws(
      () => library.import("agent-a", 0, name, policy),
      /FILE_PATH_DENIED/,
    );
  }
});

test("revocation prevents queued uploads while preserving an already confirmed in-flight receipt", async (t) => {
  const { runtime, ctx, store, configStore } = await setup(t);
  const file = await call(runtime, ctx, "file_create", {
    name: "a.txt",
    text: "bytes",
  });
  let finish,
    started,
    sends = 0;
  const ready = new Promise((r) => {
    started = r;
  });
  runtime.transports.get("qq-0").sendFile = () => {
    sends++;
    started();
    return new Promise((r) => {
      finish = r;
    });
  };
  const first = call(runtime, ctx, "qq_send_file", {
    requestId: "first",
    fileId: file.fileId,
  });
  await ready;
  const queued = call(runtime, ctx, "qq_send_file", {
    requestId: "queued",
    fileId: file.fileId,
  });
  const rejection = assert.rejects(queued, /PAUSED_OR_EXPIRED/);
  await runtime.changeFilePermissions(
    "agent-0",
    { enabled: false },
    configStore.revision,
  );
  finish({ confirmed: true, fileId: "receipt" });
  const receipt = await first;
  assert.equal(receipt.status, "sent");
  await rejection;
  assert.equal(sends, 1);
  const deliveries = store.db
    .prepare("SELECT request_id,status FROM deliveries WHERE agent_id=?")
    .all("agent-0");
  assert.deepEqual(
    deliveries.map(({ request_id, status }) => [request_id, status]),
    [[receipt.requestId, "sent"]],
  );
});

async function setup(t, options = {}) {
  const cfg = config(2);
  for (const a of cfg.agents) {
    a.files.enabled = true;
    a.tools.push(...FILE_TOOL_NAMES);
  }
  const f = fixture(t, { cfg });
  f.runtime.files = new FileStore(path.join(f.root, "files"), options);
  return { ...f, ctx: f.runtime.makeContext("agent-0", "group:20000") };
}
const call = (r, c, name, args = {}) => r.callTool(c, name, args);

test("generated text files enforce the same credential filter as QQ text before registration", async (t) => {
  const { runtime, ctx } = await setup(t);
  for (const text of [
    ctx.token,
    "sk-" + "x".repeat(24),
    "Bearer " + "b".repeat(24),
    "ghp_" + "c".repeat(24),
  ]) {
    await assert.rejects(
      runtime.send(ctx, { requestId: "blocked-text", text }),
      /SENSITIVE_OUTPUT_BLOCKED/,
    );
    await assert.rejects(
      call(runtime, ctx, "file_create", { name: "notes.txt", text }),
      text === ctx.token
        ? /CAPABILITY_EXFILTRATION_BLOCKED/
        : /SENSITIVE_OUTPUT_BLOCKED/,
    );
  }
  assert.equal(runtime.files.list(ctx.agentId).total, 0);
  assert.equal(runtime.transports.get("qq-0").sent.length, 0);
  const safe = await call(runtime, ctx, "file_create", {
    name: "notes.txt",
    text: "普通文件内容",
  });
  assert.equal(
    runtime.files.read(ctx.agentId, safe.fileId, 1024).buffer.toString(),
    "普通文件内容",
  );
  assert.equal(runtime.operations.pending.size, 0);
});

test("file permissions default off; admin enables each agent independently without changing pauses or connections", async (t) => {
  const { runtime, configStore } = fixture(t);
  assert.equal(runtime.agent("agent-0").files.enabled, false);
  const connection = runtime.transports.get("qq-0");
  await runtime.pause("all", true);
  const before = configStore.revision;
  await runtime.changeFilePermissions("agent-0", { enabled: true }, before);
  assert.equal(runtime.config.globalPaused, true);
  assert.equal(runtime.agent("agent-1").files.enabled, false);
  assert.ok(
    FILE_TOOL_NAMES.every((name) =>
      runtime.agent("agent-0").tools.includes(name),
    ),
  );
  assert.equal(runtime.transports.get("qq-0"), connection);
  assert.equal(runtime.operations.pending.size, 0);
  await assert.rejects(
    runtime.changeFilePermissions("agent-0", {}, before),
    /CONFIG_CONFLICT/,
  );
  const reopened = new ConfigStore(configStore.file);
  assert.equal(reopened.value.agents[0].files.enabled, true);
});

test("independent persistent libraries, quota/dedup, filename and byte integrity", (t) => {
  const root = temp(t),
    store = new FileStore(root),
    policy = filesSchema.parse({
      maxBytes: 1024,
      maxTotalBytes: 1024,
      maxFiles: 1,
    });
  const first = store.put(
    "agent-a",
    Buffer.from("独立文件"),
    "资料.txt",
    policy,
  );
  assert.throws(
    () => store.read("agent-b", first.fileId, 1024),
    /FILE_NOT_FOUND/,
  );
  store.put("agent-a", Buffer.from("独立文件"), "改名.txt", policy);
  assert.equal(store.list("agent-a").storedFiles, 1);
  assert.throws(
    () => store.put("agent-a", Buffer.from("different"), "other.txt", policy),
    /QUOTA/,
  );
  assert.throws(
    () => store.put("agent-a", Buffer.alloc(1025), "large.bin", policy),
    /TOO_LARGE/,
  );
  for (const name of ["../x", "x/y", "x\\y", ".env", "a\r\nb", "a\u202eb"])
    assert.throws(() => fileName(name), /INVALID_FILE_NAME/);
  const reopened = new FileStore(root);
  assert.equal(
    reopened.read("agent-a", first.fileId, 1024).buffer.toString(),
    "独立文件",
  );
  fs.writeFileSync(
    path.join(root, "agent-a", first.fileId + ".bin"),
    "modified",
  );
  assert.throws(
    () => reopened.read("agent-a", first.fileId, 1024),
    /INTEGRITY/,
  );
});

test("local imports allow dedicated roots, reject traversal, symlinks, hardlinks and credentials", (t) => {
  const root = temp(t),
    exports = path.join(root, "exports"),
    store = new FileStore(path.join(root, "library"));
  fs.mkdirSync(exports);
  fs.writeFileSync(path.join(exports, "report.txt"), "report");
  fs.writeFileSync(path.join(root, "outside.txt"), "outside");
  fs.symlinkSync(
    path.join(root, "outside.txt"),
    path.join(exports, "link.txt"),
  );
  fs.linkSync(path.join(root, "outside.txt"), path.join(exports, "hard.txt"));
  fs.writeFileSync(path.join(exports, "credentials.json"), "private");
  const policy = filesSchema.parse({ localRoots: [exports] });
  assert.equal(
    store.import("agent-a", 0, "report.txt", policy).name,
    "report.txt",
  );
  for (const file of [
    "../outside.txt",
    path.join(root, "outside.txt"),
    "link.txt",
    "hard.txt",
    "credentials.json",
    ".env",
  ])
    assert.throws(
      () => store.import("agent-a", 0, file, policy),
      /PATH_DENIED/,
    );
  assert.throws(
    () => store.import("agent-a", 1, "report.txt", policy),
    /PATH_DENIED/,
  );
});

test("file creation and autonomous send use current conversation, receipts and existing idempotency", async (t) => {
  const { runtime, ctx, store } = await setup(t),
    sends = [];
  runtime.transports.get("qq-0").sendFile = async (
    conversation,
    buffer,
    name,
  ) => {
    sends.push({ conversation, text: buffer.toString(), name });
    return { confirmed: true, fileId: "qq-file-fixture" };
  };
  const meta = await call(runtime, ctx, "file_create", {
    name: "总结.md",
    text: "本周总结",
  });
  const input = { requestId: "send-once", fileId: meta.fileId };
  const receipt = await call(runtime, ctx, "qq_send_file", input);
  assert.equal(receipt.gatewayFileId, "qq-file-fixture");
  assert.equal(
    (await call(runtime, ctx, "qq_send_file", input)).duplicate,
    true,
  );
  assert.deepEqual(sends, [
    { conversation: "group:20000", text: "本周总结", name: "总结.md" },
  ]);
  assert.equal(runtime.operations.pending.size, 0);
  assert.equal(runtime.status().disclosureRequests.length, 0);
  assert.equal(
    store.bind("agent-0").delivery(receipt.requestId).status,
    "sent",
  );
  const other = runtime.makeContext("agent-1", "group:20000");
  await assert.rejects(
    call(runtime, other, "qq_send_file", { ...input, requestId: "other" }),
    /FILE_NOT_FOUND/,
  );
  await assert.rejects(
    call(runtime, ctx, "qq_send_file", { ...input, userId: "30000" }),
  );
  await assert.rejects(
    call(runtime, ctx, "file_create", { name: "fake.pdf", text: "text" }),
    /EXTENSION/,
  );
});

test("unknown/rejected file sends are not retried and count against limits", async (t) => {
  const { runtime, ctx } = await setup(t);
  const file = await call(runtime, ctx, "file_create", {
    name: "a.txt",
    text: "data",
  });
  let count = 0;
  runtime.transports.get("qq-0").sendFile = async () => {
    count++;
    throw Error("timeout");
  };
  await assert.rejects(
    call(runtime, ctx, "qq_send_file", {
      fileId: file.fileId,
      requestId: "unknown",
    }),
    /DELIVERY_UNKNOWN/,
  );
  await assert.rejects(
    call(runtime, ctx, "qq_send_file", {
      fileId: file.fileId,
      requestId: "unknown",
    }),
    /ALREADY_ATTEMPTED_UNKNOWN/,
  );
  assert.equal(count, 1);
  runtime.agent("agent-0").maxSendsPerTurn = 1;
  await assert.rejects(
    call(runtime, ctx, "qq_send_file", {
      fileId: file.fileId,
      requestId: "later",
    }),
    /QQ_DRAFT_DELIVERY_UNRESOLVED/,
  );
});

test("permission revocation cancels in-flight download and cannot register bytes after returning", async (t) => {
  let finish, started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const { runtime, ctx, configStore } = await setup(t, {
    download: () => {
      started();
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  });
  const pending = call(runtime, ctx, "file_download", {
    url: "https://example.org/file.txt",
  });
  await ready;
  await assert.rejects(
    call(runtime, ctx, "file_download", {
      url: "https://example.org/other.txt",
    }),
    /BUSY/,
  );
  await runtime.changeFilePermissions(
    "agent-0",
    { enabled: false },
    configStore.revision,
  );
  finish({ buffer: Buffer.from("late"), origin: "https://example.org" });
  await assert.rejects(pending, /PAUSED_OR_EXPIRED/);
  assert.equal(runtime.files.list("agent-0").storedFiles, 0);
  assert.equal(ctx.controller.signal.aborted, true);
});

test("each permission is enforced and normal cross-chat recollection does not demand download confirmation", async (t) => {
  const { runtime, ctx } = await setup(t, {
    download: async () => ({
      buffer: Buffer.from("downloaded"),
      origin: "https://example.org",
    }),
  });
  ctx.privateRead.add("ordinary-recollection");
  const result = await call(runtime, ctx, "file_download", {
    url: "https://example.org/report.txt",
  });
  assert.equal(result.contentRead, false);
  runtime.agent("agent-0").files.download = false;
  await assert.rejects(
    call(runtime, ctx, "file_download", {
      url: "https://example.org/report.txt",
    }),
    /PERMISSION_DISABLED/,
  );
  runtime.agent("agent-0").files.send = false;
  await assert.rejects(
    call(runtime, ctx, "qq_send_file", {
      fileId: result.fileId,
      requestId: "disabled",
    }),
    /PERMISSION_DISABLED/,
  );
  runtime.agent("agent-0").files.create = false;
  await assert.rejects(
    call(runtime, ctx, "file_create", { name: "a.txt", text: "x" }),
    /PERMISSION_DISABLED/,
  );
  await runtime.pause("agent-0", true);
  await assert.rejects(call(runtime, ctx, "file_list"), /PAUSED_OR_EXPIRED/);
});

test("received QQ files bind to observed source; expired URLs refresh without accepting arbitrary file IDs", async (t) => {
  const urls = [],
    gateway = [];
  const { runtime, ctx, store } = await setup(t, {
    download: async (url) => {
      urls.push(url);
      if (url.includes("expired")) throw Error("FILE_DOWNLOAD_HTTP_ERROR");
      return {
        buffer: Buffer.from("QQ document"),
        origin: "https://example.org",
      };
    },
  });
  runtime.transports.get("qq-0").call = async (action, args) => {
    gateway.push({ action, args });
    return { url: "https://example.org/fresh" };
  };
  const event = store.bind("agent-0").append({
    dedupe: "attachment",
    conversation: "group:20000",
    connectionId: "qq-0",
    kind: "message.received",
    body: "[文件]",
    payload: {
      segments: [
        {
          type: "file",
          data: {
            file_id: "observed-id",
            name: "文档.pdf",
            url: "https://example.org/expired",
          },
        },
      ],
    },
  });
  const result = await call(runtime, ctx, "file_download", {
    eventId: event.id,
  });
  assert.equal(result.name, "文档.pdf");
  assert.equal(result.sources[0].eventId, event.id);
  assert.equal(urls.length, 2);
  assert.deepEqual(gateway, [
    {
      action: "get_group_file_url",
      args: { file_id: "observed-id", group_id: "20000", busid: 102 },
    },
  ]);
  await assert.rejects(
    call(runtime, ctx, "file_download", {
      eventId: event.id,
      fileId: "guessed",
    }),
  );
  await assert.rejects(
    call(
      runtime,
      runtime.makeContext("agent-1", "group:20000"),
      "file_download",
      { eventId: event.id },
    ),
    /RECORD_NOT_FOUND/,
  );
});

test("group uploads and offline files become visible attachment events", () => {
  for (const notice of ["group_upload", "offline_file"]) {
    const input = raw(1, {
      post_type: "notice",
      notice_type: notice,
      message: undefined,
      file: { id: "fixture", name: "附件.txt" },
    });
    if (notice === "offline_file") {
      delete input.group_id;
      input.message_type = "private";
    }
    const event = normalizeEvent(input, { accountId: "10000" });
    assert.equal(event.kind, "notice.file");
    assert.equal(event.segments[0].type, "file");
    assert.match(event.body, /尚未下载或阅读/);
  }
});

test("private attachments fall back to bounded gateway streaming when packet URLs are disabled", async (t) => {
  const { runtime, ctx, store } = await setup(t, {
    download: async () => {
      throw Error("MUST_NOT_FETCH_ARBITRARY_URL");
    },
  });
  const e = store.bind(ctx.agentId).append({
    dedupe: "private-file",
    connectionId: "qq-0",
    conversation: "private:30000",
    kind: "message.received",
    payload: {
      segments: [
        {
          type: "file",
          data: {
            file: "photo.png",
            file_id: "observed-private-file",
            file_size: "5",
          },
        },
      ],
    },
  });
  const transport = runtime.transports.get("qq-0");
  transport.call = async (action) => {
    assert.equal(action, "get_private_file_url");
    throw Object.assign(Error("ONEBOT_REJECTED"), {
      reason: "PACKET_BACKEND_DISABLED",
    });
  };
  let downloads = 0;
  transport.downloadFile = async (fileId, { maxBytes, signal }) => {
    downloads++;
    assert.equal(fileId, "observed-private-file");
    assert.equal(maxBytes, runtime.agent(ctx.agentId).files.maxBytes);
    assert.equal(signal.aborted, false);
    return { buffer: Buffer.from("image") };
  };
  const saved = await runtime.callTool(ctx, "file_download", { eventId: e.id });
  assert.equal(saved.name, "photo.png");
  assert.equal(saved.sources[0].eventId, e.id);
  assert.equal(saved.bytes, 5);
  assert.equal(downloads, 1);
  runtime.agent(ctx.agentId).files.receive = false;
  await assert.rejects(
    runtime.callTool(ctx, "file_download", { eventId: e.id }),
    /FILE_PERMISSION_DISABLED/,
  );
  assert.equal(downloads, 1);
});

test("operations-derived files retain disclosure restriction across persistence", async (t) => {
  const { runtime, ctx } = await setup(t);
  ctx.privateRead.add("operations:fixture");
  const file = await call(runtime, ctx, "file_create", {
    name: "ops.txt",
    text: "protected",
  });
  const fresh = runtime.makeContext("agent-0", "private:30000");
  await assert.rejects(
    call(runtime, fresh, "qq_send_file", {
      fileId: file.fileId,
      requestId: "ops",
    }),
    /RECALL_SOURCE_NOT_ALLOWED|DISCLOSURE_GRANT/,
  );
});

test("URL download blocks internal schemes, redirect to private hosts, and repeated redirects", async () => {
  for (const url of [
    "file:///tmp/a",
    "http://127.0.0.1/a",
    "http://[::1]/a",
    "http://10.0.0.1/a",
    "https://user:pass@example.org/a",
  ])
    await assert.rejects(downloadFile(url, { maxBytes: 1024 }), /URL_DENIED/);
  let calls = 0;
  await assert.rejects(
    downloadFile(
      "https://93.184.216.34/a",
      { maxBytes: 1024 },
      {
        request: async () => {
          calls++;
          return { redirect: "http://127.0.0.1/private" };
        },
      },
    ),
    /URL_DENIED/,
  );
  assert.equal(calls, 1);
  await assert.rejects(
    downloadFile(
      "https://93.184.216.34/a",
      { maxBytes: 1024 },
      { request: async () => ({ redirect: "/again" }) },
    ),
    /REDIRECT_LIMIT/,
  );
});

test("real HTTP download bounds bytes, pins DNS and aborts cancellation", async (t) => {
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined);
    if (req.url === "/chunked") {
      res.writeHead(200);
      res.end(Buffer.alloc(2048));
    } else if (req.url === "/length") {
      res.writeHead(200, { "content-length": 2048 });
      res.end(Buffer.alloc(2048));
    } else if (req.url === "/slow") {
      res.writeHead(200);
      res.write("start");
    } else res.end("pinned bytes");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://public-fixture.invalid:${server.address().port}`;
  const run = (suffix, signal = AbortSignal.timeout(2000)) =>
    requestFile(new URL(base + suffix), ["127.0.0.1"], {
      maxBytes: 1024,
      signal,
    });
  assert.equal((await run("/ok")).buffer.toString(), "pinned bytes");
  await assert.rejects(run("/chunked"), /TOO_LARGE/);
  await assert.rejects(run("/length"), /TOO_LARGE/);
  await assert.rejects(
    run("/slow", AbortSignal.timeout(30)),
    /CANCELLED|FAILED/,
  );
});

test("pinned downloads fail over, bound decoded bodies and discard cancelled stages", async (t) => {
  const root = temp(t);
  const data = Buffer.alloc(4096, 42);
  const controller = new AbortController();
  const server = http.createServer((req, res) => {
    assert.equal(
      req.headers.host,
      `public-fixture.invalid:${server.address().port}`,
    );
    if (req.url === "/slow") {
      res.write(Buffer.alloc(1024, 7));
      return;
    }
    const br = req.url === "/br";
    res.setHeader("content-encoding", br ? "br" : "gzip");
    res.end(br ? brotliCompressSync(data) : gzipSync(data));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://public-fixture.invalid:${server.address().port}`;
  const run = (route, options) =>
    requestFile(new URL(base + route), ["127.0.0.2", "127.0.0.1"], {
      signal: AbortSignal.timeout(2000),
      maxBytes: 4096,
      ...options,
    });
  assert.deepEqual((await run("/gzip")).buffer, data);
  assert.deepEqual((await run("/br")).buffer, data);
  await assert.rejects(run("/gzip", { maxBytes: 1024 }), /FILE_TOO_LARGE/);
  const destination = path.join(root, "receipt");
  const arrived = Promise.withResolvers();
  const pending = run("/slow", {
    destination,
    signal: controller.signal,
    onBytes: arrived.resolve,
  });
  await arrived.promise;
  controller.abort();
  await assert.rejects(pending, /FILE_DOWNLOAD_CANCELLED/);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.deepEqual(await run("/br", { destination }), { bytes: data.length });
  assert.deepEqual(fs.readFileSync(destination), data);
});

test("a 192 MiB pinned transfer publishes only the bounded on-disk result", async (t) => {
  const root = temp(t);
  const size = 192 * 1024 * 1024;
  const block = Buffer.alloc(64 * 1024, 0x72);
  const server = http.createServer((_req, res) => {
    const blocks = Readable.from(
      (function* () {
        for (let offset = 0; offset < size; offset += block.length) yield block;
      })(),
    );
    void pipeline(blocks, res).catch(() => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = new URL(`http://public-fixture.invalid:${server.address().port}`);
  const destination = path.join(root, "video");
  const signal = AbortSignal.timeout(30_000);
  assert.deepEqual(
    await requestFile(url, ["127.0.0.1"], {
      maxBytes: size,
      signal,
      destination,
    }),
    { bytes: size },
  );
  assert.equal(fs.statSync(destination).size, size);
  await assert.rejects(
    requestFile(url, ["127.0.0.1"], {
      maxBytes: size - 1,
      signal,
      destination,
    }),
    /FILE_TOO_LARGE/,
  );
  assert.deepEqual(fs.readdirSync(root), ["video"]);
  assert.equal(fs.statSync(destination).size, size);
});

test("real isolated OneBot HTTP uploads exact bytes to group/private routes and requires file receipts", async (t) => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    requests.push({ action: req.url, data: JSON.parse(Buffer.concat(chunks)) });
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        status: "ok",
        retcode: 0,
        data: requests.length === 3 ? {} : { file_id: "confirmed" },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const bot = new OneBot({
    httpUrl: `http://127.0.0.1:${server.address().port}`,
  });
  for (const conversation of ["group:20000", "private:30000"])
    assert.equal(
      (await bot.sendFile(conversation, Buffer.from("隔离附件"), "附件.txt"))
        .confirmed,
      true,
    );
  assert.deepEqual(
    requests.map((r) => r.action),
    ["/upload_group_file", "/upload_private_file"],
  );
  assert.equal(
    Buffer.from(requests[0].data.file.slice(9), "base64").toString(),
    "隔离附件",
  );
  assert.equal(requests[0].data.group_id, "20000");
  assert.equal(requests[1].data.user_id, "30000");
  await assert.rejects(
    bot.sendFile("group:20000", Buffer.from("x"), "a.txt"),
    /UNCONFIRMED/,
  );
});

test("admin HTTP permission API and uploads require authentication; both libraries remain distinct", async (t) => {
  const { runtime, configStore } = await setup(t),
    token = "test-admin-file-permissions";
  const app = createServer({ runtime, token }),
    port = await app.listen();
  t.after(() => app.close());
  const base = `http://127.0.0.1:${port}`;
  const request = (url, data, method = "POST", auth = true) =>
    fetch(base + url, {
      method,
      headers: auth ? { "x-admin-token": token } : {},
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  const policy = {
    agentId: "agent-0",
    files: { enabled: true, send: false },
    revision: configStore.revision,
  };
  assert.equal(
    (await request("/api/permissions/files", policy, "PUT", false)).status,
    401,
  );
  assert.equal(
    (await request("/api/permissions/files", policy, "PUT")).status,
    200,
  );
  assert.equal(runtime.agent("agent-0").files.send, false);
  assert.equal(
    (await request("/api/permissions/files", policy, "PUT")).status,
    409,
  );
  const result = await request("/api/files/import", {
    agentId: "agent-0",
    name: "报告.txt",
    base64: Buffer.from("资料").toString("base64"),
  });
  assert.equal(result.status, 200);
  const file = await result.json();
  const download = await request(
    `/api/files/download?agentId=agent-0&fileId=${file.fileId}`,
    null,
    "GET",
  );
  assert.equal(await download.text(), "资料");
  assert.match(download.headers.get("content-disposition"), /attachment/);
  assert.equal(
    (
      await request(
        `/api/files/download?agentId=agent-1&fileId=${file.fileId}`,
        null,
        "GET",
      )
    ).status,
    400,
  );
  assert.equal(
    (await request("/api/files?agentId=agent-1", null, "GET")).status,
    200,
  );
  assert.equal(
    (
      await request("/api/files/import", {
        agentId: "agent-0",
        name: "bad.txt",
        base64: "%%%",
      })
    ).status,
    400,
  );
});

test("file_read pages through an agent's own text file so a draft can be read back", async (t) => {
  const { runtime, ctx } = await setup(t);
  const text = "桥".repeat(1200);
  const file = await call(runtime, ctx, "file_create", {
    name: "桥上的守夜人.md",
    text,
  });
  const first = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    maxChars: 512,
  });
  assert.equal(first.name, "桥上的守夜人.md");
  assert.equal(first.text, text.slice(0, 512));
  assert.equal(first.totalChars, 1200);
  assert.equal(first.nextOffset, 512);
  assert.equal(first.contentRead, true);
  const last = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    offset: 1024,
    maxChars: 512,
  });
  assert.equal(last.text, text.slice(1024));
  assert.equal(last.nextOffset, null);
  await assert.rejects(
    call(runtime, runtime.makeContext("agent-1", "group:20000"), "file_read", {
      fileId: file.fileId,
    }),
    /FILE_NOT_FOUND/,
  );
});

test("file_read refuses binary or non-text files instead of returning garbage", async (t) => {
  const { runtime, ctx } = await setup(t);
  const policy = runtime.agent("agent-0").files;
  const image = runtime.files.put(
    "agent-0",
    Buffer.from("not really a png"),
    "photo.png",
    policy,
  );
  const broken = runtime.files.put(
    "agent-0",
    Buffer.from([0xff, 0xfe, 0x00, 0x41]),
    "broken.txt",
    policy,
  );
  for (const { fileId } of [image, broken])
    await assert.rejects(
      call(runtime, ctx, "file_read", { fileId }),
      /FILE_NOT_TEXT/,
    );
});

test("file_read keeps protection: protected files stay unread and other chats' sources taint the turn", async (t) => {
  const { runtime, ctx } = await setup(t);
  const policy = runtime.agent("agent-0").files;
  const secret = runtime.files.put(
    "agent-0",
    Buffer.from("ops notes"),
    "ops.txt",
    policy,
    {},
    true,
  );
  await assert.rejects(
    call(runtime, ctx, "file_read", { fileId: secret.fileId }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  const elsewhere = runtime.files.put(
    "agent-0",
    Buffer.from("written in a private chat"),
    "draft.txt",
    policy,
    { conversation: "private:30000", eventId: "event-elsewhere" },
  );
  assert.equal(ctx.privateRead.has("event-elsewhere"), false);
  const read = await call(runtime, ctx, "file_read", {
    fileId: elsewhere.fileId,
  });
  assert.equal(read.text, "written in a private chat");
  assert.equal(ctx.privateRead.has("event-elsewhere"), true);
});

test("file_read comes with file_list in chats and idle time, and leaves with it", async (t) => {
  const { runtime } = await setup(t);
  const a = runtime.agent("agent-0");
  // A configuration saved before file_read existed.
  a.tools = a.tools.filter((n) => n !== "file_read");
  assert(runtime.toolsFor(a, "group:20000").includes("file_read"));
  assert(runtime.toolsFor(a, "@subject").includes("file_read"));
  a.tools = a.tools.filter((n) => n !== "file_list");
  assert.equal(runtime.toolsFor(a, "group:20000").includes("file_read"), false);
  assert.equal(runtime.toolsFor(a, "@subject").includes("file_read"), false);
});

test("file_read returns exactly a short file's own bytes, not a shared pool around them", async (t) => {
  const { runtime, ctx } = await setup(t);
  const other = await call(
    runtime,
    runtime.makeContext("agent-1", "group:20000"),
    "file_create",
    {
      name: "victim.txt",
      text: "VICTIM_AGENT_PRIVATE_".repeat(40),
    },
  );
  const mine = await call(runtime, ctx, "file_create", {
    name: "short.txt",
    text: "短",
  });
  // Reads of other files around this one fill the same Buffer pool.
  runtime.files.read("agent-1", other.fileId, 1 << 20);
  const read = await call(runtime, ctx, "file_read", { fileId: mine.fileId });
  runtime.files.read("agent-1", other.fileId, 1 << 20);
  assert.equal(read.text, "短");
  assert.equal(read.totalChars, 1);
  assert.equal(read.nextOffset, null);
});

test("file_read query finds every hit with offsets that file_read can resume from", async (t) => {
  const { runtime, ctx } = await setup(t);
  const text = [
    "第一行",
    "第二行",
    "灯塔在雾里亮了",
    "第四行",
    "第五行",
    "第六行",
    "Lighthouse 再次出现：LIGHTHOUSE",
    "末行",
  ].join("\n");
  const file = await call(runtime, ctx, "file_create", {
    name: "notes.txt",
    text,
  });
  const found = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    query: "lighthouse",
  });
  assert.equal(found.contentRead, true);
  assert.equal(found.matchCount, 2);
  assert.equal(found.truncated, false);
  assert.equal(found.nextOffset, null);
  assert.equal(found.totalChars, text.length);
  assert.deepEqual(
    found.matches.map((m) => m.offset),
    [text.indexOf("Lighthouse"), text.indexOf("LIGHTHOUSE")],
  );
  assert.deepEqual(
    found.matches.map((m) => m.line),
    [7, 7],
  );
  // Two lines either side of the hit, and nothing beyond them.
  assert.equal(
    found.matches[0].context,
    "第五行\n第六行\nLighthouse 再次出现：LIGHTHOUSE\n末行",
  );
  assert.equal(
    text.slice(found.matches[0].contextOffset).startsWith("第五行"),
    true,
  );
  const cjk = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    query: "灯塔",
  });
  assert.equal(cjk.matches[0].line, 3);
  assert.equal(cjk.matches[0].context, text.split("\n").slice(0, 5).join("\n"));
  const resumed = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    offset: cjk.matches[0].offset,
    maxChars: 512,
  });
  assert(resumed.text.startsWith("灯塔在雾里亮了"));
  // Regex syntax is plain text, not a pattern.
  const literal = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    query: "第.行",
  });
  assert.equal(literal.matchCount, 0);
  assert.deepEqual(literal.matches, []);
  assert.equal(literal.truncated, false);
  assert.equal(literal.nextOffset, null);
});

test("file_read query scans a large text, including hits across page boundaries", async (t) => {
  const { runtime, ctx } = await setup(t);
  const filler = "字".repeat(16000 - 2);
  const tail = "尾".repeat(400000);
  const text = filler + "守夜人之歌" + tail + "守夜人";
  const file = runtime.files.put(
    "agent-0",
    Buffer.from(text),
    "ocr.txt",
    runtime.agent("agent-0").files,
    { conversation: ctx.conversation },
  );
  const found = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    query: "守夜人",
  });
  assert.deepEqual(
    found.matches.map((m) => m.offset),
    [16000 - 2, text.length - 3],
  );
  // The first hit straddles where a 16000-character page would end.
  const page = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    maxChars: 16000,
  });
  assert(page.text.endsWith("守夜"));
  assert.equal(page.text.includes("守夜人"), false);
  const atHit = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    offset: found.matches[0].offset,
    maxChars: 512,
  });
  assert(atHit.text.startsWith("守夜人之歌"));
  // A single long line is clipped instead of returning the whole file.
  for (const m of found.matches) assert(m.context.length <= 3 + 600);
  const later = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    query: "守夜人",
    offset: found.matches[0].offset + 1,
  });
  assert.equal(later.offset, found.matches[0].offset + 1);
  assert.deepEqual(
    later.matches.map((m) => m.offset),
    [text.length - 3],
  );
  const past = await call(runtime, ctx, "file_read", {
    fileId: file.fileId,
    query: "守夜人",
    offset: text.length + 10,
  });
  assert.equal(past.offset, text.length);
  assert.equal(past.matchCount, 0);
});

test("file_read query returns at most 20 hits and a cursor that continues the search", async (t) => {
  const { runtime, ctx } = await setup(t);
  const text = Array.from({ length: 45 }, (_, i) => `第${i}段 key`).join("\n");
  const file = await call(runtime, ctx, "file_create", {
    name: "many.md",
    text,
  });
  const seen = [];
  let offset = 0,
    pages = 0;
  for (;;) {
    const found = await call(runtime, ctx, "file_read", {
      fileId: file.fileId,
      query: "KEY",
      offset,
    });
    pages++;
    assert(found.matches.length <= 20);
    assert.equal(found.format, "markdown");
    assert.equal(found.matchCount, 45 - seen.length);
    seen.push(...found.matches.map((m) => m.offset));
    if (!found.truncated) {
      assert.equal(found.nextOffset, null);
      break;
    }
    assert.equal(found.matches.length, 20);
    assert(found.nextOffset > found.matches.at(-1).offset);
    offset = found.nextOffset;
  }
  assert.equal(pages, 3);
  assert.equal(new Set(seen).size, 45);
  assert.deepEqual(
    seen.map((at) => text.slice(at, at + 3)),
    Array(45).fill("key"),
  );
  assert.deepEqual(
    seen.slice(0, 3).map((at) => text.slice(0, at).split("\n").length),
    [1, 2, 3],
  );
});

test("file_read query keeps the read's permission and protection checks", async (t) => {
  const { runtime, ctx } = await setup(t);
  const policy = runtime.agent("agent-0").files;
  const secret = runtime.files.put(
    "agent-0",
    Buffer.from("ops notes"),
    "ops.txt",
    policy,
    {},
    true,
  );
  await assert.rejects(
    call(runtime, ctx, "file_read", { fileId: secret.fileId, query: "ops" }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  const elsewhere = runtime.files.put(
    "agent-0",
    Buffer.from("written in a private chat"),
    "draft.txt",
    policy,
    { conversation: "private:30000", eventId: "event-elsewhere" },
  );
  const found = await call(runtime, ctx, "file_read", {
    fileId: elsewhere.fileId,
    query: "private",
  });
  assert.equal(found.matchCount, 1);
  assert.equal(ctx.privateRead.has("event-elsewhere"), true);
  await assert.rejects(
    call(runtime, runtime.makeContext("agent-1", "group:20000"), "file_read", {
      fileId: elsewhere.fileId,
      query: "private",
    }),
    /FILE_NOT_FOUND/,
  );
  const image = runtime.files.put(
    "agent-0",
    Buffer.from("not really a png"),
    "photo.png",
    policy,
  );
  await assert.rejects(
    call(runtime, ctx, "file_read", { fileId: image.fileId, query: "png" }),
    /FILE_NOT_TEXT/,
  );
  await assert.rejects(
    call(runtime, ctx, "file_read", { fileId: elsewhere.fileId, query: "  " }),
    /FILE_SEARCH_QUERY_INVALID/,
  );
  await assert.rejects(
    call(runtime, ctx, "file_read", {
      fileId: elsewhere.fileId,
      query: "x".repeat(201),
    }),
  );
  policy.enabled = false;
  await assert.rejects(
    call(runtime, ctx, "file_read", { fileId: elsewhere.fileId, query: "a" }),
    /FILE_PERMISSION_DISABLED|TOOL_/,
  );
});
