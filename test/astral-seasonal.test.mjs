/* global window */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import test from "node:test";
import { chromium } from "playwright-core";
import { withImmediateTransaction } from "../src/core/sqlite-transaction.mjs";
import { loadAstralContent } from "../src/gaia/astral-content.mjs";
import { astralNpcViews } from "../src/gaia/astral-npcs.mjs";
import { astralGathering, astralWishes } from "../src/gaia/astral-seasonal.mjs";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { addPage, astralChronicle } from "../src/gaia/astral-town.mjs";
import { astralWorld, savePublicBlueprint } from "../src/gaia/astral-world.mjs";
import { createCultivatedGardenService } from "../src/gaia/ecology-garden-runtime.mjs";
import { WorldKernel } from "../src/gaia/kernel.mjs";
import { addGardenHarvest } from "../src/gaia/property-economy.mjs";
import {
  astralGazette,
  storeGatheringCapture,
} from "../src/home/astral-gazette.mjs";
import { DAY, HOUR, defaultGardenSettings } from "../src/home/garden-rules.mjs";
import { MediaAssetStore } from "../src/multimodal/asset-store.mjs";
import { createServer } from "../src/server.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { withGardenSubject } from "./garden-fixtures.mjs";
import { config, context, fixture, temp } from "./helpers.mjs";

const [a, b, observer] = ["agent-0", "agent-1", "agent-2"];
const snackWish = "潮声绕过暖炉，篮里有刚出炉的季节点心，路过来尝一份吧。";
const directory = process.env.XINGYU_SCREENSHOT_DIR;

function setup(t) {
  let now = 0,
    inference = 0;
  const cfg = config(3);
  cfg.gaia.avatarRoles = [a, b, observer];
  cfg.gaia.npcModelRole = a;
  for (const agent of cfg.agents) {
    agent.home.enabled =
      agent.home.publishing =
      agent.home.sceneView.enabled =
        true;
    agent.subject.enabled = true;
    agent.tools.push(
      ...GAIA_TOOLS,
      "room_scene_view",
      "story_circle",
      "garden_read",
      "garden_act",
    );
  }
  const { runtime, root } = fixture(t, {
    cfg,
    clock: () => new Date(now),
    run() {
      inference++;
      throw Error("unexpected inference");
    },
  });
  runtime.media = new MediaAssetStore(join(root, "media"));
  runtime.initializeRuntime();
  const adapter = runtime.backendConnections.adapter(runtime.agent(a));
  adapter.config = { type: "openai", model: "fixture-model" };
  adapter.request = async () => {
    inference++;
    throw Error("unexpected NPC inference");
  };

  const settings = defaultGardenSettings();
  settings.weather.fallback = "sun";
  for (const [id, entry] of Object.entries(settings.weather.entries))
    entry.enabled = id === "sun";
  for (const entry of Object.values(settings.events.entries))
    entry.enabled = false;
  settings.roles = Object.fromEntries(
    [a, b, observer].map((agent) => [agent, runtime.home.generation(agent)]),
  );
  settings.turnLimit = 12;
  runtime.home.garden.initialize(now, settings);

  const market = saveAstralTopology(runtime, {
    action: "create-island",
    from: "garden",
    name: "潮汐市集",
    requestId: randomUUID(),
  }).placeId;
  savePublicBlueprint(runtime, {
    placeId: market,
    blueprint: loadAstralContent().blueprints.get("tide-market"),
    expectedRevision: 0,
    requestId: randomUUID(),
  });
  const post = saveAstralTopology(runtime, {
    action: "install-post",
    preview: false,
  }).placeId;
  const world = () => runtime.gaia.worldFor(a);
  const db = () => world().db;
  const street = () =>
    db().prepare("SELECT street FROM astral_town_expansion").get().street;
  function advance(at) {
    assert.ok(at >= now);
    now = at;
    for (let batch = 0; batch < 128; batch++) {
      runtime.syncGaia();
      if (world().clockState().logicalMs === at) return;
    }
    assert.fail("world clock did not settle");
  }
  function call(agent, tool, args, conversation) {
    const ctx = context(runtime, agent, conversation);
    ctx.turnId = randomUUID();
    return runtime.callTool(ctx, tool, args);
  }
  const observe = (agent, detail = "l0") =>
    call(agent, "gaia_observe", { detail });
  const act = (agent, args) =>
    call(agent, "gaia_act", { requestId: randomUUID(), ...args });
  const interact = (agent, target, operation, requestId = randomUUID()) =>
    act(agent, { action: "npc.interact", target, operation, requestId });
  async function move(agent, target) {
    const here = (await observe(agent)).my;
    const args = {
      action: "move",
      target,
      expectedVersion: here.avatarVersion,
      requestId: randomUUID(),
    };
    let result = await act(agent, args);
    while (result.status === "running") {
      const { due_ms } = db()
        .prepare(
          `SELECT j.due_ms FROM astral_avatar_journeys j
        JOIN avatars a ON a.entity_id=j.avatar WHERE a.agent_id=?`,
        )
        .get(agent);
      advance(due_ms);
      result = await act(agent, args);
    }
    assert.ok(
      ["succeeded", "completed"].includes(result.status),
      JSON.stringify({ target, result }),
    );
  }
  const gift = (agent, kind, args) =>
    withGardenSubject(runtime, agent, (ctx) => {
      ctx.turnId = randomUUID();
      return runtime.callTool(ctx, "garden_act", {
        requestId: randomUUID(),
        kind,
        args,
      });
    });
  const gifts = async (agent) =>
    (await call(agent, "garden_read", { view: "gifts" }, "@subject"))
      .personalGifts;
  const room = (agent) =>
    db().prepare("SELECT room_id FROM avatars WHERE agent_id=?").get(agent)
      .room_id;
  return {
    runtime,
    world,
    db,
    market,
    post,
    street,
    advance,
    call,
    observe,
    act,
    interact,
    move,
    gift,
    gifts,
    room,
    calls: () => inference,
  };
}

