// @ts-check
import { createHash } from "node:crypto";
import { withImmediateTransaction } from "../core/sqlite-transaction.mjs";
import { completeGrowth } from "./ecology-growth.mjs";
import { packRecord, listWorldPacks } from "./pack-registry.mjs";
import { creationCommandSchema } from "./pack-protocol.mjs";
import { itemRestrictions, propertyUnavailable } from "./property-state.mjs";
import { createSocietyItem } from "./society-items.mjs";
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

export {
  verifyWorldPack,
  installWorldPack,
  listWorldPacks,
  retireWorldPack,
} from "./pack-registry.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {{db:Db}} World */
/** @typedef {import("./society-state.mjs").Context} Context */
/** @typedef {import("./society-state.mjs").State} State */
/** @typedef {import("./pack-registry.mjs").Pack} Pack */
/** @typedef {import("./pack-protocol.mjs").CreationCommand} CreationCommand */
/** @typedef {{id:string,pack_id:string,pack_version:number,digest:string,item_key:string,stage:string,lifecycle:"crafted"|"planted"|"harvested",display_avatar:string|null,root_seq:number|null,owner:string,placement:"public"|"stored",place_id:string,version:number,work_name:string|null,work_description:string|null,creator_avatar:string|null, consumed:number,loaned:number,held:number,reserved:number}} Item */
/** @typedef {{id:string,entity_id:string,rule:string,cause_seq:number,waterer:string}} Job */
/** @typedef {{target:string,version:number,eventSeq:number,dueMs?:number}} Result */

const records = `SELECT o.*,e.id,e.version,e.place_id,p.avatar_id AS owner,i.placement, ${itemRestrictions},
    json_extract(e.state,'$.stage') AS stage,
    json_extract(e.state,'$.work.name') AS work_name,
    json_extract(e.state,'$.work.description') AS work_description,
    json_extract(e.state,'$.work.creatorAvatarId') AS creator_avatar
  FROM pack_objects o JOIN entities e ON e.id=o.entity_id JOIN society_items i ON i.id=o.entity_id
  LEFT JOIN property_principals p ON p.id=i.owner`;

/** @param {Db} db @param {string} target */
function item(db, target) {
  return /** @type {Item|undefined} */ (
    db.prepare(records + " WHERE e.id=?").get(target)
  );
}

/** @param {Db} db @param {Item} row */
function fixedPack(db, row) {
  const pack = packRecord(db, row.pack_id, row.pack_version);
  if (!pack || pack.status === "unavailable" || pack.digest !== row.digest)
    deny("GAIA_PACK_UNAVAILABLE");
  return pack;
}

/** @param {Context} ctx @param {string} id @param {number} version */
function enabledPack(ctx, id, version) {
  const pack = packRecord(ctx.db, id, version);
  if (!pack || pack.status !== "installed") deny("GAIA_PACK_UNAVAILABLE");
  return pack;
}

/** @param {Context} ctx @param {Pack} pack @param {string} id @param {number} count */
function debitMaterial(ctx, pack, id, count) {
  const debit = ctx.db.prepare(`UPDATE pack_materials SET quantity=quantity-?
 WHERE avatar=? AND pack_id=? AND pack_version=? AND material=? AND quantity-(${reserved})>=?`);
  if (
    !debit.run(count, ctx.actor.avatar, pack.id, pack.version, id, count)
      .changes
  )
    deny(
      "GAIA_PACK_MATERIALS",
      `还差 ${count - stock(ctx, pack, id)} 份 ${id}（${pack.id}@${pack.version}）。`,
    );
}
/** @param {Context} ctx @param {{packId:string,packVersion:number,material:string,count:number}} row */
export function spendMaterial(ctx, row) {
  const pack = enabledPack(ctx, row.packId, row.packVersion);
  if (!pack.manifest.materials.some((m) => m.id === row.material))
    deny("GAIA_PACK_UNAVAILABLE");
  debitMaterial(ctx, pack, row.material, row.count);
}

