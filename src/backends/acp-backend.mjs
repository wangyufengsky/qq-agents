// @ts-check
import { MEMORY_AGENT_TOOLS } from "../core/functional-agents.mjs";
import { AcpClient } from "./acp-client.mjs";
import { acpBridge } from "./acp-bridge.mjs";
import { scopeHash } from "./acp-profile.mjs";
import { ExternalTools } from "./external.mjs";
import {
  acceptsSession,
  assertSession,
  sessionSignature,
} from "./session-contract.mjs";
import {
  beforeSessionInput,
  SessionUnavailableFailure,
} from "./turn-failure.mjs";
import { runNativeDesktop } from "./native-desktop.mjs";
import { closeDesktopSessions } from "./desktop-sessions.mjs";
import {
  ProjectWorkOutput,
  projectWorkPrompt,
  projectWorkResumeRejected,
} from "./project-work-native.mjs";

/** @typedef {import("./session-contract.mjs").BackendConfig} Config */
/** @typedef {import("./session-contract.mjs").RunParams} Run */
/** @typedef {import("./session-contract.mjs").ToolSpec[]} Tools */
/** @typedef {import("./session-contract.mjs").StoredSession} Session */
/** @typedef {{root:string,launch?:typeof import("./project-work-native.mjs").localWorkProcess}} Options */
/** @param {any} update */
function chunk(update) {
  return update?.sessionUpdate === "agent_message_chunk" &&
    update.content?.type === "text" &&
    typeof update.content.text === "string"
    ? update.content.text
    : "";
}

