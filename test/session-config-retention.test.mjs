import test from "node:test";
import {
  registerRetentionCases,
  runRetentionCase,
} from "./fixtures/session-config-retention.mjs";

registerRetentionCases("group:20000", true);

for (const [name, change] of [
  ["adding a group", (c) => c.agents[0].allow.groups.push("20002")],
  ["removing a different group", (c) => (c.agents[0].allow.groups = ["20000"])],
])
  for (const scope of ["group:20000", "private:30000"])
    test(`${name} keeps the active ${scope} session`, (t) =>
      runRetentionCase(t, change, true, scope, true));