// Holds are part of inventory until the exact design wins its vote.
export const reserved = `CASE WHEN material='garden-clipping' THEN EXISTS(
  SELECT 1 FROM creation_space_proposals p JOIN events e ON e.seq=p.root_seq
  WHERE p.proposer=pack_materials.avatar AND p.pack_id=pack_materials.pack_id
  AND p.pack_version=pack_materials.pack_version AND p.status='open'
  AND json_extract(e.payload,'$.design.id') IS NOT NULL)
  WHEN material='wood' AND pack_id='flower-stand' AND pack_version=1 THEN EXISTS(
    SELECT 1 FROM creation_space_proposals p
    JOIN events root ON root.seq=p.root_seq
    WHERE p.space_key='display-shelf' AND json_extract(root.payload,'$.design.templateRevision')=3 AND p.pack_id=pack_materials.pack_id AND p.pack_version=pack_materials.pack_version
    AND p.status='open' AND (p.proposer=pack_materials.avatar OR EXISTS(
      SELECT 1 FROM society_event_audiences a JOIN events e USING(seq)
      WHERE a.root_seq=p.root_seq AND e.type='creation.shelf.sponsored' AND json_extract(e.payload,'$.by')=pack_materials.avatar
    ))) ELSE 0 END`;

/** @param {Context} ctx @param {Pack} pack @param {string} key */
function stock(ctx, pack, key) {
  return Number(
    ctx.db
      .prepare(
        `SELECT quantity-(${reserved}) AS quantity FROM pack_materials
    WHERE avatar=? AND pack_id=? AND pack_version=? AND material=?`,
      )
      .get(ctx.actor.avatar, pack.id, pack.version, key)?.quantity ?? 0,
  );
}

/**
 * Only authored structural facts enter participant or public observation.
 * @param {State & {requestId?:string}} ctx @param {string} suffix @param {string} target
 * @param {{members:string[],place?:string,root?:number|null,cause?:number,payload?:Record<string,unknown>,entity?:boolean}} scope
 */
function notice(
  ctx,
  suffix,
  target,
  { members, place, root, cause, payload, entity = true },
) {
  const seq = fact(ctx, "creation." + suffix, {
    target,
    members,
    publicPlace: place,
    root,
    cause,
    payload,
  });
  if (entity)
    ctx.db
      .prepare("UPDATE events SET entity_id=? WHERE seq=?")
      .run(target, seq);
  return seq;
}

// An unclaimed resident may already have material from an exchange.
/** @param {Db} db @param {string} avatar @param {string} packId @param {number} version @param {string} material @param {number} count */
export function creditMaterial(db, avatar, packId, version, material, count) {
  const result = db
    .prepare(
      `INSERT INTO pack_materials(avatar,pack_id,pack_version,material,quantity) VALUES(?,?,?,?,?)
 ON CONFLICT(avatar,pack_id,pack_version,material) DO UPDATE SET quantity=quantity+excluded.quantity
 WHERE quantity<=?-excluded.quantity`,
    )
    .run(avatar, packId, version, material, count, Number.MAX_SAFE_INTEGER);
  if (!result.changes) deny("GAIA_PACK_MATERIALS");
}

/** @param {Context} ctx @param {Pack} pack */
function claim(ctx, pack) {
  local(ctx, "garden");
  const { db, actor } = ctx;
  if (!pack.manifest.materials.length) deny();
  const claimed = db
    .prepare("INSERT OR IGNORE INTO pack_material_claims VALUES(?,?,?)")
    .run(actor.avatar, pack.id, pack.version);
  if (!claimed.changes) deny("GAIA_PACK_CONFLICT");
  for (const { id, count } of pack.manifest.materials)
    creditMaterial(db, actor.avatar, pack.id, pack.version, id, count);
  const eventSeq = notice(ctx, "materials.claimed", pack.id, {
    members: [actor.avatar],
    entity: false,
  });
  return { target: pack.id, eventSeq, version: pack.version };
}

