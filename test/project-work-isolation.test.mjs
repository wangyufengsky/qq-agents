import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { installedProjectWork } from "../src/backends/project-work-isolation.mjs";

test(
  "installed work refuses a replacement Docker engine and rechecks the recorded DSH process after restart",
  {
    skip:
      process.platform !== "darwin" ||
      process.arch !== "arm64" ||
      process.getuid() === 0,
  },
  async (t) => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "qq-work-isolation-")),
    );
    const engine = path.join(root, "engine"),
      log = path.join(root, "commands");
    const processFile = path.join(root, "model.pid");
    const image =
      "sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
    const socket = path.join("/tmp", "pw-test-" + randomUUID() + ".sock");
    const server = (await import("node:net")).createServer();
    await new Promise((resolve) => server.listen(socket, resolve));
    let bridge, modelSocket, pid;
    t.after(async () => {
      if (pid)
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* Fixture exited. */
        }
      bridge?.kill("SIGKILL");
      if (modelSocket) fs.rmSync(modelSocket, { force: true });
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const script = (name, body) => {
      const file = path.join(root, name);
      fs.writeFileSync(file, `#!${process.execPath}\n` + body, { mode: 0o700 });
      return file;
    };
    const docker = script(
      "fixture-docker",
      `
const fs = require("node:fs"), args = process.argv.slice(4);
fs.appendFileSync(${JSON.stringify(log)}, args[0] + "\\n");
if (args[0] === "info") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(engine)}, "utf8") + (args.at(-1).includes("OSType") ? " linux aarch64" : ""));
} else if (args[0] === "image") {
  console.log(JSON.stringify([{Id:${JSON.stringify(image)},Os:"linux",Architecture:"arm64",Config:{}}]));
} else if (args[0] === "create") {
  console.log("a".repeat(64));
} else if (!["ps", "start"].includes(args[0])) {
  process.exitCode = 1;
}
`,
    );
    const native = script(
      "fixture-dsh",
      `
if (process.argv[2] === "--version") console.log("0.2.2-rc.5");
else {
  require("node:fs").writeFileSync(${JSON.stringify(processFile)}, String(process.pid));
  console.log("http://127.0.0.1:12345/?token=fixture-token");
  setInterval(() => {}, 1000);
}
`,
    );
    const profile = path.join(root, "project-work-models", "role");
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(profile, "api-key"), "fixture", { mode: 0o600 });
    const backend = {
      id: "backend",
      type: "dsh",
      provider: "deepseek-official",
      model: "deepseek-flash",
    };
    fs.writeFileSync(
      path.join(root, "project-work.json"),
      JSON.stringify({
        docker,
        socket,
        engine: "engine-original",
        image,
        roles: {
          role: {
            type: backend.type,
            backendId: backend.id,
            provider: backend.provider,
            model: backend.model,
            command: native,
          },
        },
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(engine, "engine-original");
    const old = installedProjectWork(root);
    const qualification = old.qualify(backend, { id: "role" });
    const target = {
      agentId: "role",
      backend: "dsh",
      workId: randomUUID(),
      attempt: 1,
      executionOwner: qualification.executionOwner,
    };
    const cwd = path.join(root, target.workId, "files");
    fs.mkdirSync(cwd, { recursive: true });

    fs.writeFileSync(engine, "engine-replacement");
    await assert.rejects(
      old.open(target, cwd, AbortSignal.timeout(5000)),
      /PROJECT_WORK_BACKEND_UNSUPPORTED/,
    );
    assert.equal(
      await old.stopAndVerify(target, AbortSignal.timeout(5000)),
      false,
    );
    assert.doesNotMatch(fs.readFileSync(log, "utf8"), /^(create|ps|rm)$/m);

    fs.writeFileSync(engine, "engine-original");
    const module = new URL(
      "../src/backends/project-work-isolation.mjs",
      import.meta.url,
    );
    bridge = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
import { installedProjectWork } from ${JSON.stringify(module.href)};
const work = installedProjectWork(${JSON.stringify(root)});
await work.open(${JSON.stringify(target)}, ${JSON.stringify(cwd)}, AbortSignal.timeout(5000));
console.log("fixture admitted");
`,
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const [started] = await once(bridge.stdout, "data", {
      signal: AbortSignal.timeout(8000),
    });
    assert.match(String(started), /fixture admitted/);
    pid = Number(fs.readFileSync(processFile, "utf8"));
    const workspace = path.join(profile, target.workId);
    const [patch] = fs.readdirSync(workspace);
    modelSocket = JSON.parse(fs.readFileSync(path.join(workspace, patch)))[0]
      .config.runnerCommand[3];
    const bridgeExit = once(bridge, "exit");
    bridge.kill("SIGKILL");
    await bridgeExit;
    bridge = undefined;
    const reopened = installedProjectWork(root);
    assert.equal(
      await reopened.stopAndVerify(target, AbortSignal.timeout(5000)),
      false,
    );
    assert.doesNotThrow(() => process.kill(pid, 0));
    process.kill(pid, "SIGTERM");
    for (let i = 0; i < 50; i++) {
      await delay(20);
      try {
        process.kill(pid, 0);
      } catch {
        pid = undefined;
        break;
      }
    }
    assert.equal(pid, undefined);
    assert.equal(
      await reopened.stopAndVerify(target, AbortSignal.timeout(5000)),
      true,
    );

    const receipts = path.join(root, "project-work-models", ".executions");
    const [receipt] = fs.readdirSync(receipts);
    fs.unlinkSync(path.join(receipts, receipt));
    assert.equal(
      await reopened.stopAndVerify(target, AbortSignal.timeout(5000)),
      false,
    );
  },
);
