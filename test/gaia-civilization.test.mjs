import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { societyAct, societyView } from "../src/gaia/society.mjs";
import { requireActor } from "../src/gaia/society-state.mjs";
import {
  seriesPage,
  residentExhibitionTodos,
} from "../src/gaia/exhibitions.mjs";
import { readWorldDatabase } from "../src/gaia/storage.mjs";

const a = "agent-a",
  b = "agent-b",
  c = "agent-c";
function scene(t) {
  const dir = mkdtempSync(join(tmpdir(), "civilization-")),
    file = join(dir, "gaia.sqlite");
  const world = new WorldKernel(file, { create: true, clock: () => 100 });
  t.after(() => {
    world.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  world.initialize();
  world.setupCommunity();
  for (const id of [a, b, c]) world.bindAvatar(id, "gen-" + id);
  const db = world.db;
  const run = (who, action, extra) =>
    societyAct(world, who, { action, requestId: randomUUID(), ...extra });
  const act = (who, action, extra) => {
    const r = run(who, action, extra);
    assert.equal(r.status, "succeeded", action + " " + r.reason);
    return r;
  };
  const step = (who, verb, r, extra) =>
    act(who, "exhibition." + verb, {
      target: r.target,
      expectedVersion: r.version,
      ...extra,
    });
  const item = act(a, "template.craft", {
    target: act(a, "template.create", { name: "春雨", description: "听雨" })
      .target,
    expectedVersion: 1,
  });
  const placed = act(a, "item.place", {
    target: item.target,
    expectedVersion: item.version,
    placement: "public",
  });
  const first = act(a, "exhibition.create", {
    theme: "春天",
    placeId: "garden",
    recipient: b,
    fromMs: 5000,
  });
  const agreed = step(b, "respond", first, { decision: "accept" });
  step(a, "contribute", agreed, {
    source: { kind: "item", id: item.target, version: placed.version },
  });
  world.advance(6000);
  const show = societyView(world, a).exhibitions[0];
  assert.equal(show.phase, "open");
  const page = (who = c, options = {}) =>
    seriesPage(
      { db, actor: requireActor(db, who) },
      { seriesId: first.target, ...options },
    );
  const draft = (who, verb) =>
    page(who).availableActions.find((d) => d.action === "exhibition." + verb);
  const retire = (who) =>
    db
      .prepare("UPDATE avatars SET resident_active=0 WHERE agent_id=?")
      .run(who);
  return {
    db,
    file,
    world,
    page,
    draft,
    step,
    run,
    act,
    retire,
    show,
    opened: { target: show.id, version: show.version },
  };
}
test("Civilization follows a late name across venues and freezes the charter without freezing withdrawal", (t) => {
  const { db, file, step, opened, page, show, act, run, draft } = scene(t);
  const done = step(a, "close", opened);
  readWorldDatabase(file, (db, info) => {
    assert.equal(info.version, 11);
    assert.equal(seriesPage({ db }, { seriesId: show.id }).series.version, 1);
    assert.throws(() => db.exec("DELETE FROM events"), /readonly/);
  });
  const offer = step(a, "transfer", done);
  for (const who of [a, b])
    assert.equal(
      residentExhibitionTodos(db, requireActor(db, who).avatar, 6000)[0]
        .seriesId,
      show.id,
    );
  const taken = step(b, "respond", offer, {
    decision: "accept",
    transfer: true,
  });
  const previous = draft(b, "series_update");
  const second = act(b, "exhibition.create", {
    ...draft(b, "create"),
    placeId: "hall",
    theme: "秘密",
    seriesName: "四季",
    recipient: c,
    fromMs: 9000,
  });
  assert.doesNotMatch(JSON.stringify(page()), /秘密|四季/);
  const scheduled = step(c, "respond", second, { decision: "accept" });
  assert.equal(
    run(b, "exhibition.series_update", { ...previous, purpose: "旧稿" }).reason,
    "GAIA_VERSION_CONFLICT",
  );
  assert.equal(page().series.name, "四季");
  assert.equal(page().series.editions[1].entries[0].title, "春雨");
  assert.equal(page().series.editions[0].placeId, "hall");
  const update = draft(b, "series_update");
  assert.equal(
    run(a, update.action, { ...update, purpose: "越权" }).status,
    "rejected",
  );
  act(b, update.action, {
    ...update,
    purpose: "听见四季",
    conventions: ["轮流", "留白"],
    note: "初约",
  });
  for (let i = 0; i < 5; i++)
    act(b, update.action, {
      ...draft(b, "series_update"),
      conventions: ["轮流", "留白" + i],
    });
  assert.equal(page().series.purpose, "听见四季");
  assert.equal(page().series.conventionHistory.length, 3);
  assert.equal(
    page(c, { seriesCursor: page().nextCursor }).series.conventionHistory.at(-1)
      .note,
    "初约",
  );
  step(b, "close", scheduled);
  const stop = {
    ...draft(b, "series_conclude"),
    closingNote: "谢谢相遇",
    requestId: randomUUID(),
  };
  const receipt = act(b, stop.action, stop);
  assert.deepEqual(act(b, stop.action, stop), receipt);
  assert.equal(
    run(b, "exhibition.create", {
      continuedFrom: show.id,
      expectedVersion: taken.version,
    }).reason,
    "GAIA_SOCIETY_CONFLICT",
  );
  assert.equal(
    run(b, update.action, { ...update, purpose: "再写" }).reason,
    "GAIA_SOCIETY_CONFLICT",
  );
  step(a, "withdraw", taken, { contributionId: show.entries[0].id });
  assert.deepEqual(page().series.editions[0].entries, [
    { slot: 1, vacant: true },
  ]);
  assert.equal(page().series.closingNote, stop.closingNote);
  assert.equal(
    db
      .prepare(
        "SELECT count(DISTINCT root_seq) n FROM society_event_audiences JOIN events USING(seq) WHERE type='society.series.revised'",
      )
      .get().n,
    1,
  );
  assert.notEqual(
    act(c, "exhibition.create", {
      theme: "致敬",
      seriesName: "四季",
      placeId: "garden",
    }).target,
    show.id,
  );
});
test("Civilization falls back to the original owner and releases abandoned private dates on takeover", (t) => {
  const { step, opened, act, draft, retire, page, db } = scene(t);
  step(b, "respond", step(a, "transfer", step(a, "close", opened)), {
    decision: "accept",
    transfer: true,
  });
  retire(b);
  const orphan = act(a, "exhibition.create", {
    ...draft(a, "create"),
    theme: "藏起来",
  });
  retire(a);
  assert.ok(!draft(c, "series_update"));
  assert.doesNotMatch(JSON.stringify(page()), /藏起来|agent-a/);
  const next = act(c, "exhibition.create", {
    ...draft(c, "create"),
    fromMs: 10000,
  });
  assert.equal(page().series.editionCount, 2);
  assert.equal(
    db
      .prepare(
        "SELECT json_extract(payload,'$.phase') phase FROM events JOIN society_event_audiences USING(seq) WHERE target=? ORDER BY seq DESC LIMIT 1",
      )
      .get(orphan.target).phase,
    "canceled",
  );
  assert.equal(draft(c, "series_update").editionId, next.target);
});
test("Civilization permits a surviving partner or later resident to close an orphan", (t) => {
  const { step, opened, retire, draft, act } = scene(t);
  retire(a);
  const done = step(b, "close", opened);
  retire(b);
  assert.equal(draft(c, "create").expectedVersion, done.version);
  const next = act(c, "exhibition.create", draft(c, "create"));
  assert.equal(next.phase, "preparing");
});
test("Civilization serializes conclusion and continuation on two SQLite connections", async (t) => {
  const { file, step, opened, draft } = scene(t);
  step(a, "close", opened);
  const gate = new SharedArrayBuffer(4);
  const workers = [draft(a, "create"), draft(a, "series_conclude")].map(
    (command) =>
      new Worker(
        new URL("./fixtures/gaia-society-worker.mjs", import.meta.url),
        {
          workerData: {
            file,
            agent: a,
            gate,
            command: { ...command, requestId: randomUUID() },
          },
        },
      ),
  );
  try {
    await Promise.all(workers.map((w) => once(w, "message")));
    const results = workers.map((w) => once(w, "message"));
    const flag = new Int32Array(gate);
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
    assert.equal(
      (await Promise.all(results)).filter(
        ([{ result }]) => result.status === "succeeded",
      ).length,
      1,
    );
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
});
test("Civilization isolates a fork and disconnected cycle without accepting stale handoffs", (t) => {
  const { act, run, db, opened, step, draft } = scene(t);
  const parent = step(a, "close", opened);
  const one = act(a, "exhibition.create", draft(a, "create"));
  const two = act(b, "exhibition.create", { theme: "春天", placeId: "garden" });
  const rewrite = (id, from) =>
    db
      .prepare(
        "UPDATE events SET payload=json_set(payload,'$.continuedFrom',?) WHERE seq=(SELECT max(seq) FROM society_event_audiences WHERE target=?)",
      )
      .run(from, id);
  rewrite(two.target, parent.target);
  assert.equal(
    run(a, "exhibition.create", {
      continuedFrom: parent.target,
      expectedVersion: parent.version,
    }).reason,
    "GAIA_SOCIETY_CONFLICT",
  );
  rewrite(two.target, one.target);
  rewrite(one.target, two.target);
  assert.equal(
    run(a, "exhibition.series_update", {
      target: one.target,
      editionId: one.target,
      editionVersion: 1,
      expectedVersion: 1,
      purpose: "错误",
    }).status,
    "rejected",
  );
  const offer = step(a, "transfer", parent);
  act(a, "exhibition.series_conclude", draft(a, "series_conclude"));
  assert.equal(
    run(b, "exhibition.respond", {
      target: offer.target,
      expectedVersion: offer.version,
      transfer: true,
      decision: "accept",
    }).reason,
    "GAIA_SOCIETY_CONFLICT",
  );
});
test("Civilization lets a third resident close an active orphan and conclude without exposing a quiet successor", (t) => {
  const { act, step, opened, retire, draft, page, db } = scene(t);
  const next = act(a, "exhibition.create", {
    ...draft(a, "create"),
    recipient: c,
    fromMs: 90000,
    theme: "还没答应",
  });
  retire(a);
  retire(b);
  assert.equal(draft(c, "series_conclude"), undefined);
  step(c, "close", opened);
  assert.doesNotMatch(JSON.stringify(page()), /还没答应/);
  act(c, "exhibition.series_conclude", draft(c, "series_conclude"));
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM society_exhibition_schedules WHERE id=?")
      .get(next.target).n,
    0,
  );
  assert.equal(page().series.status, "concluded");
});

test("Civilization hands a traveling three-edition exhibition to a newcomer and retains the independent declaration root", (t) => {
  const { act, step, draft, page, opened, world, db, retire, show } = scene(t);
  const move = (who, target) =>
    assert.equal(
      world.act(who, {
        action: "move",
        target,
        expectedVersion: world.observe(who).avatar.version,
        requestId: randomUUID(),
      }).status,
      "succeeded",
    );
  function stage(who, exhibition, title) {
    const work = act(who, "template.craft", {
      target: act(who, "template.create", {
        name: title,
        description: "共同布展",
      }).target,
      expectedVersion: 1,
    });
    const placed = act(who, "item.place", {
      target: work.target,
      expectedVersion: work.version,
      placement: "public",
    });
    const added = step(who, "contribute", exhibition, {
      source: { kind: "item", id: work.target, version: placed.version },
    });
    const entry = societyView(world, who).exhibitions.find(
      (x) => x.id === added.target,
    ).entries[0];
    return step(
      who,
      "open",
      step(who, "arrange", added, {
        selection: [{ id: entry.id, required: true }],
      }),
    );
  }
  step(b, "respond", step(a, "transfer", step(a, "close", opened)), {
    decision: "accept",
    transfer: true,
  });
  move(b, "hall");
  const next = act(b, "exhibition.create", {
    ...draft(b, "create"),
    theme: "雨后",
    seriesName: "四季",
    placeId: "hall",
    fromMs: 20000,
  });
  act(b, "exhibition.series_update", {
    ...draft(b, "series_update"),
    purpose: "记录四季",
    conventions: ["轮流", "留白"],
    note: "初约",
  });
  step(b, "close", stage(b, next, "夏风"));
  assert.equal(seriesPage({ db }, {}).seriesList[0].id, show.id);
  assert.deepEqual(
    page().series.editions.map((e) => e.entries[0].title),
    ["夏风", "春雨"],
  );
  retire(a);
  retire(b);
  const nextDraft = draft(c, "create");
  assert.equal(draft(c, "series_update"), undefined);
  const third = act(c, "exhibition.create", {
    ...nextDraft,
    placeId: "garden",
    theme: "秋天",
  });
  assert.equal(page().series.editionCount, 2);
  const open = stage(c, third, "落叶");
  act(c, "exhibition.series_update", {
    ...draft(c, "series_update"),
    conventions: ["轮流", "带一本书"],
  });
  step(c, "close", open);
  act(c, "exhibition.series_conclude", {
    ...draft(c, "series_conclude"),
    closingNote: "谢谢每一位",
  });
  const archive = page().series;
  assert.equal(archive.purpose, "记录四季");
  assert.equal(archive.editionCount, 3);
  assert.equal(archive.conventionHistory[1].conventions[1], "留白");
  assert.equal(archive.editions[1].ownerName, undefined);
  assert.equal(archive.editions[0].entries[0].title, "落叶");
  assert.equal(
    db
      .prepare(
        "SELECT count(DISTINCT root_seq) n FROM society_event_audiences JOIN events USING(seq) WHERE type='society.series.revised'",
      )
      .get().n,
    1,
  );
});

test("Civilization gives the remaining partner a private close draft before scheduling", (t) => {
  const { act, step, retire, world, draft, opened, page } = scene(t);
  step(a, "close", opened);
  const invite = act(a, "exhibition.create", {
    ...draft(a, "create"),
    recipient: b,
    theme: "只给伙伴",
  });
  const paired = step(b, "respond", invite, { decision: "accept" });
  retire(a);
  const close = {
    action: "exhibition.close",
    target: paired.target,
    expectedVersion: paired.version,
  };
  assert.ok(!JSON.stringify(page()).includes(paired.target));
  assert.ok(!JSON.stringify(societyView(world, c)).includes(paired.target));
  assert.deepEqual(
    societyView(world, b).availableActions.find(
      (x) => x.action === close.action,
    ),
    close,
  );
  assert.equal(act(b, close.action, close).phase, "canceled");
});

test("Civilization history cursors ignore private successors and unrelated activity", (t) => {
  const { act, step, opened, page, draft } = scene(t);
  step(a, "close", opened);
  for (let i = 0; i < 4; i++)
    act(a, "exhibition.series_update", {
      ...draft(a, "series_update"),
      purpose: "改约" + i,
    });
  const { nextCursor } = page();
  assert.match(nextCursor, /^h\./);
  const read = () =>
    page(c, { seriesCursor: nextCursor }).series.conventionHistory;
  const prior = read();
  assert.ok(prior.length);
  const pending = act(a, "exhibition.create", {
    ...draft(a, "create"),
    theme: "私下筹备",
  });
  const check = () => {
    assert.equal(page().nextCursor, nextCursor);
    assert.deepEqual(read(), prior);
    assert.doesNotMatch(JSON.stringify(page()), /私下筹备/);
    assert.ok(!nextCursor.includes(pending.target));
  };
  check();
  step(a, "invite", pending, { recipient: b });
  check();
  act(b, "template.create", { name: "无关活动", description: "春天" });
  check();
});