/** @param {Context} ctx @param {Pack} pack @param {Extract<CreationCommand,{action:"item.craft"}>} args */
function craft(ctx, pack, { recipeId, name, description }) {
  local(ctx, "garden");
  const { db, actor } = ctx;
  const recipe = pack.manifest.recipes.find(({ id }) => id === recipeId);
  if (!recipe) deny();
  const model = pack.manifest.items.find(({ id }) => id === recipe.itemId);
  if (!model) deny("GAIA_PACK_UNAVAILABLE");
  for (const { id, count } of recipe.materials)
    debitMaterial(ctx, pack, id, count);
  const target = outputId("pack-item");
  createSocietyItem(ctx, {
    id: target,
    itemType: model.id,
    owner: actor,
    useLimit: 0,
  });
  // Attribution and text follow the entity through later ownership changes.
  db.prepare(
    "UPDATE entities SET state=json_set(state,'$.work',json(?),'$.stage',?) WHERE id=?",
  ).run(
    JSON.stringify({ creatorAvatarId: actor.avatar, name, description }),
    model.plant?.initial ?? "ready",
    target,
  );
  const eventSeq = notice(ctx, "item.crafted", target, {
    members: [actor.avatar],
  });
  db.prepare(
    `INSERT INTO pack_objects(entity_id,pack_id,pack_version,digest,item_key,lifecycle)
    VALUES(?,?,?,?,?,'crafted')`,
  ).run(target, pack.id, pack.version, pack.digest, model.id);
  db.prepare("UPDATE society_items SET origin_seq=? WHERE id=?").run(
    eventSeq,
    target,
  );
  return { target, eventSeq, version: 1 };
}

/** @param {Context} ctx @param {Item} row @param {"crafted"|"planted"|"harvested"} lifecycle @param {string} place */
function relocate(ctx, row, lifecycle, place) {
  ctx.db
    .prepare("UPDATE pack_objects SET lifecycle=? WHERE entity_id=?")
    .run(lifecycle, row.id);
  ctx.db
    .prepare("UPDATE society_items SET placement=?,portable=? WHERE id=?")
    .run(
      lifecycle === "planted" ? "public" : "stored",
      lifecycle === "planted" ? 0 : 1,
      row.id,
    );
  ctx.db
    .prepare("UPDATE entities SET place_id=?,version=version+1 WHERE id=?")
    .run(place, row.id);
}

/** @param {Db} db @param {Item} row @param {Pack} pack */
function waterRule(db, row, pack) {
  const rule = pack.manifest.rules.find(
    (r) => r.itemId === row.item_key && r.from === row.stage,
  );
  if (
    !rule ||
    db
      .prepare(
        "SELECT 1 FROM scheduled_rules WHERE entity_id=? AND growth_source='pack'",
      )
      .get(row.id)
  )
    return;

  return rule;
}

/** @param {Db} db @param {string} target @param {string} owner */
export function canRequestPackWater(db, target, owner) {
  const row = item(db, target);
  if (
    !row ||
    row.owner !== owner ||
    row.place_id !== "garden" ||
    row.lifecycle !== "planted"
  )
    return false;
  const pack = packRecord(db, row.pack_id, row.pack_version);
  return !!(
    pack &&
    pack.status !== "unavailable" &&
    pack.digest === row.digest &&
    waterRule(db, row, pack)
  );
}

