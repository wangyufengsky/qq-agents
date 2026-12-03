import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { OpenAIBackend } from "../src/backends/openai.mjs";
import { WORLD } from "../src/core/world-scope.mjs";
import { PORCH } from "../src/gaia/resident-signals.mjs";
import { createDesktopRoomHost } from "../src/home/desktop-host.mjs";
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

function setup(t, responses, { desktop = false } = {}) {
  const cfg = config(2);
  cfg.gaia.avatarRoles = [sender, listener];
  if (desktop) {
    cfg.desktopHome.enabled = true;
    cfg.agents[1].tools.push("gaia_act");
    cfg.gaia.lifeEnabled = true;
    cfg.gaia.lifeRoles = { [listener]: "world" };
  }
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
    ...(desktop && { createDesktopHost: createDesktopRoomHost }),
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
  const wake = async (explicit = true) => {
    if (explicit)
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
    runtime,
    world,
    generation,
    say,
    wake,
    requests,
    responses,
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

function invitation(runtime) {
  const client = randomUUID();
  const host = runtime.desktopVisits;
  const command = (action, data, options) =>
    host.command({ client, action, data }, options);
  const {
    worldDoor: { connectionId, version },
  } = command("sync", true, { worldDoorProtocol: 1 });
  command("door-mode", { connectionId, version, mode: "welcome" });
  const id = randomUUID();
  const { worldReceipt } = command("invite", {
    connectionId,
    agentId: listener,
    requestId: id,
  });
  assert.equal(worldReceipt.status, "offered");
  return id;
}

function openings(request) {
  return request.messages.flatMap(({ role, content }) =>
    role === "user" && typeof content === "string"
      ? content
          .split("\n")
          .filter((line) => line.startsWith('{"venue":'))
          .map((line) => JSON.parse(line))
      : [],
  );
}

for (const stage of ["garden", "porch"]) {
  test(`an unconfirmed ${stage} invitation is omitted from a new OpenAI opening but remains queryable`, async (t) => {
    const f = setup(t, [], { desktop: true });
    const id = invitation(f.runtime);
    const otherText = `An independent resident remark at the ${stage}`;
    const steps = [];
    if (stage === "porch") {
      const move = f.world
        .observe(listener)
        .availableActions.find(
          ({ action, target }) => action === "move" && target === PORCH,
        );
      assert.ok(move);
      steps.push(
        () =>
          success({
            tool_calls: [
              tool("walk-to-porch", "gaia_act", {
                ...move,
                requestId: "visit-porch",
              }),
            ],
          }),
        () => success({ content: "Approached the porch" }),
      );
    }
    steps.push(
      unavailable,
      () =>
        success({
          tool_calls: [
            tool("check-old-invitation", "gaia_door", {
              action: "status",
              requestId: id,
            }),
          ],
        }),
      () =>
        success({ content: "I found the original offer without answering it" }),
    );
    f.responses.push(...steps);

    if (stage === "porch") {
      await f.wake(false);
      assert.equal(f.requests.length, 2);
      const original = openings(f.requests[0]).at(-1);
      assert.equal(original.venue.placeId, "garden");
      assert.ok(original.local.some(({ requestId }) => requestId === id));
      assert.equal(
        f.world.actionStatus(listener, "visit-porch").status,
        "succeeded",
      );
      assert.equal(f.world.residentPresence(listener).placeId, PORCH);
      const movePeer = f.world
        .observe(sender)
        .availableActions.find(
          ({ action, target }) => action === "move" && target === PORCH,
        );
      assert.ok(movePeer);
      assert.equal(
        f.world.act(sender, { ...movePeer, requestId: "peer-visits-porch" })
          .status,
        "succeeded",
      );
    }

    await f.wake(false);
    const failed = f.requests.length - 1;
    assert.equal(failed, stage === "garden" ? 0 : 2);
    const failedOpening = openings(f.requests[failed]).at(-1);
    assert.equal(
      failedOpening.venue.placeId,
      stage === "garden" ? "garden" : PORCH,
    );
    assert.ok(failedOpening.local.some(({ requestId }) => requestId === id));
    assert.ok(
      failedOpening.door.requests?.some(
        ({ id: requestId, status }) => requestId === id && status === "offered",
      ),
    );
    assert.equal(
      f.runtime.desktopVisits.worldDoor.status(listener, id).status,
      "offered",
    );

    const ordinary = f.say(`ordinary-${stage}`, otherText);
    await f.wake(false);
    assert.equal(f.requests.length, failed + 3);
    assert.equal(f.delivery(ordinary.eventSeq), "presented");
    const following = openings(f.requests[failed + 1]);
    const latest = following.at(-1);
    if (stage === "porch")
      assert.ok(
        following
          .slice(0, -1)
          .some(
            ({ venue, local }) =>
              venue.placeId === "garden" &&
              local?.some(({ requestId }) => requestId === id),
          ),
      );
    assert.deepEqual(
      latest.heard.map(({ eventSeq, text }) => ({ eventSeq, text })),
      [{ eventSeq: ordinary.eventSeq, text: otherText }],
    );
    assert.ok(!latest.local?.some(({ requestId }) => requestId === id));
    assert.ok(
      !latest.door.requests?.some(({ id: requestId }) => requestId === id),
    );
    assert.ok(
      !following.some(
        (opening) => JSON.stringify(opening) === JSON.stringify(failedOpening),
      ),
    );
    const queried = f.requests[failed + 2].messages.find(
      ({ role, tool_call_id }) =>
        role === "tool" && tool_call_id === "check-old-invitation",
    );
    assert.ok(queried);
    const receipt = JSON.parse(queried.content);
    assert.equal(receipt.id, id);
    assert.equal(receipt.status, "offered");
  });
}
