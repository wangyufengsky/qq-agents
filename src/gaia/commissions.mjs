// @ts-check
import { party, coins, payCoins, requireCoins } from "./resident-wallet.mjs";
import { creatorName as originalAuthor } from "./exhibitions.mjs";
import { combineMaterials } from "./forge.mjs";
import { packRecord } from "./pack-registry.mjs";
import { creditMaterial, reserved } from "./world-packs.mjs";
import {
  duplicateSouvenir,
  recordPropertyTransfer,
  transferPropertyOwnership,
} from "./property-items.mjs";
import { itemRestrictions, propertyUnavailable } from "./property-state.mjs";
import {
  deferDraft,
  deny,
  expected,
  fact,
  outputId,
  requireRecipient,
} from "./society-state.mjs";

/** @typedef {import("./society-state.mjs").Context & {exhibit?:import("./exhibitions.mjs").Access}} Context */
/** @typedef {import("zod").infer<typeof import("./society-protocol.mjs").societyCommandSchema>} Command */
/** @typedef {{avatar:string,owner:string,agentId:string}} Party */
/** @typedef {{itemId:string,version:number,name:string,creatorName?:string,description?:string,use?:string}} Offer */
/** @typedef {{kind:"none"}|{kind:"coins",amount:number}|({kind:"item"}&Pick<Offer,"itemId"|"version"|"name">)|{kind:"materials",materials:Parameters<typeof combineMaterials>[0]}} Exchange */
/** @typedef {{id:string,requester:Party,maker:Party,title:string,note?:string,templateId?:string,templateVersion?:number,exchange:Exchange,delivery?:Pick<Offer,"itemId"|"version">,status:string,version:number}} Commission */

const open = new Set(["requested", "accepted", "delivered"]);
/** @param {Context} ctx @param {string} [id] @returns {{c:Commission,root:number,seq:number}[]} */
function latest(ctx, id) {
  const viewer = party(ctx, ctx.actor.avatar);
  if (!viewer) return [];
  // Membership is checked on the winning revision, never on the input to max.
  return ctx.db
    .prepare(
      `WITH latest AS (SELECT a.root_seq AS root,max(e.seq) AS seq FROM events e JOIN society_event_audiences a USING(seq)
 WHERE e.type='society.commission.revised' GROUP BY a.root_seq)
 SELECT root,seq,payload FROM latest JOIN events USING(seq) JOIN society_event_members USING(seq)
 JOIN society_event_audiences USING(seq) WHERE avatar=? AND (? IS NULL OR target=?) ORDER BY seq DESC`,
    )
    .all(ctx.actor.avatar, id ?? null, id ?? null)
    .flatMap((/** @type {any} */ row) => {
      const c = /** @type {Commission} */ (JSON.parse(row.payload));
      const mine =
        c.requester.avatar === ctx.actor.avatar ? c.requester : c.maker;
      if (mine.avatar !== ctx.actor.avatar || viewer.owner !== mine.owner)
        return [];
      return [{ c, root: row.root, seq: row.seq }];
    });
}

/** @param {Context} ctx @param {Party} from @param {Party} to @param {string} itemId @param {number} [version] @param {Commission} [spec] */
function inspect(ctx, from, to, itemId, version, spec) {
  const row = ctx.db
    .prepare(
      `SELECT e.version,e.state,(SELECT name FROM property_garden_items WHERE entity_id=i.id) AS garden_name,i.item_type,o.lifecycle,o.pack_id,o.pack_version,o.digest,o.item_key,${itemRestrictions}
 FROM society_items i JOIN entities e ON e.id=i.id LEFT JOIN pack_objects o ON o.entity_id=i.id
 WHERE i.id=? AND i.owner=? AND i.placement='stored' AND i.portable=1`,
    )
    .get(itemId, from.owner);
  if (
    !row ||
    row.lifecycle === "planted" ||
    propertyUnavailable(row) ||
    duplicateSouvenir(ctx.db, to.owner, row.item_type) ||
    (version !== undefined && row.version !== version)
  )
    return;
  const work = JSON.parse(row.state).work;
  if (
    spec?.templateId &&
    (work?.template?.id !== spec.templateId ||
      (spec.templateVersion && work.template.version !== spec.templateVersion))
  )
    return;
  const creatorName =
    work?.creatorName ??
    (work?.creatorAvatarId
      ? originalAuthor(ctx, work.creatorAvatarId)
      : undefined);
  const pack = row.pack_id
    ? packRecord(ctx.db, row.pack_id, row.pack_version)
    : undefined;
  const label =
    pack && pack.status !== "unavailable" && pack.digest === row.digest
      ? pack.manifest.items.find((item) => item.id === row.item_key)?.label
      : undefined;
  return {
    itemId,
    version: Number(row.version),
    name: work?.name ?? label ?? row.garden_name ?? row.item_type,
    creatorName,
    description: work?.description,
    use: work?.interaction?.label,
  };
}

