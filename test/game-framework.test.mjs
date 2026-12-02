import http from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Runtime } from "../src/core/runtime.mjs";
import { ConfigStore } from "../src/core/config.mjs";
import { MemoryStore } from "../src/memory/store.mjs";
import { fixture, config, raw, context, temp } from "./helpers.mjs";
import { GameHost } from "../src/games/framework/host.mjs";
import { canonical, secret, digest } from "../src/games/core/value.mjs";
import { registerChoiceProbe } from "../src/games/fixtures/choice-probe.mjs";
import { createGameHttp } from "../src/games/core/http.mjs";
import { renderGame } from "../src/games/framework/page.mjs";
import { buildChildEnv } from "../src/core/child-env.mjs";

function setup(t, run = async () => {}, { realClock = false } = {}) {
  const cfg = config(1);
  cfg.games.enabled = true;
  cfg.agents[0].games.enabled = true;
  const f = fixture(t, { cfg, run });
  // In-process fixtures have no host tick to renew the source access lease.
  // Keep authorization independent of disk/runner speed; deadline tests advance
  // their own clock, while real game children must share the wall clock.
  if (!realClock) {
    const now = f.runtime.now();
    f.runtime.now = () => now;
  }
  f.runtime.games = new GameHost(f.runtime, { launch: false });
  const h = f.runtime.games;
  h.ensure();
  return { ...f, h, k: h.kernel };
}
async function create(f, conversation = "private:30000", senderId = "30000") {
  const mem = f.store.bind("agent-0");
  const event = mem.append({
    kind: "message.received",
    conversation,
    senderId,
    direction: "in",
    body: "下五子棋",
    observedAt: f.runtime.now(),
    payload: { trustedInput: true },
    dedupe: randomUUID(),
  });
  const ctx = context(f.runtime, "agent-0", conversation),
    args = {
      eventId: event.id,
      requestId: randomUUID(),
      gameType: "gomoku",
      options: {},
    };
  const result = await f.h.create(ctx, args);
  return { ...result, ctx, args };
}
function join(f, roomId) {
  const room = f.k.store.room(roomId),
    actor = f.k.actor(room.owner),
    inv = f.h.identity.invite(
      roomId,
      actor,
      room.participants[0].participantId,
    ),
    browser = secret();
  const proof = f.h.identity.request(
    roomId,
    inv.bindingId,
    inv.invite,
    browser,
  );
  const { code } = f.h.identity.confirm(
    roomId,
    inv.bindingId,
    proof.challenge,
    actor,
  );
  return f.h.identity.exchange(roomId, inv.bindingId, browser, code).session;
}
function confirmationCode(f) {
  return JSON.stringify(f.runtime.transports.get("qq-0").sent).match(
    /游戏网页验证码[：:]([0-9]{8})/,
  )?.[1];
}
function act(f, roomId, type, payload = {}) {
  const room = f.k.store.room(roomId);
  return f.k.act(roomId, f.k.actor(room.owner), {
    actionId: randomUUID(),
    expectedRevision: room.revision,
    action: { type, payload },
  });
}
async function decision(f) {
  const result = await create(f);
  join(f, result.roomId);
  act(f, result.roomId, "room.start");
  act(f, result.roomId, "game.place", { x: 7, y: 7 });
  return { ...result, id: f.k.store.room(result.roomId).decision.decisionId };
}

test("independent game rooms and budgets survive switching and reopening world generations", async (t) => {
  const original = setup(t);
  const { roomId } = await create(original);
  const budget =
    "framework:day:" +
    new Date(original.runtime.now()).toISOString().slice(0, 10);
  const db = original.k.store.db;
  db.prepare("INSERT INTO game_budgets VALUES(?,5,1234)").run(budget);
  const requestCount = db
    .prepare("SELECT count(*) AS n FROM game_host_requests")
    .get().n;
  assert.ok(requestCount > 0);
  const initial = original.k.store.room(roomId);
  assert.ok(fs.existsSync(path.join(original.root, "games", "rooms.sqlite")));
  await original.runtime.close();

  const reopen = async (root, generation, inspect) => {
    const active = path.join(root, "world-generations", generation);
    fs.mkdirSync(active, { recursive: true });
    const memory = new MemoryStore(path.join(active, "memory.sqlite"));
    const configStore = new ConfigStore(
      path.join(active, "config.json"),
      original.configStore.value,
    );
    const runtime = new Runtime({
      configStore,
      memory,
      installationRoot: root,
      clock: () => new Date(original.runtime.now()),
    });
    runtime.games = new GameHost(runtime, { launch: false });
    try {
      runtime.games.ensure();
      assert.equal(
        fs.existsSync(path.join(active, "games", "rooms.sqlite")),
        false,
      );
      assert.equal(
        runtime.semanticRecall.root,
        path.join(root, "semantic-recall"),
      );
      inspect(runtime.games.kernel.store);
    } finally {
      await runtime.close();
      memory.close();
    }
  };
  const existing = (store) => {
    const current = store.room(roomId);
    assert.equal(current.id, initial.id);
    assert.equal(current.owner, initial.owner);
    assert.equal(
      store.db
        .prepare("SELECT tokens FROM game_budgets WHERE scope=?")
        .get(budget).tokens,
      1234,
    );
    assert.equal(
      store.db.prepare("SELECT count(*) AS n FROM game_host_requests").get().n,
      requestCount,
    );
  };
  await reopen(original.root, "first", existing);
  await reopen(original.root, "first", existing);
  await reopen(original.root, "second", existing);
  const another = temp(t);
  await reopen(another, "first", (store) => {
    assert.equal(
      store.db.prepare("SELECT count(*) AS n FROM game_rooms").get().n,
      0,
    );
  });
  assert.ok(fs.existsSync(path.join(another, "games", "rooms.sqlite")));
});

test("QQ invitations derive sender, redact the URL and never resend an ambiguous delivery", async (t) => {
  const f = setup(t);
  f.runtime.transports.get("qq-0").failure = "UNCONFIRMED";
  const result = await create(f);
  assert.equal(result.delivery, "unknown");
  assert.equal((await f.h.create(result.ctx, result.args)).delivery, "unknown");
  const sent = f.runtime.transports.get("qq-0").sent;
  assert.equal(sent.length, 1);
  assert.equal(JSON.stringify(result).includes("invite="), false);
  const rows = f.store.db.prepare("SELECT body,payload FROM events").all();
  assert.equal(JSON.stringify(rows).includes("invite="), false);
  await assert.rejects(
    f.h.create(result.ctx, { ...result.args, eventId: randomUUID() }),
    /GAME_REQUEST_REQUIRED/,
  );
  const other = context(f.runtime, "agent-0", "group:20000");
  assert.throws(() => f.h.view(other, result), /ROOM_UNAVAILABLE/);
});

