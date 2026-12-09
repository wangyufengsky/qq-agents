// @ts-check
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as tcp } from "node:net";
import { createServer as http } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { z } from "zod";
import { CodexRpc } from "../../vendor/local-bridge/codex-rpc.mjs";
import { NodeApiClient } from "../../vendor/dsh-qq/dsh-client.js";
import { ProjectWorkAcpRpc } from "./project-work-acp.mjs";
import { workDeferred } from "./project-work-native.mjs";
import { writeState } from "../core/state-file.mjs";

/**
 * @typedef {import("./index.mjs").ProjectWorkIsolation} Isolation
 * @typedef {import("./index.mjs").ProjectWorkTarget} Target
 * @typedef {import("./index.mjs").ProjectWorkLease} Lease
 * @typedef {import("./session-contract.mjs").BackendConfig} Backend
 * @typedef {import("./session-contract.mjs").BackendAgent} Agent
 * @typedef {z.infer<typeof installation>} Installation
 * @typedef {Installation["roles"][string] & {profile:string, signature:string}} Model
 * @typedef {ReturnType<typeof dock>} Docker
 * @typedef {{owner:string, remote:string, cwd:string, signal:AbortSignal, docker:Docker,
 *   model:Model, image:string, toolId:string, closed:boolean, dshState?:string,
 *   checkEngine:()=>Promise<void>,
 *   report:import("./project-work-native.mjs").ProjectWorkOptions["reportCheck"] | null,
 *   close:(() => void|Promise<void>)[]}} Unit
 * @typedef {import("node:events").EventEmitter & {readyState:number, send:(value:string)=>void, terminate:()=>void}} ExecutorSocket
 * @typedef {import("node:events").EventEmitter & {clients:Set<ExecutorSocket>,close:()=>void}} ExecutorProxy
 */

// ws has no bundled declarations. The executor uses only this server/socket surface.
const { WebSocketServer } =
  /** @type {{WebSocketServer:new (options:{server:import("node:http").Server,path:string,maxPayload:number})=>ExecutorProxy}} */ (
    createRequire(import.meta.url)("ws")
  );

const fail = () => Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
const versions = {
  dsh: "0.2.2-rc.5",
  codex: "0.174.0-alpha.17",
  antigravity: "1.5.27",
};
const verifiedModels = {
  dsh: new Set(["deepseek-flash"]),
  codex: new Set(["gpt-6.2-sol", "gpt-5.4"]),
  antigravity: new Set(["gemini-4-neon-low"]),
};
const src = path.dirname(fileURLToPath(import.meta.url));
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i);
const toolImage =
  "sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
const file = z
  .string()
  .refine(path.isAbsolute)
  .refine((v) => !/[,\r\n\0]/.test(v));
