// @ts-check
import { activeAstralJourney } from "./astral-navigation.mjs";
import { createHash } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import {
  deny,
  expected,
  fact,
  isRejection,
  local,
  outputId,
  state,
} from "./society-state.mjs";
import { hallDefinition, humanGameCommand } from "./society-protocol.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("zod").infer<typeof hallDefinition>} Definition */
/** @typedef {{id:string,place_id:string,author_avatar_id:string,revision:number,game_version:number,status:string,disabled_by_admin:number,definition:string}} Game */
export const hallGameSchema = `
CREATE TABLE IF NOT EXISTS hall_games(
 id TEXT PRIMARY KEY,place_id TEXT NOT NULL,author_avatar_id TEXT NOT NULL,
 revision INTEGER NOT NULL,game_version INTEGER NOT NULL,status TEXT NOT NULL,
 disabled_by_admin INTEGER NOT NULL,definition TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS hall_games_place ON hall_games(place_id);
CREATE TABLE IF NOT EXISTS hall_game_runs(
 game_id TEXT NOT NULL,player_key TEXT NOT NULL,run_id TEXT NOT NULL,
 game_version INTEGER NOT NULL,status TEXT NOT NULL,discovered_clues TEXT NOT NULL,
 solved_puzzles TEXT NOT NULL,updated_at_ms INTEGER NOT NULL,solved_at_ms INTEGER,
 PRIMARY KEY(game_id,player_key));
CREATE TABLE IF NOT EXISTS hall_game_human_requests(
 owner TEXT NOT NULL,request_id TEXT NOT NULL,digest TEXT NOT NULL,result TEXT NOT NULL,
 PRIMARY KEY(owner,request_id));
`;
const human = "human:administrator";
const rest =
  "这场小游戏暂时收起来休息啦，你的进度已经留好，等重新开放就能接着玩。";
const changed = "小游戏更新啦，重开一局就能玩新版。";
/** @param {string} s */
const normalize = (s) => s.trim().toLowerCase();
/** @param {Definition["puzzles"][number]} puzzle */
function answers(puzzle) {
  return (
    puzzle.acceptedAnswers ??
    (puzzle.correctAnswer ? [puzzle.correctAnswer] : [])
  );
}
/** @param {unknown} input */
function validate(input) {
  const parsed = hallDefinition.safeParse(input);
  if (!parsed.success) return deny("GAIA_ACTION_INVALID");
  const d = parsed.data;
  const ids = new Set([...d.clues, ...d.puzzles].map((x) => x.id));
  const invalid = () => deny("GAIA_ACTION_INVALID");
  if (ids.size !== d.clues.length + d.puzzles.length) invalid();
  const links = new Map(d.clues.map((c) => [c.id, c.requiresClueId]));
  for (const clue of d.clues) {
    const seen = new Set();
    for (let id = clue.requiresClueId; id; id = links.get(id)) {
      if (!links.has(id) || seen.has(id)) invalid();
      seen.add(id);
    }
  }
  for (const p of d.puzzles) {
    if (
      p.requiresClues?.some((id) => !links.has(id)) ||
      !answers(p).length ||
      (p.correctAnswer && (!p.choices || p.acceptedAnswers)) ||
      (p.choices &&
        !p.choices.some((choice) =>
          answers(p).map(normalize).includes(normalize(choice)),
        ))
    )
      invalid();
  }
  return d;
}
// Never convert an unchecked SQLite int64 in a batch read. Invalid metadata
// remains addressable by ID for moderation, even if the definition is broken.
const columns = `g.id,g.place_id,g.author_avatar_id,g.status,g.definition,
 CASE WHEN g.revision BETWEEN 1 AND 9007199254740991 THEN g.revision END revision,
 CASE WHEN g.game_version BETWEEN 1 AND 9007199254740991 THEN g.game_version END game_version,
 CASE WHEN g.disabled_by_admin IN (0,1) THEN g.disabled_by_admin END disabled_by_admin`;
