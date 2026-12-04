import test from "node:test";
import assert from "node:assert/strict";
import { config, context, fixture, settle } from "./helpers.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";

const role = "agent-0";
const group = "group:20000";
const another = "group:20001";
const privateChat = "private:30000";
const subject = "@subject";

function setup(t, run, clock) {
  const cfg = config(2);
  for (const a of cfg.agents)
    Object.assign(a.subject, { enabled: true, inboxEnabled: true });
  return fixture(t, { cfg, run, clock });
}

test("internal mail uses runtime-bound scopes, replay keys and protected source checks", async (t) => {
  const { runtime } = setup(t);
  const ctx = context(runtime, role, group);
  const self = context(runtime, role, subject);
  const other = context(runtime, role, another);
  const secondRole = context(runtime, "agent-1", group);
  runtime.subjectInbox.dispatch = () => false;
  const mail = (ctx, args) => runtime.callTool(ctx, "subject_mail", args);
  const [tool] = scopedCatalog(runtime, ctx, { names: ["subject_mail"] }).tools;
  assert.match(tool.description, /无需审批.*不发送 QQ/);
  const args = {
    action: "send",
    requestId: "mail-first",
    text: "今天想聊聊星图。",
  };
  const queued = await mail(ctx, args);
  assert.equal(queued.source, group);
  assert.equal(queued.target, subject);
  assert.equal(queued.status, "queued");
  assert.equal((await mail(ctx, args)).duplicate, true);
  await assert.rejects(
    mail(ctx, { ...args, text: "另一个内容" }),
    /SUBJECT_MAIL_REQUEST_CONFLICT/,
  );
  await assert.rejects(
    mail(ctx, { ...args, target: another }),
    /SUBJECT_MAIL_TARGET_DENIED/,
  );

  self.allowedTools = ["subject_mail"];
  assert.match(runtime.subjectMail.opening(self), /今天想聊聊星图/);
  assert.equal(
    (await mail(self, { action: "list", id: queued.id })).items[0].status,
    "queued",
  );
  assert.equal(
    "text" in (await mail(self, { action: "list" })).items[0],
    false,
  );
  assert.deepEqual(
    (await mail(other, { action: "list", id: queued.id })).items,
    [],
  );
  assert.deepEqual(
    (await mail(secondRole, { action: "list", id: queued.id })).items,
    [],
  );

  await assert.rejects(
    mail(self, { ...args, replyTo: queued.id }),
    /SUBJECT_MAIL_TARGET_DENIED/,
  );
  await assert.rejects(
    mail(self, { ...args, target: privateChat }),
    /SUBJECT_MAIL_TARGET_DENIED/,
  );
  ctx.desktopPrivateObservation = true;
  const afterDesktop = await mail(ctx, {
    ...args,
    requestId: "desktop-obs-ok",
  });
  assert.equal(afterDesktop.status, "queued");
  ctx.privateRead.add("operations:fixture");
  await assert.rejects(
    mail(ctx, { ...args, requestId: "protected" }),
    /HOME_SOURCE_DENIED/,
  );
});

test("first exchange wakes both sides, commits on model input, and later turns do not auto-reply in a loop", async (t) => {
  let first, reply, third, failure;
  let now = Date.parse("2026-06-01T04:00:00Z");
  const seen = [];
  const { runtime } = setup(
    t,
    async (params) => {
      seen.push(params.conversation);
      const mail = (args) => params.callTool("subject_mail", args);
      try {
        if (params.conversation === group && !first) {
          first = await mail({
            action: "send",
            requestId: "hello",
            text: "想聊聊大厅。",
          });
        } else if (
          params.conversation === subject &&
          params.prompt.includes("想聊聊大厅")
        ) {
          const { items } = await mail({ action: "list", id: first.id });
          assert.equal(items[0].status, "received");
          reply = await mail({
            action: "send",
            requestId: "reply",
            replyTo: first.id,
            text: "我愿意听你说说。",
          });
        } else if (
          params.conversation === group &&
          params.prompt.includes("我愿意听你说说")
        ) {
          const { items } = await mail({ action: "list", id: reply.id });
          assert.equal(items[0].status, "received");
          third = await mail({
            action: "send",
            requestId: "third",
            text: "等我们下次继续聊。",
          });
        } else if (params.conversation === subject) {
          assert.match(params.prompt, /等我们下次继续聊/);
        }
      } catch (error) {
        failure = error;
        throw error;
      }
    },
    () => new Date(now),
  );
  await runtime.wake(role, group);
  for (let i = 0; i < 5; i++) await settle(runtime);
  assert.ifError(failure);
  assert.deepEqual(seen, [group, subject, group]);
  assert.equal(reply.replyTo, first.id);
  assert.equal(third.replyTo, reply.id);
  assert.equal(runtime.subjectMail.pending(runtime.agent(role)).length, 0);
  assert.equal(
    runtime.subjectMail.unread(runtime.agent(role), subject, {
      wakeOnly: false,
    }).length,
    1,
  );
  assert.equal(runtime.transports.get("qq-0").sent.length, 0);
  for (const delay of [0, 29_999]) {
    now += delay;
    runtime.tick();
    await settle(runtime);
    assert.deepEqual(seen, [group, subject, group]);
  }
  now++;
  runtime.tick();
  for (let i = 0; i < 4; i++) await settle(runtime);
  assert.ifError(failure);
  assert.deepEqual(seen, [group, subject, group, subject]);
  now += 30_000;
  runtime.tick();
  await settle(runtime);
  assert.deepEqual(seen, [group, subject, group, subject]);
  assert.equal(runtime.transports.get("qq-0").sent.length, 0);
  assert.equal(
    runtime.subjectMail.unread(runtime.agent(role), subject, {
      wakeOnly: false,
    }).length,
    0,
  );
});