/** @param {Context} ctx @param {Item} row @param {Pack} pack @param {Extract<CreationCommand,{expectedVersion:number}>} args @returns {Result} */
function handleItem(ctx, row, pack, args) {
  const { db, actor, now } = ctx;
  const model = pack.manifest.items.find(({ id }) => id === row.item_key);
  if (!model) deny("GAIA_PACK_UNAVAILABLE");
  const own = row.owner === actor.avatar;
  const unavailable = propertyUnavailable(row);
  if (args.action === "item.display") {
    if (
      !own ||
      unavailable ||
      actor.place !== actor.room ||
      row.placement !== "stored" ||
      row.display_avatar === actor.avatar
    )
      deny();
    db.prepare(
      "UPDATE pack_objects SET display_avatar=? WHERE entity_id=?",
    ).run(actor.avatar, row.id);
    db.prepare("UPDATE entities SET version=version+1 WHERE id=?").run(row.id);
    const eventSeq = notice(ctx, "item.displayed", row.id, {
      members: [actor.avatar],
    });
    return { target: row.id, eventSeq, version: row.version + 1 };
  }
  local(ctx, "garden");
  if (!model.plant) deny();
  if (args.action === "item.plant") {
    if (
      !own ||
      unavailable ||
      row.lifecycle !== "crafted" ||
      row.placement !== "stored"
    )
      deny();
    relocate(ctx, row, "planted", "garden");
    const eventSeq = notice(ctx, "item.planted", row.id, {
      members: [actor.avatar],
      place: "garden",
    });
    db.prepare(
      "UPDATE pack_objects SET root_seq=?,display_avatar=NULL WHERE entity_id=?",
    ).run(eventSeq, row.id);
    return { target: row.id, eventSeq, version: row.version + 1 };
  }
  if (row.lifecycle !== "planted" || row.place_id !== "garden") deny();
  if (args.action === "item.harvest") {
    if (!own || unavailable || row.stage !== model.plant.harvestStage) deny();
    relocate(ctx, row, "harvested", actor.room);
    const eventSeq = notice(ctx, "item.harvested", row.id, {
      members: [actor.avatar],
      place: "garden",
      root: row.root_seq,
    });
    return { target: row.id, eventSeq, version: row.version + 1 };
  }
  const rule = waterRule(db, row, pack);
  if (!rule) deny();
  const dueMs = now + rule.delayMs;
  const eventSeq = notice(ctx, "item.watered", row.id, {
    members: [row.owner, actor.avatar],
    place: "garden",
    root: row.root_seq,
  });
  db.prepare(
    `INSERT INTO scheduled_rules(id,entity_id,rule,due_ms,cause_seq,waterer,growth_source)
    VALUES(?,?,?,?,?,?,'pack')`,
  ).run(
    "pack-growth:" + row.id,
    row.id,
    rule.id,
    dueMs,
    eventSeq,
    actor.avatar,
  );
  db.prepare("UPDATE entities SET version=version+1 WHERE id=?").run(row.id);
  return { target: row.id, eventSeq, version: row.version + 1, dueMs };
}

/** @param {Context} ctx @param {CreationCommand} args */
function execute(ctx, args) {
  if (args.action === "materials.claim")
    return claim(ctx, enabledPack(ctx, args.packId, args.version));
  if (args.action === "item.craft")
    return craft(ctx, enabledPack(ctx, args.packId, args.version), args);
  const row = item(ctx.db, args.target);
  if (
    !row ||
    (row.owner !== ctx.actor.avatar &&
      (row.lifecycle !== "planted" ||
        row.place_id !== ctx.actor.place ||
        !ctx.actor.publicPlace))
  )
    deny();
  expected(row, args.expectedVersion);
  return handleItem(ctx, row, fixedPack(ctx.db, row), args);
}

/** @param {Db} db @param {string} avatar @param {string} requestId */
function getReceipt(db, avatar, requestId) {
  return db
    .prepare(
      "SELECT digest,result FROM avatar_receipts WHERE avatar_id=? AND request_id=?",
    )
    .get(avatar, requestId);
}

/** @param {World} world @param {string} agentId @param {string} requestId */
export function creationActionStatus(world, agentId, requestId) {
  const avatar = requireActor(world.db, agentId).avatar;
  const prior = getReceipt(world.db, avatar, requestId);
  if (!prior) return undefined;
  const result = JSON.parse(String(prior.result));
  return result.domain === "creation" ? result : undefined;
}

