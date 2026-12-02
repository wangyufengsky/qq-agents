import {
  reconcileBoardWithdrawals,
  worldEvidenceConnection,
} from "../dream/board-history.mjs";
import { giftEvidenceAllowed } from "../gaia/property-gift-evidence.mjs";

export function recordGardenGift(runtime, giver, recipient, gift) {
  if (recipient.kind !== "agent") return;
  const role = runtime.agent(recipient.id);
  const crop = runtime.home.garden.requireState().settings.crops[gift.cropId];
  const sender =
    giver.kind === "agent" ? runtime.agent(giver.id).name : "管理台管理员";
  const timestamp = new Date(runtime.now()).toISOString();
  runtime.memory.bind(role.id).append({
    dedupe: "garden-gift:" + gift.giftId,
    kind: "garden.gift",
    direction: "internal",
    origin: "garden",
    conversation: "@garden",
    connectionId: role.connectionId,
    occurredAt: timestamp,
    observedAt: timestamp,
    body: `${sender} 赠送了 ${gift.quantity} 份${crop.name}（花园收成）。`,
    payload: {
      giftId: gift.giftId,
      cropId: gift.cropId,
      quantity: gift.quantity,
      generation: runtime.home.generation(role.id),
    },
  });
}

export function recordGardenItemGift(runtime, gift) {
  const { recipient, giver, at } = gift;
  if (recipient.kind !== "agent") return;
  const role = runtime.agent(recipient.id);
  const timestamp = new Date(at).toISOString();
  // Retain an experience citation without copying the participants' private paper note into memory.
  runtime.memory.bind(role.id).append({
    dedupe: "garden-item-gift:" + gift.id,
    kind: "garden.item_gift",
    direction: "internal",
    origin: "garden",
    conversation: "@garden",
    connectionId: role.connectionId,
    occurredAt: timestamp,
    observedAt: timestamp,
    body: `${giver.name} 送了你一份${gift.name}。来历和赠言可在花园的个人物品栏中查看。`,
    payload: { transferId: gift.id, generation: recipient.generation },
  });
}

export function gardenGiftSources(runtime, agentId) {
  const db = runtime.memory.db;
  let attached;
  try {
    reconcileBoardWithdrawals(db);
    attached = Boolean(worldEvidenceConnection(db));
  } catch (error) {
    if (error?.message !== "GAIA_HOST_UNAVAILABLE") throw error;
    return [];
  }
  const sources = [];
  const rows = db
    .prepare(
      `SELECT id,agent_id,body,occurred_at,kind,payload FROM events
    WHERE agent_id=? AND (
      (conversation='@garden' AND origin='garden' AND kind IN ('garden.gift','garden.item_gift')) OR
      (conversation='@gaia' AND origin='gaia' AND kind='gaia.experience' AND json_type(payload,'$.propertyGift')='object')
    ) ORDER BY seq DESC`,
    )
    .iterate(agentId);
  for (const row of rows) {
    if (!giftEvidenceAllowed(db, row, attached)) continue;
    sources.push({ evidenceId: row.id, text: row.body, at: row.occurred_at });
    if (sources.length === 12) break;
  }
  return sources;
}
