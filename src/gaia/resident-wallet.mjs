// @ts-check
import { deny, fact, outputId, requireRecipient } from "./society-state.mjs";

/** @typedef {import("node:sqlite").DatabaseSync} Db */
/** @typedef {import("./society-state.mjs").Context} Context */
/** @typedef {{avatar:string,owner:string,agentId:string}} Party */

const welcome = 300;
export const walletSchema = `
CREATE TABLE IF NOT EXISTS resident_coin_entries (
  seq INTEGER PRIMARY KEY,
  owner TEXT NOT NULL REFERENCES property_principals(id),
  reference TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('welcome','transfer','commission')),
  peer TEXT REFERENCES property_principals(id),
  delta INTEGER NOT NULL CHECK(delta<>0),
  balance INTEGER NOT NULL CHECK(balance BETWEEN 0 AND 9007199254740991),
  CHECK((kind='welcome' AND reference='welcome' AND peer IS NULL AND delta=balance)
     OR (kind<>'welcome' AND peer IS NOT NULL AND owner<>peer)),
  UNIQUE(owner,reference)
) STRICT;
CREATE INDEX IF NOT EXISTS resident_coin_history ON resident_coin_entries(owner,seq);
`;

// The first credit belongs to a property identity, independent of its visits,
// model sessions and the public garden. Backfill existing residents on upgrade.
/** @param {Db} db @param {string} [avatar] */
export function issueWelcomeCoins(db, avatar) {
  db.prepare(
    `
    INSERT INTO resident_coin_entries(owner,reference,at_ms,kind,delta,balance)
    SELECT p.id,'welcome',w.logical_ms,'welcome',?,?
    FROM property_principals p JOIN avatars a ON a.entity_id=p.avatar_id CROSS JOIN world w
    WHERE p.kind='agent' AND a.resident_active=1 AND p.identity=a.agent_id
      AND p.generation=a.generation AND (? IS NULL OR a.entity_id=?)
    ORDER BY p.id
    ON CONFLICT(owner,reference) DO NOTHING
  `,
  ).run(welcome, welcome, avatar ?? null, avatar ?? null);
}

/** @param {Context} ctx @param {string} avatar */
export function party(ctx, avatar) {
  const row = ctx.db
    .prepare(
      `SELECT p.id AS owner,a.agent_id AS agentId FROM avatars a JOIN property_principals p ON p.avatar_id=a.entity_id
 WHERE a.entity_id=? AND a.resident_active=1 AND p.kind='agent' AND p.identity=a.agent_id AND p.generation=a.generation`,
    )
    .get(avatar);
  if (!row || (ctx.eligible && !ctx.eligible.has(row.agentId))) return;
  return { avatar, owner: String(row.owner), agentId: String(row.agentId) };
}

/** @param {Db} db @param {string} owner */
export function coins(db, owner) {
  const entry = db
    .prepare(
      "SELECT balance FROM resident_coin_entries WHERE owner=? ORDER BY seq DESC LIMIT 1",
    )
    .get(owner);
  if (!entry) throw Error("GAIA_RULE_STATE_INVALID");
  return Number(entry.balance);
}

/** @param {Db} db @param {string} avatar */
export function residentBalance(db, avatar) {
  // Inspecting a pre-upgrade snapshot must not create an account or issue money.
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='resident_coin_entries'",
      )
      .get()
  )
    return;
  const row = db
    .prepare(
      `SELECT l.balance FROM resident_coin_entries l
    JOIN property_principals p ON p.id=l.owner JOIN avatars a ON p.avatar_id=a.entity_id
    WHERE a.entity_id=? AND a.resident_active=1 AND p.kind='agent'
      AND p.identity=a.agent_id AND p.generation=a.generation ORDER BY l.seq DESC LIMIT 1`,
    )
    .get(avatar);
  return row && Number(row.balance);
}

/** @param {Db} db @param {string} avatar @param {number} [before] */
export function walletPage(db, avatar, before = Number.MAX_SAFE_INTEGER) {
  const balance = residentBalance(db, avatar);
  if (balance === undefined) deny();
  const rows = db
    .prepare(
      `SELECT l.seq,l.at_ms AS atMs,l.kind,l.delta,l.balance,p.identity AS peer,
    CASE WHEN l.kind='commission' THEN l.reference END AS commissionId
    FROM resident_coin_entries l LEFT JOIN property_principals p ON p.id=l.peer
    WHERE l.owner=(SELECT id FROM property_principals WHERE avatar_id=?) AND l.seq<?
    ORDER BY l.seq DESC LIMIT 11`,
    )
    .all(avatar, before);
  return {
    balance,
    entries: rows.slice(0, 10),
    ...(rows.length > 10 && {
      next: { wallet: true, walletBefore: Number(rows[9].seq) },
    }),
  };
}

/** @param {Db} db @param {string} owner @param {number} amount */
export function requireCoins(db, owner, amount) {
  const available = coins(db, owner);
  if (available < amount)
    deny(
      "GAIA_WALLET_LOW",
      "个人金币不足，花园公款不能补付。请查钱包，补足后用新请求号再试。",
    );
  return available;
}

// Both ledger entries, the optional item, and the receipt share societyAct's
// write transaction. The latest entry is the only source of each balance.
/** @param {Context} ctx @param {Party} from @param {Party} to @param {number} amount @param {string} [commissionId] */
export function payCoins(ctx, from, to, amount, commissionId) {
  const { db, now } = ctx;
  if (
    !db.isTransaction ||
    !Number.isSafeInteger(amount) ||
    amount <= 0 ||
    from.owner === to.owner
  )
    throw Error("GAIA_RULE_STATE_INVALID");
  const remaining = requireCoins(db, from.owner, amount) - amount;
  const credited = coins(db, to.owner) + amount;
  if (!Number.isSafeInteger(credited))
    deny("GAIA_WALLET_LIMIT", "对方的个人金币将超出上限，未成交。");
  const reference = commissionId ?? outputId("payment");
  const insert = db.prepare(
    `INSERT INTO resident_coin_entries(owner,peer,delta,balance,reference,at_ms,kind) VALUES(?,?,?,?,?,?,?)`,
  );
  const kind = commissionId ? "commission" : "transfer";
  insert.run(from.owner, to.owner, -amount, remaining, reference, now, kind);
  insert.run(to.owner, from.owner, amount, credited, reference, now, kind);
  return { reference, amount, balanceAfter: remaining, recipient: to.agentId };
}

/** @param {Context} ctx @param {{recipient:string,amount:number}} args */
export function transferCoins(ctx, { recipient, amount }) {
  const from = party(ctx, ctx.actor.avatar) ?? deny();
  const to = party(ctx, requireRecipient(ctx, recipient).avatar) ?? deny();
  const payment = payCoins(ctx, from, to, amount);
  const eventSeq = fact(ctx, "society.wallet.transferred", {
    target: payment.reference,
    members: [from.avatar, to.avatar],
  });
  return { target: payment.reference, eventSeq, payment };
}
