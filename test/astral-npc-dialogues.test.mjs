import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createServer } from "../src/server.mjs";
import { encounter } from "../src/gaia/astral-encounters.mjs";
import { npcEvent, recordNpcMoment } from "../src/gaia/astral-npc-life.mjs";
import { loadAstralContent } from "../src/gaia/astral-content.mjs";
import {
  astralAdminAction,
  astralPlaceNpcMoments,
  astralNpcViews,
  settleAstralMeetings,
  astralPlaceNpcDialogues,
  runAstralNpcTurn,
} from "../src/gaia/astral-npcs.mjs";
import { saveAstralTopology } from "../src/gaia/astral-topology.mjs";
import { astralWorld, savePublicBlueprint } from "../src/gaia/astral-world.mjs";
import { defaultGardenSettings, HOUR } from "../src/home/garden-rules.mjs";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";
import { chromium } from "playwright-core";
import { config, context, fixture } from "./helpers.mjs";

function setupMarket(t, { sponsor = false } = {}) {
  const cfg = config(2);
  const [a, b] = cfg.agents.map(({ id }) => id);
  cfg.gaia.avatarRoles = [a, b];
  if (sponsor) cfg.gaia.npcModelRole = a;
  for (const agent of cfg.agents) {
    agent.home.enabled = true;
    agent.tools.push(...GAIA_TOOLS);
  }
  let at = 0;
  const { runtime } = fixture(t, { cfg, clock: () => new Date(at) });
  runtime.initializeRuntime();
  const settings = defaultGardenSettings();
  settings.weather.fallback = "sun";
  for (const [id, entry] of Object.entries(settings.weather.entries))
    entry.enabled = id === "sun";
  for (const entry of Object.values(settings.events.entries))
    entry.enabled = false;
  settings.roles = {
    [a]: runtime.home.generation(a),
    [b]: runtime.home.generation(b),
  };
  runtime.home.garden.initialize(runtime.now(), settings);
  const island = saveAstralTopology(runtime, {
    action: "create-island",
    name: "潮汐市集",
    from: "garden",
    requestId: randomUUID(),
  }).placeId;
  savePublicBlueprint(runtime, {
    placeId: island,
    blueprint: loadAstralContent().blueprints.get("tide-market"),
    expectedRevision: 0,
    requestId: randomUUID(),
  });
  const world = () => runtime.gaia.worldFor(a);
  const advance = (nextAt) => {
    at = nextAt;
    for (let i = 0; i < 32; i++) {
      runtime.syncGaia();
      if (world().clockState().logicalMs === at) return;
    }
    assert.fail("clock did not settle");
  };
  const call = (agent, tool, args) => {
    const ctx = context(runtime, agent);
    ctx.turnId = "npc-dialogue-" + randomUUID();
    return runtime.callTool(ctx, tool, args);
  };
  const move = (agent, target) =>
    call(agent, "gaia_act", {
      requestId: randomUUID(),
      action: "move",
      target,
      expectedVersion: world().observe(agent).avatar.version,
    });
  const talk = async (agent, target, text) => {
    const res = await call(agent, "gaia_act", {
      requestId: randomUUID(),
      action: "npc.interact",
      target,
      operation: "talk",
      text,
    });
    return res;
  };
  return { runtime, world, island, a, b, advance, move, talk, now: () => at };
}