test("group join requires the exact QQ sender and source; confirmation secrets are absent from memory", async (t) => {
  const f = setup(t),
    { roomId } = await create(f, "group:20000"),
    browser = secret(),
    proof = f.h.identity.requestPublic(roomId, browser);
  const body = `确认游戏 ${roomId} ${proof.bindingId} ${proof.challenge}`;
  const message = (id, user_id, group_id = 20000) =>
    raw(id, {
      user_id,
      group_id,
      message: [{ type: "text", data: { text: body } }],
    });
  await f.runtime.ingestEvent("qq-0", message(1, 30001));
  assert.throws(
    () => f.h.identity.exchange(roomId, proof.bindingId, browser),
    /JOIN_UNCONFIRMED/,
  );
  await f.runtime.ingestEvent("qq-0", message(2, 30000, 20001));
  assert.throws(
    () => f.h.identity.exchange(roomId, proof.bindingId, browser),
    /JOIN_UNCONFIRMED/,
  );
  await f.runtime.ingestEvent(
    "qq-0",
    raw(3, {
      user_id: 30000,
      message_type: "private",
      group_id: undefined,
      message: [{ type: "text", data: { text: body } }],
    }),
  );
  const session = f.h.identity.exchange(
    roomId,
    proof.bindingId,
    browser,
    confirmationCode(f),
  ).session;
  assert.equal(
    f.k.view(roomId, f.h.identity.session(roomId, session)).owner,
    true,
  );
  assert.equal(
    JSON.stringify(
      f.store.db.prepare("SELECT body,payload FROM events").all(),
    ).includes(proof.challenge),
    false,
  );
});

test("AI is isolated from chat state, gets only game tools, and commits a fenced move", async (t) => {
  let calls = 0,
    seen;
  const f = setup(t, async (p) => {
    calls++;
    seen = p;
    const data = JSON.parse(p.prompt);
    assert.equal(p.session, null);
    assert.equal(p.game, true);
    assert.match(data.display.text, /A B C D E F G H I J K L M N O/);
    assert.equal(data.display.ownColor, "白子 O");
    assert.equal(p.prompt.includes("CHAT_SECRET"), false);
    assert.equal(p.instructions.includes("SELF_SECRET"), false);
    assert.deepEqual(
      p.tools.map((x) => x.name),
      ["game_view", "game_act"],
    );
    await assert.rejects(p.callTool("memory_read", {}), /TOOL_DISABLED/);
    p.saveSession({ backend: "codex", id: "native-game", signature: "test" });
    p.onInputSubmitted();
    p.onBackendTurn({ turnId: "native-turn" });
    await p.callTool("game_act", {
      roomId: data.scope.roomId,
      actionId: data.actionId,
      expectedRevision: data.snapshot.revision,
      action: { type: "game.place", payload: { x: 8, y: 7 } },
    });
  });
  f.runtime.agent("agent-0").persona = "SELF_SECRET";
  f.store.bind("agent-0").setState("private:30000", {
    session: { backend: "codex", id: "CHAT_SECRET" },
  });
  const { roomId, id } = await decision(f);
  f.h.jobs.receive(id);
  await f.h.worker.run(id);
  assert.equal(calls, 1);
  assert.ok(seen);
  assert.equal(f.k.store.room(roomId).state.board[7 * 15 + 8], 2);
  assert.equal(f.h.jobs.get(id).status, "completed");
  assert.equal(
    f.store.bind("agent-0").state("private:30000").session.id,
    "CHAT_SECRET",
  );
  assert.equal(
    f.store.db.prepare("SELECT count(*) AS n FROM model_turns").get().n,
    0,
  );
  assert.equal(f.runtime.running.size, 0);
});

test("expired leases cannot revive, and unresolved native runs block newer decisions", async (t) => {
  const f = setup(t),
    { roomId, id } = await decision(f);
  f.h.jobs.receive(id);
  const run = f.h.jobs.claim(id, "worker", "claim");
  f.h.jobs.observe(run, { submitted: true });
  run.submitted = true;
  assert.deepEqual(f.h.jobs.claim(id, "worker", "claim"), run);
  const job = f.h.jobs.get(id);
  job.run.leaseUntil = f.runtime.now() - 1;
  f.h.jobs.save(job);
  assert.throws(() => f.h.jobs.renew(run), /GAME_LEASE_LOST/);
  const room = f.k.store.room(roomId),
    actor = f.k.actor("agent:agent-0");
  assert.throws(
    () =>
      f.k.act(
        roomId,
        actor,
        {
          actionId: randomUUID(),
          expectedRevision: room.revision,
          action: { type: "game.place", payload: { x: 8, y: 7 } },
        },
        run,
      ),
    /GAME_EXECUTION_STALE/,
  );
  f.h.jobs.recover();
  assert.equal(f.h.jobs.get(id).status, "outcome_unknown");
  act(f, roomId, "room.pause");
  act(f, roomId, "room.resume");
  const next = f.k.store.room(roomId).decision.decisionId;
  f.h.jobs.receive(next);
  assert.equal(f.h.jobs.claim(next, "worker", "new-claim"), null);
  assert.equal(f.h.jobs.get(next).reason, "GAME_OUTCOME_UNKNOWN");
  await assert.rejects(f.h.retry(id), /GAME_OUTCOME_UNKNOWN/);
});

test("pause, disconnect, unsupported backend and finite budgets gate AI attempts", async (t) => {
  const f = setup(t),
    { id } = await decision(f);
  f.h.jobs.receive(id);
  f.runtime.config.globalPaused = true;
  assert.equal(f.h.jobs.claim(id, "w", "1"), null);
  assert.equal(f.h.jobs.get(id).reason, "GLOBAL_PAUSED");
  f.runtime.config.globalPaused = false;
  f.runtime.transports.get("qq-0").connected = false;
  assert.equal(f.h.jobs.claim(id, "w", "2"), null);
  assert.equal(f.h.jobs.get(id).reason, "QQ_NOT_CONNECTED");
  f.runtime.transports.get("qq-0").connected = true;
  f.runtime.config.backends[0].type = "dsh";
  assert.equal(f.h.jobs.claim(id, "w", "3"), null);
  assert.equal(f.h.jobs.get(id).reason, "GAME_BACKEND_UNSUPPORTED");
  f.runtime.config.backends[0].type = "codex";
  f.h.jobs.limits.totalAttempts = 1;
  const run = f.h.jobs.claim(id, "w", "4");
  f.h.jobs.settle(run, { terminal: true });
  assert.throws(() => f.h.jobs.claim(id, "w", "5"), /GAME_BUDGET_EXHAUSTED/);
  assert.equal(
    f.k.store.db
      .prepare(
        "SELECT attempts FROM game_budgets WHERE scope LIKE 'framework:day:%'",
      )
      .get().attempts,
    1,
  );
});

test("close retries retain the first version instead of silently closing a newer state", async (t) => {
  const f = setup(t),
    result = await create(f);
  join(f, result.roomId);
  const original = f.k.act.bind(f.k);
  f.k.act = () => {
    throw Error("INTERRUPTED");
  };
  const args = { roomId: result.roomId, requestId: randomUUID() };
  assert.throws(() => f.h.closeRoom(result.ctx, args), /INTERRUPTED/);
  f.k.act = original;
  act(f, result.roomId, "room.start");
  assert.throws(() => f.h.closeRoom(result.ctx, args), /REVISION_CONFLICT/);
  assert.equal(f.k.store.room(result.roomId).lifecycle, "active");
});

