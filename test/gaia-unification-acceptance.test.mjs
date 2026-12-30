import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { GAIA_TOOLS } from "../src/tools/names.mjs";
import { desktopToken } from "../src/home/desktop-auth.mjs";
import { temp } from "./helpers.mjs";

const cli = fileURLToPath(
  new URL("../scripts/gaia-unification.mjs", import.meta.url),
);
const entry = fileURLToPath(new URL("../src/main.mjs", import.meta.url));
const baseline = process.env.GAIA_UNIFICATION_TEST_BASELINE;

const argsFor = (command, inputs) => [
  cli,
  command,
  ...Object.entries(inputs).flatMap(([name, value]) => ["--" + name, value]),
];
function run(command, inputs) {
  return JSON.parse(
    execFileSync(process.execPath, argsFor(command, inputs), {
      encoding: "utf8",
      timeout: 20000,
    }),
  );
}

function refused(command, inputs) {
  const result = spawnSync(process.execPath, argsFor(command, inputs), {
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.status, 1, result.error?.message);
  assert.match(result.stderr, /GAIA_HABITAT_MIGRATION_CONFLICT/);
}

function startupRefuses(data) {
  const result = spawnSync(
    process.execPath,
    [entry, "--data", data, "--port", "0", "--live"],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.equal(result.status, 1, result.error?.message);
  assert.match(result.stderr, /GAIA_HABITAT_MIGRATION_CONFLICT/);
}

function readSqlite(file, query, ...args) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(query).all(...args);
  } finally {
    db.close();
  }
}

const trace = fileURLToPath(
  new URL("./fixtures/gaia-u7-retired-access.mjs", import.meta.url),
);
const roleFlow = fileURLToPath(
  new URL("./fixtures/gaia-u7-traced-role-flow.mjs", import.meta.url),
);

function traceEnv(data, archived, report) {
  return {
    ...process.env,
    GAIA_U7_TRACE_ROOT: data,
    GAIA_U7_TRACE_ARCHIVE: archived,
    GAIA_U7_TRACE_REPORT: report,
  };
}

function verifyRetiredTrace(report) {
  const journal = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.ok(journal.sql > 0 && journal.filesystem > 0);
  assert.equal(journal.oldTables, 0, JSON.stringify(journal));
  assert.equal(journal.oldPaths, 0, JSON.stringify(journal));
}

function runResidentFlow(data, archived, report, root, old, worldId) {
  const output = execFileSync(process.execPath, ["--import", trace, roleFlow], {
    input: JSON.stringify({ root, old, worldId }),
    encoding: "utf8",
    env: traceEnv(data, archived, report),
    timeout: 30000,
  });
  verifyRetiredTrace(report);
  return JSON.parse(output);
}

async function startBridge(t, data, archived, report) {
  const child = spawn(
    process.execPath,
    ["--import", trace, entry, "--data", data, "--port", "0", "--live"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: traceEnv(data, archived, report),
    },
  );
  let failure = "";
  child.stderr.setEncoding("utf8").on("data", (line) => {
    failure += line;
  });
  const closed = once(child, "close");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    const [code] = await closed;
    return code;
  };
  t.after(stop);
  const origin = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error("BRIDGE_START_TIMEOUT")),
      10000,
    );
    const stdout = createInterface({ input: child.stdout });
    stdout.on("line", (line) => {
      const match = /^QQ Agents: (http:\/\/127\.0\.0\.1:\d+) \| live \|/.exec(
        line,
      );
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    void closed.then(() => {
      clearTimeout(timer);
      reject(Error("BRIDGE_START_FAILED " + failure));
    }, reject);
  });
  const token = fs.readFileSync(path.join(data, "admin-token"), "utf8").trim();
  function call(
    route,
    {
      body,
      desktop = false,
      worldDoorProtocol,
      method,
      authorized = true,
    } = {},
  ) {
    const headers = {
      ...(authorized &&
        (desktop
          ? { "x-desktop-home-token": desktopToken(token) }
          : { "x-admin-token": token })),
      ...(body !== undefined && { "content-type": "application/json" }),
      ...(worldDoorProtocol && {
        "x-desktop-world-door": String(worldDoorProtocol),
      }),
    };
    return fetch(origin + route, {
      headers,
      method: method ?? (body !== undefined ? "POST" : "GET"),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    }).then(async (response) => {
      const value = await response.json();
      if (authorized) assert.equal(response.status, 200, JSON.stringify(value));
      return { status: response.status, value };
    });
  }
  const stopAndVerifyTrace = async () => {
    assert.equal(await stop(), 0);
    verifyRetiredTrace(report);
  };
  return { call, stopAndVerifyTrace, origin, token };
}

