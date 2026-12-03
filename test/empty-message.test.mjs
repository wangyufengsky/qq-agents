import test from "node:test";
import assert from "node:assert/strict";
import { normalizeEvent } from "../src/transport/onebot.mjs";
import { config, fixture, raw, settle } from "./helpers.mjs";

const emptyMessages = [
  [],
  undefined,
  null,
  "",
  " \t\r\n",
  [{ type: "text", data: { text: "" } }],
  [{ type: "text", data: { text: " \n\t" } }],
];

test("content-free gateway message events are ignored in both directions and chat types", () => {
  for (const post_type of ["message", "message_sent"])
    for (const message_type of ["private", "group"])
      for (const message of emptyMessages)
        assert.equal(
          normalizeEvent(
            raw(1, {
              post_type,
              message_type,
              group_id: message_type === "group" ? 20000 : undefined,
              raw_message: "",
              message,
            }),
            config(1).connections[0],
          ),
          null,
          `${post_type}/${message_type} must not become a human message`,
        );
});

test("raw-only content is preserved as literal text in both directions", () => {
  const text = "  hello [CQ:at,qq=all]  ";
  for (const post_type of ["message", "message_sent"])
    for (const message of emptyMessages) {
      const event = normalizeEvent(
        raw(1, { post_type, message, raw_message: text }),
        config(1).connections[0],
      );
      assert.equal(event?.body, text);
      assert.deepEqual(event.segments, [{ type: "text", data: { text } }]);
    }
});

test("media, files, references and unknown structured segments remain observable without text", () => {
  for (const segment of [
    { type: "image", data: { file: "synthetic.png" } },
    { type: "record", data: { file: "synthetic.ogg" } },
    { type: "file", data: { name: "synthetic.txt", id: "synthetic-file" } },
    { type: "reply", data: { id: "2" } },
    { type: "face", data: { id: "1" } },
    { type: "synthetic-unsupported", data: {} },
  ]) {
    const segments = [segment];
    const event = normalizeEvent(
      raw(1, { message: segments, raw_message: "raw representation" }),
      config(1).connections[0],
    );
    assert.equal(event.kind, "message.received");
    assert.equal(event.segments, segments);
    assert.ok(event.body.trim());
  }
});

test("empty message arrays do not suppress supported gateway notices", () => {
  for (const [extra, kind] of [
    [{ notice_type: "group_recall" }, "message.recalled"],
    [
      { notice_type: "notify", sub_type: "poke", target_id: 10000 },
      "notice.poke",
    ],
    [{ notice_type: "group_increase" }, "notice.join"],
    [
      { notice_type: "group_upload", file: { name: "synthetic.txt", size: 2 } },
      "notice.file",
    ],
  ]) {
    const event = normalizeEvent(
      raw(1, { post_type: "notice", message: [], ...extra }),
      config(1).connections[0],
    );
    assert.equal(event.kind, kind);
  }
});

test("empty gateway input cannot enter memory, change watermarks or wake a model", async (t) => {
  const { runtime, store, backends } = fixture(t, { cfg: config(1) });
  const mem = store.bind("agent-0");
  const before = structuredClone(mem.state("private:30000"));
  let notifications = 0;
  runtime.conversations.notify = () => notifications++;

  await runtime.ingest(
    "qq-0",
    raw(1, {
      message_type: "private",
      group_id: undefined,
      message: [],
      raw_message: "",
    }),
  );
  await settle(runtime);

  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM events").get().n, 0);
  assert.deepEqual(mem.state("private:30000"), before);
  assert.equal(notifications, 0);
  assert.equal(backends.length, 0);
});