test("non-board hidden-choice module uses the same worker without opponent choices", async (t) => {
  const f = setup(t, async (p) => {
    const data = JSON.parse(p.prompt);
    assert.deepEqual(data.snapshot.view, {
      ownChoice: null,
      revealed: null,
      canChoose: true,
      result: null,
    });
    await p.callTool("game_act", {
      roomId: data.scope.roomId,
      actionId: data.actionId,
      expectedRevision: data.snapshot.revision,
      action: { type: "game.choose", payload: { symbol: "moon" } },
    });
  });
  registerChoiceProbe(f.k.registry);
  const owner = f.k.actor("human"),
    { roomId } = f.k.createRoom(owner, {
      requestId: randomUUID(),
      gameType: "choice-probe",
      moduleVersion: "1",
      options: {},
      participants: [
        { principalId: "human", kind: "human", label: "player" },
        {
          principalId: "agent:agent-0",
          kind: "ai",
          agentId: "agent-0",
          label: "AI",
        },
      ],
    });
  f.k.store.db.prepare("INSERT INTO game_host_rooms VALUES(?,?)").run(
    roomId,
    JSON.stringify({
      agentId: "agent-0",
      connectionId: "qq-0",
      conversation: "private:30000",
      senderId: "30000",
      group: false,
      access: true,
      accessUntil: f.runtime.now() + 3000,
    }),
  );
  f.h.identity.confirmAgent(roomId, f.k.actor("agent:agent-0"), "agent-0");
  join(f, roomId);
  act(f, roomId, "room.start");
  act(f, roomId, "game.choose", { symbol: "sun" });
  const id = f.k.store.room(roomId).decision.decisionId;
  f.h.jobs.receive(id);
  await f.h.worker.run(id);
  assert.equal(f.k.store.room(roomId).lifecycle, "finished");
  assert.equal(f.k.store.room(roomId).outcome.kind, "loss");
});

test("public HTTP keeps HTTPS, exact Origin and management separation", async (t) => {
  const f = setup(t),
    { roomId } = await create(f, "group:20000");
  const server = createGameHttp({
    kernel: f.k,
    identity: f.h.identity,
    assets: new Map(),
    render: renderGame,
    publicOrigin: "https://games.example.test",
    publicJoin: true,
  });
  const address = await server.listen(0);
  t.after(() => server.close());
  // The configured public origin is intentionally not resolved; exercise the loopback proxy boundary.
  const port = address.port;
  const url = `http://127.0.0.1:${port}`;
  assert.equal(address.origin, "https://games.example.test");
  const request = (route, headers, body) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        url + route,
        {
          method: body ? "POST" : "GET",
          headers: { host: "games.example.test", ...headers },
        },
        (res) => {
          res.resume();
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              headers: { get: (name) => String(res.headers[name] || "") },
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  assert.equal((await request("/health", {})).status, 403);
  assert.equal(
    (await request("/api/config", { "x-forwarded-proto": "https" })).status,
    404,
  );
  assert.equal(
    (
      await request(
        `/rooms/${roomId}/join`,
        {
          "x-forwarded-proto": "https",
          "content-type": "application/json",
          origin: "https://evil.example.test",
        },
        { start: true },
      )
    ).status,
    403,
  );
  const joined = await request(
    `/rooms/${roomId}/join`,
    {
      "x-forwarded-proto": "https",
      "content-type": "application/json",
      origin: "https://games.example.test",
    },
    { start: true },
  );
  assert.equal(joined.status, 200);
  assert.match(
    joined.headers.get("set-cookie"),
    /HttpOnly.*SameSite=Strict.*Secure/,
  );
  assert.equal(
    buildChildEnv(
      "game-service",
      {},
      {
        parent: {
          PATH: "test",
          QQ_TOKEN: "secret",
          OPENAI_API_KEY: "secret",
          HTTPS_PROXY: "secret",
        },
      },
    ).QQ_TOKEN,
    undefined,
  );
});

test("outbox attempts survive lost acknowledgements and the inbox deduplicates registration", async (t) => {
  const f = setup(t),
    { id } = await decision(f);
  let now = f.runtime.now();
  f.k.clock = () => now;
  for (let i = 0; i < 6; i++) {
    await f.h.jobs.dispatch(
      async (jobId) => {
        f.h.jobs.receive(jobId);
        throw Error("ACK_LOST");
      },
      () => 0.5,
    );
    now += 40000;
  }
  assert.equal(
    f.k.store.db.prepare("SELECT attempts FROM game_outbox WHERE id=?").get(id)
      .attempts,
    6,
  );
  assert.equal(
    f.k.store.db
      .prepare("SELECT count(*) AS n FROM game_inbox WHERE id=?")
      .get(id).n,
    1,
  );
  f.h.jobs.recover();
  await f.h.jobs.dispatch(async () => {
    throw Error("MUST_NOT_REDELIVER");
  });
  assert.equal(f.h.jobs.get(id).status, "delivery_failed");
});

test("decision enqueue failure rolls back the move, revision, receipt and outbox together", async (t) => {
  const f = setup(t),
    { roomId } = await create(f);
  join(f, roomId);
  act(f, roomId, "room.start");
  const before = f.k.store.room(roomId);
  f.h.jobs.enqueue = () => {
    throw Error("WRITE_FAILED");
  };
  assert.throws(
    () => act(f, roomId, "game.place", { x: 7, y: 7 }),
    /GAME_STORAGE_FAILURE/,
  );
  assert.deepEqual(f.k.store.room(roomId), before);
  assert.equal(
    f.k.store.db.prepare("SELECT count(*) AS n FROM game_outbox").get().n,
    0,
  );
});

test("maintenance drains an already running game, then forbids new game work", async (t) => {
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const f = setup(t, async (p) => {
    started.resolve(p);
    await release.promise;
    const data = JSON.parse(p.prompt);
    await p.callTool("game_act", {
      roomId: data.scope.roomId,
      actionId: data.actionId,
      expectedRevision: data.snapshot.revision,
      action: { type: "game.place", payload: { x: 8, y: 7 } },
    });
  });
  const { id } = await decision(f);
  f.h.jobs.receive(id);
  const run = f.h.worker.run(id);
  await started.promise;
  const drain = f.runtime.maintenance.begin();
  assert.equal(drain.pending, 1);
  release.resolve();
  await run;
  await f.runtime.maintenance.wait();
  assert.equal(f.h.jobs.get(id).status, "completed");
  assert.equal(f.runtime.maintenance.snapshot().pending, 0);
});

test("source pause rejects late AI writes and terminal failure retains reserved usage", async (t) => {
  const f = setup(t, async (p) => {
    f.runtime.config.globalPaused = true;
    const data = JSON.parse(p.prompt);
    await assert.rejects(
      p.callTool("game_act", {
        roomId: data.scope.roomId,
        actionId: data.actionId,
        expectedRevision: data.snapshot.revision,
        action: { type: "game.place", payload: { x: 8, y: 7 } },
      }),
      /GLOBAL_PAUSED/,
    );
  });
  const { roomId, id } = await decision(f);
  f.h.jobs.receive(id);
  await f.h.worker.run(id);
  assert.equal(f.k.store.room(roomId).state.board.filter(Boolean).length, 1);
  assert.equal(f.h.jobs.get(id).status, "model_failed");
  assert.equal(
    f.k.store.db
      .prepare(
        "SELECT tokens FROM game_budgets WHERE scope LIKE 'framework:day:%'",
      )
      .get().tokens,
    f.h.policy.reservedTokensPerAttempt,
  );
});

test("same browser can recover a lost join response; a second browser cannot reuse the invite", async (t) => {
  const f = setup(t),
    { roomId } = await create(f),
    room = f.k.store.room(roomId),
    actor = f.k.actor(room.owner),
    browser = secret();
  const invite = f.h.identity.invite(
    roomId,
    actor,
    room.participants[0].participantId,
  );
  f.h.identity.request(roomId, invite.bindingId, invite.invite, browser);
  assert.throws(
    () =>
      f.h.identity.request(roomId, invite.bindingId, invite.invite, secret()),
    /INVITATION_UNAVAILABLE/,
  );
  const recovered = f.h.identity.request(
    roomId,
    invite.bindingId,
    invite.invite,
    browser,
  );
  const { code } = f.h.identity.confirm(
    roomId,
    invite.bindingId,
    recovered.challenge,
    actor,
  );
  assert.ok(
    f.h.identity.exchange(roomId, invite.bindingId, browser, code).session,
  );
});

test("external verification is tied to the current entry boot and never inferred from local health", (t) => {
  const f = setup(t);
  f.runtime.config.games.publicOrigin = "https://games.example.test";
  f.h.settings = canonical(f.h.policy);
  f.k.store.db.prepare("INSERT INTO game_entry VALUES(1,?)").run(
    JSON.stringify({
      boot: secret(),
      challenge: "known-test-challenge",
      verified: false,
      publicOrigin: f.h.policy.publicOrigin,
    }),
  );
  assert.equal(f.h.status().externallyVerified, false);
  assert.throws(
    () => f.h.verifyEntry("wrong", true),
    /EXTERNAL_VERIFICATION_REQUIRED/,
  );
  assert.throws(
    () => f.h.verifyEntry("known-test-challenge", false),
    /EXTERNAL_VERIFICATION_REQUIRED/,
  );
  assert.equal(f.h.verifyEntry("known-test-challenge", true).verified, true);
  f.runtime.config.games.publicOrigin = "https://replacement.example.test";
  assert.equal(f.h.status().ready, false);
  assert.equal(f.h.status().externallyVerified, false);
  f.h.settings = canonical(f.h.policy);
  assert.equal(f.h.status().externallyVerified, false);

  f.k.store.db.prepare("UPDATE game_entry SET data=?").run(
    JSON.stringify({
      boot: secret(),
      challenge: secret(),
      verified: false,
      publicOrigin: f.h.policy.publicOrigin,
    }),
  );
  assert.equal(f.h.status().externallyVerified, false);
});

test("private QQ confirmation binds the private source without granting another browser", async (t) => {
  const f = setup(t);
  const { roomId } = await create(f),
    room = f.k.store.room(roomId),
    actor = f.k.actor(room.owner),
    browser = secret();
  const invite = f.h.identity.invite(
      roomId,
      actor,
      room.participants[0].participantId,
    ),
    proof = f.h.identity.request(
      roomId,
      invite.bindingId,
      invite.invite,
      browser,
    );
  await f.runtime.ingestEvent(
    "qq-0",
    raw(1, {
      message_type: "private",
      group_id: undefined,
      message: [
        {
          type: "text",
          data: {
            text: `确认游戏 ${roomId} ${invite.bindingId} ${proof.challenge}`,
          },
        },
      ],
    }),
  );
  assert.throws(
    () => f.h.identity.exchange(roomId, invite.bindingId, secret()),
    /JOIN_UNCONFIRMED/,
  );
  assert.ok(
    f.h.identity.exchange(
      roomId,
      invite.bindingId,
      browser,
      confirmationCode(f),
    ).session,
  );
});

test("separate game process starts with only game routes and stops on bridge close", async (t) => {
  const f = setup(t, undefined, { realClock: true });
  await f.h.close();
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  f.runtime.config.games.port = port;
  const host = (f.runtime.games = new GameHost(f.runtime));
  host.ensure();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("CHILD_START_TIMEOUT")), 10000);
    host.child.once("message", () => {
      clearTimeout(timer);
      resolve();
    });
    host.child.once("error", reject);
  });
  assert.equal(host.ready, true);
  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  assert.equal(health.service, "qq-agents-games");
  assert.equal(health.challenge.length, 43);
  assert.equal(
    (await fetch(`http://127.0.0.1:${port}/api/config`)).status,
    404,
  );
  assert.equal(
    (await fetch(`http://127.0.0.1:${port}/rooms/${randomUUID()}`)).status,
    403,
  );
  await host.close();
  assert.equal(host.ready, false);
  assert.notEqual(host.child.exitCode, null);
  assert.equal(host.childFailure.code, "GAME_SERVICE_EXITED");
  assert.equal(host.childFailure.exitCode, 0);
});