const shellTool = {
  name: "work_command",
  description: "Run a command in the offline project workspace.",
  inputSchema: {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
    additionalProperties: false,
  },
};
const common = { backendId: id, model: z.string().min(1), command: file };
const installation = z.strictObject({
  docker: file,
  socket: file,
  engine: z.string().min(1),
  image: z.literal(toolImage),
  roles: z.record(
    id,
    z.discriminatedUnion("type", [
      z.strictObject({
        ...common,
        type: z.literal("dsh"),
        provider: z.literal("deepseek-official"),
        endpoint: z.url().optional(),
      }),
      z.strictObject({
        ...common,
        type: z.literal("codex"),
        executor: file,
        endpoint: z.url().optional(),
      }),
      z.strictObject({
        ...common,
        type: z.literal("antigravity"),
        endpoint: z.url().optional(),
      }),
    ]),
  ),
});
const unitOwner = "org.qq-agents.project-work";
const dshReceipt = z.discriminatedUnion("state", [
  z.strictObject({ owner: z.string(), state: z.enum(["idle", "launching"]) }),
  z.strictObject({
    owner: z.string(),
    state: z.literal("running"),
    pid: z.number().int().positive(),
  }),
]);
const workerEnv = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  HOME: "/tmp",
  TERM: "dumb",
  LANG: "C.UTF-8",
};
const localEnv = { PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" };
/** @param {unknown} value */
const sha = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** @param {string} name @param {unknown} value */
const write = (name, value) =>
  fs.writeFileSync(name, JSON.stringify(value), { mode: 0o600, flag: "wx" });
const uid = () => process.getuid?.() ?? 0;
/** @param {string} source @param {string} target */
const mount = (source, target, readOnly = false) => [
  "--mount",
  `type=bind,src=${file.parse(source)},dst=${target}${readOnly ? ",readonly" : ""}`,
];
/** @param {string} name */
function privateDir(name) {
  if (!fs.existsSync(name)) fs.mkdirSync(name, { mode: 0o700 });
  const info = fs.lstatSync(name);
  if (!info.isDirectory() || info.uid !== uid() || info.mode & 0o077)
    throw fail();
  return fs.realpathSync(name);
}
/** @param {string} name */
function executable(name) {
  const info = fs.statSync(name);
  if (!info.isFile() || info.mode & 0o022 || !(info.mode & 0o111)) throw fail();
  return fs.realpathSync(name);
}
/** @param {string} name */
function privateFile(name) {
  const handle = fs.openSync(
    name,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const info = fs.fstatSync(handle);
    if (
      !info.isFile() ||
      info.uid !== uid() ||
      info.mode & 0o077 ||
      info.size > 65_536
    )
      throw fail();
    return fs.readFileSync(handle, "utf8");
  } finally {
    fs.closeSync(handle);
  }
}
/** @param {string} [value] */
function modelEndpoint(value) {
  if (!value) return undefined;
  const url = new URL(value);
  if (
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["127.0.0.1", "host.docker.internal"].includes(url.hostname)
      )) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw fail();
  return url.href.replace(/\/$/, "");
}
/** @param {string} fileName @param {string[]} args @param {NodeJS.ProcessEnv} env @returns {Promise<{code:number,stdout:string,stderr:string}>} */
function command(fileName, args, env) {
  return new Promise((resolve, reject) =>
    execFile(
      fileName,
      args,
      {
        env,
        encoding: "utf8",
        timeout: 65000,
        maxBuffer: 64 * 1024,
      },
      (error, stdout, stderr) => {
        const code = error?.code;
        if (error && typeof code !== "number") reject(fail());
        else
          resolve({
            code: typeof code === "number" ? code : 0,
            stdout,
            stderr,
          });
      },
    ),
  );
}
/** @param {Docker} docker @param {string[]} args */
async function execute(docker, args) {
  const result = await docker.exec(args);
  if (result.code !== 0) throw fail();
  return result.stdout.trim();
}
/** @param {import("node:net").Server} server @param {string|number} where @param {string} [host] */
async function listen(server, where, host) {
  if (typeof where === "number") server.listen(where, host);
  else server.listen(where);
  await once(server, "listening");
}
/** @param {ReturnType<Docker["spawn"]>} child @param {(line:string)=>void} callback */
function lines(child, callback) {
  child.stdin?.on("error", () => {});
  child.on("error", () => {});
  return createInterface({ input: child.stdout }).on("line", callback);
}
/** @param {string} name @param {string} owner */
function baseFlags(name, owner) {
  return [
    "--name",
    name,
    "--label",
    `${unitOwner}=${owner}`,
    "--pull",
    "never",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "64",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,noexec",
    "--user",
    `${uid()}:${process.getgid?.() ?? 0}`,
    ...[
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "FTP_PROXY",
      "ftp_proxy",
    ].flatMap((key) => ["-e", key + "="]),
  ];
}
/** @param {Installation} config */
function dock(config) {
  const binary = executable(config.docker);
  if (!fs.statSync(config.socket).isSocket()) throw fail();
  const args = ["--host", "unix://" + config.socket];
  const env = { ...localEnv, DOCKER_CONFIG: "/dev/null" };
  return {
    exec: (/** @type {string[]} */ parts) =>
      command(binary, [...args, ...parts], env),
    spawn: (/** @type {string[]} */ parts) =>
      spawn(binary, [...args, ...parts], {
        env,
        stdio: ["pipe", "pipe", "ignore"],
      }),
    rpc: { command: binary, env, prefix: args },
    sync: (/** @type {string[]} */ parts) =>
      execFileSync(binary, [...args, ...parts], {
        env,
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
  };
}

/** @param {string} root @param {import("../core/diagnostics.mjs").Diagnostics} [diagnostics] @returns {Isolation|undefined} */
export function installedProjectWork(root, diagnostics) {
  /** @type {Installation} */
  let config;
  /** @type {Docker} */
  let docker;
  /** @type {Map<string, Model>} */
  const configured = new Map();
  /** @type {Map<string, Unit>} */
  const setups = new Map();
  const manifest = path.join(root, "project-work.json");
  if (!fs.existsSync(manifest)) return undefined;
  try {
    if (
      process.platform !== "darwin" ||
      process.arch !== "arm64" ||
      uid() === 0
    )
      throw fail();
    root = fs.realpathSync(root);
    config = installation.parse(JSON.parse(privateFile(manifest)));
    docker = dock(config);
    if (
      docker.sync([
        "info",
        "--format",
        "{{.ID}} {{.OSType}} {{.Architecture}}",
      ]) !== `${config.engine} linux aarch64`
    )
      throw fail();
    const image = JSON.parse(
      docker.sync(["image", "inspect", config.image]),
    )[0];
    if (
      image?.Id !== config.image ||
      image?.Os !== "linux" ||
      image?.Architecture !== "arm64" ||
      Object.keys(image.Config.Volumes ?? {}).length ||
      image.Config.Env?.some(
        (/** @type {string} */ entry) =>
          !/^(?:PATH|NODE_VERSION|YARN_VERSION)=/.test(entry),
      )
    )
      throw fail();
    const state = privateDir(path.join(root, "project-work-models"));
    /** @param {string} native @param {string} name */
    const containerVersion = (native, name) =>
      docker.sync([
        "run",
        "--rm",
        ...baseFlags(`qq-work-probe-${randomUUID()}`, sha(root)),
        "--network",
        "none",
        ...mount(native, "/native/" + name, true),
        config.image,
        "/native/" + name,
        "--version",
      ]);
    for (const [agentId, entry] of Object.entries(config.roles)) {
      try {
        if (!verifiedModels[entry.type].has(entry.model)) throw fail();
        const profile = privateDir(path.join(state, agentId));
        const native = executable(entry.command);
        const endpoint = modelEndpoint(entry.endpoint);
        const model = { ...entry, command: native, endpoint, profile };
        if (entry.type === "antigravity") {
          if (containerVersion(native, "agy") !== versions[entry.type])
            throw fail();
        } else {
          const version = execFileSync(native, ["--version"], {
            env: { ...localEnv, HOME: profile },
            encoding: "utf8",
            timeout: 4000,
            stdio: ["ignore", "pipe", "ignore"],
          }).trim();
          if (
            ![
              versions[entry.type],
              `codex-cli ${versions[entry.type]}`,
            ].includes(version)
          )
            throw fail();
          if (entry.type === "codex") {
            const executor = executable(entry.executor);
            if (
              containerVersion(executor, "codex") !==
              `codex-cli ${versions.codex}`
            )
              throw fail();
            if (model.type === "codex") model.executor = executor;
          }
          const auth =
            entry.type === "dsh" || endpoint
              ? path.join(profile, "api-key")
              : path.join(privateDir(path.join(profile, "codex")), "auth.json");
          if (!privateFile(auth).trim()) throw fail();
        }
        const signature = sha([
          config.engine,
          config.image,
          model,
          versions[entry.type],
        ]);
        configured.set(agentId, { ...model, signature });
      } catch {
        diagnostics?.report(fail(), { component: "project-work" });
      }
    }
  } catch {
    diagnostics?.report(fail(), { component: "project-work" });
    return undefined;
  }
  /** @param {Target} target */
  const ownerOf = (target) =>
    sha([root, target.agentId, target.workId, target.attempt, target.backend]);
  const executionOwner = sha([root, config.engine]);
  const receiptDir = path.join(root, "project-work-models", ".executions");
  /** @param {string} owner */
  const receiptPath = (owner) =>
    path.join(privateDir(receiptDir), owner + ".json");
  async function checkEngine() {
    if (
      (await execute(docker, ["info", "--format", "{{.ID}}"])) !== config.engine
    )
      throw fail();
  }
  /** @param {Backend} backend @param {Agent} agent */
  const bindRole = (backend, agent) => {
    const model = configured.get(agent.id);
    if (
      model?.type === backend.type &&
      model.backendId === backend.id &&
      model.model === backend.model &&
      (backend.type !== "antigravity" || backend.cliProtocol === "acp") &&
      (model.type !== "dsh" || model.provider === backend.provider)
    )
      return model;
  };
  /** @param {string} owner */
  const tag = (owner) => "qq-project-work-" + owner.slice(0, 32);
  /** @param {string} name @param {string} owner */
  async function remove(name, owner) {
    await checkEngine();
    const listing = ["ps", "-aq", "--filter", `name=^/${name}$`];
    const container = await execute(docker, listing);
    if (container) {
      if (!/^[a-f\d]{12,64}$/.test(container)) return false;
      const label = await execute(docker, [
        "inspect",
        "--format",
        `{{index .Config.Labels "${unitOwner}"}}`,
        container,
      ]);
      if (label !== owner) return false;
      await checkEngine();
      await execute(docker, ["rm", "--force", container]);
    }
    const absent = !(await execute(docker, listing));
    await checkEngine();
    return absent;
  }
  return {
    qualify(backend, agent) {
      const model = bindRole(backend, agent);
      if (model)
        return {
          signature: model.signature,
          executionOwner,
          ...(model.type === "dsh" && { tracksDshLaunch: true }),
          toolNetwork: "offline",
          toolFilesystem: "project",
          termination: "execution-unit",
        };
    },
    async open(target, cwd, signal, beforeDshLaunch) {
      const model = configured.get(target.agentId);
      if (
        !model ||
        model.type !== target.backend ||
        target.executionOwner !== executionOwner
      )
        throw fail();
      const owner = ownerOf(target);
      const dshState = model.type === "dsh" ? receiptPath(owner) : undefined;
      if (dshState) {
        if (
          fs.lstatSync(dshState, { throwIfNoEntry: false }) &&
          !dshStopped(dshState, owner)
        )
          throw fail();
        writeState(dshState, { owner, state: "idle" });
      }
      signal.throwIfAborted();
      const work = `${tag(owner)}-tool`;
      const remote = `${tag(owner)}-model`;
      /** @type {Unit} */
      const unit = {
        toolId: "",
        closed: false,
        remote,
        owner,
        model,
        cwd: fs.realpathSync(cwd),
        docker,
        image: config.image,
        signal,
        dshState,
        checkEngine,
        close: [],
        report: null,
      };
      if (!dshState) setups.set(owner, unit);
      const args = [
        "create",
        "-i",
        ...baseFlags(work, owner),
        "--network",
        "none",
        "-w",
        "/project",
        "-e",
        "HOME=/tmp",
        ...mount(unit.cwd, "/project"),
      ];
      if (model.type === "codex")
        args.push(
          ...mount(model.executor, "/native/codex", true),
          "-e",
          "CODEX_HOME=/tmp/exec",
        );
      args.push(
        config.image,
        ...(model.type === "codex"
          ? ["/native/codex", "exec-server", "--listen", "stdio://"]
          : ["/bin/sleep", "360"]),
      );
      await checkEngine();
      signal.throwIfAborted();
      if (dshState) {
        beforeDshLaunch?.();
        setups.set(owner, unit);
      }
      unit.toolId = await execute(docker, args);
      if (!/^[a-f\d]{64}$/.test(unit.toolId)) throw fail();
      signal.throwIfAborted();
      if (model.type !== "codex") await execute(docker, ["start", unit.toolId]);
      const lease =
        model.type === "dsh"
          ? await dsh(unit)
          : model.type === "codex"
            ? await codex(unit)
            : await acp(unit);
      return {
        ...lease,
        observeChecks(report) {
          unit.report = report;
          return () => {
            unit.report = null;
          };
        },
      };
    },
    async stopAndVerify(target, signal) {
      const owner = ownerOf(target);
      const unit = setups.get(owner);
      try {
        if (signal.aborted || target.executionOwner !== executionOwner)
          return false;
        await checkEngine();
        if (unit) unit.closed = true;
        const toolStopped = await remove(`${tag(owner)}-tool`, owner);
        const closed = await Promise.allSettled(
          (unit?.close ?? []).map((close) => Promise.resolve().then(close)),
        );
        const stopped =
          toolStopped &&
          (await remove(`${tag(owner)}-model`, owner)) &&
          closed.every((result) => result.status === "fulfilled") &&
          (target.backend !== "dsh" || dshStopped(receiptPath(owner), owner));
        if (stopped) setups.delete(owner);
        return stopped && !signal.aborted;
      } catch {
        return false;
      }
    },
  };
}

/** @param {Unit} unit */
function tool(unit) {
  return async (/** @type {unknown} */ shell) => {
    if (
      unit.closed ||
      unit.signal.aborted ||
      typeof shell !== "string" ||
      !shell.length ||
      shell.length > 16000
    )
      throw fail();
    const result = await unit.docker.exec([
      "exec",
      "-w",
      "/project",
      unit.toolId,
      "/bin/bash",
      "-c",
      shell,
    ]);
    unit.report?.("local-command", result.code);
    return result;
  };
}

/** @param {Unit} unit */
function modelWorkspace(unit) {
  const workspace = path.basename(path.dirname(unit.cwd));
  if (!z.uuid().safeParse(workspace).success) throw fail();
  return privateDir(path.join(unit.model.profile, workspace));
}

/** @param {Unit} unit @returns {Promise<Lease>} */
async function dsh(unit) {
  const state = unit.dshState;
  if (!state) throw fail();
  const cwd = modelWorkspace(unit);
  const run = tool(unit);
  const profile = privateDir(path.join(unit.model.profile, "dsh"));
  const key = privateFile(path.join(unit.model.profile, "api-key")).trim();
  const bridgePath = path.join("/tmp", `qq-pw-${randomUUID()}.sock`);
  /** @type {Set<import("node:net").Socket>} */
  const sockets = new Set();
  const server = tcp((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const input = createInterface({ input: socket });
    input.once("line", async (line) => {
      try {
        if (Buffer.byteLength(line) > 32000) throw fail();
        const request = JSON.parse(line);
        if (
          request.cwd !== cwd ||
          request.argv?.length !== 3 ||
          !["bash", "/bin/bash", "/usr/bin/bash"].includes(request.argv[0]) ||
          !["-c", "-lc"].includes(request.argv[1])
        )
          throw fail();
        socket.end(JSON.stringify(await run(request.argv[2])));
      } catch {
        socket.end(
          JSON.stringify({
            code: 124,
            stdout: "",
            stderr: "WORK_EXECUTION_REJECTED",
          }),
        );
      }
    });
  });
  await listen(server, bridgePath);
  unit.close.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  fs.chmodSync(bridgePath, 0o600);
  const patch = path.join(cwd, `work-${unit.owner}.json`);
  write(patch, [
    {
      id: "sandbox",
      config: {
        runnerCommand: [
          process.execPath,
          path.join(src, "project-work-bridge.mjs"),
          "dsh",
          bridgePath,
        ],
        runnerFailureSignatures: ["WORK_EXECUTION_REJECTED"],
      },
    },
    {
      insert: [
        {
          id: "qq-project-work-preset",
          name: "@deepseek-ai/dsh-agent-preset",
          config: {
            id: "qq-project-work",
            name: "Project work",
            plugins: [
              {
                id: "tool-bash",
                name: "@deepseek-ai/dsh-tool-bash",
                config: {
                  enableRunInBackground: false,
                  promoteOnTimeout: false,
                },
              },
            ],
          },
        },
      ],
    },
  ]);
  unit.signal.throwIfAborted();
  // The launch fence survives loss of the bridge before it learns the PID.
  writeState(state, { owner: unit.owner, state: "launching" });
  const child = spawn(
    unit.model.command,
    [
      "web",
      "--patch",
      patch,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--no-open",
    ],
    {
      cwd,
      detached: true,
      env: {
        ...localEnv,
        HOME: cwd,
        DSH_HOME: profile,
        DEEPSEEK_API_KEY: key,
        ...(unit.model.endpoint && { DEEPSEEK_BASE_URL: unit.model.endpoint }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  unit.close.push(async () => {
    fs.rmSync(patch, { force: true });
    if (child.pid) {
      if (child.exitCode === null && !child.signalCode) {
        const done = once(child, "exit");
        if (!processAbsent(-child.pid)) process.kill(-child.pid, "SIGKILL");
        await done;
      }
      if (!processAbsent(child.pid) || !processAbsent(-child.pid)) throw fail();
    }
    writeState(state, { owner: unit.owner, state: "idle" });
  });
  /** @type {ReturnType<typeof workDeferred<URL>>} */
  const published = workDeferred();
  /** @param {NodeJS.ReadableStream} input */
  const inspect = (input) =>
    createInterface({ input }).on("line", (line) => {
      const url = line.match(
        /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/,
      )?.[0];
      if (url) published.resolve(new URL(url));
    });
  inspect(child.stdout);
  inspect(child.stderr);
  child.on("error", () => published.reject(fail()));
  child.once("exit", () => published.reject(fail()));
  try {
    if (!child.pid) throw fail();
    writeState(state, { owner: unit.owner, state: "running", pid: child.pid });
  } catch (error) {
    published.reject(error);
  }
  const url = await until(published.promise, unit.signal);
  return {
    cwd,
    client: new NodeApiClient(url.origin, 12000, {
      token: url.searchParams.get("token") ?? undefined,
      tokenExplicit: true,
      dshHome: profile,
    }),
  };
}

/** @param {number} pid */
function processAbsent(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === "ESRCH";
  }
}

/** @param {string} state @param {string} owner */
function dshStopped(state, owner) {
  try {
    const receipt = dshReceipt.parse(JSON.parse(privateFile(state)));
    if (receipt.owner !== owner) return false;
    return (
      receipt.state === "idle" ||
      (receipt.state === "running" &&
        processAbsent(receipt.pid) &&
        processAbsent(-receipt.pid))
    );
  } catch {
    return false;
  }
}

/** @template T @param {Promise<T>} promise @param {AbortSignal} signal */
async function until(promise, signal) {
  const cut = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  cut.throwIfAborted();
  /** @type {ReturnType<typeof workDeferred<never>>} */
  const stopped = workDeferred();
  const handler = () => stopped.reject(fail());
  cut.addEventListener("abort", handler, { once: true });
  try {
    return await Promise.race([promise, stopped.promise]);
  } finally {
    cut.removeEventListener("abort", handler);
  }
}

/** @param {import("node:child_process").ChildProcess} child */
async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode || !child.pid) return;
  const done = once(child, "exit");
  child.kill("SIGKILL");
  await done;
}

/** @param {Unit} unit @returns {Promise<Lease>} */
async function codex(unit) {
  const cwd = modelWorkspace(unit);
  const profile = privateDir(path.join(unit.model.profile, "codex"));
  const host = http((req, res) => res.writeHead(404).end());
  const route = "/" + randomUUID();
  await listen(host, 0, "127.0.0.1");
  const proxy = new WebSocketServer({
    server: host,
    path: route,
    maxPayload: 4 * 1024 * 1024,
  });
  const overrides = [
    'cli_auth_credentials_store="file"',
    "features.hooks=false",
    "features.plugins=false",
    "features.multi_agent=false",
    ...(unit.model.endpoint
      ? [
          'model_provider="qq_project"',
          'model_providers.qq_project.name="QQ project model"',
          'model_providers.qq_project.wire_api="responses"',
          'model_providers.qq_project.env_key="QQ_PROJECT_CODEX_API_KEY"',
          `model_providers.qq_project.base_url=${JSON.stringify(unit.model.endpoint)}`,
        ]
      : []),
  ];
  const key =
    unit.model.endpoint &&
    privateFile(path.join(unit.model.profile, "api-key")).trim();
  const rpcOptions = {
    command: unit.model.command,
    args: [
      ...overrides.flatMap((value) => ["-c", value]),
      "app-server",
      "--listen",
      "stdio://",
    ],
    cwd,
    env: {
      ...localEnv,
      HOME: cwd,
      CODEX_HOME: profile,
      ...(key && { QQ_PROJECT_CODEX_API_KEY: key }),
    },
  };
  const rpc = new CodexRpc(rpcOptions);
  unit.close.push(async () => {
    const child = rpc.child;
    rpc.close();
    for (const client of proxy.clients) client.terminate();
    proxy.close();
    host.close();
    if (child) await stopChild(child);
  });
  let started = false;
  proxy.on("connection", (/** @type {ExecutorSocket} */ client) => {
    client.on("error", () => {});
    if (started || unit.closed) return client.terminate();
    started = true;
    const worker = unit.docker.spawn(["start", "-ai", unit.toolId]);
    worker.once("exit", () => client.terminate());
    lines(worker, (line) => {
      if (client.readyState === 1) client.send(line);
    });
    client.on("message", (/** @type {Buffer} */ data) => {
      try {
        const request = JSON.parse(String(data));
        if (request.method?.startsWith("mcp/")) {
          if (request.id !== undefined)
            client.send(
              JSON.stringify({
                id: request.id,
                error: { code: -32601, message: "Unavailable" },
              }),
            );
          return;
        }
        if (request.method === "process/start") {
          const location = new URL(request.params.cwd);
          if (
            location.protocol !== "file:" ||
            location.hostname ||
            !/^\/project(?:\/|$)/.test(
              path.posix.normalize(decodeURIComponent(location.pathname)),
            )
          )
            throw fail();
          request.params.env = workerEnv;
        }
        worker.stdin.write(JSON.stringify(request) + "\n");
      } catch {
        client.terminate();
      }
    });
  });
  const hostAddress = host.address();
  if (!hostAddress || typeof hostAddress === "string") throw fail();
  return {
    cwd,
    rpc,
    executor: {
      id: "project-" + unit.owner.slice(0, 32),
      cwd: "/project",
      url: `ws://127.0.0.1:${hostAddress.port}${route}`,
    },
  };
}

/** @param {Unit} unit @returns {Promise<Lease>} */
async function acp(unit) {
  const profile = privateDir(path.join(unit.model.profile, "acp"));
  const modelCwd = "/tmp/model";
  const bridge = path.join(src, "project-work-bridge.mjs");
  const args = [
    "create",
    ...baseFlags(unit.remote, unit.owner),
    "--network",
    "bridge",
    ...mount(unit.model.command, "/native/agy", true),
    ...mount(bridge, "/native/bridge.mjs", true),
    ...mount(profile, "/state/profile"),
    "-e",
    "HOME=/tmp",
    "-e",
    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1",
    "-e",
    "AGY_CLI_DISABLE_AUTO_UPDATE=1",
    unit.image,
    "/bin/sleep",
    "360",
  ];
  await unit.checkEngine();
  unit.signal.throwIfAborted();
  const modelId = await execute(unit.docker, args);
  if (!/^[a-f\d]{64}$/.test(modelId)) throw fail();
  await execute(unit.docker, ["start", modelId]);
  await execute(unit.docker, [
    "exec",
    modelId,
    "node",
    "/native/bridge.mjs",
    "setup-acp",
  ]);
  const relay = unit.docker.spawn([
    "exec",
    "-i",
    modelId,
    "node",
    "/native/bridge.mjs",
    "relay",
  ]);
  /** @type {ReturnType<typeof workDeferred<boolean>>} */
  const published = workDeferred();
  const run = tool(unit);
  lines(relay, async (line) => {
    try {
      const request = JSON.parse(line);
      if (request.ready) return published.resolve(true);
      const result =
        unit.closed || !Number.isSafeInteger(request.id)
          ? null
          : await run(request.command).catch(() => null);
      relay.stdin.write(JSON.stringify({ id: request.id, result }) + "\n");
    } catch {
      relay.kill();
    }
  });
  relay.once("exit", () => published.reject(fail()));
  unit.close.push(() => {
    relay.stdin.end();
  });
  await until(published.promise, unit.signal);
  const { command, env, prefix } = unit.docker.rpc;
  const modelArgs = ["exec", "-i", "-w", modelCwd];
  if (unit.model.endpoint)
    modelArgs.push("-e", `GOOGLE_GEMINI_BASE_URL=${unit.model.endpoint}`);
  const rpcOptions = {
    command,
    env,
    cwd: modelWorkspace(unit),
    args: [
      ...prefix,
      ...modelArgs,
      modelId,
      "/bin/sh",
      "-ec",
      'if [ -f /state/profile/api-key ]; then GEMINI_API_KEY="$(cat /state/profile/api-key)"; export GEMINI_API_KEY; fi; exec "$@"',
      "model",
      "/native/agy",
      "--settings",
      `${modelCwd}/settings.json`,
      "acp",
      "--gemini-dir",
      "/state/profile",
      "--app-data-dir",
      "cli",
      "--agent",
      "qq-agents",
      "--include-default-customizations=false",
      "--disable-telemetry",
      "--sandbox",
    ],
  };
  const rpc = new ProjectWorkAcpRpc(rpcOptions);
  unit.close.push(() => rpc.close());
  if (fs.existsSync(path.join(profile, "api-key"))) {
    await until(rpc.start(), unit.signal);
    await until(
      rpc.request("authenticate", { methodId: "gemini-api-key" }),
      unit.signal,
    );
  }
  return {
    cwd: modelCwd,
    rpc,
    acpTool: {
      name: "qq-agents",
      command: "/usr/local/bin/node",
      args: ["/native/bridge.mjs", "acp", JSON.stringify(shellTool)],
      env: [],
      _meta: { antigravity: { forceAllToolsEager: true } },
    },
  };
}
