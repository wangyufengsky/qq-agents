// @ts-check
import {
  teaView,
  canReserve,
  reserveTea,
  tasteTea,
  proposeTradition,
} from "./pavilion-tea.mjs";
import {
  buildShelf,
  designShelf,
  shelfSpace,
  isShelfProposal,
  shelfMaterial,
  shelfPlans,
  sponsorShelf,
  secondDonor,
} from "./shelf-construction.mjs";
import { HomeStore } from "../home/store.mjs";
import { publicBlueprintKey } from "./astral-topology-store.mjs";
import {
  pavilionPack,
  designPavilion,
  sponsorPavilion,
  sponsoredDesign,
  preparePavilion,
  pavilionAt,
  managePavilion,
  pavilionView,
} from "./pavilion.mjs";
import { createHash } from "node:crypto";
import { connectLivingToHallNeighbors } from "./community-routes.mjs";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import {
  activityAction,
  activityPlaceOccupied,
} from "./society-activities.mjs";
import {
  deny,
  expected,
  fact,
  isRejection,
  local,
  outputId,
  requireActor,
  state,
} from "./society-state.mjs";
import { listWorldPacks } from "./world-packs.mjs";
import { creationSceneCommandSchema } from "./creation-scene-protocol.mjs";

/** @typedef {import("./kernel.mjs").WorldKernel} WorldKernel */
/** @typedef {import("zod").infer<typeof creationSceneCommandSchema>} Command */
/** @typedef {{id:string,label:string,entry:string}} Space */
/** @typedef {{id:string,label:string,spaceId:string,kind:"gathering"|"care-circle",capacity:number,durationMs:number}} Activity */
/** @typedef {{id:string,version:number,digest:string,status:string,manifest:{spaces?:Space[],activities?:Activity[]}}} Pack */
/** @typedef {{id:string,pack_id:string,pack_version:number,space_key:string,pack_digest:string,place_id:string,proposer:string,due_ms:number,status:string,version:number,root_seq:number}} Proposal */
/** @typedef {ReturnType<typeof state> & {world:WorldKernel,actor:ReturnType<typeof requireActor>,eligible:Set<string>,requestId:string}} Context */

/** @param {WorldKernel} world */
function activePacks(world) {
  return /** @type {Pack[]} */ (listWorldPacks(world)).filter(
    ({ status }) => status === "installed",
  );
}

/** @param {WorldKernel} world @param {string} packId @param {number} version */
const packFor = (world, packId, version) =>
  activePacks(world).find(
    (pack) => pack.id === packId && pack.version === version,
  );

/** @param {Pick<Pack,"id"|"version">} pack @param {string} key */
function placeKey(pack, key) {
  return (
    "pack-space:" +
    createHash("sha256")
      .update(JSON.stringify([pack.id, pack.version, key]))
      .digest("hex")
      .slice(0, 32)
  );
}

const pavilionPlace = placeKey(pavilionPack, pavilionPack.spaceId);

/** @param {WorldKernel} world @param {string} placeId */
export function creationPlaceLabel(world, placeId) {
  const row = world.db
    .prepare("SELECT label FROM creation_spaces WHERE place_id=?")
    .get(placeId);
  return row ? String(row.label) : undefined;
}

/** @param {ReturnType<typeof state>} ctx @param {Pack} pack @param {string} spaceId */
function spaceProposalAvailable(ctx, pack, spaceId) {
  return (
    !ctx.db
      .prepare("SELECT 1 FROM places WHERE id=?")
      .get(placeKey(pack, spaceId)) &&
    !ctx.db
      .prepare(
        "SELECT 1 FROM creation_space_proposals WHERE pack_id=? AND pack_version=? AND space_key=? AND status='open' AND due_ms>?",
      )
      .get(pack.id, pack.version, spaceId, ctx.now)
  );
}

