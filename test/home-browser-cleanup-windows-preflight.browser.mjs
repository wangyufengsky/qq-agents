import { run } from "node:test";
import { spec } from "node:test/reporters";
import { fileURLToPath } from "node:url";

const name =
  "native owned browser tree cleans descendants on browser-exit-open-cdp";
const stream = run({
  files: [
    fileURLToPath(new URL("./home-browser-process.test.mjs", import.meta.url)),
  ],
  testNamePatterns: [`^${name}$`],
  timeout: 120_000,
});
let passed = false;
stream.on("test:pass", (data) => {
  // With no matching case, Node can still report a pass for the file itself.
  if (
    data.name === name &&
    data.details.type === "test" &&
    !data.skip &&
    !data.todo
  )
    passed = true;
});
stream.on("test:fail", () => {
  process.exitCode = 1;
});
for await (const line of stream.compose(spec)) process.stdout.write(line);
if (!passed) throw Error(`Required browser cleanup case did not pass: ${name}`);
