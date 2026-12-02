import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { temp } from "./helpers.mjs";

test(
  "the packed application starts without examples, preserves existing config, and shuts down cleanly",
  // The archive includes the original desktop animation sheets on every platform.
  { timeout: 120000 },
  async (t) => {
    const root = temp(t);
    const source = fileURLToPath(new URL("..", import.meta.url));
    // npm is npm.cmd on Windows, which execFile cannot start without a shell;
    // `npm test` sets npm_execpath to the CLI script, run that with node.
    const npm = process.env.npm_execpath
      ? [process.execPath, [process.env.npm_execpath]]
      : ["npm", []];
    const [packed] = JSON.parse(
      execFileSync(
        npm[0],
        [
          ...npm[1],
          "pack",
          "--ignore-scripts",
          "--json",
          "--pack-destination",
          root,
          "--cache",
          path.join(root, "npm-cache"),
        ],
        { cwd: source, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    );
    assert(
      packed.files.every(
        (entry) => !/^(examples|outputs|\.runtime|test)\//.test(entry.path),
      ),
    );
    execFileSync("tar", ["-xzf", path.join(root, packed.filename), "-C", root]);
    const app = path.join(root, "package"),
      data = path.join(root, "data");
    fs.symlinkSync(
      path.join(source, "node_modules"),
      path.join(app, "node_modules"),
      // A junction needs no privilege on Windows; the type is ignored elsewhere.
      "junction",
    );
    for (let boot = 0; boot < 2; boot++) {
      const child = spawn(
        process.execPath,
        ["src/main.mjs", "--data", data, "--port", "0"],
        { cwd: app, stdio: ["ignore", "pipe", "pipe"] },
      );
      const exited = once(child, "exit");
      let output = "",
        errors = "";
      const ready = new Promise((resolve) => {
        child.stdout.on("data", (chunk) => {
          output += chunk;
          const url = output.match(
            /QQ Agents: (http:\/\/127\.0\.0\.1:\d+) \|/,
          )?.[1];
          if (url) resolve(url);
        });
      });
      child.stderr.on("data", (chunk) => {
        errors += chunk;
      });
      t.after(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      });
      // Readiness is an event; the existing test deadline bounds a stalled boot.
      const url = await Promise.race([
        ready,
        exited.then(([code, signal]) => {
          throw Error(
            `package exited before ready (code=${code}, signal=${signal}): ${errors}`,
          );
        }),
      ]);
      const token = fs
        .readFileSync(path.join(data, "admin-token"), "utf8")
        .trim();
      const response = await fetch(url + "/api/status", {
        headers: { "x-admin-token": token },
      });
      assert.equal(response.status, 200);
      const status = await response.json();
      assert.equal(status.mode, "isolated");
      assert.equal(status.globalPaused, true);
      assert(status.connections.every((c) => !c.connected));
      assert.equal((await fetch(url)).status, 200);
      const pet = await fetch(url + "/home-space/pet-assets/fish/idle.webp");
      assert.equal(pet.status, 200);
      assert.equal(pet.headers.get("content-type"), "image/webp");
      const catalog = await fetch(url + "/home-space/pet-assets/catalog.json");
      const { packs } = await catalog.json();
      const idle = packs.fish.actions.find(
        (clip) => clip.name === packs.fish.idle,
      );
      const sheet = await fetch(url + idle.url, { method: "HEAD" });
      assert.equal(sheet.status, 200);
      assert.ok(Number(sheet.headers.get("content-length")) > 0);
      const desktop = await fetch(url + "/api/desktop-home", {
        headers: { "x-admin-token": token },
      });
      assert.equal(desktop.status, 200);
      assert.deepEqual(await desktop.json(), {
        enabled: false,
        canLaunch: ["darwin", "win32"].includes(process.platform),
        window: "idle",
      });
      child.kill("SIGTERM");
      const [code] = await exited;
      if (process.platform === "win32") {
        // Windows cannot signal another process: kill() terminates it at once,
        // so the clean-shutdown path is covered on POSIX only. Remove the lock
        // the way an administrator would before starting again.
        fs.rmSync(path.join(data, "process.lock"), { force: true });
      } else {
        assert.equal(code, 0);
        assert(!fs.existsSync(path.join(data, "process.lock")));
      }
      const file = path.join(data, "config.json"),
        config = JSON.parse(fs.readFileSync(file));
      if (boot === 0) {
        config.agents[0].name = "Synthetic persisted identity";
        fs.writeFileSync(file, JSON.stringify(config));
      } else
        assert.equal(config.agents[0].name, "Synthetic persisted identity");
    }
  },
);