/** @param {Db} db @param {string} avatar @param {string} place */
function present(db, avatar, place) {
  const trip = activeAstralJourney(db, avatar);
  return (
    (!trip || trip.destination === place) &&
    Boolean(
      db
        .prepare("SELECT 1 FROM entities WHERE id=? AND place_id=?")
        .get(avatar, place),
    )
  );
}
/** @param {Game} g */
function definition(g) {
  if (
    !Number.isSafeInteger(g.revision) ||
    !Number.isSafeInteger(g.game_version) ||
    ![0, 1].includes(g.disabled_by_admin) ||
    !["active", "disabled"].includes(g.status) ||
    (g.disabled_by_admin && g.status === "active")
  )
    deny();
  try {
    return validate(JSON.parse(g.definition));
  } catch {
    return deny();
  }
}
/** @param {Db} db @param {string} id */
function lookup(db, id) {
  return (
    /** @type {Game|undefined} */ (
      db
        .prepare(
          `SELECT ${columns} FROM hall_games g JOIN places p ON p.id=g.place_id AND p.access='public' WHERE g.id=?`,
        )
        .get(id)
    ) ?? deny()
  );
}
/** @param {Db} db @param {Game} g @param {string} key @param {Definition} d */
function progress(db, g, key, d) {
  const row = db
    .prepare(
      "SELECT run_id, CAST(game_version AS TEXT) AS version,status,discovered_clues,solved_puzzles,solved_at_ms IS NOT NULL AS finished FROM hall_game_runs WHERE game_id=? AND player_key=?",
    )
    .get(g.id, key);
  if (
    row &&
    (!Number.isSafeInteger(Number(row.version)) ||
      Number(row.version) < 1 ||
      Number(row.version) > g.game_version)
  )
    deny();
  const stale = !!row && Number(row.version) !== g.game_version;
  /** @param {unknown} value @param {{id:string}[]} entries */
  function read(value, entries) {
    if (!row || stale) return [];
    try {
      const list = JSON.parse(String(value));
      if (Array.isArray(list)) {
        const valid = entries
          .map((x) => x.id)
          .filter((id) => list.includes(id));
        if (valid.length === list.length) return valid;
      }
    } catch {
      /* A damaged run must not affect the rest of the hall. */
    }
    return deny();
  }
  const discovered = read(row?.discovered_clues, d.clues),
    solved = read(row?.solved_puzzles, d.puzzles);
  const complete = solved.length === d.puzzles.length;
  if (
    row &&
    !stale &&
    (row.status !== (complete ? "solved" : "playing") ||
      Boolean(row.finished) !== complete ||
      d.clues.some(
        (c) =>
          discovered.includes(c.id) &&
          c.requiresClueId &&
          !discovered.includes(c.requiresClueId),
      ) ||
      d.puzzles.some(
        (p) =>
          solved.includes(p.id) &&
          p.requiresClues?.some((id) => !discovered.includes(id)),
      ))
  )
    deny();
  return {
    runId: row ? String(row.run_id) : null,
    stale,
    discovered,
    solved,
    complete,
  };
}
/** @param {{id:string,title:string,status:string,progress:unknown,puzzleCount:number}} game */
export function gameSummary({ id, title, status, progress, puzzleCount }) {
  return { id, title, status, progress, puzzleCount };
}
/** @param {Db} db @param {Game} g @param {string} key @param {boolean} [summary] @param {boolean} [paused] */
function project(db, g, key, summary = false, paused = false) {
  const d = definition(g),
    r = progress(db, g, key, d);
  const base = {
    id: g.id,
    title: d.title,
    status: g.status,
    revision: g.revision,
    gameVersion: g.game_version,
    description: d.description ?? "",
    clueCount: d.clues.length,
    puzzleCount: d.puzzles.length,
    progress: {
      found: r.discovered.length,
      solved: r.solved.length,
      state: r.stale
        ? "stale"
        : r.complete
          ? "solved"
          : r.runId
            ? "playing"
            : "new",
    },
  };
  if (summary) return base;
  const cmd = {
    action: "game.play",
    target: g.id,
    gameVersion: g.game_version,
    ...(r.runId && { runId: r.runId }),
  };
  const reset = { ...cmd, operation: "reset" };
  if (g.status !== "active") return { ...base, feedback: rest };
  if (r.stale)
    return {
      ...base,
      runId: r.runId,
      feedback: changed,
      availableActions: paused || key === human ? [] : [reset],
    };
  const clues = d.clues.map(({ text, ...c }) => ({
    ...c,
    ...(r.discovered.includes(c.id) && { text }),
  }));
  const puzzles = d.puzzles.map(
    ({ id, prompt, choices, requiresClues, hint }) => ({
      id,
      prompt,
      ...(choices && { choices }),
      ...(requiresClues && { requiresClues }),
      ...(hint && { hint }),
      solved: r.solved.includes(id),
    }),
  );
  return {
    ...base,
    runId: r.runId,
    clues,
    puzzles,
    ...(r.complete && {
      ending: d.ending ?? "你解开了谜题，找到了藏在这里的小惊喜！",
    }),
    availableActions:
      paused || key === human
        ? []
        : !r.runId
          ? [{ ...cmd, operation: "start" }]
          : r.complete
            ? [reset]
            : [
                ...clues
                  .filter((c) => !c.text)
                  .map((c) => ({ ...cmd, operation: "inspect", clueId: c.id })),
                ...puzzles
                  .filter((p) => !p.solved)
                  .map((p) => ({ ...cmd, operation: "solve", puzzleId: p.id })),
                reset,
              ],
  };
}
/** @param {Db} db @param {string} place @param {string} [avatar] @param {boolean} [paused] @returns {any[]} */
export function hallGames(db, place, avatar, paused = false) {
  if (
    db
      .prepare(
        "SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('hall_games','hall_game_runs')",
      )
      .get()?.n !== 2
  )
    return [];
  if (avatar && !present(db, avatar, place)) return [];
  const rows = /** @type {Game[]} */ (
    db
      .prepare(
        `SELECT ${columns} FROM hall_games g JOIN places p ON p.id=g.place_id WHERE p.access='public' AND p.id=? ORDER BY g.rowid`,
      )
      .all(place)
  );
  return rows.flatMap(
    /** @returns {any[]} */ (g) => {
      try {
        const key = avatar ? "avatar:" + avatar : human;
        if (
          avatar &&
          g.status !== "active" &&
          g.author_avatar_id !== avatar &&
          !db
            .prepare(
              "SELECT 1 FROM hall_game_runs WHERE game_id=? AND player_key=?",
            )
            .get(g.id, key)
        )
          return [];
        return [project(db, g, key, !avatar, paused)];
      } catch {
        return avatar
          ? []
          : [
              {
                id: g.id,
                title: "暂时无法读取的玩法",
                status: g.status,
                unavailable: true,
              },
            ];
      }
    },
  );
}
// A cursor can still anchor the next page after its game becomes invisible.
/** @param {Db} db @param {string} place @param {{id:string}[]} games @param {string} [after] */
export function gameOffset(db, place, games, after) {
  if (!after || !games.length) return 0;
  const index = games.findIndex((g) => g.id === after);
  if (index >= 0) return index + 1;
  const earlier = new Set(
    db
      .prepare(
        "SELECT id FROM hall_games WHERE place_id=? AND rowid <= (SELECT rowid FROM hall_games WHERE id=? AND place_id=?)",
      )
      .all(place, after, place)
      .map((row) => row.id),
  );
  return games.filter((g) => earlier.has(g.id)).length;
}

