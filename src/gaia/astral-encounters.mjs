// @ts-check
import { DAY, HOUR } from "./ecology-cultivated.mjs";

/** @typedef {{id:string,label:string,kind:string,sprite?:string,traits:readonly string[]}} Neighbor */
/** @typedef {{id:string,place_id:string,anchor:string,seq:number|null,at:number|null}} Present */
/** @typedef {{first:Present,second:Present,meeting:string,count:number,featured:boolean}} Pair */

/** @param {number} count */
export function familiarity(count) {
  return count >= 6 ? 2 : count >= 2 ? 1 : 0;
}

// Pick one exchange per place without changing the order of the underlying
// meetings. Everyone still remembers everyone they actually met.
/** @param {import("node:sqlite").DatabaseSync} db @param {Present[]} present @param {number} at */
export function meetingPairs(db, present, at) {
  const recorded = db.prepare(
    "SELECT 1 FROM events WHERE type='astral.npc-met' AND json_extract(payload,'$.meeting')=?",
  );
  const previous = db.prepare(
    "SELECT interactions,last_at FROM astral_npc_kinship WHERE npc_id=? AND owner=?",
  );
  /** @type {Pair[]} */
  const pairs = [];
  /** @type {Map<string,Pair[]>} */
  const greetings = new Map();
  for (const [index, first] of present.entries()) {
    for (const second of present.slice(index + 1)) {
      if (
        first.place_id !== second.place_id ||
        first.anchor !== second.anchor ||
        (first.at !== at && second.at !== at)
      )
        continue;
      const meeting = JSON.stringify([
        first.id,
        first.seq,
        second.id,
        second.seq,
      ]);
      if (recorded.get(meeting)) continue;
      const prior = previous.get(first.id, "npc:" + second.id);
      const pair = {
        first,
        second,
        meeting,
        count: Number(prior?.interactions ?? 0) + 1,
        featured: false,
      };
      pairs.push(pair);
      if (prior && at - Number(prior.last_at) < HOUR / 2) continue;
      const choices = greetings.get(first.place_id) ?? [];
      choices.push(pair);
      greetings.set(first.place_id, choices);
    }
  }
  // Rotate the spotlight when the same crowd meets at the same hour every day.
  for (const choices of greetings.values()) {
    choices[Math.floor(at / DAY) % choices.length].featured = true;
  }
  return pairs;
}

/** @param {Neighbor} who @param {string} text @param {string} [gesture] */
function beat(who, text, gesture = "nod") {
  return { id: who.id, label: who.label, text, gesture };
}

/** @typedef {{rain?:boolean,fog:boolean,handoff:boolean,anchor:string,spot:string}} Scene */

/** @param {Neighbor} who @param {number} level @param {number} turn @param {Scene} scene */
function animal(who, level, turn, scene) {
  const close = level === 2;
  const odd = turn % 2;
  switch (who.sprite) {
    case "tail-bird":
      return beat(
        who,
        [
          "歪着脑袋，远远打量。",
          odd ? "听见脚步声，探头瞧了瞧。" : "认出了熟面孔，抖抖尾羽。",
          scene.rain
            ? "甩掉羽尖的雨珠，跳了两下。"
            : [
                "蹦了两下，歪过头看着老朋友。",
                "扑棱一下，往跟前跳了两步。",
                "尾羽一翘，轻快地蹦了两下。",
              ][turn % 3],
        ][level],
        close ? "hop" : "nod",
      );
    case "shell-gull":
      return beat(
        who,
        [
          "收起翅膀，侧过头来。",
          "抖了抖翅膀，挪近了一点。",
          odd ? "拍了两下翅膀，轻快地跳过来。" : "跳到近前，欢快地扇了扇翅膀。",
        ][level],
        close ? "hop" : "lean",
      );
    case "tide-crab":
      return beat(
        who,
        [
          "缩了缩钳子，横挪半步。",
          "挥了挥小钳子。",
          odd ? "横着挪近，举起两只小钳子。" : "大方地横挪过来，钳尖碰了碰。",
        ][level],
        "lean",
      );
    case "warm-cat":
      return beat(
        who,
        [
          "竖起耳朵，悄悄打量。",
          "慢慢眨眼，尾巴尖弯了弯。",
          odd ? "尾巴一翘，凑过来蹭了蹭。" : "眯起眼睛，亲昵地挨了过来。",
        ][level],
        close ? "lean" : "nod",
      );
    default:
      return beat(
        who,
        ["探头看了一眼。", "认出了熟悉的脚步声。", "亲热地凑了过来。"][level],
        "lean",
      );
  }
}

/** @param {Neighbor} who */
function initiative(who) {
  if (who.kind === "animal") return -2;
  if (who.traits.includes("warm")) return 2;
  if (who.traits.includes("quiet")) return -1;
  return who.traits.includes("curious") ? 1 : 0;
}

