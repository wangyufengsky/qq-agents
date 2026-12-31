import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { config, fixture, FakeTransport } from "./helpers.mjs";
import { createServer } from "../src/server.mjs";
import { findScreenshotBrowser } from "../src/tools/public-screenshot.mjs";

// Real form validation and the authenticated console, entirely on a synthetic
// installation. No QQ or model processes are started during this exercise.
const cleanup = [],
  cfg = config(3);
cfg.globalPaused = true;
const { runtime } = fixture({ after: (fn) => cleanup.push(fn) }, { cfg });
let probes = 0;
runtime.transportFactory = () => {
  const t = new FakeTransport();
  t.gatewayInfo = {
    implementation: "LLBot",
    implementationVersion: "1.1.1",
    protocolVersion: "1.3",
    accountMatches: true,
  };
  t.connect = async () => {
    t.connected = true;
    probes++;
  };
  return t;
};
const token = "synthetic-milky-console";
const app = createServer({ runtime, token, allowLive: true });
const base = `http://127.0.0.1:${await app.listen()}`;
const browser = await chromium.launch({
  executablePath: findScreenshotBrowser(),
  headless: true,
});
try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 860 },
  });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(base + "/?view=links");
  await page.locator("#token").fill(token);
  await page.locator("#login-button").click();
  const add = page.locator('[data-do="add"][data-id="connections"]');
  await add.click();
  const form = page.locator("#edit-form");
  const field = (name) => form.locator('[name="' + name + '"]');
  assert.equal(await field("gateway").inputValue(), "milky");
  assert.equal(await field("satoriEnabled").isChecked(), false);
  assert.equal(await field("satoriTokenEnv").isDisabled(), true);
  assert.equal(await field("wsUrl").isVisible(), false);
  assert.equal(await field("wsUrl").isDisabled(), true);
  assert.equal(await field("deployment").isVisible(), false);
  assert.equal(await field("enabled").isChecked(), false);
  await field("gateway").selectOption("napcat");
  assert.equal(await field("satoriEnabled").isVisible(), false);
  assert.equal(await field("wsUrl").isVisible(), true);
  assert.equal(await field("deployment").isEnabled(), true);
  await page.locator("#close-editor").click();
  const edit = page.locator('[data-do="edit-connection"][data-id="qq-1"]');
  await edit.click();
  assert.equal(await field("gateway").inputValue(), "napcat");
  await field("gateway").selectOption("milky");
  assert.equal(await field("tokenEnv").inputValue(), "QQ_AGENTS_MILKY_A");
  const submit = form.locator('button[type="submit"]');
  const dialog = Promise.withResolvers();
  page.once("dialog", async (d) => {
    dialog.resolve(d.message());
    await d.accept();
  });
  await submit.click();
  await form.waitFor({ state: "hidden" });
  assert.match(await dialog.promise, /napcat → milky/);
  const c = runtime.connection("qq-1");
  assert.equal(c.gateway, "milky");
  assert.equal(c.wsUrl, undefined);
  assert.equal(c.messageIdNamespace, "milky");
  assert.equal(runtime.gatewayRoutes.manual("qq-1"), true);
  assert.equal(runtime.transports.has("qq-1"), false);
  assert.ok(runtime.transports.get("qq-0").connected);
  assert.ok(runtime.transports.get("qq-2").connected);
  const button = (action) =>
    page.locator('[data-do="' + action + '"][data-id="qq-1"]');
  await button("observe-connection").click();
  await page
    .getByText(/仅观察完成。LLBot/)
    .first()
    .waitFor();
  assert.equal(probes, 1);
  assert.equal(runtime.transports.has("qq-1"), false);
  await button("connect").click();
  await page.getByText("已接管", { exact: true }).first().waitFor();
  assert.equal(probes, 2);
  assert.equal(runtime.config.globalPaused, true);
  assert.equal(runtime.gatewayRoutes.manual("qq-1"), false);
  const primary = runtime.transports.get("qq-1");
  let online = false;
  primary.configureSatori = (options) => {
    primary.satori = options
      ? {
          status: { verified: false },
          loginState: { online, checkedAt: Date.now() },
          async checkLogin() {
            this.loginState = { online, checkedAt: Date.now() };
          },
        }
      : undefined;
  };
  await page.setViewportSize({ width: 375, height: 800 });
  await edit.click();
  await field("satoriEnabled").check();
  await field("satoriPort").fill("5601");
  await field("satoriTokenEnv").fill("QQ_TEST_SUPPLEMENT_A");
  assert.ok(await form.evaluate((e) => e.scrollWidth <= e.clientWidth + 2));
  await submit.click();
  await form.waitFor({ state: "hidden" });
  assert.deepEqual(runtime.connection("qq-1").satori, {
    port: 5601,
    tokenEnv: "QQ_TEST_SUPPLEMENT_A",
  });
  const card = page
    .locator(".link-card")
    .filter({ has: button("check-login") });
  await card.getByText("QQ 离线", { exact: true }).waitFor();
  assert.ok(await card.evaluate((e) => e.scrollWidth <= e.clientWidth + 2));
  let restarts = 0;
  runtime.connectionRecovery.login.manager = {
    bound: () => true,
    async restart(c, current, dispatched) {
      assert.equal(c.id, "qq-1");
      assert.ok(current());
      dispatched();
      restarts++;
      return true;
    },
  };
  await button("check-login").click();
  await page
    .getByText(/持续离线时自动恢复此实例/)
    .first()
    .waitFor();
  page.once("dialog", (dialog) => dialog.accept());
  await button("reconnect").click();
  await page
    .getByText(/已请求重启该实例，等待登录/)
    .first()
    .waitFor();
  assert.equal(restarts, 1);
  assert.ok(runtime.transports.get("qq-0").connected);
  assert.ok(runtime.transports.get("qq-2").connected);
  online = true;
  await button("check-login").click();
  await card.getByText("QQ 在线", { exact: true }).waitFor();
  assert.ok(await button("reconnect").isEnabled());
  assert.equal(runtime.transports.get("qq-1"), primary);
  await edit.click();
  assert.equal(await field("satoriPort").inputValue(), "5601");
  assert.equal(
    await field("satoriTokenEnv").inputValue(),
    "QQ_TEST_SUPPLEMENT_A",
  );
  await field("satoriEnabled").uncheck();
  await submit.click();
  await form.waitFor({ state: "hidden" });
  assert.equal(runtime.connection("qq-1").satori, undefined);
  assert.equal(runtime.transports.get("qq-1"), primary);
  assert.equal(probes, 2);
  await add.click();
  assert.equal(await field("tokenEnv").inputValue(), "QQ_AGENTS_MILKY_B");
  assert.equal(await field("httpUrl").inputValue(), "http://127.0.0.1:3011");
  assert.equal(
    await form.evaluate((e) => e.scrollWidth <= e.clientWidth + 2),
    true,
  );
  await page.locator("#close-editor").click();
  const mem = runtime.memory.bind("agent-1");
  const conversation = "group:20000";
  mem.reserveDelivery("example", conversation, { type: "image" });
  mem.completeDelivery("example", "unknown", "19");
  for (const [suffix, kind] of [
    ["receipt", "message.gateway-receipt"],
    ["partial", "message.gateway-partial"],
  ]) {
    mem.append({
      dedupe: "send:example:" + suffix,
      conversation,
      connectionId: "qq-1",
      kind,
      status: "unknown",
      direction: "internal",
      payload: {
        reason: "MILKY_CONTENT_PARTIAL",
        missing: ["image"],
        messageNamespace: "milky",
      },
    });
  }
  await page.goto(base + "/?view=overview");
  const review = page.locator("#unresolved-deliveries");
  await review.getByText(/消息序号 19 已发出部分内容，缺少图片/).waitFor();
  assert.equal(
    await review.getByRole("button", { name: "确认未发出" }).count(),
    0,
  );
  assert.equal(
    await review.getByRole("button", { name: "已核对完整内容" }).count(),
    1,
  );
  assert.deepEqual(errors, []);
  console.log(
    "Milky console: switch, observe, takeover, independent defaults mobile form and partial receipt passed",
  );
} finally {
  await browser.close();
  await app.close();
  for (const fn of cleanup.reverse()) await fn();
}
