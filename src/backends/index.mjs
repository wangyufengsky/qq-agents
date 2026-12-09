// @ts-check
import { CodexBackend } from "./codex.mjs";
import { DshBackend } from "./dsh.mjs";
import { OpenAIBackend } from "./openai.mjs";
import { AntigravityBackend } from "./antigravity.mjs";
import { CodexProjectWork } from "./project-work-codex.mjs";
import { AcpProjectWork } from "./project-work-acp.mjs";
import { DshProjectWork } from "./project-work-dsh.mjs";
import { nativeProjectWorkRunner } from "./project-work-native.mjs";

export { BACKEND_CAPABILITIES, backendCapabilities } from "./capabilities.mjs";

/**
 * @typedef {DshBackend | CodexBackend | OpenAIBackend | AntigravityBackend} Backend
 * @typedef {(config: import("./session-contract.mjs").BackendConfig,
 *   agent: import("./session-contract.mjs").BackendAgent, options?: any) => Backend} BackendFactory
 * @typedef {{backend:string, agentId:string, workId:string, attempt:number, executionOwner?:string}} ProjectWorkTarget
 * @typedef {{id:string, url:string, cwd:string}} ProjectWorkExecutor
 * @typedef {{name:"qq-agents", command:string, args:string[], env:{name:string,value:string}[], _meta?:object}} ProjectWorkAcpTool
 * @typedef {{rpc?: import("../../vendor/local-bridge/codex-rpc.mjs").CodexRpc, client?: import("../../vendor/dsh-qq/dsh-client.js").NodeApiClient, cwd:string, permissionProfile?:string, executor?:ProjectWorkExecutor, acpTool?:ProjectWorkAcpTool, observeChecks?:(report:import("./project-work-native.mjs").ProjectWorkOptions["reportCheck"])=>()=>void}} ProjectWorkLease
 * @typedef {{signature:string, executionOwner?:string, tracksDshLaunch?:boolean, toolNetwork:"offline"|"shared", toolFilesystem:"project"|"shared", termination:"execution-unit"|"process-group"}} ProjectWorkQualification
 * @typedef {{
 *   qualify: (config: Parameters<BackendFactory>[0], agent: Parameters<BackendFactory>[1]) => ProjectWorkQualification | undefined,
 *   open: (target: ProjectWorkTarget, cwd: string, signal: AbortSignal, beforeDshLaunch?:()=>void) => Promise<ProjectWorkLease>,
 *   stopAndVerify: (target: ProjectWorkTarget, signal: AbortSignal) => Promise<boolean>,
 * }} ProjectWorkIsolation
 */
export class BackendRegistry {
  /** @param {{workIsolation?:ProjectWorkIsolation}} [options] */
  constructor({ workIsolation = undefined } = {}) {
    this.workIsolation = workIsolation;
    /** @type {Map<string, BackendFactory>} */
    this.factories = new Map(
      /** @type {[string, BackendFactory][]} */ ([
        ["dsh", (c, a, o) => new DshBackend(c, a, o)],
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

  /** @param {Parameters<BackendFactory>[0] & {type: string}} config @param {Parameters<BackendFactory>[1]} agent */
  createProjectWork(config, agent) {
    if (config.type === "dsh" && this.workIsolation)
      return nativeProjectWorkRunner(
        this.workIsolation,
        config,
        agent,
        (/** @type {ProjectWorkLease} */ { client, cwd, observeChecks }) => {
          if (!client || !observeChecks)
            throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
          return new DshProjectWork(client, cwd, config.model, config.provider);
        },
      );
    const Session =
      config.type === "codex"
        ? CodexProjectWork
        : config.type === "antigravity"
          ? AcpProjectWork
          : undefined;
    if (!Session || !this.workIsolation) return undefined;
    return nativeProjectWorkRunner(
      this.workIsolation,
      config,
      agent,
      (
        /** @type {ProjectWorkLease} */ {
          rpc,
          cwd,
          permissionProfile,
          executor,
          acpTool,
          observeChecks,
        },
      ) => {
        if (
          !rpc ||
          (Session === CodexProjectWork
            ? !executor
            : !acpTool || !observeChecks)
        )
          throw Error("PROJECT_WORK_BACKEND_UNSUPPORTED");
        return Session === CodexProjectWork
          ? new CodexProjectWork(
              rpc,
              cwd,
              config.model,
              permissionProfile,
              executor,
            )
          : new AcpProjectWork(rpc, cwd, config.model, acpTool);
      },
    );
  }
}