export class AcpBackend {
  sessionProtocol = "managed-acp-v1";
  /** @type {Set<AbortController>} */
  turns = new Set();
  /** @type {Set<AcpClient>} */
  active = new Set();
  closed = false;
  /** @param {Config} config @param {{id:string}} agent @param {Options} options */
  constructor(config, agent, options) {
    this.config = config;
    this.agent = agent;
    this.options = options;
    this.external = new ExternalTools(config.toolServers);
  }
  /** @param {Tools} tools */
  sessionSignature(tools) {
    return sessionSignature(this, tools);
  }
  /** @param {Session|null|undefined} s @param {Tools} tools @param {import("./session-contract.mjs").SessionContract} [contract] */
  acceptsSession(s, tools, contract) {
    return acceptsSession(this, s, tools, contract);
  }
  /** @param {unknown} error */
  isSessionUnavailable(error) {
    return error instanceof SessionUnavailableFailure;
  }
  /** @param {any} params */
  runDesktop(params) {
    return runNativeDesktop(this, params, async () => {});
  }
  /** @param {Config} config @param {import("./acp-profile.mjs").Purpose} purpose @param {string} scope @param {AbortSignal} signal */
  worker(config, purpose, scope, signal) {
    if (this.closed) throw Error("ACP_PROTOCOL_ERROR");
    const client = new AcpClient(
      config,
      this.options.root,
      this.agent.id,
      purpose,
      scope,
      signal,
      this.options.launch,
    );
    this.active.add(client);
    return client;
  }
  /** @param {AcpClient} client */
  async release(client) {
    try {
      await client.close();
    } finally {
      this.active.delete(client);
    }
  }
  async models(signal = AbortSignal.timeout(30000)) {
    const client = this.worker(this.config, "probe", "catalog", signal);
    try {
      return (await client.open(undefined, [])).models;
    } finally {
      await this.release(client);
    }
  }
  async health() {
    return {
      models: await this.models(),
      endpoint:
        this.config.type === "claude" ? "Claude Code ACP" : "OpenCode 2 ACP",
    };
  }
  /** @param {Run} params */
  async run(params) {
    const controller = new AbortController();
    this.turns.add(controller);
    try {
      return await this.turn({
        ...params,
        signal: AbortSignal.any([params.signal, controller.signal]),
      });
    } finally {
      this.turns.delete(controller);
    }
  }
  /** @param {Run} params */
  async turn(params) {
    const { signal, session, tools, npcText, npcContinuity, modelSelection } =
      params;
    const memory = this.config.functionalAgentOnly === true;
    if (
      memory &&
      (this.config.type !== "opencode2" ||
        session ||
        npcText ||
        npcContinuity ||
        params.dream ||
        params.privateMail ||
        params.desktop ||
        params.inputImages?.length ||
        !modelSelection ||
        modelSelection.model !== this.config.model ||
        modelSelection.provider ||
        !tools.some((t) => t.name === "functional_agent_result") ||
        tools.some(
          (t) =>
            t.name !== "functional_agent_result" &&
            !MEMORY_AGENT_TOOLS.some((name) => name === t.name),
        ))
    )
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNSUPPORTED");
    if (
      params.recovery ||
      (npcText
        ? session ||
          tools.length ||
          params.inputImages?.length ||
          !modelSelection?.model ||
          modelSelection.model !== this.config.model ||
          modelSelection.provider !== this.config.provider
        : (!memory && modelSelection) ||
          npcContinuity ||
          ((params.privateMail || params.dream) && session))
    )
      throw Error("FUNCTIONAL_AGENT_BACKEND_UNSUPPORTED");
    const config = {
      ...this.config,
      effort:
        memory && modelSelection
          ? modelSelection.effort
          : npcText
            ? ""
            : (params.effort ?? this.config.effort),
    };
    const signature = this.sessionSignature(tools);
    assertSession(session, config.type, signature);
    const scope = npcContinuity?.scope ?? params.conversation ?? "isolated";
    const prior = npcContinuity?.previous;
    const proof = (/** @type {string} */ id) =>
      scopeHash("managed-acp-v1", scope, signature, id);
    if (prior && proof(prior.id) !== prior.proof)
      throw new SessionUnavailableFailure("ACP_SESSION_UNAVAILABLE");
    /** @type {Awaited<ReturnType<typeof acpBridge>>|undefined} */
    let bridge;
    /** @type {AcpClient|undefined} */
    let client;
    try {
      if (!npcText && tools.length) bridge = await acpBridge(params);
      const previous = session?.id ?? prior?.id;
      const worker = await beforeSessionInput(session, async () =>
        this.worker(
          config,
          memory ? "memory" : npcText ? "npc" : "role",
          scope,
          signal,
        ),
      );
      client = worker;
      const { id, model } = await beforeSessionInput(session, () =>
        worker.open(
          previous,
          bridge ? [bridge.mcp] : [],
          params.inputImages?.some((x) => !!x.data),
        ),
      );
      signal.throwIfAborted();
      if (!memory && !npcText && !session && !params.privateMail)
        params.saveSession({ id, backend: config.type, signature });
      await params.beforeInputSubmitted?.();
      signal.throwIfAborted();
      const guide = bridge
        ? "Use the supplied qq MCP bridge_tools (no arguments for names, then name for details. For gaia_act pass name and action to see one schema) and bridge_call (name and argumentsJson) for this turn. Never repeat an uncertain send. Assistant text does not send QQ messages."
        : "";
      const text = [
        !previous && params.instructions,
        guide,
        params.prompt + (params.appendPrompt?.() ?? ""),
      ]
        .filter(Boolean)
        .join("\n\n");
      const prompt = [
        { type: "text", text },
        ...(params.inputImages ?? []).flatMap((x) => [
          { type: "text", text: x.label },
          ...(x.data
            ? [{ type: "image", data: x.data, mimeType: x.mimeType }]
            : []),
        ]),
      ];
      let submitted = false,
        reply = "",
        bad = false,
        pressure = false;
      const accept = () => {
        if (!submitted) {
          submitted = true;
          params.onInputSubmitted?.();
        }
      };
      await client.prompt(
        id,
        prompt,
        (update) => {
          if (
            [
              "agent_message_chunk",
              "agent_thought_chunk",
              "tool_call",
            ].includes(update.sessionUpdate)
          )
            accept();
          if (
            update.sessionUpdate === "usage_update" &&
            Number.isSafeInteger(update.used) &&
            update.used >= 0 &&
            Number.isSafeInteger(update.size) &&
            update.size > 0
          ) {
            pressure = update.used >= 0.75 * update.size;
            params.onUsage?.({
              source: "estimated",
              contextTokens: update.used,
              capacityTokens: update.size,
              basis: "ACP usage_update",
            });
          }
          if (npcText) {
            if (
              update.sessionUpdate === "tool_call" ||
              update.sessionUpdate === "tool_call_update"
            )
              bad = true;
            if (!bad) reply += chunk(update);
            if (reply.length > 8192) bad = true;
          }
        },
        () => {
          params.onInputDispatch?.();
          bridge?.activate(accept);
        },
        npcText ? 25000 : undefined,
      );
      signal.throwIfAborted();
      accept();
      if (npcText) {
        if (bad || !reply.trim()) throw Error("ACP_TURN_FAILED");
        return {
          model,
          provider: config.provider,
          text: reply.trim(),
          tools: [],
          ...(npcContinuity &&
            !pressure && { npcSession: { id, proof: proof(id) } }),
        };
      }
    } finally {
      bridge?.close();
      if (client) await this.release(client);
    }
  }
  async cancel() {
    for (const turn of this.turns) turn.abort();
    await Promise.all([...this.active].map((c) => c.close()));
  }
  async close() {
    this.closed = true;
    await this.cancel();
    await closeDesktopSessions(this);
    await this.external.close();
  }
}

export class AcpWork {
  /** @param {Config} config @param {Options} options @param {string} agentId @param {string} cwd */
  constructor(config, options, agentId, cwd) {
    this.create = (/** @type {AbortSignal} */ signal) =>
      new AcpClient(
        config,
        options.root,
        agentId,
        "work",
        cwd,
        signal,
        options.launch,
      );
  }
  /** @param {import("./project-work-native.mjs").ProjectWorkOptions} params */
  async run(params) {
    const { signal, session } = params;
    const client = (this.client = this.create(signal));
    try {
      const { id } = await client.open(session, []).catch((error) => {
        if (session && error instanceof SessionUnavailableFailure)
          throw projectWorkResumeRejected();
        throw error;
      });
      const output = new ProjectWorkOutput();
      await client.prompt(
        id,
        [{ type: "text", text: projectWorkPrompt(params) }],
        (update) => {
          params.onProgress?.("working");
          const text = chunk(update);
          if (text) output.append(text);
        },
        () => params.onProgress?.("submitted"),
        params.timeoutMs,
      );
      signal.throwIfAborted();
      return output.result(id);
    } finally {
      await client.close();
    }
  }
  async interrupt() {
    await this.client?.close();
  }
  async close() {
    await this.interrupt();
  }
}