/** @param {Context} ctx @param {Commission} c @param {boolean} [validateOnly] */
function payment(ctx, c, validateOnly = false) {
  const { requester: a, maker: b, exchange: x } = c;
  if (x.kind === "item") return !!inspect(ctx, a, b, x.itemId, x.version);
  if (x.kind === "none") return true;
  // The maker can inspect the price, but cannot probe the requester's funds.
  if (x.kind === "coins")
    return ctx.actor.avatar !== a.avatar || coins(ctx.db, a.owner) >= x.amount;
  for (const { packId, packVersion, material, count } of x.materials) {
    const pack = packRecord(ctx.db, packId, packVersion);
    if (
      pack?.status !== "installed" ||
      !pack.manifest.materials.some((m) => m.id === material)
    )
      return false;
    if (validateOnly) continue;
    const key = [packId, packVersion, material];
    const available =
      ctx.db
        .prepare(
          `SELECT quantity-(${reserved}) AS n FROM pack_materials WHERE avatar=? AND pack_id=? AND pack_version=? AND material=?`,
        )
        .get(a.avatar, ...key)?.n ?? 0;
    const held =
      ctx.db
        .prepare(
          "SELECT quantity FROM pack_materials WHERE avatar=? AND pack_id=? AND pack_version=? AND material=?",
        )
        .get(b.avatar, ...key)?.quantity ?? 0;
    if (available < count || !Number.isSafeInteger(held + count)) return false;
  }
  return true;
}

/** @param {Context} ctx @param {Commission} c @param {Offer} delivery */
function settle(ctx, c, delivery) {
  const { requester: a, maker: b, exchange: x } = c;
  const paid =
    x.kind === "coins" ? payCoins(ctx, a, b, x.amount, c.id) : undefined;
  if (!paid && !payment(ctx, c))
    deny(
      x.kind === "materials" ? "GAIA_PACK_MATERIALS" : "GAIA_SOCIETY_CONFLICT",
      x.kind === "item"
        ? "约好的物品已变化，请取消后重新约定。"
        : "请核对材料、花亭预留和世界包版本，备齐后再试。",
    );
  /** @param {Offer} offer @param {Party} from @param {Party} to */
  function move(offer, from, to) {
    const transfer = {
      item: offer.itemId,
      giver: from.owner,
      recipient: to.owner,
    };
    const version = transferPropertyOwnership(ctx.db, {
      ...transfer,
      expectedVersion: offer.version,
    });
    recordPropertyTransfer(ctx.db, {
      ...transfer,
      id: outputId("transfer"),
      source: "commission",
      live: false,
      at: ctx.now,
      result: { commissionId: c.id, version },
    });
  }
  // Both sides have passed against the same locked state before either move.
  move(delivery, b, a);
  if (x.kind === "item") move(x, a, b);
  if (x.kind === "materials")
    for (const { packId, packVersion, material, count } of x.materials) {
      ctx.db
        .prepare(
          "UPDATE pack_materials SET quantity=quantity-? WHERE avatar=? AND pack_id=? AND pack_version=? AND material=?",
        )
        .run(count, a.avatar, packId, packVersion, material);
      creditMaterial(ctx.db, b.avatar, packId, packVersion, material, count);
    }
  c.status = "fulfilled";
  return paid;
}

