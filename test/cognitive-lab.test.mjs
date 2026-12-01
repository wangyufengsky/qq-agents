import assert from "node:assert/strict";
import test from "node:test";
import { runCognitiveLab } from "../scripts/cognitive-lab.mjs";

test("Cognitive Lab persists justified revisions and resists recursive corroboration", async () => {
  assert.deepEqual(await runCognitiveLab(), {
    repeatedRoot: { rounds: 20, peak: 0.4, versions: 1 },
    reinterpretation: { confidence: 0.4, content: "仅暂定周六。" },
    unknownRoots: { confidence: 0.4, versions: 1 },
    selfLoop: 0.4,
    changedPreference: {
      content: "用户现在更喜欢咖啡。",
      confidence: 0.6,
      version: 2,
    },
    peerLoop: [0.4, 0.4],
    fiction: {
      labelled: true,
      rejected: "DREAM_EVIDENCE_NOT_FOUND",
      storedAsFact: false,
    },
    personal: 0.5,
    withdrawal: {
      initiallyVisible: true,
      denial: "DREAM_REFERENCE_UNAVAILABLE",
      status: "disputed",
      remainingText: 0,
    },
  });
});