for (const paired of [false, true]) {
  test(
    `actual legacy ${paired ? "paired" : "home-only"} bridge cuts over and restarts with its retired sources sealed`,
    {
      skip:
        !baseline &&
        "GAIA_UNIFICATION_TEST_BASELINE must identify a clean baseline checkout",
    },
    async (t) => {
      const base = temp(t);
      const data = path.join(base, "legacy");
      const snapshot = path.join(base, "snapshot");
      const destination = path.join(base, "candidate");
      const archived = path.join(base, "archived-legacy");
      const { createLegacyHomeFixture } =
        await import("./fixtures/gaia-legacy-home.mjs");

      const old = await createLegacyHomeFixture({
        baseline,
        destination: data,
        paired,
        wallMs: Date.now(),
        agentCount: paired ? 3 : 2,
      });
      const policy = path.join(data, "config.json");
      const config = JSON.parse(fs.readFileSync(policy));
      config.mode = "live";
      for (const connection of config.connections) connection.enabled = false;
      for (const agent of config.agents) {
        agent.paused = true;
        if (paired)
          agent.tools.push(...GAIA_TOOLS, "garden_read", "garden_act");
      }
      config.globalPaused = true;
      config.desktopHome.enabled = true;
      fs.writeFileSync(policy, JSON.stringify(config));
      if (old.inFlight) {
        const media = path.join(data, "media");
        const held = path.join(base, "held-media");
        fs.renameSync(media, held);
        try {
          refused("snapshot", {
            data,
            destination: path.join(base, "damaged-cut"),
          });
        } finally {
          fs.renameSync(held, media);
        }
      }
      const cut = run("snapshot", { data, destination: snapshot });
      assert.equal(cut.source, paired ? "paired" : "legacy");
      assert.deepEqual(run("verify", { snapshot }), cut);
      const candidate = { snapshot, destination };
      run("stage", candidate);
      run("migrate", candidate);
      run("reconcile", candidate);
      const retired = run("retire", candidate);
      for (const name of [
        "home_identities",
        "home_rooms",
        "home_social_visits",
        "board_entries",
        "story_books",
      ])
        assert.ok(retired.retired.personal.includes(name), name);
      if (paired) {
        const original = fs.readFileSync(policy);
        fs.appendFileSync(policy, "\n");
        refused("publish", { data, ...candidate });
        fs.writeFileSync(policy, original);
      }
      assert.equal(run("publish", { data, ...candidate }).phase, "published");

      startupRefuses(data);
      assert.equal(run("probe", { data }).phase, "published");
      const worldRoot = path.join(data, "world-generations", cut.cutId);
      if (paired) {
        const selectedPolicy = path.join(worldRoot, "config.json");
        const original = fs.readFileSync(selectedPolicy);
        fs.appendFileSync(selectedPolicy, "\n");
        refused("open", { data, snapshot });
        assert.equal(run("probe", { data }).phase, "published");
        fs.writeFileSync(selectedPolicy, original);
      }
      assert.equal(run("open", { data, snapshot }).phase, "open");
      fs.mkdirSync(archived);
      for (const name of [
        "config.json",
        "memory.sqlite",
        "memory.sqlite-wal",
        "memory.sqlite-shm",
        "gaia",
        "media",
        "world-media",
      ]) {
        const oldPath = path.join(data, name);
        if (fs.existsSync(oldPath))
          fs.renameSync(oldPath, path.join(archived, name));
      }
      assert.equal(fs.existsSync(path.join(data, "memory.sqlite")), false);
      assert.equal(fs.existsSync(path.join(data, "gaia")), false);
      const table = (query, ...args) =>
        readSqlite(path.join(worldRoot, "gaia", "gaia.sqlite"), query, ...args);
      const image = path.join(worldRoot, "world-media", "agent-0");
      assert.ok(
        fs.readdirSync(image).some((name) => name.startsWith(old.mediaId)),
      );
      const verifySourcesRetired = () => {
        assert.deepEqual(
          readSqlite(
            path.join(worldRoot, "memory.sqlite"),
            "SELECT name FROM sqlite_schema WHERE type='table' AND (name GLOB 'garden_*' OR name GLOB 'home_*' OR name GLOB 'board_*' OR name GLOB 'story_*')",
          ),
          [],
        );
        assert.equal(fs.existsSync(path.join(data, "memory.sqlite")), false);
        assert.equal(fs.existsSync(path.join(data, "gaia")), false);
      };
      const checkClients = async ({ call }, afterGift = false) => {
        const { value: settings } = await call("/api/config");
        assert.equal(settings.config.workspaceCreation, null);
        for (const agent of settings.config.agents)
          assert.equal(agent.apps.bilibiliReader, "opencli");
        await call("/api/pause", { body: { paused: false } });
        const client = randomUUID();
        const { value } = await call("/api/desktop-home/client", {
          desktop: true,
          worldDoorProtocol: 1,
          body: {
            client,
            action: "sync",
            data: { visible: false, dragged: [], bodyProtocol: 2 },
          },
        });
        assert.equal(value.desktopPush, true);
        assert.notEqual(value.desktopUpgradeRequired, true);
        const roomEpoch = value.room.roomEpoch;
        assert.ok(roomEpoch);
        if (paired) {
          const { connectionId, online, version } = value.room.worldDoor;
          assert.equal(connectionId, roomEpoch);
          assert.equal(online, true);
          const { value: answer } = await call("/api/desktop-home/client", {
            desktop: true,
            body: {
              client,
              action: "door-mode",
              data: { connectionId, version, mode: "welcome" },
            },
          });
          assert.equal(answer.room.worldDoor.mode, "welcome");
        }
        const web = await call("/api/home/habitat?agentId=agent-0");
        const desk = await call("/api/desktop-home/habitat", {
          desktop: true,
          body: { client, roomEpoch, agentId: "agent-0" },
        });
        assert.equal(web.value.available, paired);
        assert.deepEqual(web.value, desk.value);
        const { value: room } = await call("/api/home/content?agentId=agent-0");
        assert.equal(room.layoutRevision, old.layout.revision);
        const intro = room.items.find(({ slot }) => slot === "intro");
        assert.equal(intro.body, "旧装验收的原创介绍。");
        assert.equal(intro.itemRevision, old.intro.itemRevision);
        assert.equal(
          (
            await call("/api/home/content?agentId=agent-0", {
              authorized: false,
            })
          ).status,
          401,
        );
        if (afterGift) {
          const receiver = (await call("/api/home/content?agentId=agent-1"))
            .value;
          assert.equal(receiver.giftShelf[0].giftId, "craft-pressed-flower");
          assert.equal(
            receiver.giftShelf[0].craftMeta.ingredients[0].plantId,
            old.flower.plantId,
          );
        }
        await call("/api/desktop-home/client", {
          desktop: true,
          body: { client, action: "disconnect" },
        });
      };

      if (paired) {
        const marker = path.join(data, "unification-current.json");
        const hiddenMarker = path.join(archived, "unification-current.json");
        fs.renameSync(marker, hiddenMarker);
        try {
          startupRefuses(data);
          verifySourcesRetired();
        } finally {
          fs.renameSync(hiddenMarker, marker);
        }
      }
      verifySourcesRetired();
      const first = await startBridge(
        t,
        data,
        archived,
        path.join(base, "first-trace.json"),
      );
      await checkClients(first);
      await first.stopAndVerifyTrace();
      const continuity =
        paired &&
        runResidentFlow(
          data,
          archived,
          path.join(base, "resident-trace.json"),
          worldRoot,
          old,
          cut.worldId,
        );
      const priorSequence = table("SELECT max(seq) AS seq FROM events")[0].seq;
      const second = await startBridge(
        t,
        data,
        archived,
        path.join(base, "second-trace.json"),
      );
      await checkClients(second, Boolean(continuity));
      if (paired && process.env.GAIA_UNIFICATION_TEST_BROWSER === "1") {
        const { checkMigratedBrowser } =
          await import("./fixtures/gaia-u7-browser.mjs");
        await checkMigratedBrowser(second.origin, second.token);
      }
      await second.stopAndVerifyTrace();
      verifySourcesRetired();
      assert.equal(table("SELECT id FROM world")[0].id, cut.worldId);
      assert.ok(
        table("SELECT max(seq) AS seq FROM events")[0].seq >= priorSequence,
      );
      assert.equal(
        table(
          "SELECT id FROM habitat_board_entries WHERE id=?",
          old.boardPostId,
        )[0].id,
        old.boardPostId,
      );
      assert.equal(
        table(
          "SELECT id FROM habitat_social_messages WHERE id=?",
          old.social.messageId,
        )[0].id,
        old.social.messageId,
      );
      if (continuity) {
        const personal = path.join(worldRoot, "memory.sqlite");
        const receipt = readSqlite(
          personal,
          "SELECT status,message_id FROM deliveries WHERE request_id=?",
          old.inFlight.requestId,
        );
        assert.equal(receipt.length, 1);
        assert.equal(receipt[0].status, "unknown");
        assert.equal(receipt[0].message_id, null);
        const intention = readSqlite(
          personal,
          "SELECT value FROM world_intentions WHERE id=?",
          old.flower.intentionId,
        );
        assert.equal(JSON.parse(intention[0].value).worldId, cut.worldId);
        assert.equal(JSON.parse(intention[0].value).status, "active");
        for (const [id, source] of [
          [continuity.giftId, "gaia"],
          [continuity.legacyGift, "garden"],
        ]) {
          const gifts = table(
            "SELECT source,delivery_live FROM property_transfers WHERE id=?",
            id,
          );
          assert.equal(gifts.length, 1);
          assert.equal(gifts[0].source, source);
          assert.equal(gifts[0].delivery_live, 1);
        }
        const members = table(
          "SELECT count(*) AS count FROM society_activity_members WHERE activity=? AND status='joined'",
          continuity.activityId,
        );
        assert.equal(members[0].count, 2);
      }
      refused("publish", { data, ...candidate });
    },
  );
}