/** @param {Neighbor} who @param {Neighbor} creature @param {number} level @param {number} turn @param {Scene} scene */
function greetAnimal(who, creature, level, turn, scene) {
  const quiet = who.traits.includes("quiet");
  if (creature.id === "tail-bird" && scene.anchor === "old-elm") {
    if (scene.rain)
      return quiet
        ? "朝榆树那边望去，听雨打在叶子上。"
        : "「树叶底下淋不着吧？」";
    if (quiet)
      return [
        "在榆树下停步，轻轻抬起头。",
        turn % 2 ? "朝熟悉的小身影点了点头。" : "朝榆树那边轻轻挥手。",
        [
          "抬手轻叩两下树干，等它回应。",
          "「今天也在等我呀？」",
          "仰头笑了，轻轻吹了声口哨。",
        ][turn % 3],
      ][level];
  }
  if (quiet)
    return [
      "停下脚步，安静地望过去。",
      "放轻脚步，朝它点点头。",
      "笑着伸手，等它自己靠近。",
    ][level];
  return [
    "「别怕，慢慢来。」",
    turn % 2 ? "「又遇见你啦！」" : "「还认得我吗？」",
    turn % 2 ? "「老朋友，今天也来啦！」" : "「又是你这个小家伙呀。」",
  ][level];
}

// Keep questions paired with a fitting answer. A quiet neighbor can answer
// with a gesture instead, especially on the first few meetings.
/** @param {Neighbor} who @param {number} level @param {number} turn @param {Scene} scene */
function exchange(who, level, turn, scene) {
  const traits = who.traits;
  const odd = turn % 2;
  if (scene.handoff)
    return [
      ["「晚上好，路上当心。」", "「你也是，慢走。」"],
      ["「又到交班的时候啦。」", "「是啊，天一暗就碰上了。」"],
      odd
        ? ["「老伙计，今晚也辛苦啦。」", "「明天街口见。」"]
        : ["「一看见你，就知道该换班了。」", "「今天咱俩又一样准时。」"],
    ][level];
  if (scene.rain)
    return [
      [
        traits.includes("pessimistic")
          ? "「这雨，怕是一时停不了。」"
          : "「雨天脚下滑，当心。」",
        "「嗯，你也小心。」",
      ],
      ["「又赶上雨了，没淋着吧？」", "「还好，你呢？」"],
      odd
        ? ["「老朋友，听听今天的雨声。」", "「像有人在敲小鼓。」"]
        : ["「隔着雨帘都能认出你。」", "「你那声招呼我也认得。」"],
    ][level];
  if (scene.fog)
    return [
      ["「雾这么浓，慢些走。」", "点头道谢。"],
      ["「隔着雾也认得你了。」", "「我也在猜你呢。」"],
      ["「雾里一听脚步就知道是你。」", "「瞒不过你。」"],
    ][level];
  if (traits.includes("quiet"))
    return [
      ["略一点头，算是打了招呼。", "微笑着回礼。"],
      ["认出对方，笑着颔首。", "笑着挥了挥手。"],
      ["「远远就认出你了。」", "「我也是。」"],
    ][level];
  if (traits.includes("warm")) {
    if (scene.anchor === "tea-stall" && level === 2)
      return odd
        ? ["「老位置，来歇歇脚？」", "「好，刚好歇一会儿。」"]
        : ["「来啦？这边坐！」", "「还是这儿坐着舒服。」"];
    return [
      ["「头一回见，你好呀！」", "「你好呀！」"],
      ["「好巧，又见面啦！」", "「可不是嘛！」"],
      odd
        ? ["「老朋友，今天过得怎么样？」", "「遇见你就更好了。」"]
        : ["「这脚步声，一听就是你！」", "「下回我再走轻点。」"],
    ][level];
  }
  if (traits.includes("curious"))
    return [
      ["「你好呀，也来逛逛？」", "笑着点了点头。"],
      ["「今天路上有什么新鲜事？」", "「最巧的就是又碰到你。」"],
      ["「猜猜我刚才想到谁？」", "「总不会是我吧？」"],
    ][level];
  if (traits.includes("meticulous"))
    return [
      ["停下脚步，端端正正地问了好。", "微笑着回礼。"],
      ["「又碰面了，真巧。」", "「真有缘。」"],
      ["「老朋友，咱们总能碰上。」", "「都快成约好的了。」"],
    ][level];
  return [
    ["「你好，初次见面。」", "「你好呀！」"],
    ["「又碰上啦！」", "笑着挥了挥手。"],
    odd
      ? ["「老朋友，今天可好？」", "「挺好，见到你就开心。」"]
      : ["笑着朝老朋友招了招手。", "也抬起手，隔空击了个掌。"],
  ][level];
}

/** @param {Neighbor} a @param {Neighbor} b @param {number} count @param {Scene} scene */
export function encounter(a, b, count, scene) {
  const level = familiarity(count);
  const priority = initiative(a) - initiative(b);
  const [first, second] =
    priority < 0 || (priority === 0 && count % 2 === 0) ? [b, a] : [a, b];
  const { spot, anchor } = scene;
  if (second.kind === "animal") {
    const lead =
      first.kind === "animal"
        ? animal(first, level, count, scene)
        : beat(first, greetAnimal(first, second, level, count, scene), "lean");
    return { spot, anchor, lead, reply: animal(second, level, count, scene) };
  }
  const [line, answer] = exchange(first, level, count, scene);
  const response = second.traits.includes("quiet")
    ? [
        "轻轻点头，往旁边让了半步。",
        "点头致意，嘴角带了点笑。",
        count % 2 ? answer : "笑了，抬手回了个熟悉的招呼。",
      ][level]
    : answer;
  const lead = beat(
    first,
    line,
    first.traits.includes("warm") ? "lean" : "nod",
  );
  return { spot, anchor, lead, reply: beat(second, response) };
}