// Keep the complete clue trail and action identifiers on every page. Only
// the already projected puzzles are passed here for non-author reads.
/** @param {any} game @param {number} [part] */
export function gameSection(game, part = 1) {
  const content = game.definition ?? game;
  if (!content.puzzles) return game;
  const puzzle = content.puzzles[part - 1];
  if (!puzzle) throw Error("GAIA_ACTION_INVALID");
  const selector = game.definition
    ? { gameDraft: game.id }
    : { gameId: game.id };
  const parts = content.puzzles.map(
    (/** @type {any} */ p, /** @type {number} */ i) => ({
      puzzleId: p.id,
      observe: { ...selector, gamePart: i + 1 },
    }),
  );
  const page = { ...content, puzzles: [puzzle] };
  return {
    ...(game.definition ? { ...game, definition: page } : page),
    gamePart: part,
    parts,
  };
}
/** @param {Db} db @param {string} avatar @param {string} id */
export function editGame(db, avatar, id) {
  const g = lookup(db, id);
  if (g.author_avatar_id !== avatar) deny();
  return {
    id,
    revision: g.revision,
    gameVersion: g.game_version,
    status: g.status,
    placeId: g.place_id,
    definition: definition(g),
  };
}
/** @param {any} ctx @param {Game} g @param {string} kind @param {string} [runId] */
function publish(ctx, g, kind, runId) {
  const payload = {
    gameVersion: g.game_version,
    revision: g.revision,
    ...(runId && { runId }),
  };
  const eventSeq = fact(ctx, "society.game." + kind, {
    target: g.id,
    publicPlace: g.place_id,
    members: ctx.actor ? [ctx.actor.avatar] : [],
    payload,
  });
  return { target: g.id, ...payload, eventSeq };
}
/** @param {any} ctx @param {any} a */
export function hallAction(ctx, a) {
  const { db, actor } = ctx;
  const {
    action,
    requestId: _request,
    target,
    expectedVersion,
    status,
    placeId = actor.place,
    ...content
  } = a;
  if (action === "game.create") {
    if (
      !db
        .prepare("SELECT 1 FROM places WHERE id=? AND access='public'")
        .get(placeId)
    )
      deny();
    const id = outputId("game");
    db.prepare("INSERT INTO hall_games VALUES(?,?,?,1,1,'active',0,?)").run(
      id,
      placeId,
      actor.avatar,
      JSON.stringify(validate(content)),
    );
    return publish(ctx, lookup(db, id), "created");
  }
  const g = lookup(db, target);
  if (action === "game.play") {
    local(ctx, g.place_id);
    if (!present(db, actor.avatar, g.place_id)) deny();
    return play(ctx, g, "avatar:" + actor.avatar, a);
  }
  if (
    g.author_avatar_id !== actor.avatar ||
    (g.disabled_by_admin && status === "active")
  )
    deny();
  expected({ version: g.revision }, expectedVersion);
  const next = JSON.stringify(validate({ ...definition(g), ...content }));
  db.prepare(
    "UPDATE hall_games SET definition=?,revision=revision+1,game_version=game_version+?,status=? WHERE id=?",
  ).run(next, Number(next !== g.definition), status ?? g.status, target);
  return publish(
    ctx,
    lookup(db, target),
    status && status !== g.status
      ? status === "active"
        ? "enabled"
        : "disabled"
      : "updated",
  );
}
/** @param {any} ctx @param {Game} g @param {string} key @param {any} a */
function play(ctx, g, key, a) {
  const { db, now } = ctx;
  if (g.status !== "active") deny("GAIA_TARGET_UNAVAILABLE", rest);
  const d = definition(g),
    r = progress(db, g, key, d);
  const op = a.operation;
  if (a.gameVersion !== g.game_version || (r.stale && op !== "reset"))
    deny("GAIA_VERSION_CONFLICT", changed);
  if ((a.runId ?? null) !== r.runId || (!r.runId && op !== "start"))
    deny("GAIA_VERSION_CONFLICT");
  const runId = op === "reset" || !r.runId ? outputId("run") : r.runId;
  const receipt = { target: g.id, gameVersion: g.game_version, runId };
  if (op === "reset") {
    r.discovered = [];
    r.solved = [];
  } else if (r.complete || (op === "start" && r.runId)) return receipt;
  else if (op !== "start") {
    const clue = d.clues.find((c) => c.id === a.clueId);
    const puzzle = d.puzzles.find((p) => p.id === a.puzzleId);
    const required =
      op === "inspect" ? [clue?.requiresClueId] : (puzzle?.requiresClues ?? []);
    const missing = required.find((id) => id && !r.discovered.includes(id));
    if (missing)
      return {
        ...receipt,
        feedback:
          "这里似乎还藏着点小秘密，先去看看「" +
          d.clues.find((c) => c.id === missing)?.label +
          "」吧。",
      };
    if (op === "inspect" && clue) {
      if (!r.discovered.includes(clue.id)) r.discovered.push(clue.id);
    } else if (op === "solve" && puzzle && a.answer) {
      if (!answers(puzzle).map(normalize).includes(normalize(a.answer)))
        return {
          ...receipt,
          wrongPuzzleId: puzzle.id,
          feedback: "差一点点哦，再想想看～",
        };
      if (!r.solved.includes(puzzle.id)) r.solved.push(puzzle.id);
    } else deny("GAIA_ACTION_INVALID");
  }
  const complete = r.solved.length === d.puzzles.length;
  db.prepare(
    "INSERT OR REPLACE INTO hall_game_runs VALUES(?,?,?,?,?,?,?,?,?)",
  ).run(
    g.id,
    key,
    runId,
    g.game_version,
    complete ? "solved" : "playing",
    JSON.stringify(r.discovered),
    JSON.stringify(r.solved),
    now,
    complete ? now : null,
  );
  return complete ? publish(ctx, g, "solved", runId) : receipt;
}
// Receipts never cache a reveal. Replays can only read the same live run.
/** @param {Db} db @param {string|null} avatar @param {any} result */
export function projectPlay(db, avatar, result) {
  if (!result.runId) return result;
  try {
    const g = lookup(db, result.target);
    if (avatar && !present(db, avatar, g.place_id)) return result;
    const game = project(db, g, avatar ? "avatar:" + avatar : human);
    if (
      "runId" in game &&
      game.runId === result.runId &&
      g.game_version === result.gameVersion
    )
      return { ...result, game };
  } catch {
    /* Keep the immutable receipt if the work is no longer readable. */
  }
  return result;
}
/** @param {any} runtime @param {unknown} input */
export function adminHallGame(runtime, input) {
  const parsed = humanGameCommand.safeParse(input);
  if (!parsed.success) throw Error("GAIA_ACTION_INVALID");
  const a = parsed.data;
  if (
    runtime.closed ||
    runtime.config.globalPaused ||
    runtime.maintenance.snapshot().active
  )
    throw Error("GAIA_TARGET_UNAVAILABLE");
  const world = runtime.gaia.publicWorld(),
    db = world.db;
  return withImmediateTransaction(db, () => {
    if (a.operation === "read")
      return { game: project(db, lookup(db, a.gameId), human) };
    if (!a.requestId) throw Error("GAIA_ACTION_INVALID");
    const digest = createHash("sha256").update(JSON.stringify(a)).digest("hex");
    const prior = db
      .prepare(
        "SELECT digest,result FROM hall_game_human_requests WHERE owner=? AND request_id=?",
      )
      .get(human, a.requestId);
    if (prior) {
      if (prior.digest !== digest) throw Error("GAIA_REQUEST_CONFLICT");
      return projectPlay(db, null, JSON.parse(prior.result));
    }
    if (state(world).paused) throw Error("PAUSED");
    if (!world.settleActionTime())
      return { status: "pending", reason: "GAIA_BACKLOG_PENDING" };
    const ctx = { ...state(world), requestId: a.requestId };
    let result;
    try {
      if (a.operation === "enable" || a.operation === "disable") {
        const off = a.operation === "disable";
        const row =
          db
            .prepare(
              `UPDATE hall_games SET
          revision=CASE WHEN revision BETWEEN 1 AND 9007199254740990 THEN revision+1 ELSE revision END,
          status=?,disabled_by_admin=? WHERE id=? AND place_id IN (SELECT id FROM places WHERE access='public')
          RETURNING place_id,CAST(revision AS TEXT) revision,CAST(game_version AS TEXT) version`,
            )
            .get(off ? "disabled" : "active", Number(off), a.gameId) ?? deny();
        const revision = Number(row.revision),
          gameVersion = Number(row.version);
        const payload = {
          ...(Number.isSafeInteger(revision) && { revision }),
          ...(Number.isSafeInteger(gameVersion) && { gameVersion }),
        };
        const eventSeq = fact(
          ctx,
          off ? "society.game.disabled" : "society.game.enabled",
          { target: a.gameId, publicPlace: String(row.place_id), payload },
        );
        result = { target: a.gameId, eventSeq, ...payload };
      } else result = play(ctx, lookup(db, a.gameId), human, a);
      result = { ...result, status: "succeeded" };
    } catch (error) {
      if (!isRejection(error)) throw error;
      result = {
        status: "rejected",
        reason: error.message,
        feedback: error.feedback,
      };
    }
    db.prepare("INSERT INTO hall_game_human_requests VALUES(?,?,?,?)").run(
      human,
      a.requestId,
      digest,
      JSON.stringify(result),
    );
    return projectPlay(db, null, result);
  });
}
