// @ts-check
import { runNativeDesktop } from "./native-desktop.mjs";
import { ExternalTools } from "./external.mjs";
import {
  acceptsSession,
  authenticatesSessionContract,
  sessionSignature,
} from "./session-contract.mjs";
import { SessionUnavailableFailure } from "./turn-failure.mjs";
/** @typedef {import("./session-contract.mjs").StoredSession} StoredSession */
export class DshRoleSessions {
  /** @param {import("./session-contract.mjs").BackendConfig} config
   * @param {import("./session-contract.mjs").BackendAgent} agent
   * @param {string} root */
  constructor(config, agent, root) {
    this.config = { ...config, type: /** @type {const} */ ("dsh") };
    this.agent = agent;
    this.root = root;
    this.external = new ExternalTools(config.toolServers);
  }
  /** @param {unknown} error */
  isSessionUnavailable(error) {
    return error instanceof SessionUnavailableFailure;
  }
  /** @param {StoredSession|null} _session */
  async disposeDesktop(_session) {}
  /**
   * @param {import("./session-contract.mjs").ToolSpec[]} tools
   * @param {import("./session-contract.mjs").ModelSelection} [modelSelection]
   */
  sessionSignature(tools, modelSelection) {
    return sessionSignature(
      modelSelection ? { config: { ...this.config, ...modelSelection } } : this,
      tools,
    );
  }
  /** @param {StoredSession | null | undefined} session @param {import("./session-contract.mjs").ToolSpec[]} tools @param {import("./session-contract.mjs").SessionContract} [previous] */
  acceptsSession(session, tools, previous) {
    return acceptsSession(this, session, tools, previous);
  }
  /** The preset exposes the current catalogue through the per-turn bridge.
   * @param {StoredSession} session @param {import("./session-contract.mjs").ToolSpec[]} tools @param {import("./session-contract.mjs").SessionContract} [previous] */
  upgradeDesktopSession(session, tools, previous) {
    if (
      this.config.preset !== "qq-unified" ||
      this.config.functionalAgentOnly ||
      !authenticatesSessionContract(this, session, previous)
    )
      return undefined;
    return { ...session, signature: this.sessionSignature(tools) };
  }
  /** @param {any} params */
  async runDesktop(params) {
    if (
      this.config.preset !== "qq-unified" ||
      typeof params.desktopContextToken !== "string" ||
      params.desktopContextToken.length < 20
    )
      throw Error("SOCIAL_BACKEND_UNSUPPORTED");
    return runNativeDesktop(
      this,
      {
        ...params,
        prompt: `${params.prompt}\n本轮唯一有效的能力凭据 context=${params.desktopContextToken}。历史中的context均已失效；只复制本轮这一个值用于bridge_tools/bridge_call外层，不得披露。`,
      },
      (session) => this.disposeDesktop(session),
    );
  }
}

export function deferred() {
  /** @type {(value?: unknown) => void} */
  let resolve = () => {};
  /** @type {(reason?: unknown) => void} */
  let reject = () => {};
  const promise = new Promise((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
}