test("chat wakes remain queued while a game owns the backend", (t) => {
  const f = setup(t),
    mem = f.store.bind("agent-0");
  f.h.worker.active.set("busy", {
    agentId: "agent-0",
    backendId: "fixture",
    controller: new AbortController(),
  });
  try {
    mem.setState("private:30000", {
      pendingWakes: [{ reason: "private", at: f.runtime.now() }],
      wakeDueAt: f.runtime.now(),
    });
    assert.deepEqual(
      f.runtime.conversations.flush("agent-0", "private:30000"),
      { queued: true },
    );
    assert.equal(mem.state("private:30000").pendingWakes.length, 1);
  } finally {
    f.h.worker.active.delete("busy");
  }
});

test("reopening the game database preserves unknown native runs, budgets and outbox attempts", async (t) => {
  const f = setup(t),
    { roomId, id } = await decision(f);
  f.h.jobs.receive(id);
  const run = f.h.jobs.claim(id, "worker", "original");
  f.h.jobs.observe(run, {
    session: { backend: "codex", id: "native-thread" },
    backendTurn: "native-turn",
    submitted: true,
  });
  f.k.store.db.prepare("UPDATE game_outbox SET attempts=4 WHERE id=?").run(id);
  await f.h.close();
  const restored = (f.runtime.games = new GameHost(f.runtime, {
    launch: false,
  }));
  restored.ensure();
  assert.equal(restored.jobs.get(id).status, "outcome_unknown");
  assert.equal(restored.jobs.get(id).run.backendTurn, "native-turn");
  assert.equal(
    restored.kernel.store.db
      .prepare("SELECT attempts FROM game_outbox WHERE id=?")
      .get(id).attempts,
    4,
  );
  assert.equal(
    restored.kernel.store.db
      .prepare(
        "SELECT attempts FROM game_budgets WHERE scope LIKE 'framework:day:%'",
      )
      .get().attempts,
    1,
  );
  const room = restored.kernel.store.room(roomId);
  room.lifecycle = "expired";
  room.deleteAt = restored.kernel.clock() - 1;
  restored.kernel.store.save(room);
  restored.kernel.sweep();
  assert.equal(restored.kernel.store.room(roomId).id, roomId);
});