test("real encounters recognize familiar animals across days and restarts without issuing model turns or wakes", async (t) => {
  const f = setupMarket(t, { sponsor: true });
  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(f.a));
  adapter.config = { type: "openai", model: "fixture-model" };
  adapter.request = t.mock.fn(async () =>
    assert.fail("unexpected NPC request"),
  );
  const wakes = t.mock.method(f.runtime.worldResidents, "wake");
  const cards = () =>
    astralWorld(f.runtime).places.find((p) => p.id === f.island).npcDialogues;
  const days = [];
  for (let day = 0; day < 6; day++) {
    f.advance((day * 24 + 20) * HOUR + 5_000);
    const world = f.world();
    const latest = cards().at(-1);
    const { lead, reply, spot } = latest.encounter;
    assert.equal(spot, "老榆树");
    assert.equal(lead.id, "pastry-chef");
    assert.equal(reply.id, "tail-bird");
    assert.doesNotMatch(reply.text, /[「」]/u);
    assert.equal(latest.atMs, (day * 24 + 20) * HOUR + 4_000);
    assert.equal(cards().filter((card) => card.seq === latest.seq).length, 1);
    assert.deepEqual(
      astralPlaceNpcDialogues(world.db, f.island).at(-1),
      latest,
    );
    assert.equal(
      world.db
        .prepare("SELECT count(*) n FROM astral_npc_memories WHERE event_seq=?")
        .get(latest.seq).n,
      2,
    );
    assert.equal(
      world.db
        .prepare(
          "SELECT interactions FROM astral_npc_kinship WHERE npc_id=? AND owner=?",
        )
        .get(lead.id, "npc:" + reply.id).interactions,
      day + 1,
    );
    days.push(latest);
    await runAstralNpcTurn(f.runtime, world);
    if (day === 1) {
      f.runtime.gaia.close();
      f.runtime.home.garden.syncClock(f.runtime.now(), false, false);
      f.advance(f.now());
      assert.deepEqual(cards().at(-1), latest);
    }
  }
  assert.match(days[0].encounter.reply.text, /打量/);
  assert.match(days[1].encounter.reply.text, /熟面孔/);
  assert.equal(days[5].encounter.reply.gesture, "hop");
  assert.notEqual(days[5].encounter.lead.text, days[1].encounter.lead.text);
  const { db } = f.world();
  const history = astralPlaceNpcMoments(db, f.island, { limit: 40 });
  assert.deepEqual(
    history.find((row) => row.seq === days[0].seq),
    days[0],
  );
  assert.equal(adapter.request.mock.callCount(), 0);
  assert.equal(wakes.mock.callCount(), 0);
  for (const table of [
    "astral_npc_turns",
    "astral_npc_sessions",
    "astral_npc_model_budget",
  ]) {
    assert.equal(db.prepare("SELECT count(*) n FROM " + table).get().n, 0);
  }
  const projection = astralNpcViews(
    db,
    f.island,
    f.world().observe(f.a).avatar.id,
  );
  assert.ok(!JSON.stringify(projection).includes(days[5].encounter.lead.text));
  assert.deepEqual(projection.find(({ id }) => id === "pastry-chef").pulse, {
    seq: days[5].seq,
    text: "刚遇见一位街坊。",
  });
  assert.equal(days[5].reply, undefined);
});

test("a crowd gets one short scene, with real pair memories, duplicate protection and a quiet return", (t) => {
  const f = setupMarket(t);
  f.advance(9 * HOUR);
  const { db } = f.world();
  const group = ["tea-host", "pastry-chef", "seed-keeper"];
  const at = f.now();
  const show = () =>
    astralPlaceNpcMoments(db, f.island).filter((row) => row.encounter);
  const count = () =>
    db
      .prepare(
        "SELECT count(*) n FROM events WHERE type='astral.npc-met' AND at_ms>=?",
      )
      .get(at).n;
  // Place all three at the same anchor, as the last step of a scheduled walk.
  function arrive(now, ids) {
    for (const id of ids) {
      db.prepare(
        "UPDATE astral_npcs SET place_id=?,anchor='tea-stall',activity='resting',journey=NULL,footing=NULL WHERE id=?",
      ).run(f.island, id);
      const seq = npcEvent(db, now, "astral.npc-arrived", f.island, {
        npc: id,
      });
      recordNpcMoment(db, {
        id,
        at: now,
        seq,
        anchor: "tea-stall",
        phrase: "到达茶摊。",
        arrival: true,
      });
    }
    settleAstralMeetings({ db, now }, String(now));
  }
  arrive(at, group);
  assert.equal(count(), 3);
  const cards = show();
  assert.equal(cards.length, 1);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM astral_npc_memories m JOIN events e ON e.seq=m.event_seq WHERE e.type='astral.npc-met' AND e.at_ms=?",
      )
      .get(at).n,
    6,
  );
  settleAstralMeetings({ db, now: at }, String(at));
  assert.equal(count(), 3);
  arrive(at + 4_000, ["tea-host"]);
  assert.equal(count(), 5);
  assert.deepEqual(show(), cards);
  arrive(at + HOUR, ["tea-host"]);
  assert.equal(count(), 7);
  const next = show();
  assert.equal(next.length, 2);
  assert.equal(next[1].encounter.lead.id, "tea-host");
  assert.equal(next[0].seq, cards[0].seq);
  assert.notEqual(next[0].seq, next[1].seq);
});

