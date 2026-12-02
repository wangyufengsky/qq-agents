import { randomUUID } from "node:crypto";
import { propertyPrincipalForAvatar } from "../../src/gaia/property-ownership.mjs";
import { fact } from "../../src/gaia/society-state.mjs";

export function legacyPendingGift(world, from, to, item) {
  const { db } = world;
  const { logical_ms: now } = db.prepare("SELECT logical_ms FROM world").get();
  const avatar = db.prepare("SELECT entity_id FROM avatars WHERE agent_id=?");
  const sender = avatar.get(from).entity_id;
  const recipient = avatar.get(to).entity_id;
  const target = "gift:" + randomUUID();
  const hasPrincipals = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name='property_principals'")
    .get();
  const senderOwner = hasPrincipals
    ? propertyPrincipalForAvatar(db, sender)
    : sender;
  const recipientOwner = hasPrincipals
    ? propertyPrincipalForAvatar(db, recipient)
    : recipient;
  const eventSeq = fact({ db, now }, "society.item.offered", {
    target,
    members: [sender, recipient],
  });
  db.prepare("UPDATE entities SET version=version+1 WHERE id=?").run(item.id);
  db.prepare(
    `INSERT INTO society_gifts(id,item,sender,recipient,item_version,status,due_ms,root_seq)
     VALUES(?,?,?,?,?,'pending',?,?)`,
  ).run(
    target,
    item.id,
    senderOwner,
    recipientOwner,
    item.version + 1,
    now + 600_000,
    eventSeq,
  );
  return { target, eventSeq, version: 1 };
}