test("an administrator cannot replace a locally finishing worker before its cleanup", async (t) => {
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const f = setup(t, async () => {
    started.resolve();
    await release.promise;
  });
  const { id } = await decision(f);
  f.h.jobs.receive(id);
  const pending = f.h.worker.run(id);
  await started.promise;
  try {
    await assert.rejects(f.h.retry(id), /GAME_BACKEND_BUSY/);
    assert.equal(f.h.jobs.get(id).fence, 1);
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal(f.runtime.running.size, 0);
  assert.equal(f.h.worker.active.size, 0);
});

test("retrying an older claim returns its original fence and never replaces the current attempt", async (t) => {
  const f = setup(t),
    { id } = await decision(f);
  f.h.jobs.receive(id);
  const first = f.h.jobs.claim(id, "worker", "claim-1");
  f.h.jobs.settle(first, { terminal: true });
  const second = f.h.jobs.claim(id, "worker", "claim-2");
  const replay = f.h.jobs.claim(id, "worker", "claim-1");
  assert.equal(replay.runId, first.runId);
  assert.equal(replay.fencingToken, first.fencingToken);
  assert.equal(f.h.jobs.get(id).run.runId, second.runId);
  assert.equal(second.fencingToken, 2);
  assert.throws(() => f.h.jobs.renew(first), /GAME_EXECUTION_STALE/);
  f.h.jobs.settle(second, { terminal: true });
});

test("private invitation tokens survive the unified sender Markdown conversion", async (t) => {
  const f = setup(t),
    token = "a".repeat(10) + "__abc__" + "b".repeat(26),
    original = f.h.identity.invite.bind(f.h.identity);
  f.h.identity.invite = (...args) => {
    const invitation = original(...args),
      row = f.k.store.db
        .prepare("SELECT data FROM game_bindings WHERE id=?")
        .get(invitation.bindingId),
      data = JSON.parse(row.data);
    data.tokenHash = digest(token);
    f.k.store.db
      .prepare("UPDATE game_bindings SET data=? WHERE id=?")
      .run(JSON.stringify(data), invitation.bindingId);
    return { ...invitation, invite: token };
  };
  const result = await create(f);
  assert.equal(result.delivery, "sent");
  const text = f.runtime.transports
    .get("qq-0")
    .sent[0].segments.map((s) => s.data.text || "")
    .join("");
  const link = new URL(text.match(/http:\/\/[^\s]+/)[0]);
  assert.equal(link.searchParams.get("invite"), token);
  assert.ok(text.includes("%5F%5Fabc%5F%5F"));
  assert.ok(
    f.h.identity.request(
      result.roomId,
      link.searchParams.get("binding"),
      link.searchParams.get("invite"),
      secret(),
    ).challenge,
  );
});

function rejoinEvent(
  f,
  roomId,
  {
    senderId = "30000",
    conversation = "private:30000",
    body = `重新加入游戏 ${roomId}`,
  } = {},
) {
  return f.store.bind("agent-0").append({
    kind: "message.received",
    conversation,
    senderId,
    direction: "in",
    body,
    observedAt: f.runtime.now(),
    payload: { trustedInput: true },
    dedupe: randomUUID(),
  });
}

test("re-entry retains the same seat and game, revokes old invitations and rotates the browser on exchange", async (t) => {
  const f = setup(t),
    result = await create(f),
    session = join(f, result.roomId);
  act(f, result.roomId, "room.start");
  const before = f.k.store.room(result.roomId),
    old = f.h.identity.invite(
      result.roomId,
      f.k.actor(before.owner),
      before.participants[0].participantId,
    );
  const event = rejoinEvent(f, result.roomId),
    args = { roomId: result.roomId, eventId: event.id };
  const rejoined = await f.h.rejoin(result.ctx, args);
  assert.equal(rejoined.roomId, result.roomId);
  assert.deepEqual(f.k.store.room(result.roomId), before);
  assert.throws(
    () => f.h.identity.load(result.roomId, old.bindingId),
    /INVITATION_UNAVAILABLE/,
  );
  assert.ok(f.h.identity.session(result.roomId, session));
  const sent = f.runtime.transports.get("qq-0").sent;
  const invitation = new URL(
    sent
      .at(-1)
      .segments.find((s) => s.type === "text")
      .data.text.match(/https?:\/\/\S+/)[0],
  );
  const binding = invitation.searchParams.get("binding"),
    token = invitation.searchParams.get("invite"),
    browser = secret();
  const proof = f.h.identity.request(result.roomId, binding, token, browser);
  const { code } = f.h.identity.confirm(
    result.roomId,
    binding,
    proof.challenge,
    f.k.actor(before.owner),
  );
  assert.ok(
    f.h.identity.exchange(result.roomId, binding, browser, code).session,
  );
  assert.throws(() => f.h.identity.session(result.roomId, session));
  const count = sent.length;
  assert.deepEqual(await f.h.rejoin(result.ctx, args), rejoined);
  assert.equal(sent.length, count);
});

test("re-entry rejects other senders, stale events, wrong rooms, changed origins and closed games", async (t) => {
  const f = setup(t),
    result = await create(f),
    roomId = result.roomId;
  const event = rejoinEvent(f, roomId, { senderId: "30001" });
  await assert.rejects(
    f.h.rejoin(result.ctx, { roomId, eventId: event.id }),
    /ROOM_UNAVAILABLE/,
  );
  const mismatch = rejoinEvent(f, randomUUID());
  await assert.rejects(
    f.h.rejoin(result.ctx, { roomId, eventId: mismatch.id }),
    /GAME_REQUEST_REQUIRED/,
  );
  const old = rejoinEvent(f, roomId);
  f.store.db
    .prepare("UPDATE events SET observed_at=? WHERE id=?")
    .run(f.runtime.now() - 600001, old.id);
  await assert.rejects(
    f.h.rejoin(result.ctx, { roomId, eventId: old.id }),
    /GAME_REQUEST_EXPIRED/,
  );
  const good = rejoinEvent(f, roomId),
    args = { roomId, eventId: good.id };
  f.runtime.config.games.publicOrigin = "https://new.example.test";
  assert.equal(f.h.status().ready, false);
  assert.equal(f.h.status().externallyVerified, false);
  await assert.rejects(
    f.h.rejoin(result.ctx, args),
    /GAME_SERVICE_UNAVAILABLE/,
  );
  f.h.settings = canonical(f.h.policy);
  await assert.rejects(
    f.h.rejoin(result.ctx, args),
    /EXTERNAL_VERIFICATION_REQUIRED/,
  );
  f.k.store.db
    .prepare("INSERT INTO game_entry VALUES(1,?)")
    .run(
      JSON.stringify({ publicOrigin: f.h.policy.publicOrigin, verified: true }),
    );
  assert.equal((await f.h.rejoin(result.ctx, args)).delivery, "sent");
  act(f, roomId, "room.close");
  const closed = rejoinEvent(f, roomId);
  await assert.rejects(
    f.h.rejoin(result.ctx, { roomId, eventId: closed.id }),
    /ROOM_CLOSED/,
  );
});

test("QQ re-entry command uses the source event once and never invokes the chat model", async (t) => {
  let calls = 0;
  const f = setup(t, async () => {
      calls++;
    }),
    result = await create(f);
  const message = raw(987, {
    user_id: 30000,
    group_id: undefined,
    message_type: "private",
    message: [
      { type: "text", data: { text: `重新加入游戏 ${result.roomId}` } },
    ],
  });
  await f.runtime.ingestEvent("qq-0", message);
  const sent = f.runtime.transports.get("qq-0").sent;
  assert.equal(sent.length, 2);
  assert.match(sent.at(-1).segments[0].data.text, /五子棋邀请/);
  await f.runtime.ingestEvent("qq-0", message);
  assert.equal(sent.length, 2);
  assert.equal(calls, 0);
});

test("an unknown re-entry delivery is not repeated and source account changes deny re-entry", async (t) => {
  const f = setup(t),
    result = await create(f),
    event = rejoinEvent(f, result.roomId),
    args = { roomId: result.roomId, eventId: event.id };
  const transport = f.runtime.transports.get("qq-0");
  transport.failure = "UNCONFIRMED";
  assert.equal((await f.h.rejoin(result.ctx, args)).delivery, "unknown");
  assert.equal((await f.h.rejoin(result.ctx, args)).delivery, "unknown");
  assert.equal(transport.sent.length, 2);
  f.runtime.connection("qq-0").accountId = "10002";
  await assert.rejects(f.h.rejoin(result.ctx, args), /GAMES_DISABLED/);
});

test("group re-entry accepts a trailing mention and revokes outstanding group challenges", async (t) => {
  const f = setup(t),
    result = await create(f, "group:20000"),
    old = f.h.identity.requestPublic(result.roomId, secret());
  await f.runtime.ingestEvent(
    "qq-0",
    raw(988, {
      user_id: 30000,
      group_id: 20000,
      message: [
        { type: "text", data: { text: `重新加入游戏 ${result.roomId} ` } },
        { type: "at", data: { qq: f.runtime.connection("qq-0").accountId } },
      ],
    }),
  );
  const sent = f.runtime.transports.get("qq-0").sent;
  assert.equal(sent.length, 2);
  assert.match(sent.at(-1).segments[0].data.text, /五子棋邀请/);
  assert.throws(
    () => f.h.identity.load(result.roomId, old.bindingId),
    /INVITATION_UNAVAILABLE/,
  );
  assert.ok(f.h.identity.requestPublic(result.roomId, secret()).challenge);
});

test("UTC daily budgets survive restart and late settlement charges the original day", async (t) => {
  const f = setup(t),
    { roomId, id } = await decision(f);
  let now = f.k.clock();
  f.k.clock = () => now;
  f.h.jobs.gate = () => null;
  f.k.allow = () => true;
  const room = f.k.store.room(roomId);
  room.deadline = now + 3 * 86400000;
  f.k.store.save(room);
  f.h.jobs.limits.totalAttempts = 1;
  f.h.jobs.receive(id);
  const run = f.h.jobs.claim(id, "daily", "first");
  const oldScope = run.budgetScopes[2];
  assert.equal(f.h.jobs.budgetStatus()[0].remainingAttempts, 0);
  assert.equal(f.h.jobs.budgetStatus(undefined, roomId)[1].resetAt, null);
  now = (Math.floor(now / 86400000) + 1) * 86400000;
  assert.equal(f.h.jobs.budgetStatus()[0].remainingAttempts, 1);
  f.h.jobs.settle(run, { terminal: true, tokens: 12 });
  assert.equal(
    f.k.store.db
      .prepare("SELECT tokens FROM game_budgets WHERE scope=?")
      .get(oldScope).tokens,
    12,
  );
  const second = f.h.jobs.claim(id, "daily", "second");
  assert.notEqual(second.budgetScopes[2], oldScope);
  assert.equal(f.h.jobs.budgetStatus()[0].remainingAttempts, 0);
  assert.equal(
    f.h.jobs.budgetStatus(undefined, roomId)[1].remainingAttempts,
    126,
  );
  await f.h.close();
  f.runtime.now = () => now;
  const restored = (f.runtime.games = new GameHost(f.runtime, {
    launch: false,
  }));
  restored.ensure();
  restored.jobs.limits.totalAttempts = 1;
  assert.equal(restored.jobs.budgetStatus()[0].remainingAttempts, 0);
});

test("legacy lifetime budget totals migrate once into the upgrade UTC day", async (t) => {
  const f = setup(t);
  f.k.store.db
    .prepare("INSERT INTO game_budgets VALUES('framework',5,1234)")
    .run();
  f.k.store.db
    .prepare("INSERT INTO game_budgets VALUES('agent:agent-0',4,1200)")
    .run();
  for (let i = 0; i < 2; i++) {
    await f.runtime.games.close();
    const host = (f.runtime.games = new GameHost(f.runtime, { launch: false }));
    host.ensure();
    assert.equal(host.jobs.budgetStatus()[0].remainingAttempts, 507);
    assert.equal(host.jobs.budgetStatus("agent-0")[1].remainingAttempts, 252);
  }
});

test("same authenticated source reuses a room and historical rooms do not consume active capacity", async (t) => {
  const f = setup(t);
  f.k.maxRooms = 1;
  const first = await create(f),
    reused = await create(f);
  assert.equal(reused.roomId, first.roomId);
  assert.equal(
    f.k.store.db.prepare("SELECT count(*) AS n FROM game_rooms").get().n,
    1,
  );
  act(f, first.roomId, "room.close");
  const second = await create(f);
  assert.notEqual(second.roomId, first.roomId);
  act(f, second.roomId, "room.close");
  const third = await create(f);
  act(f, third.roomId, "room.close");
  await assert.rejects(create(f), /GAME_SOURCE_RATE_LIMIT/);
});

test("failed invitation preparation rolls back room, seat confirmation and request together", async (t) => {
  const f = setup(t);
  f.h.identity.invite = () => {
    throw Error("INVITATION_PREPARE_FAILED");
  };
  await assert.rejects(create(f), /GAME_STORAGE_FAILURE/);
  for (const table of [
    "game_rooms",
    "game_creations",
    "game_host_rooms",
    "game_host_requests",
    "game_bindings",
  ])
    assert.equal(
      f.k.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,
      0,
    );
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 0);
});