/** @param {import("./kernel.mjs").WorldKernel} world @param {string} agentId @param {unknown} raw @param {()=>void} [authorize] */
export function creationAct(world, agentId, raw, authorize) {
  const parsed = creationCommandSchema.safeParse(raw);
  if (!parsed.success) throw Error("GAIA_ACTION_INVALID");
  const args = parsed.data;
  const digest = createHash("sha256")
    .update(JSON.stringify(args))
    .digest("hex");
  const outcome = withImmediateTransaction(world.db, () => {
    authorize?.();
    const { db } = world;
    const actor = requireActor(db, agentId);
    const prior = getReceipt(db, actor.avatar, args.requestId);
    if (prior) {
      if (prior.digest !== digest) throw Error("GAIA_REQUEST_CONFLICT");
      return JSON.parse(String(prior.result));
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
    const ctx = { ...current, actor, requestId: args.requestId };
    const receipt = {
      worldId,
      requestId: args.requestId,
      action: args.action,
      domain: "creation",
      logicalMs: now,
    };
    db.exec("SAVEPOINT pack_command");
    let result;
    try {
      result = { ...receipt, status: "succeeded", ...execute(ctx, args) };
    } catch (error) {
      if (!isRejection(error)) throw error;
      db.exec("ROLLBACK TO pack_command");
      result = {
        ...receipt,
        status: "rejected",
        reason: /** @type {Error} */ (error).message,
      };
    }
    db.exec("RELEASE pack_command");
    db.prepare(
      "INSERT INTO avatar_receipts(avatar_id,request_id,digest,result) VALUES(?,?,?,?)",
    ).run(actor.avatar, args.requestId, digest, JSON.stringify(result));
    return result;
  });
  if (!outcome) throw Error("GAIA_BACKLOG_PENDING");
  return outcome;
}

/** @param {State} ctx @param {Job} job */
function applyRule(ctx, job) {
  const { db } = ctx;
  const row = item(db, job.entity_id);
  if (!row || row.lifecycle !== "planted" || row.place_id !== "garden")
    throw Error("GAIA_PACK_UNAVAILABLE");
  const pack = fixedPack(db, row);
  const rule = pack.manifest.rules.find(
    (rule) =>
      rule.id === job.rule &&
      rule.itemId === row.item_key &&
      rule.from === row.stage,
  );
  if (!rule) throw Error("GAIA_PACK_UNAVAILABLE");
  const bloom =
    pack.manifest.items.find((model) => model.id === row.item_key)?.plant
      ?.harvestStage === rule.to;
  return completeGrowth(
    db,
    { id: job.id, entityId: row.id, state: { stage: rule.to } },
    () =>
      notice(ctx, bloom ? "item.bloomed" : "item.grew", row.id, {
        members: [row.owner, job.waterer],
        place: "garden",
        cause: job.cause_seq,
        root: row.root_seq,
        payload: { stage: rule.to },
      }),
  );
}

/** @param {State} ctx @param {string} id */
export function settlePackRule(ctx, id) {
  const job = /** @type {Job} */ (
    ctx.db
      .prepare(
        "SELECT * FROM scheduled_rules WHERE id=? AND growth_source='pack'",
      )
      .get(id)
  );
  try {
    applyRule(ctx, job);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !["GAIA_PACK_INVALID", "GAIA_PACK_UNAVAILABLE"].includes(error.message)
    )
      throw error;
    ctx.db.prepare("UPDATE scheduled_rules SET blocked=1 WHERE id=?").run(id);
  }
}

/** @param {Context} ctx @param {Pack[]} packs */
function catalogDrafts(ctx, packs) {
  if (ctx.actor.place !== "garden" || !ctx.actor.publicPlace) return [];
  return packs
    .filter(({ status }) => status === "installed")
    .flatMap((pack) => {
      const prefix = { packId: pack.id, version: pack.version };
      const claimed = ctx.db
        .prepare(
          "SELECT 1 FROM pack_material_claims WHERE avatar=? AND pack_id=? AND pack_version=?",
        )
        .get(ctx.actor.avatar, pack.id, pack.version);
      const eligible = pack.manifest.recipes.filter((recipe) =>
        recipe.materials.every(
          ({ id, count }) => stock(ctx, pack, id) >= count,
        ),
      );
      return [
        ...(!claimed && pack.manifest.materials.length
          ? [{ action: "materials.claim", ...prefix }]
          : []),
        ...eligible.map(({ id: recipeId }) => ({
          action: "item.craft",
          ...prefix,
          recipeId,
        })),
      ];
    });
}

