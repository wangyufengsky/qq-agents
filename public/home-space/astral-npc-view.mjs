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
      : id === "spring-keeper"
        ? {
            hosting: "在汤池照看热泉",
            brewing: "在汤屋温姜茶",
            strolling: "到茶摊歇脚聊天",
          }[npc.state]
        : id === "book-mender"
          ? {
              hosting:
                npc.anchor === "drying-rack"
                  ? "在晾书架晒旧页"
                  : "在船舱修补书页",
              strolling: "到邮局打听新故事",
            }[npc.state]
          : id === "glass-artisan"
            ? {
                trade: "窑炉旁明码标价",
                settling: "清点窑火与花籽",
              }[npc.state]
            : id === "shell-elder"
              ? {
                  watching: "在海螺亭听夜潮",
                  hosting:
                    npc.anchor === "tide-pool"
                      ? "在潮池边拾贝"
                      : "在海螺亭歇脚",
                  strolling: "在浅滩看漂流瓶",
                }[npc.state]
              : id === "meadow-farmer"
                ? {
                    trade: "风车旁晾晒薄荷籽",
                    settling: "扎紧花束清点账本",
                    strolling: "到宿街街口吹晚风",
                  }[npc.state]
                : id === "warm-cat"
                  ? {
                      roost: "趴在暖石上打盹",
                      forage: "慢悠悠晒太阳讨薄荷",
                    }[npc.state]
                  : id === "shell-gull"
                    ? {
                        roost: "停在船桅上歇羽",
                        forage: "歪头等着小萝卜",
                      }[npc.state]
                    : id === "tide-crab"
                      ? {
                          roost: "躲在石窝里吐泡泡",
                          forage: "在潮池边横着巡逻",
                        }[npc.state]
                      : npc.visitId
                        ? { hosting: "在岛上走走", leaving: "准备离港" }[
                            npc.state
                          ]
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
    soak: local ? npc.soak : undefined,
    browse: local ? npc.browse : undefined,
    listen: local ? npc.listen : undefined,
    feedFood: local ? npc.feedFood : undefined,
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
            ...(local &&
              npc.soak && { soak: npc.soak.available && !world.marketPaused }),
            ...(local &&
              npc.browse && {
                browse: npc.browse.available && !world.marketPaused,
              }),
            ...(local &&
              npc.listen && {
                listen: npc.listen.available && !world.marketPaused,
              }),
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
