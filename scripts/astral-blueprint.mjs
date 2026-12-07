import { loadAstralContent } from "../src/gaia/astral-content.mjs";

const id = process.argv[2] ?? "tide-market";
const blueprint = loadAstralContent().blueprints.get(id);
if (!blueprint) throw Error("未知的星屿配置 ID");
console.log(JSON.stringify(blueprint));