/** @param {Context} ctx @param {Extract<Command,{action:"construct.propose"}>} args @param {ReturnType<typeof sponsorPavilion>} [design] */
function propose(ctx, args, design) {
  const pack = packFor(ctx.world, args.packId, args.version);
  const space =
    design?.templateRevision === 3
      ? shelfSpace
      : pack?.manifest.spaces?.find(({ id }) => id === args.spaceId);
  if (!space || !pack) return deny();
  local(ctx, space.entry);
  const { db, actor, now } = ctx;
  if (!spaceProposalAvailable(ctx, pack, space.id))
    return deny("GAIA_SOCIETY_CONFLICT");
  const candidates = /** @type {{id:string,avatar:string}[]} */ (
    db
      .prepare(
        `
    SELECT a.agent_id AS id,a.entity_id AS avatar FROM avatars a
    JOIN entities e ON a.entity_id=e.id WHERE e.place_id=? ORDER BY a.entity_id
  `,
      )
      .all(actor.place)
  ).filter(({ id }) => ctx.eligible.has(id));
  if (!candidates.some(({ avatar }) => avatar === actor.avatar)) return deny();
  const id = outputId("build");
  const eventSeq = fact(ctx, "creation.space.proposed", {
    target: id,
    members: [actor.avatar],
    publicPlace: actor.place,
    payload: { label: design?.name ?? space.label, design },
  });
  db.prepare(
    "INSERT INTO creation_space_proposals VALUES(?,?,?,?,?,?,?,'open',?,1,?)",
  ).run(
    id,
    pack.id,
    pack.version,
    space.id,
    pack.digest,
    space.entry,
    actor.avatar,
    now + args.durationMs,
    eventSeq,
  );
  const register = db.prepare(
    "INSERT INTO creation_space_electors(proposal,avatar) VALUES(?,?)",
  );
  for (const { avatar } of candidates) register.run(id, avatar);
  return { target: id, eventSeq, version: 1 };
}

/** @param {Context} ctx @param {Proposal} row */
function build(ctx, row) {
  const pack = packFor(ctx.world, row.pack_id, row.pack_version);
  if (!pack || pack.digest !== row.pack_digest) return;
  const voters = ctx.db
    .prepare(
      "SELECT avatar FROM creation_space_electors WHERE proposal=? AND vote IS NOT NULL",
    )
    .all(row.id)
    .map(({ avatar }) => String(avatar));
  const design = sponsoredDesign(ctx.db, row.root_seq);
  if (design?.templateRevision === 3 && isShelfProposal(row))
    return buildShelf(ctx, row, voters, design);
  const space = pack.manifest.spaces?.find(({ id }) => id === row.space_key);
  if (!space || space.entry !== row.place_id) return;
  const id = placeKey(pack, space.id);
  if (ctx.db.prepare("SELECT 1 FROM places WHERE id=?").get(id))
    return undefined;
  const board = design && preparePavilion(ctx.db, id, design, row.proposer);
  if (design && !board) return;
  const label = design?.name ?? space.label;
  const eventSeq = fact(ctx, "creation.space.built", {
    target: id,
    root: row.root_seq,
    members: [row.proposer, ...voters],
    publicPlace: row.place_id,
    payload: {
      label,
      ...(design && {
        design,
        management: { manager: row.proposer, open: true },
      }),
    },
  });
  ctx.db.prepare("INSERT INTO places(id,access) VALUES(?,'public')").run(id);
  ctx.db
    .prepare("INSERT INTO connections(from_id,to_id) VALUES(?,?),(?,?)")
    .run(row.place_id, id, id, row.place_id);
  if (row.place_id === "hall") connectLivingToHallNeighbors(ctx.db);
  ctx.db
    .prepare("INSERT INTO creation_spaces VALUES(?,?,?,?,?,?,?,?)")
    .run(
      id,
      pack.id,
      pack.version,
      space.id,
      pack.digest,
      label,
      row.place_id,
      eventSeq,
    );
  if (board) {
    new HomeStore(ctx.db).commit(
      publicBlueprintKey(id),
      { expectedRevision: 0, requestId: "pavilion-" + eventSeq, layout: board },
      null,
      () => board,
      ctx.now,
    );
    const link = ctx.db.prepare(
      "INSERT INTO habitat_connection_routes VALUES(?,?,?)",
    );
    link.run(
      row.place_id,
      id,
      JSON.stringify({
        kind: "stone-path",
        toAnchorId: board.access.entry,
        travelSeconds: 0,
        requiresBoat: false,
      }),
    );
    link.run(
      id,
      row.place_id,
      JSON.stringify({
        kind: "stone-path",
        fromAnchorId: board.access.entry,
        travelSeconds: 0,
        requiresBoat: false,
      }),
    );
  }
  return { id, eventSeq };
}