/** @param {Context} ctx @param {Extract<Command,{action:`commission.${string}`}>} args */
export function commissionAction(ctx, args) {
  /** @type {Commission} */
  let c;
  let prior;
  let paid;
  if (args.action === "commission.create") {
    const requester = party(ctx, ctx.actor.avatar) ?? deny();
    const maker =
      party(ctx, requireRecipient(ctx, args.recipient).avatar) ?? deny();
    const { title, note, templateId, templateVersion, exchange: x } = args;
    c = {
      id: outputId("commission"),
      title,
      note,
      templateId,
      templateVersion,
      requester,
      maker,
      status: "requested",
      version: 1,
      exchange: { kind: "none" },
    };
    if (x?.kind === "coins") {
      requireCoins(ctx.db, requester.owner, x.amount);
      c.exchange = x;
    }
    if (x?.kind === "item") {
      const { itemId, version, name } =
        inspect(ctx, requester, maker, x.itemId) ??
        deny("GAIA_SOCIETY_CONFLICT");
      c.exchange = { kind: "item", itemId, version, name };
    }
    if (x?.kind === "materials") {
      c.exchange = {
        kind: "materials",
        materials: combineMaterials(x.materials),
      };
      if (!payment(ctx, c, true))
        deny(
          "GAIA_PACK_UNAVAILABLE",
          "找不到约定版本的材料，请核对世界包和材料名。",
        );
    }
  } else {
    prior = latest(ctx, args.target)[0] ?? deny();
    c = prior.c;
    expected(c, args.expectedVersion);
    if (!open.has(c.status)) deny();
    const { requester: a, maker: b, exchange: x } = c;
    if (args.action === "commission.cancel") c.status = "canceled";
    else {
      if (
        party(ctx, a.avatar)?.owner !== a.owner ||
        party(ctx, b.avatar)?.owner !== b.owner ||
        a.owner === b.owner
      )
        deny();
      const maker = ctx.actor.avatar === b.avatar;
      if (
        args.action === "commission.respond" &&
        maker &&
        c.status === "requested" &&
        ["accept", "decline"].includes(args.decision)
      ) {
        c.status = args.decision === "accept" ? "accepted" : "declined";
      } else if (
        args.action === "commission.fulfill" &&
        maker &&
        c.status === "accepted"
      ) {
        if (x.kind === "item" && x.itemId === args.itemId)
          deny("GAIA_SOCIETY_CONFLICT");
        const offered =
          inspect(ctx, b, a, args.itemId, undefined, c) ??
          deny(
            "GAIA_SOCIETY_CONFLICT",
            c.templateId
              ? "请选一件符合约好做法和版本、可从储物送出的作品。"
              : "请选一件可从储物送出的物品。",
          );
        c.delivery = { itemId: offered.itemId, version: offered.version };
        if (x.kind === "none") settle(ctx, c, offered);
        else c.status = "delivered";
      } else if (
        args.action === "commission.respond" &&
        !maker &&
        c.status === "delivered" &&
        c.delivery
      ) {
        if (args.decision === "return") {
          delete c.delivery;
          c.status = "accepted";
        } else if (args.decision === "confirm") {
          if (x.kind === "item" && x.itemId === c.delivery.itemId)
            deny("GAIA_SOCIETY_CONFLICT");
          const delivery =
            inspect(ctx, b, a, c.delivery.itemId, c.delivery.version, c) ??
            deny(
              "GAIA_SOCIETY_CONFLICT",
              "这件成品已变化，可以退回请对方重新送来。",
            );
          paid = settle(ctx, c, delivery);
        } else deny();
      } else deny();
    }
    c.version++;
  }
  const eventSeq = fact(ctx, "society.commission.revised", {
    target: c.id,
    root: prior?.root,
    cause: prior?.seq,
    members: [c.requester.avatar, c.maker.avatar],
    payload: c,
  });
  return {
    target: c.id,
    version: c.version,
    eventSeq,
    commissionStatus: c.status,
    ...(paid && { payment: paid }),
  };
}

// Inspection is a decision for the requester, not the end of an exchange.
/** @param {Context} ctx @param {string} id */
export function commissionOutcome(ctx, id) {
  const c = latest(ctx, id)[0]?.c;
  if (!c || c.requester.avatar !== ctx.actor.avatar) return;
  const peer = c.maker.agentId;
  const display =
    party(ctx, c.maker.avatar)?.owner === c.maker.owner
      ? ctx.exhibit?.runtime.agent(peer)?.name
      : undefined;
  const name = "「" + c.title + "」委托（" + (display ?? peer) + "）";
  const info = { name, peer, currentStatus: c.status };

  if (open.has(c.status)) return info;
  if (c.status === "fulfilled") return { ...info, result: name + "办完了。" };
  if (c.status === "declined") return { ...info, result: name + "被婉拒了。" };
  if (c.status === "canceled") return { ...info, result: name + "已取消。" };
}

/** @param {Context} ctx @param {string} [id] */
export function commissions(ctx, id) {
  return latest(ctx, id)
    .map((/** @type {{c:Commission}} */ { c }) => {
      const { requester: a, maker: b, ...terms } = c;
      const maker = ctx.actor.avatar === b.avatar;
      const peer = maker ? a : b;
      const active = open.has(c.status);
      const present = active && party(ctx, peer.avatar)?.owner === peer.owner;
      const pending =
        active &&
        present &&
        (maker ? c.status !== "delivered" : c.status === "delivered");
      const offered =
        c.status === "delivered" && c.delivery
          ? inspect(ctx, b, a, c.delivery.itemId, c.delivery.version, c)
          : undefined;
      return {
        ...terms,
        ...(offered && { delivery: offered }),
        role: maker ? "maker" : "requester",
        peer: peer.agentId,
        pending,
        ...(pending &&
          ctx.deferred?.get(c.id) === c.version && { deferred: true }),
        active,
        ...(active && {
          ready: present && payment(ctx, c) && (!c.delivery || !!offered),
        }),
      };
    })
    .sort(
      (a, b) =>
        Number(b.pending) - Number(a.pending) ||
        Number(b.active) - Number(a.active),
    );
}

/** @param {ReturnType<typeof commissions>[number]} row */
export function commissionDrafts(row) {
  const base = { target: row.id, expectedVersion: row.version };
  if (!row.active) return [];
  const choices =
    row.status === "requested"
      ? ["accept", "decline"]
      : row.ready && row.delivery && row.exchange
        ? ["confirm", "return"]
        : ["return"];
  const pending = !row.pending
    ? []
    : row.status === "accepted"
      ? [{ ...base, action: "commission.fulfill" }]
      : choices.map((decision) => ({
          ...base,
          action: "commission.respond",
          decision,
        }));
  return [
    ...pending,
    ...(row.pending && !row.deferred ? [deferDraft("commission", row)] : []),
    { ...base, action: "commission.cancel" },
  ];
}