async function browserFor(t, runtime, executablePath) {
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime, token, allowLive: true });
  const url = `http://127.0.0.1:${await server.listen()}`;
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  await page.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  return { page, url, token };
}

async function unlockTasting(f, actors = [a, b]) {
  f.advance(8 * HOUR);
  for (const actor of actors) await f.move(actor, `${f.market}/pastry-shop`);
  for (const day of [0, 1]) {
    if (day) f.advance(DAY + 8 * HOUR);
    for (const actor of [a, b])
      assert.equal(
        (await f.interact(actor, "pastry-chef", "buy")).status,
        "succeeded",
      );
  }
}

test("Wave 5: resident actions settle four wishes once and move the real souvenir off the old shelf", async (t) => {
  const f = setup(t);
  const hasSnackWish = (wishes = []) =>
    wishes.some(({ text }) => text === snackWish);
  const market = () =>
    astralWorld(f.runtime).places.find(({ id }) => id === f.market);
  assert.equal(hasSnackWish((await f.observe(a)).seen.wishes), false);
  assert.equal(hasSnackWish(market().wishes), false);
  await unlockTasting(f, [a, b, observer]);
  const afterUnlock = await f.observe(a);
  const snack = afterUnlock.seen.wishes.find(({ text }) => text === snackWish);
  assert.equal(snack.target, f.market);
  assert.equal(snack.anchor, "pastry-shop");
  assert.deepEqual(
    market().wishes.find(({ text }) => text === snackWish),
    snack,
  );
  assert.ok(afterUnlock.actions.includes("pastry-chef/taste"));
  if (directory) {
    await mkdir(directory, { recursive: true });
    const { page, url } = await browserFor(
      t,
      f.runtime,
      findScreenshotBrowser(),
    );
    await page.goto(url + `/home-space/#place/${encodeURIComponent(f.market)}`);
    await page
      .locator("[data-astral-wishes]")
      .getByText(snackWish)
      .scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(directory, "01-place-wish.png") });
    t.after(() => page.close());
    f.shelfScreenshot = async (room) => {
      await page.goto(url + `/home-space/#place/${encodeURIComponent(room)}`);
      await page.getByRole("button", { name: "查看礼物" }).click();
      await page
        .locator(".gift-shelf")
        .getByText("季节点心盒", { exact: true })
        .waitFor();
      await page.screenshot({
        path: join(directory, "02-private-gift-shelf.png"),
      });
    };
  }

  const taste = (id, requestId) =>
    f.interact(id, "pastry-chef", "taste", requestId);
  const request = randomUUID();
  const eventCount = () =>
    f
      .db()
      .prepare(
        "SELECT count(*) AS n FROM events WHERE type='astral.snack-tasted'",
      )
      .get().n;
  const pages = () =>
    astralChronicle(f.db(), { limit: 50 }).filter(({ author }) => author);
  const items = async (id, kind) =>
    (await f.gifts(id)).items.filter(({ giftId }) => giftId === kind);
  f.db()
    .exec(`CREATE TRIGGER wave5_fail_wish BEFORE INSERT ON astral_town_chronicle
    WHEN new.milestone LIKE 'wish:%' BEGIN SELECT RAISE(ABORT,'fixture wish failure'); END`);
  await assert.rejects(taste(a, request), /fixture wish failure/);
  assert.equal(eventCount(), 0);
  assert.equal((await items(a, "seasonal-snack-box")).length, 0);
  assert.equal(
    f.db().prepare("SELECT count(*) AS n FROM astral_wish_completions").get().n,
    0,
  );
  f.db().exec("DROP TRIGGER wave5_fail_wish");
  const [first, second] = await Promise.all([
    taste(a, request),
    taste(b, randomUUID()),
  ]);
  assert.equal(first.status, "succeeded");
  assert.equal(second.status, "succeeded");
  assert.equal(pages().length, 1);
  assert.equal(pages()[0].author, a);
  assert.match(pages()[0].text, /点心师端出季节点心/);
  assert.ok(Array.from(pages()[0].text).length <= 40);
  const [box] = await items(a, "seasonal-snack-box");
  assert.equal(box.name, "季节点心盒");
  assert.equal((await items(b, box.giftId)).length, 0);
  assert.equal((await items(observer, box.giftId)).length, 0);
  assert.deepEqual(await taste(a, request), first);

  await f.move(a, "garden");
  await f.move(a, "hall");
  await f.move(a, f.room(a));
  await f.gift(a, "display_gift", { itemId: box.id, slot: 1 });
  assert.equal(f.runtime.home.rooms.display(a).giftShelf[0].name, box.name);
  await f.shelfScreenshot?.(f.room(a));
  await f.gift(a, "send_gift", {
    itemId: box.id,
    recipient: { kind: "agent", id: b },
  });
  assert.deepEqual(f.runtime.home.rooms.display(a).giftShelf, []);
  assert.equal((await items(b, box.giftId))[0].id, box.id);
  // Replaying the accepted action uses its original receipt even after the item moves.
  assert.deepEqual(await taste(a, request), first);
  f.runtime.gaia.close();
  f.advance(DAY + 10 * HOUR);
  assert.deepEqual(await taste(a, request), first);
  assert.equal(eventCount(), 2);
  assert.equal(pages().length, 1);
  assert.equal((await items(a, box.giftId)).length, 0);

  const story = (args) =>
    f.call(a, "story_circle", { requestId: randomUUID(), ...args }, "@subject");
  const title = "合成海岸故事";
  const { bookId } = await story({
    kind: "open",
    title,
    text: "一页合成故事正文。",
  });
  const ending = await story({
    kind: "ending",
    bookId,
    revision: 1,
    text: "钟声落下。",
  });
  await story({
    kind: "publish",
    bookId,
    revision: 1,
    endingId: ending.id,
    title,
    synopsis: "合成作品。",
  });
  f.advance(2 * DAY + 8 * HOUR);
  assert.ok(
    (await f.observe(b)).seen.wishes.some(({ target }) => target === f.post),
  );
  await f.move(a, `${f.post}/bottle-shore`);
  const send = (operation, fields) =>
    f.runtime.withContext(a, "@world", (ctx) => {
      ctx.worldTurn = {
        world: f.world(),
        presence: f.world().residentPresence(a),
      };
      return f.runtime.callTool(ctx, "gaia_act", {
        action: "astral.post",
        operation,
        ...fields,
      });
    });
  const dispatch = { bookId, requestId: randomUUID(), motif: "shore" };
  const { bottle } = await send("send", dispatch);
  assert.equal(bottle.status, "sailing");
  const [clip] = await items(a, "ocean-postcard-clip");
  assert.equal(clip.name, "远海明信片夹");
  const appearance = "夹着远岸寄来的海鸥邮戳，纸角微潮。";
  assert.equal(clip.description, appearance);
  f.advance(bottle.dueMs);
  const reply = await send("claim", {
    bottleId: bottle.id,
    requestId: randomUUID(),
  });
  assert.equal(reply.bottle.status, "claimed");
  await f.gift(a, "display_gift", {
    itemId: clip.id,
    slot: 2,
    description: "合成私人回信标记",
    publishNote: true,
  });
  const assertClip = (value) => {
    const shown = JSON.stringify(value);
    assert.ok(shown.includes(appearance));
    for (const secret of [
      bookId,
      bottle.id,
      title,
      "合成私人回信标记",
      "一页合成故事正文。",
      reply.bottle.note,
    ].filter(Boolean))
      assert.ok(!shown.includes(secret));
  };
  assertClip(await items(a, clip.giftId));
  assertClip(f.runtime.home.rooms.display(a).giftShelf);
  await f.gift(a, "send_gift", {
    itemId: clip.id,
    recipient: { kind: "agent", id: b },
  });
  assert.deepEqual(f.runtime.home.rooms.display(a).giftShelf, []);
  assertClip(await items(b, clip.giftId));
  assert.equal((await items(b, clip.giftId))[0].id, clip.id);
  await send("send", dispatch);
  assert.equal((await items(a, clip.giftId)).length, 0);
  assert.equal(pages().length, 2);

  f.advance(5 * DAY + 10 * HOUR);
  await f.move(a, `${f.street()}/handoff`);
  const { diy } = await f.observe(a, "l1");
  const wood = {
    action: "astral.diy",
    operation: "place",
    kind: "wood-sign",
    at: "path",
    expectedRevision: diy.blueprintRevision,
    requestId: randomUUID(),
  };
  assert.equal((await f.act(a, { ...wood, dryRun: true })).status, "preview");
  assert.equal(pages().length, 2);
  assert.equal((await f.act(a, wood)).status, "succeeded");
  assert.equal((await items(a, "traveler-pin"))[0].name, "旅人小徽章");
  await f.act(a, wood);
  assert.equal(pages().length, 3);

  f.advance(7 * DAY + 12 * HOUR + 60_000);
  await f.move(a, `${f.market}/shallow`);
  withImmediateTransaction(f.db(), () =>
    addGardenHarvest(f.db(), {
      cropId: "strawberry",
      plantedBy: a,
      quality: "normal",
      quantity: 2,
      harvestedAt: 0,
    }),
  );
  assert.equal((await f.interact(a, "tail-bird", "feed")).status, "succeeded");
  assert.equal((await items(a, "sea-blue-shell"))[0].name, "海蓝小贝壳");
  assert.equal(pages().length, 4);

  // Return to the snack slot two seasons later and verify that a second owner
  // with the same type cannot receive the first physical box.
  for (const at of [10, 20, 30, 40, 50, 56, 60]) f.advance(at * DAY + 8 * HOUR);
  await f.move(a, `${f.market}/pastry-shop`);
  assert.equal((await taste(a, randomUUID())).status, "succeeded");
  const [anotherBox] = await items(a, box.giftId);
  assert.notEqual(anotherBox.id, box.id);
  await f.gift(a, "display_gift", { itemId: anotherBox.id, slot: 1 });
  await assert.rejects(
    f.gift(a, "send_gift", {
      itemId: anotherBox.id,
      recipient: { kind: "agent", id: b },
    }),
    /GARDEN_RECIPIENT_UNAVAILABLE/,
  );
  assert.equal(f.runtime.home.rooms.display(a).giftShelf[0].name, box.name);
  assert.equal((await items(b, box.giftId))[0].id, box.id);
  assert.equal(f.calls(), 0);
});