test("configuration key ordering preserves admission and authorization polling avoids writes", async (t) => {
  const f = setup(t),
    { roomId } = await create(f);
  f.runtime.config.games = Object.fromEntries(
    Object.entries(f.runtime.config.games).reverse(),
  );
  assert.equal(f.h.status().ready, true);
  const before = f.k.store.db.prepare("SELECT total_changes() AS n").get().n;
  f.h.refreshAccess(roomId);
  f.h.refreshAccess(roomId);
  assert.equal(
    f.k.store.db.prepare("SELECT total_changes() AS n").get().n,
    before,
  );
});

test("new rooms and request IDs cannot evade the same UTC day's total allowance", async (t) => {
  const f = setup(t),
    first = await decision(f);
  f.h.jobs.limits.totalAttempts = 1;
  f.h.jobs.receive(first.id);
  const run = f.h.jobs.claim(first.id, "window", "one");
  f.h.jobs.settle(run, { terminal: true });
  act(f, first.roomId, "room.close");
  const second = await decision(f);
  assert.notEqual(second.roomId, first.roomId);
  f.h.jobs.receive(second.id);
  assert.throws(
    () => f.h.jobs.claim(second.id, "window", "two"),
    /GAME_BUDGET_EXHAUSTED/,
  );
});

test("legacy in-flight reservations keep a usable settlement scope after migration", async (t) => {
  const f = setup(t),
    { id } = await decision(f);
  f.h.jobs.receive(id);
  const run = f.h.jobs.claim(id, "legacy", "one"),
    job = f.h.jobs.get(id);
  f.k.store.db
    .prepare("UPDATE game_budgets SET scope='framework' WHERE scope=?")
    .run(run.budgetScopes[2]);
  f.k.store.db
    .prepare("UPDATE game_budgets SET scope='agent:agent-0' WHERE scope=?")
    .run(run.budgetScopes[1]);
  delete job.run.budgetScopes;
  job.run.submitted = true;
  f.h.jobs.save(job);
  await f.h.close();
  const restored = (f.runtime.games = new GameHost(f.runtime, {
    launch: false,
  }));
  restored.ensure();
  restored.jobs.settle(run, { terminal: true, tokens: 15 });
  assert.equal(
    restored.jobs.budgetStatus()[0].remainingTokens,
    restored.jobs.limits.totalTokens - 15,
  );
  assert.equal(
    restored.jobs.budgetStatus("agent-0")[1].remainingTokens,
    restored.jobs.limits.agentTokens - 15,
  );
});

test("public admission never opens a write transaction and still enforces immediate revocation", async (t) => {
  const f = setup(t),
    { roomId } = await create(f);
  const transaction = f.k.store.transaction;
  f.k.store.transaction = () => {
    throw Error("UNEXPECTED_WRITE_TRANSACTION");
  };
  try {
    assert.equal(f.h.admit(roomId), true);
    f.runtime.config.globalPaused = true;
    assert.equal(f.h.admit(roomId), false);
    f.runtime.config.globalPaused = false;
  } finally {
    f.k.store.transaction = transaction;
  }
  act(f, roomId, "room.close");
  const source = f.h.source(roomId);
  source.accessUntil = 0;
  f.k.store.db
    .prepare("UPDATE game_host_rooms SET data=? WHERE id=?")
    .run(JSON.stringify(source), roomId);
  f.h.refreshAccess();
  assert.ok(f.h.source(roomId).accessUntil > f.runtime.now());
});