test("a private note keeps its source while unrelated internal mail and QQ replies remain available", async (t) => {
  const text = "这句话只留在这段私聊。";
  let delivered, unrelatedDelivered;
  const { runtime, store } = setup(t, async (params) => {
    if (params.conversation === privateChat) {
      await params.callTool("subject_mail", {
        action: "send",
        requestId: "private-note",
        text,
      });
    } else if (params.conversation === subject) {
      delivered = params.prompt.includes(text);
    } else if (
      params.conversation === another &&
      params.prompt.includes("下次在花园见。")
    )
      unrelatedDelivered = true;
  });
  store.bind(role).append({
    dedupe: "other-chat-known",
    conversation: another,
    kind: "message.received",
    body: "这是另一个获准会话。",
    payload: {},
  });
  await runtime.wake(role, privateChat);
  for (let i = 0; i < 4; i++) await settle(runtime);
  assert.equal(delivered, true);

  const later = context(runtime, role, subject);
  assert.ok(later.privateRead.has("context:" + privateChat));
  const prior = (
    await runtime.callTool(later, "subject_mail", { action: "list" })
  ).items[0];
  const reply = await runtime.callTool(later, "subject_mail", {
    action: "send",
    requestId: "reply-privately",
    replyTo: prior.id,
    text: "留在这里。",
  });
  assert.equal(reply.target, privateChat);

  await assert.rejects(
    runtime.callTool(later, "subject_mail", {
      action: "send",
      requestId: "cross-thread-reply",
      target: another,
      replyTo: prior.id,
      text: "这封回复的目标不能改。",
    }),
    /SUBJECT_MAIL_TARGET_DENIED/,
  );
  const separate = await runtime.callTool(later, "subject_mail", {
    action: "send",
    requestId: "unrelated-internal-note",
    target: another,
    text: "下次在花园见。",
  });
  assert.equal(separate.target, another);
  assert.equal(separate.replyTo, undefined);
  for (let i = 0; i < 4; i++) await settle(runtime);
  assert.equal(runtime.transports.get("qq-0").sent.length, 0);

  await runtime.wake(role, another);
  assert.equal(unrelatedDelivered, true);
  const qq = context(runtime, role, another);
  assert.ok(qq.privateRead.has("context:" + privateChat));
  const sent = await runtime.callTool(qq, "qq_send", {
    requestId: "ordinary-qq-reply",
    text: "早上好。",
  });
  assert.equal(sent.status, "sent");
  assert.equal(runtime.transports.get("qq-0").sent.length, 1);
});

test("mail retains at most 256 delivered receipts while keeping pending rows", (t) => {
  const { runtime } = setup(t);
  const records = Array.from({ length: 275 }, (_, i) => ({
    id: "fixture-" + i,
    ...(i < 270 && { receivedAt: i }),
  }));
  runtime.subjectMail.save(role, records);
  const stored = runtime.subjectMail.records(role);
  assert.equal(stored.length, 261);
  assert.equal(stored[0].id, "fixture-14");
  assert.deepEqual(stored.slice(-5), records.slice(-5));
});

test("cross-conversation fan-out staggers targets and still offers legacy passive mail", async (t) => {
  let now = Date.parse("2026-06-01T04:00:00Z");
  const { runtime, store } = setup(t, undefined, () => new Date(now));
  const actor = runtime.agent(role);
  const mail = runtime.subjectMail;
  const ctx = context(runtime, role, subject);
  const targets = [group, another, privateChat];
  for (const [i, target] of targets.entries()) {
    store.bind(role).append({
      dedupe: "known-target-" + i,
      conversation: target,
      kind: "message.received",
      body: "已知会话。",
      payload: {},
    });
    mail.tool(ctx, {
      action: "send",
      target,
      requestId: "split-" + i,
      text: "一封话。",
    });
  }
  assert.deepEqual(mail.feedbackSources(actor), [group]);
  now += 30_000;
  assert.deepEqual(mail.feedbackSources(actor), [group, another]);
  now += 30_000;
  assert.deepEqual(mail.feedbackSources(actor), targets);

  mail.save(role, [
    ...mail.records(role),
    {
      id: "legacy-passive",
      source: group,
      target: subject,
      at: now,
      wake: false,
      text: "旧待收便签。",
    },
  ]);
  assert.deepEqual(mail.pending(actor), []);
  ctx.allowedTools = ["subject_mail"];
  assert.match(mail.opening(ctx), /旧待收便签/);
  mail.acknowledge(ctx);
  assert.equal(
    mail.records(role).find(({ id }) => id === "legacy-passive").receivedAt,
    now,
  );
  await Promise.resolve();
  for (let i = 0; i < 4; i++) await settle(runtime);
});
