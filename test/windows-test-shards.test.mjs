import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import test from "node:test";
import { partitionWindowsTests } from "../scripts/windows-test-shards.mjs";

test("Windows shards cover every test file exactly once, including new files", () => {
  const expected = readdirSync(new URL(".", import.meta.url), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mjs"))
    .map((entry) => `test/${entry.name}`)
    .sort();
  const shards = partitionWindowsTests();
  assert.equal(shards.length, 4);
  assert.ok(shards.every((files) => files.length));
  assert.deepEqual(
    shards
      .flat()
      .map((file) => file.replaceAll("\\", "/"))
      .sort(),
    expected,
  );

  const added = [...expected, "test/future-test-file.test.mjs"];
  const repartitioned = partitionWindowsTests(added);
  assert.deepEqual(repartitioned.flat().sort(), [...added].sort());
  assert.deepEqual(repartitioned, partitionWindowsTests(added.reverse()));

  const first = execFileSync(
    process.execPath,
    ["scripts/windows-test-shards.mjs", "1"],
    { encoding: "utf8" },
  );
  assert.deepEqual(
    first.trimEnd().split(/\r?\n/),
    shards[0].map((file) => file.replaceAll("\\", "/")),
  );
});
