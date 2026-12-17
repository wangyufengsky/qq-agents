import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "../src/server.mjs";
import { config, fixture } from "./helpers.mjs";
import { validateConfig } from "../src/core/config.mjs";
import { sharedChromium, newTestPage } from "./fixtures/shared-chromium.mjs";

const browserForTest = sharedChromium(test);
test("an unsaved OpenCode selection reads its own model and effort without switching a DSH role", async (t) => {
  const browser = await browserForTest(t);
  if (!browser) return;
  const model = "opencode-go/flash";
  const { runtime } = fixture(t, {
    cfg: validateConfig({
      ...config(1),
      backends: [
        {
          id: "fixture",
          label: "Original",
          type: "dsh",
          dshMode: "cli",
          provider: "dsh-opencode-go",
          model: "flash",
          command: "fixture-dsh",
        },
        { id: "oc2", type: "opencode2", label: "OpenCode 2", model },
      ],
    }),
  });
  const calls = [];
  runtime.backendFactory = (c) => ({
    models: async () => {
      calls.push(c);
      if (c.type === "dsh")
        return [{ id: "flash", supportedReasoningEfforts: ["medium"] }];
      return [model, "opencode-go/other"].map((id) => ({
        id,
        supportedReasoningEfforts:
          id !== c.model
            ? []
            : id === model
              ? ["low", "high", "max", "default"]
              : ["medium"],
      }));
    },
    close: async () => {},
  });
  const token = randomBytes(32).toString("hex"),
    server = createServer({ runtime, token, allowLive: true }),
    port = await server.listen();
  t.after(() => server.close());
  const page = await newTestPage(t, browser);
  await page.addInitScript(
    (value) => sessionStorage.setItem("qq-unified-token", value),
    token,
  );
  await page.goto("http://127.0.0.1:" + port + "/?view=links");
  await page.locator('[data-do="edit-backend"][data-id="fixture"]').click();
  const form = page.locator("#edit-form"),
    field = (name) => form.locator('[name="' + name + '"]'),
    read = form.locator("[data-models-read]");
  const option = (v) => form.locator('[name=effort] option[value="' + v + '"]');
  await read.click();
  await form
    .locator('#backend-models option[value="flash"]')
    .waitFor({ state: "attached" });
  await field("type").selectOption("opencode2");
  assert.equal(
    await form.locator('#backend-models option[value="flash"]').count(),
    0,
  );
  assert.equal(await field("model").inputValue(), model);
  await read.click();
  await option("max").waitFor({ state: "attached" });
  assert.deepEqual(
    await field("effort")
      .locator("option")
      .evaluateAll((rows) => rows.map((item) => item.value)),
    ["", "low", "high", "max", "default"],
  );
  assert.equal(calls.at(-1).type, "opencode2");
  assert.equal(calls.at(-1).command, "opencode2");
  assert.equal(calls.at(-1).effort, "");
  await field("effort").selectOption("high");
  await field("model").fill("opencode-go/other");
  await field("model").blur();
  await option("medium").waitFor({ state: "attached" });
  assert.equal(await field("effort").inputValue(), "");
  assert.equal(calls.at(-1).model, "opencode-go/other");
  await field("type").selectOption("dsh");
  assert.equal(await field("model").inputValue(), "flash");
  assert.equal(await field("command").inputValue(), "fixture-dsh");
  assert.equal(runtime.config.backends[0].type, "dsh");
  assert.equal(runtime.config.agents[0].backendId, "fixture");
  await page.locator("#close-editor").click();
  await page.locator("[data-do=add][data-id=backends]").click();
  await field("type").selectOption("opencode2");
  await field("model").fill(model);
  await read.click();
  await option("high").waitFor({ state: "attached" });
  assert.equal(runtime.config.backends.length, 2);
  await page.locator("#close-editor").click();
  await page.goto("http://127.0.0.1:" + port + "/?view=agents");
  await page
    .locator('[data-do="edit-agent"][data-id="agent-0"]')
    .first()
    .click();
  await field("backendId").selectOption("oc2");
  await form.locator("[data-models]").click();
  await option("max").waitFor({ state: "attached" });
  assert.equal(calls.at(-1).model, model);
  await field("model").fill("opencode-go/other");
  await field("model").blur();
  await option("medium").waitFor({ state: "attached" });
  assert.equal(calls.at(-1).model, "opencode-go/other");
  assert.equal(runtime.config.agents[0].backendId, "fixture");
});
