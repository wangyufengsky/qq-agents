import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerRoomIpc } from "../desktop/home/room-ipc.mjs";

test("room IPC limits replies to the target and panel snapshots to the panel", async () => {
  const handlers = new Map();
  const calls = [];
  const entry = {
    type: "sprite",
    id: "a",
    win: { isFocused: () => true, setFocusable() {}, focus() {} },
  };
  const context = {
    remoteState: {
      connected: true,
      roomEpoch: "r",
      recentBubbles: [{ bubbleId: "b", actor: "a", canReply: true }],
    },
    framework: {
      command: (...args) => {
        calls.push(args);
        return true;
      },
    },
  };
  registerRoomIpc({
    ipc: {
      handle: (name, handler) => handlers.set(name, handler),
      actionEntry: () => entry,
      entryFor: () => entry,
    },
    context,
    updatePointerRegions() {},
    windowVisible: () => true,
    snapshot: (panel) => ({ panel }),
  });
  const reply = handlers.get("room:bubble-reply");
  assert.equal(
    await reply({}, "open", { roomEpoch: "r", bubbleId: "b" }),
    true,
  );
  assert.equal(
    await reply({}, "send", { roomEpoch: "r", bubbleId: "b", text: "hello" }),
    true,
  );
  context.remoteState.roomEpoch = "next";
  assert.equal(
    await reply({}, "send", { roomEpoch: "r", bubbleId: "b", text: "late" }),
    false,
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(handlers.get("room:get")({}).data, { panel: false });
  entry.type = "panel";
  assert.deepEqual(handlers.get("room:get")({}).data, { panel: true });
});

test("world bubble reply carries the original request and authoritative connection", async () => {
  const handlers = new Map();
  const connectionId = randomUUID();
  const requestId = randomUUID();
  const context = {
    remoteState: {
      connected: true,
      roomEpoch: connectionId,
      worldDoor: { online: true, connectionId },
      recentBubbles: [
        { bubbleId: "world:2", actor: "resident", canReply: true },
      ],
    },
    framework: {
      command: (action, data) => {
        assert.equal(action, "bubble-reply");
        assert.deepEqual(data, {
          requestId,
          connectionId,
          roomEpoch: connectionId,
          bubbleId: "world:2",
          text: "reply",
        });
        return true;
      },
    },
  };
  registerRoomIpc({
    ipc: {
      handle: (name, handler) => handlers.set(name, handler),
      actionEntry: () => ({ type: "panel", win: { isFocused: () => true } }),
    },
    context,
    windowVisible: () => true,
  });
  const send = () =>
    handlers.get("room:bubble-reply")({}, "send", {
      requestId,
      roomEpoch: connectionId,
      bubbleId: "world:2",
      text: "reply",
    });
  assert.equal(await send(), true);
  context.remoteState.worldDoor.online = false;
  assert.equal(await send(), false);
});
