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
  hosting: "正在沏茶",
  brewing: "在换新茶",
  tidying: "在擦桌收盏",
  resting: "歇脚喝茶",
  strolling: "在街上散步",
  waiting: "在渡口候船",
  handoff: "在街口交班",
  watching: "在星台值守",
  stranded: "通路暂时不通",
};

export function buildNpcCardModel(world, place, id) {
  const location = world.places.find(({ npcs }) =>
    npcs?.some((npc) => npc.id === id),
  );
  const npc = location?.npcs.find((entry) => entry.id === id);
  if (!npc) return undefined;
  const local = location.id === place.id;
  const open =
    local && ["trade", "resting"].includes(npc.state) && !world.marketPaused;
  const trading = open && npc.offer?.sellable;
  const hold = npc.holds?.find(({ status }) => status === "held");
  const localState =
    id === "post-keeper"
      ? {
          watching: "在灯塔值守",
          hosting:
            npc.anchor === "bottle-shore" ? "在浅滩巡看" : "在邮局照看邮件",
        }[npc.state]
      : npc.visitId
        ? { hosting: "在岛上走走", leaving: "准备离港" }[npc.state]
        : undefined;
  const state =
    localState ??
    (npc.state === "trade" && npc.anchor === "tea-stall"
      ? "茶摊代售"
      : npc.state === "trade" && location.kind === "garden"
        ? "花园巡摊"
        : stateLabels[npc.state]);
  return {
    id,
    visitId: npc.visitId,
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
    snack: local ? npc.snack : undefined,
    bubble: local ? npc.bubble : undefined,
    journal: npc.journal,
    relationship: local ? npc.relationship : undefined,
    actions:
      npc.kind === "animal"
        ? {
            feed: local && npc.feedable && !world.marketPaused,
          }
        : {
            talk: local && npc.talkable && !world.marketPaused,
            ...(local && npc.snack && { taste: open && npc.snack.available }),
            ...(npc.offer && {
              ...(!npc.visitId && {
                reserve:
                  trading &&
                  !hold &&
                  !npc.holds?.some(({ status }) => status === "waiting"),
              }),
              buy: trading && npc.offer.quantity > 0,
              collect:
                local &&
                Boolean(hold) &&
                (open || (npc.state === "settling" && !world.marketPaused)),
            }),
          },
  };
}
