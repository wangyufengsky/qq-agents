import { globSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import weights from "./fixtures/windows-test-weights.json" with { type: "json" };

const fallbackMs = 6300; // Median measured file in the #547 Ready run.
const nativeSmokeMs = 32_000; // The fourth runner executes this outside both test slots.

export function partitionWindowsTests(files = globSync("test/*.test.mjs")) {
  const shards = [[], [], [], []];
  const load = [0, 0, 0, 2 * nativeSmokeMs];
  const estimate = (file) => weights[basename(file)] ?? fallbackMs;
  const ordered = [...files].sort().sort((a, b) => estimate(b) - estimate(a));
  for (const file of ordered) {
    const shard = load.indexOf(Math.min(...load));
    load[shard] += estimate(file);
    shards[shard].push(file);
  }
  return shards;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const files = partitionWindowsTests()[Number(process.argv[2]) - 1];
  if (!files?.length)
    throw Error("Expected a nonempty Windows shard from 1 to 4");
  console.log(files.map((file) => file.replaceAll("\\", "/")).join("\n"));
}