test("new-room throttling is shared across senders in one source conversation", async (t) => {
  const f = setup(t);
  const first = await create(f, "group:20000", "30000");
  const second = await create(f, "group:20000", "30001");
  const third = await create(f, "group:20000", "30002");
  assert.equal(new Set([first.roomId, second.roomId, third.roomId]).size, 3);
  await assert.rejects(
    create(f, "group:20000", "30003"),
    /GAME_SOURCE_RATE_LIMIT/,
  );
  assert.equal((await create(f, "group:20000", "30000")).roomId, first.roomId);
  const other = await create(f, "private:30000", "30000");
  assert.notEqual(other.roomId, first.roomId);
});

test("recovery proves unsubmitted attempts, preserves unknown evidence and fences administrative abandonment", async (t) => {
  const f = setup(t),
    { id, roomId } = await decision(f);
  f.h.jobs.receive(id);
  const first = f.h.jobs.claim(id, "worker", "claim-one");
  f.h.jobs.recover();
  assert.equal(f.h.jobs.get(id).run.terminal, true);
  assert.equal(f.h.jobs.automaticRetry(id), true);
  const second = f.h.jobs.claim(id, "worker", "claim-two");
  f.h.jobs.observe(second, { submitted: true });
  f.h.jobs.recover();
  assert.equal(f.h.jobs.get(id).status, "outcome_unknown");
  assert.equal(f.h.jobs.automaticRetry(id), false);
  assert.throws(
    () => f.h.jobs.claim(id, "worker", "claim-three"),
    /GAME_OUTCOME_UNKNOWN/,
  );
  const result = f.h.abandon(id, "accept_remote_uncertainty");
  assert.deepEqual(result, { status: "abandoned", remoteTerminal: false });
  assert.equal(f.h.jobs.get(id).run.terminal, false);
  assert.equal(f.h.jobs.unresolved(roomId), false);
  const room = f.k.store.room(roomId);
  assert.throws(
    () => f.h.jobs.validate(room, room.participants[1], second),
    /GAME_EXECUTION_STALE/,
  );
  const attempts = f.k.store.db
    .prepare("SELECT data FROM game_attempts WHERE job_id=?")
    .all(id);
  assert.equal(attempts.length, 2);
  assert.ok(JSON.parse(attempts[1].data).abandonedAt <= f.runtime.now());
  assert.throws(
    () => f.h.jobs.settle(second, { terminal: true }),
    /GAME_EXECUTION_STALE/,
  );
  assert.equal(
    f.k.store.db.prepare("SELECT count(*) AS n FROM game_abandoned_runs").get()
      .n,
    1,
  );
  assert.equal(f.h.jobs.get(id).run.runId, second.runId);
  assert.notEqual(first.runId, second.runId);
});

test("terminal failures allow only one automatic retry and game tick failure does not stop chat scheduling", async (t) => {
  const f = setup(t);
  const { id } = await decision(f);
  f.h.jobs.receive(id);
  for (let i = 0; i < 2; i++) {
    const run = f.h.jobs.claim(id, "worker", "claim-" + i);
    f.h.jobs.settle(run, { terminal: true, code: "GAME_MODEL_FAILED" });
    assert.equal(f.h.jobs.automaticRetry(id), i === 0);
  }
  let scheduled = false;
  f.runtime.games.tick = () => {
    throw Error("PRIVATE_PROVIDER_TEXT");
  };
  f.runtime.scheduler.tick = () => {
    scheduled = true;
  };
  f.runtime.tick();
  assert.equal(scheduled, true);
  assert.equal(f.runtime.faults.get("games"), "GAME_TICK_FAILED");
});

test("owner retry rejects unknown and wrong owners; abandonment survives deletion and fences a newer decision", async (t) => {
  const f = setup(t),
    { id, roomId } = await decision(f);
  f.h.jobs.receive(id);
  const run = f.h.jobs.claim(id, "worker", "original");
  f.h.jobs.observe(run, { submitted: true });
  f.h.jobs.recover();
  await assert.rejects(
    f.h.retryOwner(roomId, "another-owner"),
    /ROOM_OWNER_REQUIRED/,
  );
  await assert.rejects(
    f.h.retryOwner(roomId, f.k.store.room(roomId).owner),
    /GAME_OUTCOME_UNKNOWN/,
  );
  f.h.abandon(id, "accept_remote_uncertainty");
  act(f, roomId, "room.pause");
  act(f, roomId, "room.resume");
  const next = f.k.store.room(roomId).decision.decisionId;
  f.h.jobs.receive(next);
  const newer = f.h.jobs.claim(next, "worker", "newer");
  assert.ok(newer);
  assert.throws(
    () => f.h.jobs.observe(run, { backendTurn: "late" }),
    /GAME_EXECUTION_STALE/,
  );
  assert.throws(
    () =>
      f.h.jobs.validate(
        f.k.store.room(roomId),
        f.k.store.room(roomId).participants[1],
        run,
      ),
    /GAME_EXECUTION_STALE/,
  );
  f.k.store.db.prepare("DELETE FROM game_rooms WHERE id=?").run(roomId);
  assert.equal(
    f.k.store.db.prepare("SELECT count(*) AS n FROM game_abandoned_runs").get()
      .n,
    1,
  );
});

test("an unknown game preserves native evidence while normal chat can run", async (t) => {
  let chatRuns = 0;
  const f = setup(t, async ({ game }) => {
    if (!game) chatRuns++;
  });
  const { id } = await decision(f);
  f.h.jobs.receive(id);
  const run = f.h.jobs.claim(id, "worker", "unknown");
  f.h.jobs.observe(run, { submitted: true });
  f.h.jobs.recover();
  await f.runtime.runTurn("agent-0", "private:30000");
  assert.equal(chatRuns, 1);
  assert.equal(f.h.jobs.get(id).status, "outcome_unknown");
  assert.equal(f.h.jobs.get(id).run.terminal, false);
  assert.equal(f.h.gate(f.h.jobs.get(id)), "GAME_OUTCOME_UNKNOWN");
});

test("owner retries have a durable three-attempt ceiling including automatic attempts", async (t) => {
  const f = setup(t),
    { id, roomId } = await decision(f);
  f.h.jobs.receive(id);
  for (let i = 0; i < 3; i++) {
    const run = f.h.jobs.claim(id, "worker", "attempt-" + i);
    f.h.jobs.settle(run, { terminal: true });
    assert.equal(f.h.jobs.publicStatus(roomId).retryable, i < 2);
  }
  await assert.rejects(
    f.h.retryOwner(roomId, f.k.store.room(roomId).owner),
    /GAME_RETRY_LIMIT/,
  );
});

test("unexpected game child exit exposes only stable diagnostics and numeric exit details", async (t) => {
  const f = setup(t, undefined, { realClock: true });
  await f.h.close();
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  f.runtime.config.games.port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const host = (f.runtime.games = new GameHost(f.runtime));
  host.ensure();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("CHILD_START_TIMEOUT")), 10000);
    host.child.once("message", () => {
      clearTimeout(timer);
      resolve();
    });
    host.child.once("error", reject);
  });
  const exited = new Promise((resolve) => host.child.once("exit", resolve));
  host.child.kill("SIGKILL");
  await exited;
  assert.equal(host.status().ready, false);
  assert.deepEqual(host.status().childFailure, {
    code: "GAME_SERVICE_EXITED",
    exitCode: null,
    signal: "SIGKILL",
  });
  assert.ok(
    f.runtime.diagnostics
      .snapshot()
      .some(
        (entry) =>
          entry.code === "GAME_SERVICE_EXITED" && entry.component === "games",
      ),
  );
});