test("encounter beats reflect personality, real weather and species without echoing persona text", () => {
  const guest = {
    id: "guest",
    kind: "human",
    label: "客人",
    traits: ["quiet", "kind"],
    persona: "测试用的非公开设定",
  };
  const host = {
    ...guest,
    id: "host",
    label: "店主",
    traits: ["warm", "curious"],
  };
  const scene = {
    spot: "茶檐",
    anchor: "tea-stall",
    fog: false,
    handoff: false,
  };
  const first = encounter(guest, host, 1, scene);
  assert.equal(first.lead.id, host.id);
  assert.match(first.lead.text, /头一回/);
  assert.doesNotMatch(first.reply.text, /[「」]/u);
  assert.notEqual(first.lead.text, encounter(guest, host, 2, scene).lead.text);
  const old = encounter(guest, host, 7, scene);
  assert.match(old.lead.text, /老位置/);
  assert.doesNotMatch(JSON.stringify(old), /非公开设定|traits|persona|雨|雾/u);
  assert.match(
    encounter(guest, host, 7, { ...scene, rain: true }).lead.text,
    /雨/,
  );
  assert.match(
    encounter(guest, host, 2, { ...scene, fog: true }).lead.text,
    /雾/,
  );
  assert.match(
    encounter(guest, host, 2, { ...scene, handoff: true }).lead.text,
    /交班/,
  );
  const animal = { ...guest, kind: "animal", sprite: "warm-cat" };
  for (const sprite of ["warm-cat", "tail-bird", "tide-crab", "shell-gull"]) {
    const pair = encounter(
      animal,
      { ...animal, id: "other", sprite },
      7,
      scene,
    );
    assert.doesNotMatch(pair.lead.text + pair.reply.text, /[「」]/u);
    assert.match(pair.reply.gesture, /^(hop|lean)$/);
    assert.deepEqual(
      pair,
      encounter(animal, { ...animal, id: "other", sprite }, 7, scene),
    );
  }
});

test("astralWorld projects public resident NPC dialogues, encounters, and excludes admin transient talks", async (t) => {
  const f = setupMarket(t, { sponsor: true });
  f.advance(9 * HOUR);

  const adapter = f.runtime.backendConnections.adapter(f.runtime.agent(f.a));
  adapter.config = { type: "openai", model: "fixture-model" };
  adapter.request = async () => ({
    choices: [
      {
        message: {
          content: JSON.stringify({
            type: "say",
            text: "铺里刚到一包新绣球种子。",
          }),
        },
      },
    ],
  });

  assert.equal((await f.move(f.a, f.island)).status, "succeeded");
  assert.equal(
    (await f.move(f.a, "tide-market/seed-shop")).status,
    "succeeded",
  );
  const spoken = await f.talk(f.a, "seed-keeper", "今天有绣球种子吗？");
  assert.equal(spoken.status, "succeeded", JSON.stringify(spoken));
  await runAstralNpcTurn(f.runtime, f.world());

  // Admin transient talk must NOT be projected in npcDialogues.
  const adminRes = await astralAdminAction(f.runtime, {
    placeId: f.island,
    command: {
      action: "npc.interact",
      target: "seed-keeper",
      operation: "talk",
      text: "管理员私下打个招呼",
      requestId: randomUUID(),
    },
  });
  assert.equal(adminRes.status, "succeeded", JSON.stringify(adminRes));

  // Insert a synthetic NPC moment to verify encounter projection.
  const db = f.world().db;
  const seq = Number(
    db
      .prepare(
        "INSERT INTO events(at_ms,type,place_id,payload) VALUES(?,'astral.npc-met',?,?)",
      )
      .run(
        f.now(),
        f.island,
        JSON.stringify({ meeting: "fixture-meet-1", anchor: "tea-stall" }),
      ).lastInsertRowid,
  );
  db.prepare(
    "INSERT INTO astral_npc_moments(event_seq,npc_id,anchor,journal,bubble,arrival) VALUES(?,'tea-host','tea-stall','茶檐下碰见了掌柜。','刚沏了新茶，进来避避风。',0)",
  ).run(seq);

  const projection = astralWorld(f.runtime);
  const market = projection.places.find(({ id }) => id === f.island);
  assert.ok(Array.isArray(market.npcDialogues));
  // General world projection must stay free of private resident-to-NPC turns.
  assert.equal(
    market.npcDialogues.some((entry) => entry.kind === "npc-talk"),
    false,
  );
  assert.doesNotMatch(
    JSON.stringify(projection),
    /铺里刚到一包新绣球种子|今天有绣球种子吗|管理员私下打个招呼/,
  );
  const momentEntry = market.npcDialogues.find(
    (entry) => entry.kind === "npc-moment",
  );
  assert.ok(momentEntry);
  assert.equal(momentEntry.npcId, "tea-host");
  assert.equal(momentEntry.reply, "刚沏了新茶，进来避避风。");

  // Authenticated admin endpoint returns resident <-> NPC exchanges and moments.
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime: f.runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  assert.equal(
    (
      await fetch(
        base +
          "/api/gaia/astral-npc-dialogues?placeId=" +
          encodeURIComponent(f.island),
      )
    ).status,
    401,
  );
  const authed = await fetch(
    base +
      "/api/gaia/astral-npc-dialogues?placeId=" +
      encodeURIComponent(f.island),
    { headers: { "x-admin-token": token } },
  );
  assert.equal(authed.status, 200);
  const body = await authed.json();
  const talkEntry = body.dialogues.find((entry) => entry.kind === "npc-talk");
  assert.ok(talkEntry);
  assert.equal(talkEntry.npcId, "seed-keeper");
  assert.equal(talkEntry.speakerAgentId, f.a);
  assert.equal(talkEntry.ask, "今天有绣球种子吗？");
  assert.equal(talkEntry.reply, "铺里刚到一包新绣球种子。");
  assert.equal(
    body.dialogues.some((entry) =>
      (entry.ask || "").includes("管理员私下打个招呼"),
    ),
    false,
  );
  assert.ok(body.dialogues.some((entry) => entry.kind === "npc-moment"));

  // Returns empty cleanly when passed a database without NPC tables.
  assert.deepEqual(
    astralPlaceNpcDialogues(
      {
        prepare: () => ({ get: () => undefined }),
      },
      f.island,
    ),
    [],
  );
});