test("Wave 5: a pre-feature save catches up across seasons without inventing attendance or photos", async (t) => {
  const f = setup(t);
  await unlockTasting(f);
  const start = 13 * DAY + 5 * HOUR;
  const beforeUpgrade = start - 5 * HOUR;
  f.advance(beforeUpgrade);
  f.world().sampleTime(start);
  const dir = temp(t);
  const original = join(dir, "pre-seasonal.sqlite");
  await backup(f.db(), original);
  const files = [join(dir, "continuous.sqlite"), join(dir, "offline.sqlite")];
  const legacy = new DatabaseSync(original);
  try {
    legacy.exec(
      "DROP TABLE astral_seasonal_start; DROP TABLE astral_wish_completions; DROP TABLE astral_gathering_photos;",
    );
    for (const file of files) await backup(legacy, file);
  } finally {
    legacy.close();
  }

  const samples = [
    start,
    start + 2 * DAY,
    start + 3 * DAY,
    start + 5 * DAY,
    ...[14, 28, 42, 56].flatMap((day) => [
      day * DAY + 17 * HOUR,
      day * DAY + 19 * HOUR,
      day * DAY + 22 * HOUR,
    ]),
  ].sort((left, right) => left - right);
  const projections = [];
  for (const [index, file] of files.entries()) {
    const open = () =>
      new WorldKernel(file, {
        clock: () => start,
        batchSize: index === 0 ? 64 : 3,
      });
    let world = open();
    const rows = [];
    try {
      let cursor = start;
      const drain = (at) => {
        for (let count = 0; count < 4000; count++)
          if (!world.advance(at).backlogged) return;
        assert.fail("the upgraded world did not drain its due events");
      };
      createCultivatedGardenService(world).syncClock(start, false, false);
      world.sampleTime(start);
      assert.equal(world.clockState().logicalMs, beforeUpgrade);
      assert.equal(
        world.db.prepare("SELECT at_ms FROM astral_seasonal_start").get().at_ms,
        start,
      );
      assert.deepEqual(astralWishes(world.db, start - 1), []);
      for (const at of samples) {
        if (index === 0) {
          while (cursor + HOUR < at) drain((cursor += HOUR));
        } else {
          world.sampleTime(at);
          world.close();
          world = open();
          createCultivatedGardenService(world).syncClock(start, false, false);
        }
        drain(at);
        cursor = at;
        const gathering = [f.market, f.post]
          .map((place) => astralGathering(world.db, place, at))
          .find(Boolean);
        if (gathering) {
          const expected = {
            潮汐夏萤火夜: [f.market, "shallow", "seed-keeper"],
            暖炉秋点心夜: [f.market, "pastry-shop", "pastry-chef"],
            星光冬灯塔夜: [f.post, "lighthouse", "post-keeper"],
            花信春茶会: [f.market, "tea-stall", "seed-keeper"],
          };
          const [place, anchor, cohost] = expected[gathering.label];
          assert.equal(gathering.anchor, anchor);
          const npcs = astralNpcViews(world.db, place);
          for (const host of ["tea-host", cohost]) {
            const npc = npcs.find(({ id }) => id === host);
            assert.deepEqual(
              [npc?.anchor, npc?.at, !npc?.journey],
              [anchor, gathering.at, true],
              `${gathering.label} at 19:00: ${host}`,
            );
          }
        }
        rows.push({ wishes: astralWishes(world.db, at), gathering });
        assert.equal(
          world.db
            .prepare("SELECT count(*) AS n FROM astral_gathering_photos")
            .get().n,
          0,
        );
        assert.equal(
          world.db
            .prepare("SELECT count(*) AS n FROM astral_wish_completions")
            .get().n,
          0,
        );
        assert.doesNotMatch(
          JSON.stringify(astralChronicle(world.db, { limit: 100 })),
          /合影|到场/,
        );
      }
    } finally {
      world.close();
    }
    projections.push(rows);
  }
  assert.deepEqual(projections[0], projections[1]);
  assert.deepEqual(
    projections[0].flatMap(({ gathering }) =>
      gathering ? [gathering.label] : [],
    ),
    ["潮汐夏萤火夜", "暖炉秋点心夜", "星光冬灯塔夜", "花信春茶会"],
  );
  assert.equal(projections[0][0].wishes[0].text, snackWish);
  assert.equal(f.calls(), 0);
});

