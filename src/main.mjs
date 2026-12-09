import {
  attachManagedUpdates,
  assertManagedOwner,
} from "./updates/managed-client.mjs";
import { ReleaseUpdates } from "./updates/releases.mjs";
import { Diagnostics } from "./core/diagnostics.mjs";
import { MessageTiming } from "./core/message-timing.mjs";
import { FrameworkKnowledge } from "./core/framework-knowledge.mjs";
import {
  acquireProcessLock,
  ProcessLifecycle,
} from "./core/process-lifecycle.mjs";
import { FileStore } from "./tools/files.mjs";
import { loadGithubCredentials } from "./github/credentials.mjs";
import fs from "node:fs";
import path from "node:path";
import { isIP } from "node:net";
import { randomBytes } from "node:crypto";
import { writeRelayToken } from "./core/relay-auth.mjs";
import { defaultConfig } from "./core/default-config.mjs";
import { ConfigStore } from "./core/config.mjs";
import { MemoryStore } from "./memory/store.mjs";
import { MediaAssetStore } from "./multimodal/asset-store.mjs";
import { Runtime } from "./core/runtime.mjs";
import { BackendRegistry } from "./backends/index.mjs";
import { installedProjectWork } from "./backends/project-work-isolation.mjs";
import { DesktopLauncher } from "./home/desktop-launcher.mjs";
import { createDesktopRoomHost } from "./home/desktop-host.mjs";
import { writeDesktopToken } from "./home/desktop-auth.mjs";
import { createServer } from "./server.mjs";
import { Lifecycle } from "./transport/lifecycle.mjs";
import { VoiceStore } from "./tools/voice.mjs";
import { applyLocalSecrets } from "./core/local-secrets.mjs";
import { selectedWorldPaths, checkWorldStartup } from "./gaia/generation.mjs";
import { AutoResume } from "./core/auto-resume.mjs";

const args = process.argv.slice(2),
  option = (name) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const root = path.resolve(option("--data") || ".runtime");
const diagnostics = new Diagnostics();
const lifecycle = new ProcessLifecycle({ diagnostics });
process.on("SIGINT", () => lifecycle.signal());
process.on("SIGTERM", () => lifecycle.signal());
// Windows sends SIGHUP when the console window is closed (and ends the
// process about 10 s later) and SIGBREAK for Ctrl+Break; shut down cleanly so
// the data directory lock is released.
if (process.platform === "win32")
  for (const name of ["SIGHUP", "SIGBREAK"])
    process.on(name, () => lifecycle.signal());