/** @param {Context} ctx @param {Item} row @param {Pack} pack */
function objectView(ctx, row, pack) {
  const { db, actor } = ctx;
  const own = row.owner === actor.avatar;
  const model = pack.manifest.items.find(({ id }) => id === row.item_key);
  const planted = row.lifecycle === "planted";
  const displayed =
    own && row.display_avatar === actor.avatar && row.placement === "stored";
  const unavailable = propertyUnavailable(row);
  const job = db
    .prepare(
      "SELECT due_ms,blocked FROM scheduled_rules WHERE entity_id=? AND growth_source='pack'",
    )
    .get(row.id);
  const target = { target: row.id, expectedVersion: row.version };
  const garden = actor.place === "garden" && actor.publicPlace;
  const actions = [
    ...(garden &&
    own &&
    model?.plant &&
    row.lifecycle === "crafted" &&
    row.placement === "stored" &&
    !unavailable
      ? [{ action: "item.plant", ...target }]
      : []),
    ...(garden &&
    planted &&
    !job &&
    pack.manifest.rules.some(
      ({ itemId, from }) => itemId === row.item_key && from === row.stage,
    )
      ? [{ action: "item.water", ...target }]
      : []),
    ...(garden &&
    planted &&
    own &&
    !unavailable &&
    row.stage === model?.plant?.harvestStage
      ? [{ action: "item.harvest", ...target }]
      : []),
    ...(own &&
    actor.place === actor.room &&
    row.placement === "stored" &&
    !displayed &&
    !unavailable
      ? [{ action: "item.display", ...target }]
      : []),
  ];
  const publicHere =
    row.placement === "public" &&
    row.place_id === actor.place &&
    actor.publicPlace;
  const visible =
    (planted && garden) ||
    publicHere ||
    (displayed && actor.place === actor.room);
  return {
    view: {
      id: row.id,
      version: row.version,
      kind: "created-item",
      label: row.work_name ?? model?.label ?? row.item_key,
      ...(row.work_description && { description: row.work_description }),
      ...(row.creator_avatar && { creatorAvatarId: row.creator_avatar }),
      placeId:
        planted || row.placement === "public"
          ? row.place_id
          : displayed
            ? actor.room
            : null,
      state: {
        stage: row.stage,
        lifecycle: row.lifecycle,
        displayed,
        ...(job && { dueMs: job.due_ms, blocked: Boolean(job.blocked) }),
      },
      owned: own,
      packId: pack.id,
      packVersion: pack.version,
    },
    visible,
    actions,
  };
}

