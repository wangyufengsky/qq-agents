import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { registerPersonalIpc } from "../desktop/home/personal-ipc.mjs";
import { temp } from "./helpers.mjs";

test("door drop rechecks the selected resident after the choice dialog", async () => {
  const handlers = new Map();
  const entry = { type: "door", win: {} };
  const commands = [];
  const context = {
    remoteState: {
      connected: true,
      roomEpoch: "r",
      roles: [{ id: "a", name: "A", state: "here", bodyVisitId: "v" }],
    },
    framework: { personal: (...args) => commands.push(args) },
  };
  registerPersonalIpc({
    ipc: {
      on: (name, handler) => handlers.set(name, handler),
      handle: (name, handler) => handlers.set(name, handler),
      actionEntry: () => entry,
    },
    context,
    dialog: {
      showMessageBox: async () => {
        context.remoteState.roomEpoch = "next";
        return { response: 0 };
      },
    },
    showPanel() {},
    entries: new Map(),
    send() {},
  });
  await handlers.get("room:personal-drop")(
    {},
    { fileCount: 0, text: "private" },
  );
  assert.deepEqual(commands, []);
});

test("the native desktop panel sends a selected video as a bounded stream", async (t) => {
  const file = path.join(temp(t), "room-video.mp4");
  const fixture = Buffer.from("synthetic video transfer");
  await writeFile(file, fixture);
  const handlers = new Map();
  const entry = {
    type: "panel",
    section: "chat",
    win: { isFocused: () => true },
  };
  let bytes = 0;
  registerPersonalIpc({
    ipc: {
      on() {},
      handle: (name, handler) => handlers.set(name, handler),
      entryFor: () => entry,
    },
    context: {
      remoteState: { roomEpoch: "fixture", attachmentInput: { video: true } },
      framework: {
        attach() {
          assert.fail("Video cannot go through the JSON attachment route");
        },
        async attachVideo(metadata, upload) {
          assert.deepEqual(metadata, {
            name: "room-video.mp4",
            roomEpoch: "fixture",
          });
          assert.equal(upload.bytes, fixture.length);
          for await (const chunk of upload.stream) bytes += chunk.length;
        },
      },
    },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [file] }),
    },
  });
  assert.equal(await handlers.get("room:attach")({}), "sent");
  assert.equal(bytes, fixture.length);
});
