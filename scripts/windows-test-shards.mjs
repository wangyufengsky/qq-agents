import { globSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import weights from "./fixtures/windows-test-weights.json" with { type: "json" };
import { fullTestTier } from "./lib/test-tier.mjs";

const fileWeights = fullTestTier
  ? weights.full
  : { ...weights.full, ...weights.crossPlatform };

export function partitionWindowsTests(files = globSync("test/*.test.mjs")) {
  const shards = [[], [], [], []];
  // The fourth runner executes the native smoke outside both test slots.
  const load = [0, 0, 0, 2 * weights.nativeSmokeMs];
  const estimate = (file) => fileWeights[basename(file)] ?? weights.fallbackMs;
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
