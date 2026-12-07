export const npcIllustrations = new Set([
  "merchant-illustration",
  "tail-bird-illustration",
]);

const stateLabels = {
  trade: "营业中",
  settling: "黄昏清点",
  closed: "已打烊",
  walking: "在路上",
  forage: "正在觅食",
  roost: "在树梢歇息",
};

export function buildNpcCardModel(world, place, id) {
  const location = world.places.find(({ npcs }) =>
    npcs?.some((npc) => npc.id === id),
  );
  const npc = location?.npcs.find((entry) => entry.id === id);
  if (!npc) return undefined;
  const local = location.id === place.id;
  const open = local && npc.state === "trade" && !world.marketPaused;
  const trading = open && npc.offer?.sellable;
  const hold = npc.holds?.find(({ status }) => status === "held");
  const state =
    npc.state === "trade" && npc.anchor === "tea-stall"
      ? "避雨代售"
      : npc.state === "trade" && location.kind === "garden"
        ? "花园巡摊"
        : stateLabels[npc.state];
  return {
    id,
    label: npc.label,
    state,
    placeId: location.id,
    location: location.name,
    local,
    sign: npc.offer
      ? place.shops?.find((shop) => shop.id === id)?.text
      : undefined,
    holds: npc.holds,
    offer: local ? npc.offer : undefined,
    bubble: local ? npc.bubble : undefined,
    familiarity: local ? npc.familiarity : undefined,
    actions:
      npc.kind === "animal"
        ? {
            feed:
              local &&
              location.kind === "garden" &&
              npc.state === "forage" &&
              !world.marketPaused,
          }
        : {
            talk:
              local &&
              ["trade", "settling", "walking"].includes(npc.state) &&
              !world.marketPaused,
            reserve:
              trading &&
              !hold &&
              !npc.holds?.some(({ status }) => status === "waiting"),
            buy: trading && npc.offer.quantity > 0,
            collect:
              local &&
              Boolean(hold) &&
              (open || (npc.state === "settling" && !world.marketPaused)),
          },
  };
}