/** @param {Context} ctx @param {Extract<Command,{action:"construct.vote"|"construct.withdraw"}>} args */
function decide(ctx, args) {
  const { db, actor, now } = ctx;
  const row = /** @type {Proposal|undefined} */ (
    db
      .prepare("SELECT * FROM creation_space_proposals WHERE id=?")
      .get(args.target)
  );
  if (!row || row.status !== "open" || row.due_ms <= now) return deny();
  local(ctx, row.place_id);
  expected(row, args.expectedVersion);
  let result = "withdrawn";
  /** @type {{id:string,eventSeq:number}|undefined} */
  let built;
  const shelf = isShelfProposal(row);
  const other = shelf && secondDonor(db, row.root_seq);
  if (args.action === "construct.withdraw") {
    if (row.proposer !== actor.avatar && other !== actor.avatar) return deny();
  } else {
    if (shelf && !other) deny("GAIA_SOCIETY_CONFLICT");
    if (
      !db
        .prepare(
          "UPDATE creation_space_electors SET vote=? WHERE proposal=? AND avatar=? AND vote IS NULL",
        )
        .run(args.vote, row.id, actor.avatar).changes
    )
      return deny("GAIA_SOCIETY_CONFLICT");
    const votes = db
      .prepare(
        `SELECT count(*) AS total,
      count(CASE WHEN vote='yes' THEN 1 END) AS yes,
      count(CASE WHEN vote='no' THEN 1 END) AS no
      FROM creation_space_electors WHERE proposal=?`,
      )
      .get(row.id);
    const threshold = Math.floor(Number(votes?.total) / 2) + 1;
    result = "open";
    if (Number(votes?.yes) >= threshold) {
      built = build(ctx, row);
      result = built ? "adopted" : "conflicted";
    } else if (Number(votes?.total) - Number(votes?.no) < threshold)
      result = "rejected";
  }
  db.prepare(
    "UPDATE creation_space_proposals SET status=?,version=version+1 WHERE id=?",
  ).run(result, row.id);
  const eventSeq =
    built?.eventSeq ??
    fact(ctx, "creation.space." + (result === "open" ? "voted" : result), {
      target: row.id,
      root: row.root_seq,
      members: [actor.avatar, row.proposer],
      publicPlace: row.place_id,
    });
  return {
    target: row.id,
    eventSeq,
    version: row.version + 1,
    result,
    ...(built && { placeId: built.id }),
  };
}

/** @param {Context} ctx @param {Extract<Command,{action:"construct.activity"}>} args */
function startActivity(ctx, args) {
  const pack = packFor(ctx.world, args.packId, args.version);
  const activity = pack?.manifest.activities?.find(
    ({ id }) => id === args.activityId,
  );
  if (!activity || !pack) return deny();
  const place = placeKey(pack, activity.spaceId);
  local(ctx, place);
  if (pavilionAt(ctx)?.open === false) return deny();
  if (
    !ctx.db
      .prepare(
        "SELECT 1 FROM creation_spaces WHERE place_id=? AND pack_digest=?",
      )
      .get(place, pack.digest)
  )
    return deny();
  if (args.teaBatch) reserveTea(ctx, args.teaBatch, activity.durationMs);
  const result = activityAction(ctx, {
    teaBatch: args.teaBatch,
    action: "activity.create",
    requestId: args.requestId,
    kind: activity.kind,
    access: "public",
    capacity: activity.capacity,
    durationMs: activity.durationMs,
  });
  ctx.db
    .prepare("INSERT INTO creation_activity_origins VALUES(?,?,?,?,?)")
    .run(result.target, pack.id, pack.version, activity.id, pack.digest);
  return result;
}

/** @param {ReturnType<typeof state>} ctx @param {string} id */
export function expireCreationProposal(ctx, id) {
  const row = /** @type {Proposal} */ (
    ctx.db.prepare("SELECT * FROM creation_space_proposals WHERE id=?").get(id)
  );
  ctx.db
    .prepare(
      "UPDATE creation_space_proposals SET status='expired',version=version+1 WHERE id=?",
    )
    .run(id);
  fact(ctx, "creation.space.expired", {
    target: row.id,
    root: row.root_seq,
    members: [row.proposer],
    publicPlace: row.place_id,
  });
}