/** @template T @param {Db} db @param {()=>T} callback */
function read(db, callback) {
  if (db.isTransaction) return callback();
  db.exec("BEGIN");
  try {
    const result = callback();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

const creationItemLimit = 64;
const societyPageLimit = 20;
const readableItem =
  "(p.avatar_id=? OR ((o.lifecycle='planted' OR i.placement='public') AND e.place_id=? AND ?))";

/**
 * Keep the local scene present even when its visible works fall outside the
 * inventory page. Validate the audience again against the current owner/place.
 * @param {Db} db @param {import("./society-state.mjs").Actor} actor
 * @param {readonly string[]} [itemIds]
 * @returns {Item[]}
 */
function creationItems(db, actor, itemIds) {
  const audience = [actor.avatar, actor.place, actor.publicPlace];
  if (!itemIds)
    return /** @type {Item[]} */ (
      db
        .prepare(records + ` WHERE ${readableItem} ORDER BY e.id LIMIT ?`)
        .all(...audience, creationItemLimit)
    );

  const selected = JSON.stringify(
    [...new Set(itemIds)].slice(0, societyPageLimit),
  );
  return /** @type {Item[]} */ (
    db
      .prepare(
        records +
          `
    WHERE ${readableItem} AND (
      e.id IN (SELECT value FROM json_each(?)) OR
      (
        e.place_id=? AND (
          (? AND (o.lifecycle='planted' OR i.placement='public')) OR
          (?=1 AND p.avatar_id=? AND o.display_avatar=? AND i.placement='stored')
        )
      )
    )
    ORDER BY (e.id IN (SELECT value FROM json_each(?))) DESC, e.id LIMIT ?
  `,
      )
      .all(
        ...audience,
        selected,
        actor.place,
        actor.publicPlace,
        Number(actor.place === actor.room),
        actor.avatar,
        actor.avatar,
        selected,
        creationItemLimit,
      )
  );
}

/**
 * @param {World} world @param {string} agentId
 * @param {{itemIds?:readonly string[],roomOwner?:string}} [selection]
 */
export function creationView(world, agentId, selection) {
  return read(world.db, () => {
    const current = state(world);
    const { db } = current;
    const actor = requireActor(db, agentId);
    const ctx = { ...current, actor };
    const packs = listWorldPacks(world);
    // Guests see the displayed work in the room without its provenance,
    // owner inventory fields, or any affordance for editing it.
    const privateDisplays =
      selection?.roomOwner && actor.place !== actor.room
        ? /** @type {Item[]} */ (
            db
              .prepare(
                records +
                  `
        JOIN avatars host ON host.entity_id=p.avatar_id AND host.entity_id=o.display_avatar
        WHERE e.place_id=? AND host.room_id=e.place_id AND host.agent_id=?
          AND host.resident_active=1 AND i.placement='stored'
        ORDER BY e.id LIMIT ?
      `,
              )
              .all(actor.place, selection.roomOwner, creationItemLimit)
          ).flatMap((row) => {
            const pack = packs.find(
              ({ id, version, digest }) =>
                id === row.pack_id &&
                version === row.pack_version &&
                digest === row.digest,
            );
            if (!pack) return [];
            const model = pack.manifest.items.find(
              ({ id }) => id === row.item_key,
            );
            return [
              {
                id: row.id,
                kind: "created-item",
                version: row.version,
                label: row.work_name ?? model?.label ?? row.item_key,
                state: { displayed: true, stage: row.stage },
              },
            ];
          })
        : [];
    const rows = creationItems(db, actor, selection?.itemIds);
    const objects = rows.flatMap((row) => {
      const pack = packs.find(
        ({ id, version, digest }) =>
          id === row.pack_id &&
          version === row.pack_version &&
          digest === row.digest,
      );
      if (!pack) return [];
      const object = objectView(ctx, row, pack);
      if (pack.status === "unavailable") object.actions = [];
      return [object];
    });
    const itemActions = objects.flatMap(({ actions }) => actions);
    const catalog = current.paused ? [] : catalogDrafts(ctx, packs);
    const inPage = new Set(selection?.itemIds);
    const selectedActions = itemActions.filter(({ target }) =>
      inPage.has(target),
    );
    const localActions = itemActions.filter(
      ({ target }) => !inPage.has(target),
    );
    return {
      privateDisplays,
      packs: packs.map(({ id, version, status, manifest }) => ({
        id,
        version,
        status,
        label: manifest.label,
      })),
      materials: db
        .prepare(
          `SELECT pack_id AS packId,pack_version AS version,material AS id,quantity,${reserved} AS reserved
        FROM pack_materials WHERE avatar=? ORDER BY pack_id,pack_version,material LIMIT 64`,
        )
        .all(actor.avatar),
      items: objects.map(({ view }) => view),
      entities: objects
        .filter(({ visible }) => visible)
        .map(
          ({
            view: {
              id,
              version,
              kind,
              label,
              description,
              creatorAvatarId,
              state,
            },
          }) => ({
            id,
            version,
            kind,
            label,
            ...(description && { description }),
            ...(creatorAvatarId && { creatorAvatarId }),
            state,
          }),
        ),
      availableActions: current.paused
        ? []
        : [...selectedActions, ...catalog, ...localActions].slice(
            0,
            creationItemLimit,
          ),
    };
  });
}
