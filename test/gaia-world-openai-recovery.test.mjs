import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { OpenAIBackend } from "../src/backends/openai.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import { config, fixture, settle } from "./helpers.mjs";

const sender = "agent-0";
const listener = "agent-1";
const unavailable = () =>
  new Response(JSON.stringify({ error: { message: "Fixture unavailable" } }), {
    status: 503,
  });
const success = (message) =>
  new Response(
    JSON.stringify({
      choices: [{ message }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }),
  );
const tool = (id, name, args) => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});

function setup(t, responses) {
  const cfg = config(2);
  cfg.gaia.avatarRoles = [sender, listener];
  cfg.backends = [
    {
      id: "fixture",
      type: "openai",
      label: "Fixture",
      model: "fixture",
      contextWindow: 128000,
      baseUrl: "https://unreachable.example.test/v1/",
    },
  ];
  let now = Date.UTC(2026, 8, 2, 9);
  const { root, runtime, store } = fixture(t, {
    cfg,
    clock: () => new Date(now),
  });
  const requests = [];
  const backend = new OpenAIBackend(
    runtime.config.backends[0],
    runtime.agent(listener),
    {
      root,
      fetch: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        const respond = responses.shift();
        assert.ok(respond, "unexpected provider request");
        return respond();
      },
    },
  );
  runtime.backends.set(listener, backend);
  runtime.initializeRuntime();
  const world = runtime.gaia.worldFor(sender);
  const { generation } = world.residentPresence(listener);
  const memory = store.bind(listener);
  const say = (requestId, text) =>
    world.publishResidentSpeech(world.residentPresence(sender), {
      requestId,
      text,
    });
  const wake = async () => {
    assert.equal(
      runtime.worldResidents.wake(listener, {
        kind: "fixture-local-interaction",
      }),
      true,
    );
    runtime.worldResidents.tick();
    await settle(runtime);
    now += 6_000;
  };
  const delivery = (eventSeq) =>
    world.db
      .prepare(
        "SELECT state FROM resident_signals WHERE listener_agent=? AND listener_generation=? AND event_seq=?",
      )
      .get(listener, generation, eventSeq)?.state;
  const archive = () =>
    memory.search(
      { conversation: WORLD, type: "event", kind: "gaia.heard" },
      WORLD,
    ).items;
  const session = () => memory.state(WORLD).session;
  const history = (id) => readFileSync(backend.file(id), "utf8");
  return {
    world,
    generation,
    say,
    wake,
    requests,
    delivery,
    archive,
    session,
    history,
  };
}

test("a first OpenAI 503 leaves fresh hearing unknown and out of the next unrelated request", async (t) => {
  const earlier = "Earlier confirmed apple blossom";
  const uncertain = "Unconfirmed evening zephyr";
  const f = setup(t, [
    () => success({ content: "I heard the earlier event" }),
    unavailable,
    () => success({ content: "Continue the independent turn" }),
  ]);
  const old = f.say("confirmed-hearing", earlier);
  await f.wake();
  const retained = f.session();
  assert.ok(retained?.id);
  assert.equal(f.delivery(old.eventSeq), "presented");
  assert.ok(f.history(retained.id).includes(earlier));

  const failed = f.say("uncertain-hearing", uncertain);
  await f.wake();
  assert.equal(f.requests.length, 2);
  assert.ok(JSON.stringify(f.requests[1].messages).includes(uncertain));
  assert.equal(f.delivery(failed.eventSeq), "unknown");
  assert.deepEqual(
    f.world
      .presentedResidentSpeech(listener, f.generation)
      .map(({ eventSeq }) => eventSeq),
    [old.eventSeq],
  );
  assert.deepEqual(
    f.archive().map(({ body }) => body),
    [earlier],
  );

  const afterFailure = f.history(retained.id);
  assert.equal(f.session().id, retained.id);

  await f.wake();
  assert.equal(f.requests.length, 3);
  const next = JSON.stringify(f.requests[2].messages);
  assert.ok(next.includes(earlier));
  assert.equal(next.includes(uncertain), false);
  assert.ok(afterFailure.includes(earlier));
  assert.equal(afterFailure.includes(uncertain), false);
  assert.equal(f.history(retained.id).includes(uncertain), false);
  assert.equal(f.delivery(failed.eventSeq), "unknown");
});

test("an OpenAI 503 after confirmed tool input keeps the completed speech step without replaying it", async (t) => {
  const original = "The current garden patch";
  const committed = "The lavender patch is ready";
  const req = "confirmed-world-say";
  const f = setup(t, [
    () =>
      success({
        tool_calls: [
          tool("say", "gaia_say", { requestId: req, text: committed }),
        ],
      }),
    () => success({ tool_calls: [tool("inspect", "gaia_observe", {})] }),
    unavailable,
    () => success({ content: "Continue the independent turn" }),
  ]);
  const heard = f.say("before-completed-tool", original);
  await f.wake();
  assert.equal(f.requests.length, 3);
  assert.equal(f.delivery(heard.eventSeq), "presented");
  assert.deepEqual(
    f.archive().map(({ body }) => body),
    [original],
  );
  const receipt = f.world.actionStatus(listener, req);
  assert.equal(receipt.status, "succeeded");
  assert.ok(
    f.requests[1].messages.some(
      (row) =>
        row.role === "tool" &&
        row.tool_call_id === "say" &&
        row.content.includes(req),
    ),
  );
  const retained = f.session();
  assert.ok(retained?.id);

  await f.wake();
  assert.equal(f.requests.length, 4);
  assert.equal(f.session().id, retained.id);
  const next = f.requests[3].messages;
  assert.ok(JSON.stringify(next).includes(original));
  assert.ok(
    next.some(
      (row) =>
        row.role === "assistant" &&
        row.tool_calls?.some(({ id }) => id === "say"),
    ),
  );
  assert.ok(
    next.some(
      (row) =>
        row.role === "tool" &&
        row.tool_call_id === "say" &&
        row.content.includes(req),
    ),
  );
  assert.deepEqual(f.world.actionStatus(listener, req), receipt);
  assert.deepEqual(
    f.world.db
      .prepare("SELECT text FROM resident_speech ORDER BY event_seq")
      .all()
      .map(({ text }) => text),
    [original, committed],
  );
});