try {
  const timeout = Number(option("--shutdown-timeout-ms") ?? 30000);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 120000)
    throw Error("INVALID_BUDGET");
  lifecycle.timeoutMs = timeout;
  // Containers listen on 0.0.0.0 behind a loopback-only port mapping; the
  // console still answers only to loopback Host names and the admin token.
  const host = option("--host") ?? "127.0.0.1";
  if (!isIP(host) && host !== "localhost") throw Error("INVALID_HOST_OPTION");
  const publicPort =
    option("--public-port") === undefined
      ? undefined
      : Number(option("--public-port"));
  if (
    publicPort !== undefined &&
    (!Number.isSafeInteger(publicPort) || publicPort < 1 || publicPort > 65535)
  )
    throw Error("INVALID_PUBLIC_PORT");

  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // Same rule as scripts/robots.mjs: secrets.json fills variables the shell
  // did not set, so `npm start` works the same on Windows, Linux and Docker.
  assertManagedOwner(root, args.includes("--managed-updates"));
  applyLocalSecrets(root);
  lifecycle.lock = acquireProcessLock(root);
  const selected = selectedWorldPaths(root, option("--config"));
  checkWorldStartup(selected);
  const configStore = new ConfigStore(selected.config, defaultConfig());
  const allowLive = args.includes("--live");
  // Opt-in: lift the boot pause once QQ and the backends are ready.
  const resume = args.includes("--resume");
  if (resume && !allowLive) throw Error("RESUME_REQUIRES_LIVE_FLAG");
  if (!allowLive && configStore.value.mode === "live")
    throw Error("LIVE_CONFIG_REQUIRES_EXPLICIT_LIVE_FLAG");
  // Every boot begins paused. The console can explicitly resume after connections are checked.
  if (!configStore.value.globalPaused)
    configStore.save(
      { ...configStore.value, globalPaused: true },
      configStore.revision,
    );
  const tokenFile = path.join(root, "admin-token");
  if (!fs.existsSync(tokenFile))
    fs.writeFileSync(tokenFile, randomBytes(32).toString("hex"), {
      mode: 0o600,
    });
  fs.chmodSync(tokenFile, 0o600);
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error("INVALID_ADMIN_TOKEN_FILE");
  writeRelayToken(root, token);
  writeDesktopToken(root, token);
  const memory = (lifecycle.memory = new MemoryStore(
    path.join(selected.data, "memory.sqlite"),
    {
      worldFile: path.join(
        path.dirname(selected.config),
        "gaia",
        "gaia.sqlite",
      ),
      worldId: selected.current?.worldId,
    },
  ));
  const workIsolation = installedProjectWork(root, diagnostics);
  const registry = new BackendRegistry({ workIsolation });
  const runtime = (lifecycle.runtime = new Runtime({
    diagnostics,
    configStore,
    memory,
    installationRoot: root,
    messageTiming:
      process.env.QQ_AGENTS_MESSAGE_TIMING === "1"
        ? new MessageTiming()
        : undefined,
    backendFactory: (c, a) => registry.create(c, a, { root }),
    projectWorkRunner: (c, a) => registry.createProjectWork(c, a),
    projectWorkReap: (target, signal) =>
      workIsolation?.stopAndVerify(target, signal),
    createDesktopHost: createDesktopRoomHost,
  }));
  runtime.initializeRuntime();
  runtime.updateMaintenance = args.includes("--upgrade-hold");
  runtime.syncGardenClock();
  runtime.media = new MediaAssetStore(path.join(selected.data, "media"));
  runtime.framework = new FrameworkKnowledge();
  runtime.updates = new ReleaseUpdates({
    root,
    installed: runtime.framework.version,
  });
  runtime.updates.start();
  runtime.files = new FileStore(path.join(selected.data, "files"));
  runtime.trackWork(runtime.projectWork.recover());
  runtime.voices = new VoiceStore(path.join(selected.data, "voices"));
  runtime.lifecycle = new Lifecycle(root);
  const githubSecretFile = path.join(root, "secrets.json");
  loadGithubCredentials(githubSecretFile);
  const server = (lifecycle.server = createServer({
    runtime,
    token,
    allowLive,
    githubSecretFile,
    publicPort,
    desktopLauncher: DesktopLauncher.supports()
      ? new DesktopLauncher(root)
      : undefined,
  }));
  const port = await server.listen(
    option("--port") === undefined
      ? configStore.value.port
      : Number(option("--port")),
    host,
  );
  runtime.autoResume = new AutoResume(runtime, { enabled: resume });
  runtime.startTimers();
  if (resume) void runtime.trackJob(runtime.autoResume.run(), "auto-resume");
  if (args.includes("--managed-updates"))
    runtime.upgradeManager = attachManagedUpdates({
      runtime,
      lifecycle,
      installed: runtime.framework.version,
      port,
    });
  console.log(
    `QQ Agents: http://127.0.0.1:${publicPort ?? port} | ${configStore.value.mode} | ${resume ? "paused, resuming once QQ and backends are ready" : "paused"} | admin token file: ${tokenFile}`,
  );
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1")
    console.log(
      `Listening on ${host}:${port}; publish the port to 127.0.0.1 only. Requests must use a loopback Host name.`,
    );
} catch (e) {
  diagnostics.report(e, { component: "startup" });
  await lifecycle.stop(1);
}