test("Wave 5: real scene camera freezes one private group photo and the public study reads it only after release", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const f = setup(t);
  const { page, url, token } = await browserFor(t, f.runtime, executablePath);
  for (const day of [5, 10, 14]) f.advance(day * DAY + 19 * HOUR);
  const observation = await f.observe(a);
  assert.equal(observation.seen.gathering, undefined);
  const event = astralGathering(
    f.db(),
    f.market,
    f.world().clockState().logicalMs,
  );
  assert.equal(event.label, "潮汐夏萤火夜");
  for (const actor of [a, b])
    await f.move(actor, `${f.market}/${event.anchor}`);
  const scene = await f.observe(a);
  assert.equal(scene.seen.gathering.label, event.label);
  assert.ok(
    astralNpcViews(f.db(), f.market).some(
      ({ id, anchor, journey }) =>
        id === "tea-host" && anchor === event.anchor && !journey,
    ),
  );
  const call = (args, agent = a, conversation) =>
    f.call(agent, "room_scene_view", args, conversation);
  const publish = (photoId, agent = a) =>
    call({ publishPhotoId: photoId }, agent, "@subject");
  const captureRow = (id) =>
    f.db().prepare("SELECT * FROM astral_gathering_photos WHERE id=?").get(id);
  const photo = await call({ type: "current" });
  const [info, pixels] = photo.content;
  const parsed = JSON.parse(info.text);
  assert.equal(parsed.imageAvailable, true);
  assert.ok(parsed.photoId);
  assert.match(parsed.notice, /@subject 主人格会话/);
  assert.doesNotMatch(info.text, /"members"|"group"/);
  const row = captureRow(parsed.photoId);
  assert.deepEqual(
    JSON.parse(row.members).filter((name) => name.startsWith("resident:")),
    ["resident:" + a, "resident:" + b],
  );
  const png = Buffer.from(pixels.data, "base64");
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  const gazette = () => astralGazette(f.runtime, {});
  assert.deepEqual(gazette().photos, []);
  assert.throws(
    () => astralGazette(f.runtime, { photoId: parsed.photoId }),
    /HOME_SOURCE_DENIED/,
  );
  await assert.rejects(
    call({ publishPhotoId: parsed.photoId }),
    /HOME_WRITE_DENIED/,
  );
  const readExhibition = async (agent = b) => {
    const view = await f.call(agent, "gaia_observe", {
      detail: "l1",
      focus: "society",
    });
    assert.ok(view.society, JSON.stringify(Object.keys(view)));
    return view.society.exhibitions[0];
  };
  const draft = await f.act(a, {
    action: "exhibition.create",
    recipient: b,
    placeId: f.market,
    theme: "夏萤",
  });
  const submit = (action, prior, params) =>
    f.act(a, {
      action: "exhibition." + action,
      target: prior.target,
      expectedVersion: prior.version,
      ...params,
    });
  const source = { kind: "photo", id: parsed.photoId };
  assert.equal(
    (await submit("contribute", draft, { source })).status,
    "rejected",
  );
  await assert.rejects(publish(parsed.photoId, b), /HOME_SOURCE_DENIED/);
  const other = JSON.parse(
    (await call({ type: "current" }, b)).content[0].text,
  );
  assert.equal((await publish(parsed.photoId)).published, true);
  assert.equal((await publish(parsed.photoId)).published, true);
  const included = await submit("contribute", draft, { source });
  assert.equal(included.status, "succeeded");
  const [entry] = (await readExhibition(a)).entries;
  const arranged = await submit("arrange", included, {
    selection: [{ id: entry.id, required: true }],
  });
  const opened = await submit("open", arranged);
  assert.equal(opened.phase, "open");
  assert.deepEqual((await readExhibition()).entries[0].source, source);
  assert.doesNotMatch(
    JSON.stringify(await readExhibition()),
    /mediaId|media_id|generation|islandSource/,
  );
  assert.equal((await submit("close", opened)).phase, "ended");
  const result = gazette();
  assert.deepEqual(result.photos, [{ id: parsed.photoId, title: event.label }]);
  assert.equal(
    result.entries.filter(({ text }) => text.includes("岸边合影")).length,
    1,
  );
  assert.doesNotMatch(
    JSON.stringify(result),
    /mediaId|generation|members|islandSource|blueprint|agent-0|agent-1/,
  );
  assert.deepEqual(gazette(), result);

  // Recreate the first Draft's schema, then reopen it through normal world storage.
  const db = f.db();
  const historical = [captureRow(parsed.photoId), captureRow(other.photoId)];
  withImmediateTransaction(db, () =>
    db.exec(`
    ALTER TABLE astral_gathering_photos RENAME TO fixture_original;
    CREATE TABLE astral_gathering_photos(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, generation TEXT NOT NULL, media_id TEXT NOT NULL,
      place_id TEXT NOT NULL REFERENCES places, cycle INTEGER NOT NULL, at_ms INTEGER NOT NULL,
      members TEXT NOT NULL CHECK(json_valid(members)), published INTEGER NOT NULL DEFAULT 0,
      UNIQUE(owner,generation,media_id,cycle)
    );
    INSERT INTO astral_gathering_photos (rowid,id,owner,generation,media_id,place_id,cycle,at_ms,members,published)
      SELECT capture_seq,id,owner,generation,media_id,place_id,cycle,at_ms,members,published FROM fixture_original;
    DROP TABLE fixture_original;
  `),
  );
  f.runtime.gaia.close();
  f.advance(row.at_ms + 6000);
  assert.deepEqual(
    historical.map(({ id }) => captureRow(id)),
    historical,
  );

  const secondCapture = await call({ type: "current" });
  const second = JSON.parse(secondCapture.content[0].text);
  assert.deepEqual(Buffer.from(secondCapture.content[1].data, "base64"), png);
  assert.equal(second.mediaId, parsed.mediaId);
  assert.notEqual(second.photoId, parsed.photoId);
  const secondRow = captureRow(second.photoId);
  assert.equal(secondRow.at_ms, row.at_ms + 6000);
  assert.equal(secondRow.members, row.members);
  assert.equal(secondRow.published, 0);
  assert.deepEqual(
    astralGazette(f.runtime, { beforePhoto: secondRow.capture_seq }).photos,
    [],
  );
  assert.deepEqual(captureRow(parsed.photoId), historical[0]);
  assert.deepEqual(gazette().photos, result.photos);
  assert.equal((await publish(parsed.photoId)).published, true);
  assert.equal(
    gazette().entries.filter(({ text }) => text.includes("岸边合影")).length,
    1,
  );
  const today = await page.context().browser().newPage();
  await today.addInitScript(
    (value) => window.sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  const todayURL =
    url + "/home-space/#today/place/" + encodeURIComponent(f.market);
  await today.goto(todayURL);
  const record = today
    .locator("#today-changes details")
    .filter({ hasText: "岸边合影" });
  await record.locator("summary").click();
  await record.getByRole("button", { name: "查看当时的合影" }).click();
  await record.getByRole("img", { name: "当时的公开合影" }).waitFor();
  assert.equal(
    await today
      .locator("#today-changes details")
      .filter({ hasText: "夏萤 · 展览结束" })
      .count(),
    1,
  );
  const privateRoom = await call({ type: "room" }, b);
  assert.equal(JSON.parse(privateRoom.content[0].text).photoId, undefined);
  const publicImage = await fetch(
    url + `/api/home-astral-gazette?photoId=${parsed.photoId}`,
    { headers: { "x-admin-token": token } },
  );
  assert.equal(publicImage.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await publicImage.arrayBuffer()), png);
  const lost = await fetch(
    url + `/api/home-astral-gazette?photoId=${parsed.photoId}`,
  );
  assert.notEqual(lost.status, 200);

  await page.goto(url + "/home-space/#place/study");
  const open = page.getByRole("button", { name: "翻阅风物志" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "星屿风物志" });
  await dialog
    .getByRole("button", { name: "查看合影 · " + event.label })
    .click();
  const publicPhoto = dialog.getByRole("img", { name: event.label + "合影" });
  assert.ok(await publicPhoto.evaluate((image) => image.naturalWidth > 0));
  assert.equal(await dialog.locator("figure").count(), 1);
  if (directory) {
    await mkdir(directory, { recursive: true });
    await page.screenshot({ path: join(directory, "03-study-gazette.png") });
    await writeFile(join(directory, "04-gathering-room-scene-view.png"), png);
  }
  await page.reload();
  await open.click();
  await dialog
    .getByRole("button", { name: "查看合影 · " + event.label })
    .waitFor();
  assert.equal(await dialog.locator("figure").count(), 1);
  assert.equal(await dialog.getByText(/岸边合影/).count(), 1);
  assert.equal(
    astralWorld(f.runtime).places.find(({ id }) => id === f.market).gathering
      .label,
    event.label,
  );

  await publish(other.photoId, b);
  await dialog.getByRole("button", { name: "关闭" }).click();
  await open.click();
  const imageButton = dialog.getByRole("button", {
    name: "查看合影 · " + event.label,
  });
  await imageButton.nth(1).waitFor();
  const setPublishing = async (publishing) => {
    const next = structuredClone(f.runtime.config);
    next.agents.find(({ id }) => id === a).home.publishing = publishing;
    await f.runtime.changeConfig(next, f.runtime.configStore.revision);
  };
  const photoRequest = (id) => (requestUrl) =>
    requestUrl.pathname === "/api/home-astral-gazette" &&
    requestUrl.searchParams.get("photoId") === id;
  const listed = gazette().photos;
  const later = dialog
    .locator("figure")
    .nth(listed.findIndex(({ id }) => id === other.photoId));
  assert.deepEqual((await readExhibition()).entries[0].source, source);
  await setPublishing(false);
  assert.deepEqual((await readExhibition()).entries, []);
  await today.evaluate(() => window.dispatchEvent(new Event("offline")));
  await today.evaluate(() => window.dispatchEvent(new Event("online")));
  await record.locator("summary").waitFor();
  assert.equal(await record.locator("img").count(), 0);
  const timeline = await (
    await fetch(
      url + "/api/gaia/astral-today?place=" + encodeURIComponent(f.market),
      { headers: { "x-admin-token": token } },
    )
  ).json();
  assert.equal(JSON.stringify(timeline).includes(parsed.photoId), false);
  assert.ok(JSON.stringify(timeline).includes(other.photoId));
  await today.close();
  const denied = page.waitForResponse((response) =>
    photoRequest(parsed.photoId)(new URL(response.url())),
  );
  await dialog
    .locator("figure")
    .nth(listed.findIndex(({ id }) => id === parsed.photoId))
    .getByRole("button")
    .click();
  const deniedImage = await denied;
  assert.equal(deniedImage.status(), 403);
  assert.equal((await deniedImage.json()).error, "HOME_SOURCE_DENIED");
  await dialog.getByText("这张合影暂不可见").waitFor();
  await dialog.getByText(/岸边合影/).waitFor();

  await page.route(
    photoRequest(other.photoId),
    (route) =>
      route.fulfill({
        status: 403,
        json: { error: "CROSS_ORIGIN" },
      }),
    { times: 1 },
  );
  await later.getByRole("button").click();
  await dialog.getByText("暂时无法查看这张合影。").waitFor();
  assert.equal(await dialog.getByText("这张合影暂不可见").count(), 1);
  await later.getByRole("button").click();
  assert.ok(
    await later.getByRole("img").evaluate((image) => image.naturalWidth > 0),
  );
  if (directory)
    await page.screenshot({
      path: join(directory, "05-gazette-revoked-image.png"),
    });

  await dialog.getByRole("button", { name: "关闭" }).click();
  await open.click();
  await page.route(
    photoRequest(other.photoId),
    (route) =>
      route.continue({
        headers: {
          ...route.request().headers(),
          "x-admin-token": "fixture-expired",
        },
      }),
    { times: 1 },
  );
  const expired = page.waitForResponse((response) =>
    photoRequest(other.photoId)(new URL(response.url())),
  );
  await imageButton.click();
  assert.equal((await expired).status(), 401);
  await page.getByText("登录已失效或当前没有权限。", { exact: true }).waitFor();
  assert.equal(await dialog.count(), 0);

  await setPublishing(true);
  const protectedCtx = context(f.runtime, a, "@subject");
  protectedCtx.privateRead.add("operations:fixture");
  await assert.rejects(
    f.runtime.callTool(protectedCtx, "room_scene_view", {
      publishPhotoId: second.photoId,
    }),
    /HOME_SOURCE_DENIED/,
  );
  assert.equal(captureRow(second.photoId).published, 0);
  f.runtime.media.put(a, png, "image/png", { protectedOperations: true });
  assert.deepEqual(
    gazette().photos.map(({ id }) => id),
    [other.photoId],
  );
  assert.throws(
    () => astralGazette(f.runtime, { photoId: parsed.photoId }),
    /HOME_SOURCE_DENIED/,
  );

  // Publish tied captures using the existing image, then insert one newer record per stream mid-read.
  const addPhoto = async (at) => {
    const id = storeGatheringCapture(f.db(), {
      owner: b,
      generation: historical[1].generation,
      mediaId: other.mediaId,
      place: f.market,
      group: { at, cycle: event.cycle, members: JSON.parse(row.members) },
    });
    await publish(id, b);
    return id;
  };
  for (let i = 0; i < 18; i++) await addPhoto(row.at_ms);
  const originalPhotos = f
    .db()
    .prepare(
      `SELECT id FROM astral_gathering_photos
    WHERE published=1 AND owner=? ORDER BY at_ms DESC,capture_seq DESC`,
    )
    .all(b)
    .map(({ id }) => id);
  const originalEntries = astralChronicle(f.db(), { limit: 100 });
  const readList = async (click) => {
    const received = page.waitForResponse((response) => {
      const target = new URL(response.url());
      return (
        target.pathname === "/api/home-astral-gazette" &&
        !target.searchParams.has("photoId")
      );
    });
    await click();
    const response = await received;
    assert.equal(response.status(), 200);
    return {
      data: await response.json(),
      params: new URL(response.url()).searchParams,
    };
  };
  await page.reload();
  const { data: firstPage } = await readList(() => open.click());
  withImmediateTransaction(f.db(), () =>
    addPage(
      f.db(),
      row.at_ms,
      "fixture-gazette-new-page",
      null,
      "翻页间新镇志。",
    ),
  );
  const newEntry = astralChronicle(f.db(), { limit: 1 })[0];
  const newPhoto = await addPhoto(row.at_ms);
  const pages = [firstPage];
  const more = dialog.getByRole("button", { name: "继续翻阅" });
  for (let index = 0; index < 2; index++) {
    const cursor = pages.at(-1).next;
    const { data, params } = await readList(() => more.click());
    assert.deepEqual(
      Object.fromEntries(params),
      Object.fromEntries(new URLSearchParams(cursor)),
    );
    pages.push(data);
  }
  assert.equal(pages[1].next.beforeEntry, undefined);
  assert.equal(typeof pages[1].next.beforePhoto, "number");
  assert.deepEqual(pages[2].entries, []);
  assert.equal(pages[2].next, null);
  assert.deepEqual(
    pages.flatMap(({ photos }) => photos.map(({ id }) => id)),
    originalPhotos,
  );
  assert.deepEqual(
    pages.flatMap(({ entries }) => entries),
    originalEntries,
  );
  await dialog.getByRole("button", { name: "关闭" }).click();
  const { data: reopened } = await readList(() => open.click());
  assert.equal(reopened.photos[0].id, newPhoto);
  assert.deepEqual(reopened.entries[0], newEntry);

  // A chronicle-only continuation must never restart the exhausted photo list.
  const entriesOnly = await fetch(
    url + "/api/home-astral-gazette?beforeEntry=" + newEntry.seq,
    { headers: { "x-admin-token": token } },
  );
  assert.deepEqual((await entriesOnly.json()).photos, []);

  const restored = f.db();
  restored.prepare("UPDATE astral_gathering_photos SET published=0").run();
  const show = restored.prepare(
    "UPDATE astral_gathering_photos SET published=1 WHERE id=?",
  );
  show.run(other.photoId);
  const revoked = [];
  const losePhotoAccess = () => {
    const id = storeGatheringCapture(restored, {
      owner: a,
      generation: row.generation,
      mediaId: row.media_id,
      place: f.market,
      group: { at: row.at_ms + 1, cycle: event.cycle, members: [] },
    });
    show.run(id);
    revoked.push(id);
  };
  for (let i = 0; i < 9; i++) losePhotoAccess();
  const headers = { "x-admin-token": token };
  const gazetteURL = url + "/api/home-astral-gazette";
  const remaining = await (await fetch(gazetteURL, { headers })).json();
  assert.deepEqual(
    remaining.photos.map(({ id }) => id),
    [other.photoId],
  );
  assert.equal(remaining.next.beforePhoto, undefined);
  restored
    .prepare("UPDATE astral_gathering_photos SET published=0 WHERE id=?")
    .run(other.photoId);
  const hidden = await (await fetch(gazetteURL, { headers })).json();
  assert.deepEqual(hidden.photos, []);
  assert.deepEqual(hidden.next, remaining.next);
  assert.ok(hidden.next.beforeEntry);
  const older = await (
    await fetch(gazetteURL + "?" + new URLSearchParams(hidden.next), {
      headers,
    })
  ).json();
  assert.ok(older.entries.length);
  assert.deepEqual(older.photos, []);
  const oldImage = await fetch(gazetteURL + "?photoId=" + revoked[0], {
    headers,
  });
  assert.equal(oldImage.status, 403);
  show.run(other.photoId);
  for (let i = 0; i < 24; i++) losePhotoAccess();
  assert.deepEqual(
    await (await fetch(gazetteURL, { headers })).json(),
    remaining,
  );
  assert.equal(f.calls(), 0);
});
