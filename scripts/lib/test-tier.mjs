const tier = process.env.QQ_TEST_TIER ?? "full";
if (tier !== "full" && tier !== "cross-platform")
  throw Error("QQ_TEST_TIER must be full or cross-platform");

export const fullTestTier = tier === "full";
