// @ts-check
import fs from "node:fs";
import path from "node:path";
import { CodexRpc } from "../../vendor/local-bridge/codex-rpc.mjs";
import { createDshClient } from "./dsh-desktop.mjs";
import { buildChildEnv } from "../core/child-env.mjs";
import { resolveDshInstance } from "./dsh-discovery.mjs";
import { CodexBackend } from "./codex.mjs";
import { DshAcpProjectWork } from "./project-work-dsh-acp.mjs";
import { DshAcpBackend } from "./dsh-acp.mjs";
import { DshBackend } from "./dsh.mjs";
import { OpenAIBackend } from "./openai.mjs";
import { AntigravityBackend } from "./antigravity.mjs";
import { CodexProjectWork } from "./project-work-codex.mjs";
import { AcpBackend, AcpWork } from "./acp-backend.mjs";
import { AcpProjectWork } from "./project-work-acp.mjs";
import { AcpRpc } from "./acp-rpc.mjs";
import { DshProjectWork, stopDshProjectWork } from "./project-work-dsh.mjs";
import {
  localWorkProcess,
  nativeProjectWorkRunner,
} from "./project-work-native.mjs";

export { BACKEND_CAPABILITIES, backendCapabilities } from "./capabilities.mjs";

/**
 * @typedef {DshBackend | DshAcpBackend | CodexBackend | OpenAIBackend | AntigravityBackend | AcpBackend} Backend
 * @typedef {(config: import("./session-contract.mjs").BackendConfig,
 *   agent: import("./session-contract.mjs").BackendAgent, options?: any) => Backend} BackendFactory
 */
export class BackendRegistry {
  constructor() {
    /** @type {Map<string, BackendFactory>} */
    this.factories = new Map(
      /** @type {[string, BackendFactory][]} */ ([
        [
          "dsh",
          (c, a, o) =>
            c.dshMode === "cli"
              ? new DshAcpBackend(c, a, o)
              : new DshBackend(c, a, o),
        ],
        ["opencode2", (c, a, o) => new AcpBackend(c, a, o)],
        ["claude", (c, a, o) => new AcpBackend(c, a, o)],
        ["codex", (c, a, o) => new CodexBackend(c, a, o)],
        ["openai", (c, a, o) => new OpenAIBackend(c, a, o)],
        ["antigravity", (c, a, o) => new AntigravityBackend(c, a, o)],
      ]),
    );
  }
  /** @param {string} type @param {BackendFactory} factory */
  register(type, factory) {
    if (this.factories.has(type)) throw Error("BACKEND_ALREADY_REGISTERED");
    this.factories.set(type, factory);
  }
  /** @param {Parameters<BackendFactory>[0] & {type: string}} config @param {Parameters<BackendFactory>[1]} agent @param {any} [options] */
  create(config, agent, options) {
    const factory = this.factories.get(config.type);
    if (!factory) throw Error("BACKEND_NOT_REGISTERED");
    return factory(config, agent, options);
  }

  /**
   * @param {Parameters<BackendFactory>[0]} config
   * @param {Parameters<BackendFactory>[1]} agent
   * @param {{root:string, launch?:typeof localWorkProcess,spawn?:typeof import("cross-spawn"), reservedEndpoint?:(url:string)=>boolean, discoverDsh?:typeof resolveDshInstance}} options
   */
  createProjectWork(
    config,
    agent,
    { root, spawn, launch, reservedEndpoint, discoverDsh = resolveDshInstance },
  ) {
    if (config.type === "opencode2" || config.type === "claude")
      return nativeProjectWorkRunner(
        "local-" + config.type + "-acp-v1",
        (cwd) => new AcpWork(config, { root, launch }, agent.id, cwd),
      );
    if (config.type === "dsh") {
      if (config.functionalAgentOnly) return undefined;
      if (config.dshMode === "cli")
        return nativeProjectWorkRunner(
          "local-dsh-acp-v1",
          (cwd) => new DshAcpProjectWork(config, cwd, spawn),
        );
      const client = async () =>
        createDshClient(await discoverDsh(config, reservedEndpoint), root);
      const runner = nativeProjectWorkRunner(
        "local-dsh",
        async (cwd) =>
          new DshProjectWork(
            await client(),
            cwd,
            config.model,
            config.provider,
            config.effort,
          ),
      );
      return {
        ...runner,
        /** @param {string} sessionId @param {AbortSignal} signal @param {string} [cwd] */
        async recover(sessionId, signal, cwd) {
          await stopDshProjectWork(
            await client(),
            sessionId,
            signal,
            cwd && fs.existsSync(cwd) ? fs.realpathSync(cwd) : undefined,
          );
        },
      };
    }
    if (config.type === "codex")
      return nativeProjectWorkRunner("local-codex", (cwd) => {
        const home = path.join(root, "codex", agent.id, "home");
        fs.mkdirSync(home, { recursive: true, mode: 0o700 });
        const { rpc, close } = localWorkProcess(CodexRpc, {
          command: config.command || "codex",
          args: ["app-server", "--stdio"],
          env: {
            ...buildChildEnv("codex", config.env),
            CODEX_HOME: home,
          },
          cwd,
        });
        return Object.assign(
          new CodexProjectWork(rpc, cwd, config.model, config.effort),
          { close },
        );
      });
    if (config.type === "antigravity")
      return nativeProjectWorkRunner("local-acp", (cwd) => {
        const { rpc, close } = localWorkProcess(AcpRpc, {
          command: config.command || "agy",
          args: [
            "acp",
            "--gemini-dir",
            path.join(root, "antigravity", agent.id, "profile"),
            "--app-data-dir",
            "cli",
            "--include-default-customizations=false",
            "--disable-telemetry",
          ],
          env: buildChildEnv("antigravity"),
          cwd,
        });
        return Object.assign(
          new AcpProjectWork(rpc, cwd, config.model, config.effort),
          { close },
        );
      });
    return undefined;
  }
}