test("QQ confirmation rejection replies reveal no challenge and normalize fullwidth text", async (t) => {
  const f = setup(t),
    { roomId } = await create(f, "group:20000"),
    browser = secret();
  const proof = f.h.identity.requestPublic(roomId, browser);
  const send = async (id, user, text) => {
    await f.runtime.ingestEvent(
      "qq-0",
      raw(id, {
        user_id: user,
        group_id: 20000,
        message: [{ type: "text", data: { text } }],
      }),
    );
    await Promise.all([...f.runtime.jobs]);
  };
  const body = `确认游戏 ${roomId} ${proof.bindingId} ${proof.challenge}`;
  await send(7001, 30001, body);
  let sent = JSON.stringify(f.runtime.transports.get("qq-0").sent);
  assert.match(sent, /仅限原游戏发起人/);
  assert.equal(sent.includes(proof.challenge), false);
  await send(7003, 30000, body);
  assert.equal(
    JSON.stringify(f.runtime.transports.get("qq-0").sent).includes(
      "游戏网页验证码",
    ),
    false,
  );
  await f.runtime.ingestEvent(
    "qq-0",
    raw(7002, {
      user_id: 30000,
      message_type: "private",
      group_id: undefined,
      message: [{ type: "text", data: { text: body.replaceAll(" ", "　") } }],
    }),
  );
  await Promise.all([...f.runtime.jobs]);
  assert.match(
    JSON.stringify(f.runtime.transports.get("qq-0").sent),
    /游戏网页验证码/,
  );
  assert.equal(
    JSON.stringify(
      f.store.db.prepare("SELECT body,payload FROM events").all(),
    ).includes(proof.challenge),
    false,
  );
});

test("group confirmation keeps group revocation and private admission boundaries", async (t) => {
  const f = setup(t),
    { roomId } = await create(f, "group:20000"),
    proof = f.h.identity.requestPublic(roomId, secret());
  const text = `确认游戏 ${roomId} ${proof.bindingId} ${proof.challenge}`;
  const send = async (id, privateMessage) => {
    await f.runtime.ingestEvent(
      "qq-0",
      raw(id, {
        self_id: Number(f.runtime.connection("qq-0").accountId),
        user_id: 30000,
        group_id: privateMessage ? undefined : 20000,
        message_type: privateMessage ? "private" : "group",
        message: [{ type: "text", data: { text } }],
      }),
    );
    await Promise.all([...f.runtime.jobs]);
  };
  const agent = f.runtime.config.agents[0];
  agent.allow.groups = [];
  await send(7101, true);
  assert.equal(f.h.identity.load(roomId, proof.bindingId).confirmed, false);
  assert.equal(
    JSON.stringify(f.runtime.transports.get("qq-0").sent).includes(
      "游戏网页验证码",
    ),
    false,
  );
  agent.allow.groups = ["20000"];
  agent.allow.users = [];
  await send(7102, false);
  assert.match(
    JSON.stringify(f.runtime.transports.get("qq-0").sent),
    /私聊准入、暂停或静默设置阻止确认/,
  );
  assert.equal(f.h.identity.load(roomId, proof.bindingId).confirmed, false);
  agent.allow.users = ["30000"];
  f.runtime.connection("qq-0").accountId = "10002";
  await send(7103, true);
  assert.equal(f.h.identity.load(roomId, proof.bindingId).confirmed, false);
});

test("real game child preserves a bounded owner retry rejection through IPC and HTTP", async (t) => {
  const f = setup(t, undefined, { realClock: true }),
    { roomId } = await create(f);
  // Real-clock preparation and child startup can outlive the lease without a host tick.
  // Revalidate the existing source at each handoff rather than extending its deadline.
  f.h.refreshAccess(roomId);
  const session = join(f, roomId);
  act(f, roomId, "room.start");
  f.h.refreshAccess(roomId);
  act(f, roomId, "game.place", { x: 7, y: 7 });
  const id = f.k.store.room(roomId).decision.decisionId;
  f.h.jobs.receive(id);
  for (let i = 0; i < 3; i++) {
    f.h.refreshAccess(roomId);
    const run = f.h.jobs.claim(id, "worker", "ipc-attempt-" + i);
    f.h.jobs.settle(run, { terminal: true });
  }
  await f.h.close();
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  f.runtime.config.games.port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const host = (f.runtime.games = new GameHost(f.runtime));
  host.ensure();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error("CHILD_START_TIMEOUT")), 10000);
    host.child.once("message", () => {
      clearTimeout(timer);
      resolve();
    });
    host.child.once("error", reject);
  });
  host.refreshAccess(roomId);
  const origin = `http://127.0.0.1:${f.runtime.config.games.port}`;
  const response = await fetch(`${origin}/rooms/${roomId}/retry`, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      cookie: `game_${roomId}=${session}`,
    },
    body: "{}",
  });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "GAME_RETRY_LIMIT" });
  assert.equal(host.jobs.get(id).status, "model_failed");
  assert.equal(
    host.kernel.store.db
      .prepare("SELECT count(*) AS n FROM game_attempts WHERE job_id=?")
      .get(id).n,
    3,
  );
});

test("source authorization expires at its deadline until the host refreshes it", async (t) => {
  const f = setup(t);
  let now = f.runtime.now();
  f.runtime.now = () => now;
  const { roomId } = await create(f);
  join(f, roomId);
  const actor = f.k.actor(f.k.store.room(roomId).owner);
  const deadline = f.h.source(roomId).accessUntil;
  assert.equal(deadline, now + 3000);
  now = deadline - 1;
  assert.equal(f.k.view(roomId, actor).roomId, roomId);
  now = deadline;
  assert.throws(() => f.k.view(roomId, actor), /ROOM_UNAVAILABLE/);
  f.h.refreshAccess(roomId);
  assert.equal(f.k.view(roomId, actor).roomId, roomId);
});

test("active shared backends remain exclusive while unknown games only fence their owner", async (t) => {
  const f = setup(t),
    { id } = await decision(f),
    job = f.h.jobs.get(id);
  const other = {
    agentId: "agent-peer",
    backendId: f.runtime.agent(job.agentId).backendId,
  };
  f.runtime.running.set("peer-chat", other);
  assert.equal(f.h.gate(job), "GAME_BACKEND_BUSY");
  other.backendId = "another-backend";
  assert.equal(f.h.gate(job), null);
  f.runtime.running.delete("peer-chat");
  const peerRoom = await create(f, "group:20000", "30001");
  const unknown = {
    ...job,
    decisionId: randomUUID(),
    roomId: peerRoom.roomId,
    agentId: "agent-peer",
    status: "outcome_unknown",
  };
  f.k.store.db
    .prepare("INSERT INTO game_jobs(id,room_id,status,data) VALUES(?,?,?,?)")
    .run(
      unknown.decisionId,
      unknown.roomId,
      unknown.status,
      JSON.stringify(unknown),
    );
  assert.equal(f.h.gate(job), null);
  unknown.agentId = job.agentId;
  f.h.jobs.save(unknown);
  assert.equal(f.h.gate(job), "GAME_OUTCOME_UNKNOWN");
});

test("group invitations direct the sender to private QQ confirmation", async (t) => {
  const f = setup(t);
  await create(f, "group:20000");
  const sent = JSON.stringify(f.runtime.transports.get("qq-0").sent);
  assert.match(sent, /私聊原 QQ 角色/);
  assert.doesNotMatch(sent, /在此会话发送/);
});