/** @param {Context} ctx @param {Command} args */
function execute(ctx, args) {
  switch (args.action) {
    case "construct.design":
      if (args.templateRevision === 3) return designShelf(ctx, args);
      return designPavilion(ctx, args, pavilionPlace);
    case "construct.sponsor":
      if (args.wood) {
        const { draft, receipt } = sponsorShelf(ctx, args.target);
        if (receipt) return receipt;
        return propose(
          ctx,
          {
            action: "construct.propose",
            requestId: args.requestId,
            durationMs: args.durationMs,
            packId: shelfMaterial.id,
            version: shelfMaterial.version,
            spaceId: shelfSpace.id,
          },
          draft,
        );
      }
      return propose(
        ctx,
        {
          action: "construct.propose",
          packId: pavilionPack.id,
          version: pavilionPack.version,
          spaceId: pavilionPack.spaceId,
          requestId: args.requestId,
          durationMs: args.durationMs,
        },
        sponsorPavilion(ctx, args.target, pavilionPlace),
      );
    case "construct.manage":
      return managePavilion(ctx, args);
    case "construct.propose":
      return propose(ctx, args);
    case "construct.taste":
      return tasteTea(ctx, args);
    case "construct.cancelTea":
      return activityAction(ctx, args);
    case "construct.tradition":
      return proposeTradition(ctx, args.target);
    case "construct.activity":
      return startActivity(ctx, args);
    default:
      return decide(ctx, args);
  }
}

/** @param {WorldKernel} world @param {string} agentId @param {unknown} input @param {string[]} eligibleIds @param {()=>void} [authorize] */
export function creationSceneAct(
  world,
  agentId,
  input,
  eligibleIds,
  authorize,
) {
  const args = creationSceneCommandSchema.parse(input);
  const digest = createHash("sha256")
    .update(JSON.stringify(args))
    .digest("hex");
  const outcome = withImmediateTransaction(world.db, () => {
    authorize?.();
    const { db } = world;
    const actor = requireActor(db, agentId);
    const existing = db
      .prepare(
        "SELECT digest,result FROM avatar_receipts WHERE avatar_id=? AND request_id=?",
      )
      .get(actor.avatar, args.requestId);
    if (existing) {
      if (existing.digest !== digest) throw Error("GAIA_REQUEST_CONFLICT");
      return JSON.parse(String(existing.result));
    }
    if (
      db
        .prepare(
          "SELECT 1 FROM habitat_requests WHERE avatar_id=? AND request_id=?",
        )
        .get(actor.avatar, args.requestId)
    )
      throw Error("GAIA_REQUEST_CONFLICT");
    if (state(world).paused) throw Error("PAUSED");
    if (!world.settleActionTime()) return null;
    const current = state(world);
    const { now, worldId } = current;
    const eligible = new Set(eligibleIds);
    if (!eligible.has(agentId)) throw Error("GAIA_TARGET_UNAVAILABLE");
    const ctx = {
      ...current,
      world,
      actor,
      eligible,
      requestId: args.requestId,
    };
    const receipt = {
      worldId,
      requestId: args.requestId,
      action: args.action,
      logicalMs: now,
      domain: "creation-scene",
    };
    db.exec("SAVEPOINT creation_scene");
    let result;
    try {
      result = {
        ...receipt,
        status: "succeeded",
        ...execute(ctx, args),
      };
    } catch (error) {
      if (!isRejection(error)) throw error;
      db.exec("ROLLBACK TO creation_scene");
      result = {
        ...receipt,
        status: "rejected",
        reason: /** @type {Error} */ (error).message,
      };
    }
    db.exec("RELEASE creation_scene");
    db.prepare("INSERT INTO avatar_receipts VALUES(?,?,?,?)").run(
      actor.avatar,
      args.requestId,
      digest,
      JSON.stringify(result),
    );
    return result;
  });
  if (!outcome) throw Error("GAIA_BACKLOG_PENDING");
  return outcome;
}

/** @param {WorldKernel} world @param {string} agentId @param {string} requestId */
export function creationSceneStatus(world, agentId, requestId) {
  const { avatar } = requireActor(world.db, agentId);
  const found = world.db
    .prepare(
      "SELECT result FROM avatar_receipts WHERE avatar_id=? AND request_id=?",
    )
    .get(avatar, requestId);
  if (!found) return undefined;
  const result = JSON.parse(String(found.result));
  if (result.domain !== "creation-scene") return undefined;
  if (
    result.eventSeq &&
    !world.db
      .prepare("SELECT 1 FROM society_event_members WHERE seq=? AND avatar=?")
      .get(result.eventSeq, avatar)
  )
    throw Error("GAIA_ACTION_NOT_FOUND");
  return result;
}