test("Chromium shows two ordered reactions on mobile and keeps old encounters in the feed only", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const f = setupMarket(t);
  f.advance(20 * HOUR + 5_000);
  const { lead, reply, spot } = astralPlaceNpcMoments(
    f.world().db,
    f.island,
  ).at(-1).encounter;
  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime: f.runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((key) => {
    sessionStorage.setItem("qq-unified-token", key);
    // Observe the actual order without racing either short-lived bubble on CI.
    const seen = new WeakSet();
    globalThis.reactions = [];
    new globalThis.MutationObserver(() => {
      for (const node of globalThis.document.querySelectorAll(
        ".astral-pixel-bubbles span[data-gesture]",
      )) {
        if (seen.has(node)) continue;
        seen.add(node);
        const box = node.getBoundingClientRect();
        globalThis.reactions.push({
          line: node.textContent,
          gesture: node.dataset.gesture,
          fits:
            box.left >= 0 &&
            box.right <= globalThis.innerWidth &&
            box.width > 80,
        });
      }
    }).observe(globalThis.document, { childList: true, subtree: true });
  }, token);
  await page.goto(base + "/home-space/#place/" + encodeURIComponent(f.island));
  const feed = page.locator(".astral-live-feed");
  const history = feed.getByRole("button", { name: "偶遇见闻" });
  await history.click();
  const card = feed.locator(".astral-encounter-card").first();
  assert.ok((await card.innerText()).includes(spot));
  assert.match(await card.innerText(), /第 1 日 20:00/);
  assert.deepEqual(
    await card.locator(".astral-encounter-line").allTextContents(),
    [lead, reply].map(({ label, text }) => label + text),
  );
  await page.waitForFunction(() => globalThis.reactions.length >= 2);
  assert.deepEqual(
    await page.evaluate(() => globalThis.reactions),
    [lead, reply].map(({ label, text, gesture }) => ({
      line: label + text,
      gesture,
      fits: true,
    })),
  );
  f.advance(f.now() + 20_000);
  await page.reload();
  await history.click();
  await card.getByText(reply.text, { exact: false }).waitFor();
  assert.deepEqual(await page.evaluate(() => globalThis.reactions), []);
  assert.deepEqual(errors, []);
});

test("Chromium shows atmosphere HUD, island whispers, live feed, hover-pinnable bubbles, and aligned toolbar", async (t) => {
  let executablePath;
  try {
    executablePath = findScreenshotBrowser();
  } catch {
    t.skip("local Chromium unavailable");
    return;
  }
  const f = setupMarket(t);
  f.advance(9 * HOUR);

  assert.equal((await f.move(f.a, f.island)).status, "succeeded");
  assert.equal(
    (await f.move(f.a, "tide-market/seed-shop")).status,
    "succeeded",
  );
  assert.equal(
    (await f.talk(f.a, "seed-keeper", "早上好掌柜！")).status,
    "succeeded",
  );
  const pubWorld = f.runtime.gaia.publicWorld();
  pubWorld.publishResidentSpeech(pubWorld.residentPresence(f.a), {
    text: "市集真热闹呀",
    requestId: randomUUID(),
  });

  const token = "test-admin-token-placeholder";
  const server = createServer({ runtime: f.runtime, token });
  const base = "http://127.0.0.1:" + (await server.listen());
  t.after(() => server.close());

  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 860 },
  });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(
    (key) => sessionStorage.setItem("qq-unified-token", key),
    token,
  );

  // Check world map whisper without breaking aria-label contract.
  await page.goto(base + "/home-space/");
  await page.locator("#astral-world").waitFor();
  const marketIsland = page.locator(
    `.astral-island[data-place-id="${f.island}"]`,
  );
  await marketIsland.waitFor();
  assert.match(await marketIsland.getAttribute("aria-label"), /，\d+ 位居民$/);
  const whisper = marketIsland.locator(".astral-island-whisper");
  await whisper.waitFor();
  assert.match(await whisper.textContent(), /市集真热闹呀/);

  // Enter the market place stage.
  await page.goto(base + "/home-space/#place/" + encodeURIComponent(f.island));
  await page.locator("#astral-place .astral-pixel-scene canvas").waitFor();

  // Atmosphere HUD synced on shell and pill.
  assert.ok(
    await page
      .locator("#astral-home")
      .evaluate((node) => Boolean(node.dataset.phase)),
  );
  await page.locator("#astral-world-atmosphere").waitFor({ state: "visible" });

  // Place toolbar alignment: every button and link shares the same vertical center within 2px.
  const toolbarCenters = await page
    .locator(".astral-place-tools > a, .astral-place-tools > button")
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const rect = node.getBoundingClientRect();
        return rect.top + rect.height / 2;
      }),
    );
  assert.ok(toolbarCenters.length >= 3);
  const minCenter = Math.min(...toolbarCenters);
  const maxCenter = Math.max(...toolbarCenters);
  assert.ok(
    maxCenter - minCenter <= 2,
    `toolbar buttons misaligned: ${toolbarCenters.join(", ")}`,
  );

  // Stage bubble appears for NPC talk and exposes npc kind styling (check before 7.5s TTL expires on slow CI runners).
  const npcBubble = page.locator(
    '.astral-pixel-bubbles span[data-bubble-kind="npc"]',
  );
  await npcBubble.waitFor();
  await npcBubble.hover();
  assert.ok(await npcBubble.isVisible());

  // Live dialogue feed shows resident <-> NPC talk and filters properly.
  const feed = page.locator(".astral-live-feed");
  await feed.waitFor();
  await feed.getByText("早上好掌柜！").waitFor();
  await feed.getByText("市集真热闹呀").waitFor();
  await feed.getByRole("button", { name: "NPC 对话" }).click();
  assert.equal(await feed.locator(".astral-chat-preview-card").count(), 0);
  await feed.getByText("早上好掌柜！").waitFor();
  await feed.getByRole("button", { name: "全部" }).click();

  // Same-seq model reply update arrives via the independent dialogue poll and updates the stage bubble.
  f.world()
    .db.prepare(
      "UPDATE astral_npc_turns SET reply=? WHERE npc_id='seed-keeper' AND owner<>'administrator'",
    )
    .run(JSON.stringify({ text: "刚换上了新的绣球种子！" }));
  await page
    .locator('.astral-pixel-bubbles span[data-bubble-kind="npc"]')
    .getByText("刚换上了新的绣球种子！")
    .waitFor();
  await feed.getByText("刚换上了新的绣球种子！").waitFor();

  assert.deepEqual(errors, []);
});