/** @param {WorldKernel} world @param {string} agentId */
export function creationScenesView(world, agentId) {
  const ctx = state(world);
  const actor = requireActor(world.db, agentId);
  const proposals =
    /** @type {(Proposal & {label:string,design:string|null,ownVote:string|null,eligible:number})[]} */ (
      ctx.db
        .prepare(
          `
    SELECT p.*,json_extract(source.payload,'$.label') AS label,json_extract(source.payload,'$.design') AS design,e.vote AS ownVote,e.avatar IS NOT NULL AS eligible
    FROM creation_space_proposals p JOIN events source ON source.seq=p.root_seq
    LEFT JOIN creation_space_electors e ON e.proposal=p.id AND e.avatar=?
    WHERE p.place_id=? ORDER BY (p.status='open' AND p.due_ms>?) DESC,p.rowid DESC LIMIT 16
  `,
        )
        .all(actor.avatar, actor.place, ctx.now)
    ).map((p) => {
      const shelf = isShelfProposal(p);
      const other = shelf && secondDonor(ctx.db, p.root_seq);
      return {
        ...(shelf && {
          woodNeeded: other ? 0 : 1,
          contributed: p.proposer === actor.avatar || other === actor.avatar,
        }),
        id: p.id,
        label: p.label,
        packId: p.pack_id,
        version: p.version,
        packVersion: p.pack_version,
        spaceId: p.space_key,
        status: p.status,
        dueMs: p.due_ms,
        rootSeq: p.root_seq,
        ...(p.design && { design: JSON.parse(p.design) }),
        own: p.proposer === actor.avatar,
        canVote:
          !ctx.paused &&
          p.status === "open" &&
          p.due_ms > ctx.now &&
          (!shelf || !!other) &&
          Boolean(p.eligible) &&
          p.ownVote === null,
        ownVote: p.ownVote,
      };
    });
  const active = activePacks(world);
  const spaces = active.flatMap((pack) =>
    (pack.manifest.spaces ?? [])
      .filter(
        ({ entry, id }) =>
          entry === actor.place && spaceProposalAvailable(ctx, pack, id),
      )
      .map((space) => ({ ...space, packId: pack.id, version: pack.version })),
  );
  const { pavilion, plans, actions } = pavilionView(
    { ...ctx, actor },
    spaces.some(
      (s) =>
        s.packId === pavilionPack.id &&
        s.version === 1 &&
        s.id === pavilionPack.spaceId,
    ),
  );
  const activities = active.flatMap((pack) =>
    (pack.manifest.activities ?? [])
      .filter((entry) => placeKey(pack, entry.spaceId) === actor.place)
      .map((entry) => ({ ...entry, packId: pack.id, version: pack.version })),
  );
  const tea = teaView({ ...ctx, actor });
  const live = proposals.filter(
    (p) => p.status === "open" && p.dueMs > ctx.now,
  );
  const shelf = shelfPlans({ ...ctx, actor }, live);
  const availableActions = ctx.paused
    ? []
    : [
        ...spaces.map(({ packId, version, id }) => ({
          action: "construct.propose",
          packId,
          version,
          spaceId: id,
          durationMs: 300_000,
        })),
        ...actions,
        ...(shelf?.actions ?? []),
        ...(tea?.actions ?? []),
        ...(pavilion?.open !== false && !activityPlaceOccupied(ctx, actor.place)
          ? activities.flatMap(({ packId, version, id, durationMs }) => {
              const start = {
                action: "construct.activity",
                packId,
                version,
                activityId: id,
              };
              return [
                start,
                ...(tea?.enabled
                  ? tea.stock
                      .filter((item) => canReserve(item, ctx.now + durationMs))
                      .map((item) => ({ ...start, teaBatch: item.batch }))
                  : []),
              ];
            })
          : []),
        ...live.flatMap((proposal) => [
          ...(proposal.canVote
            ? ["yes", "no"].map((vote) => ({
                action: "construct.vote",
                target: proposal.id,
                expectedVersion: proposal.version,
                vote,
              }))
            : []),
          ...(proposal.own || proposal.contributed
            ? [
                {
                  action: "construct.withdraw",
                  target: proposal.id,
                  expectedVersion: proposal.version,
                },
              ]
            : []),
        ]),
      ];
  return {
    proposals,
    spaces,
    activities,
    availableActions,
    ...(tea && { tea }),
    ...(plans && { pavilionPlans: plans }),
    ...(shelf && { shelfPlans: shelf.plans }),
    ...(pavilion && { pavilion }),
  };
}
