// @ts-check
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonical } from "../core/canonical-value.mjs";
import { DESKTOP_SCREEN_VIEW } from "../tools/names.mjs";
import { DEFAULT_ANTIGRAVITY_PROTOCOL } from "./capabilities.mjs";
export { canonical } from "../core/canonical-value.mjs";

/**
 * Parsed config shapes (src/core/config.mjs); schema defaults are always present.
 * @typedef {{id: string, transport: "stdio" | "http" | "sse", command?: string, url?: string,
 *   headers: Record<string, string>, args: string[], env: Record<string, string>,
 *   allowedTools: string[]}} ToolServerConfig
 * @typedef {{id: string, type: "dsh" | "codex" | "openai" | "antigravity" | "opencode2" | "claude", label: string, provider: string,
 *   baseUrl?: string, apiKeyEnv?: string, contextWindow?: number, maxToolRounds?: number,
 *   requestTimeoutMs?: number, vision?: boolean, sendEffort?: boolean, functionalAgentOnly?: boolean,
 *   recovery: {autoReconnect: boolean, dshInstance?: string}, command: string,
 *   env?: Record<string, string>, home?: string, preset: string, model: string, effort: string,
 *   dshMode?: "desktop" | "cli", cliProtocol?: "headless" | "acp",
 *   cliReuse?: {enabled: boolean, idleTimeoutMs: number, maxIdleProcesses: number},
 *   toolServers: ToolServerConfig[]}} BackendConfig
 * @typedef {{id: string}} BackendAgent
 * @typedef {{onDisconnect?: (error: Error) => void}} DisconnectHook Assigned by BackendConnections.
 * @typedef {{backend: string, id: string, signature: string, nativeSignature?: string, dshStreamUnverified?: true}} StoredSession
 * @typedef {{name: string, description?: string, inputSchema?: object}} ToolSpec
 * @typedef {{source: string, contextTokens: number, capacityTokens?: number, outputReserveTokens?: number | null,
 *   cumulativeTokens?: number, basis: string}} UsageReport
 * @typedef {{eventId: string, index: number, label: string, mediaId?: string, data?: string, mimeType?: string}} InputImage
 * @typedef {Readonly<{provider: string, model: string, effort: string}>} ModelSelection
 * @typedef {{inputImages?: InputImage[], conversation?: string, game?: boolean, protectedWork?: boolean, dream?: boolean, desktop?: boolean, desktopUnified?: boolean, desktopBridgeContext?: string, prompt: string, instructions?: string,
 *   modelSelection?: ModelSelection, npcText?: boolean, npcContinuity?: import("./dsh-npc-session.mjs").NpcContinuity, effort?: string, privateMail?: boolean,
 *   onUsage?: (usage: UsageReport) => void, signal: AbortSignal, tools: ToolSpec[],
 *   callTool: (name: string, args: any) => Promise<unknown>, session?: StoredSession | null,
 *   hasConfirmedSends?: () => boolean,
 *   saveSession: (session: StoredSession | null) => void,
 *   onBackendTurn?: (turn: {turnId: string, inputAccepted?: boolean}) => void,
 *   onInputSubmitted?: () => void,
 *   finalizeToolOutput?: (original: unknown, options: {encode: (value: any) => {wire: any, text?: string, imageDelivered?: boolean} | Promise<{wire: any, text?: string, imageDelivered?: boolean}>, maxBytes?: number}) => Promise<{wire: any, receipt?: string}>,
 *   commitToolOutput?: (receipt: string | undefined, observedText: string | undefined) => boolean | void,
 *   beforeInputSubmitted?: () => Promise<void>,
 *   onInputDispatch?: () => void,
 *   appendPrompt?: () => string,
 *   privateContinuation?: {
 *     tools: () => ToolSpec[] | null,
 *     allows: (name: string, args: unknown) => boolean,
 *   },
 *   onTiming?: (timing: {phase: string, elapsedMs: number, processReused?: boolean}) => void,
 *   onDiagnostic?: (event: unknown, attempt?: number) => void,
 *   recovery?: import("./turn-failure.mjs").RecoveryFailure,
 *   onImageSession?: (sessionId: string) => void,
 *   onGeneratedImage?: (sessionId: string, item: any) => void,
 *   onImageError?: () => void}} RunParams
 */

/** @param {unknown} value */
const digest = (value) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
/** Only session identity and execution authority belong in the native contract.
 * Per-request settings are read when the next turn starts.
 * @param {BackendConfig} config */
export function backendSessionConfig(config) {
  const { id, type, model, toolServers } = config;
  const shared = { id, type, model, toolServers };
  switch (type) {
    case "dsh":
      return {
        ...shared,
        baseUrl: config.baseUrl,
        dshInstance: config.recovery?.dshInstance,
        ...(config.dshMode === "cli" && {
          dshMode: "cli",
          command: config.command,
        }),
        provider: config.provider,
        preset: config.preset,
      };
    case "codex":
      return {
        ...shared,
        command: config.command,
        home: config.home,
        env: config.env,
      };
    case "openai":
      return {
        ...shared,
        baseUrl: config.baseUrl,
        apiKeyEnv: config.apiKeyEnv,
        vision: config.vision === true,
      };
    case "claude":
    case "opencode2":
      return {
        ...shared,
        provider: config.provider,
        command: config.command,
        cliProtocol: "acp-v1",
      };
    case "antigravity":
      return {
        ...shared,
        command: config.command,
        ...((config.cliProtocol ?? DEFAULT_ANTIGRAVITY_PROTOCOL) === "acp"
          ? { cliProtocol: "acp-v1" }
          : config.cliReuse?.enabled
            ? { cliDispatch: "epoch-v1" }
            : {}),
      };
  }
}
/** @param {BackendConfig} config */
export function effectiveBackendConfig(config) {
  return config.type === "openai" ? { ...OPENAI_DEFAULTS, ...config } : config;
}
export const OPENAI_DEFAULTS = {
  maxToolRounds: 32,
  requestTimeoutMs: 180000,
  vision: false,
  sendEffort: false,
};
/** @param {BackendConfig} config */
export function backendRequestConfig(config) {
  return {
    effort: config.effort,
    ...(config.type === "antigravity" ? { cliReuse: config.cliReuse } : {}),
    ...(config.type === "openai"
      ? {
          contextWindow: config.contextWindow,
          maxToolRounds: config.maxToolRounds ?? OPENAI_DEFAULTS.maxToolRounds,
          requestTimeoutMs:
            config.requestTimeoutMs ?? OPENAI_DEFAULTS.requestTimeoutMs,
          sendEffort: config.sendEffort ?? OPENAI_DEFAULTS.sendEffort,
        }
      : {}),
  };
}
/** Strip annotations only at schema nodes, never a property named description.
 * @param {any} schema @returns {any} */
export function toolSchema(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema))
    return schema;
  const {
    description: _d,
    title: _t,
    examples: _e,
    $comment: _c,
    ...result
  } = schema;
  for (const key of ["properties", "$defs", "definitions", "patternProperties"])
    if (result[key])
      result[key] = Object.fromEntries(
        Object.entries(result[key]).map(([name, value]) => [
          name,
          toolSchema(value),
        ]),
      );
  for (const key of [
    "items",
    "additionalProperties",
    "not",
    "if",
    "then",
    "else",
  ])
    if (result[key]) result[key] = toolSchema(result[key]);
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"])
    if (Array.isArray(result[key])) result[key] = result[key].map(toolSchema);
  if (Array.isArray(result.required))
    result.required = [...result.required].sort();
  return canonical(result);
}
/** @typedef {{version: 1, backend: string, tools: {name: string, inputSchema: any}[]}} SessionContract */
/** @param {{config: BackendConfig}} backend @param {ToolSpec[]} tools @returns {SessionContract} */
export function sessionContract(backend, tools) {
  return {
    version: 1,
    backend: digest(backendSessionConfig(backend.config)),
    tools: tools
      .map(({ name, inputSchema }) => ({
        name,
        inputSchema: toolSchema(inputSchema),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}
/** @param {{sessionProtocol?: string}} backend */
const prefix = (backend) =>
  backend.sessionProtocol ? backend.sessionProtocol + ":" : "";
/** @param {{config: BackendConfig, sessionProtocol?: string}} backend @param {ToolSpec[]} [tools] @param {number} [version] */
export function legacySessionSignature(backend, tools = [], version = 3) {
  return (
    prefix(backend) +
    `contract-v${version}:` +
    digest({
      backend: {
        ...backend.config,
        ...(version === 3 ? { label: undefined } : {}),
        recovery: undefined,
        ...(backend.config.recovery?.dshInstance
          ? { dshInstance: backend.config.recovery.dshInstance }
          : {}),
      },
      tools: tools
        .map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    })
  );
}
/** @param {{config: BackendConfig, sessionProtocol?: string}} backend @param {ToolSpec[]} [tools] @param {boolean} [legacy] */
export function sessionSignature(backend, tools = [], legacy = false) {
  return legacy
    ? legacySessionSignature(backend, tools, 2)
    : prefix(backend) +
        "contract-v4:" +
        digest(sessionContract(backend, tools));
}
/** Verify stored tool metadata before adopting a catalogue on a separate native route.
 * @param {{config: BackendConfig, sessionProtocol?: string}} backend
 * @param {StoredSession} session @param {SessionContract | undefined} previous
 */
export function authenticatesSessionContract(backend, session, previous) {
  return (
    previous?.version === 1 &&
    session.backend === backend.config.type &&
    previous.backend === digest(backendSessionConfig(backend.config)) &&
    session.signature === prefix(backend) + "contract-v4:" + digest(previous)
  );
}
/** @param {any} schema @returns {string[] | null} */
function schemaLiterals(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema))
    return null;
  if (Object.hasOwn(schema, "const") && schema.const !== undefined)
    return [JSON.stringify(canonical(schema.const))];
  if (Array.isArray(schema.enum) && schema.enum.length > 0)
    return schema.enum.map((/** @type {unknown} */ v) =>
      JSON.stringify(canonical(v)),
    );
  return null;
}
/** @param {any} branch @returns {boolean} */
function closedBranch(branch) {
  return (
    !!branch &&
    typeof branch === "object" &&
    !Array.isArray(branch) &&
    (branch.type !== "object" && !branch.properties
      ? true
      : branch.additionalProperties === false)
  );
}
/** @param {any} a @param {any} b @returns {boolean} */
function disjointBranches(a, b) {
  if (
    !a?.properties ||
    !b?.properties ||
    !Array.isArray(a.required) ||
    !Array.isArray(b.required)
  )
    return false;
  const requiredB = new Set(b.required);
  for (const key of a.required) {
    if (!requiredB.has(key)) continue;
    const left = schemaLiterals(a.properties[key]);
    const right = schemaLiterals(b.properties[key]);
    if (left && right && left.every((value) => !right.includes(value)))
      return true;
  }
  return false;
}
/** @param {any[]} branches @returns {boolean} */
function pairwiseDisjoint(branches) {
  for (let i = 0; i < branches.length; i++)
    for (let j = i + 1; j < branches.length; j++)
      if (!disjointBranches(branches[i], branches[j])) return false;
  return true;
}
/** Accept only additive schema extensions (optional closed fields, additive
 * enum values, and new/extended branches in anyOf or pairwise-disjoint oneOf):
 * every old call must remain valid. Tool set, required-field, type and
 * constraint changes still require handoff.
 * @param {any} before @param {any} after @returns {boolean} */
function compatibleSchema(before, after) {
  if (isDeepStrictEqual(before, after)) return true;
  if (
    !before ||
    !after ||
    typeof before !== "object" ||
    typeof after !== "object" ||
    Array.isArray(before) ||
    Array.isArray(after)
  )
    return false;
  if (Array.isArray(before.anyOf) && Array.isArray(after.anyOf)) {
    const { anyOf: oldBranches, ...oldRest } = before;
    const { anyOf: newBranches, ...newRest } = after;
    return (
      isDeepStrictEqual(oldRest, newRest) &&
      newBranches.every(closedBranch) &&
      oldBranches.every((/** @type {any} */ branch) =>
        newBranches.some((/** @type {any} */ candidate) =>
          compatibleSchema(branch, candidate),
        ),
      )
    );
  }
  if (
    Array.isArray(before.oneOf) &&
    Array.isArray(after.oneOf) &&
    !before.properties &&
    !after.properties
  ) {
    const { oneOf: oldBranches, ...oldRest } = before;
    const { oneOf: newBranches, ...newRest } = after;
    return (
      isDeepStrictEqual(oldRest, newRest) &&
      newBranches.every(closedBranch) &&
      pairwiseDisjoint(newBranches) &&
      oldBranches.every((/** @type {any} */ branch) =>
        newBranches.some((/** @type {any} */ candidate) =>
          compatibleSchema(branch, candidate),
        ),
      )
    );
  }
  if (
    before.type === "array" &&
    after.type === "array" &&
    before.items &&
    after.items
  ) {
    const { items: oldItems, ...oldRest } = before;
    const { items: newItems, ...newRest } = after;
    if (!isDeepStrictEqual(oldRest, newRest)) return false;
    if (Array.isArray(oldItems) || Array.isArray(newItems))
      return (
        Array.isArray(oldItems) &&
        Array.isArray(newItems) &&
        oldItems.length === newItems.length &&
        oldItems.every((/** @type {any} */ item, /** @type {number} */ i) =>
          compatibleSchema(item, newItems[i]),
        )
      );
    return compatibleSchema(oldItems, newItems);
  }
  if (
    !before.properties &&
    !after.properties &&
    (Array.isArray(before.enum) || Object.hasOwn(before, "const")) &&
    Array.isArray(after.enum)
  ) {
    const oldValues = schemaLiterals(before);
    const newValues = schemaLiterals(after);
    const { enum: _oe, const: _oc, ...oldRest } = before;
    const { enum: _ne, const: _nc, ...newRest } = after;
    return (
      !!oldValues &&
      !!newValues &&
      isDeepStrictEqual(oldRest, newRest) &&
      oldValues.every((value) => newValues.includes(value))
    );
  }
  if (
    before.type !== "object" ||
    after.type !== "object" ||
    before.additionalProperties !== false ||
    after.additionalProperties !== false ||
    !before.properties ||
    !after.properties
  )
    return false;
  const { properties: oldProperties, ...oldRest } = before;
  const { properties: newProperties, ...newRest } = after;
  return (
    isDeepStrictEqual(oldRest, newRest) &&
    Object.entries(oldProperties).every(
      ([key, value]) =>
        Object.hasOwn(newProperties, key) &&
        compatibleSchema(value, newProperties[key]),
    ) &&
    Object.entries(newProperties).every(
      ([key, value]) =>
        Object.hasOwn(oldProperties, key) || closedBranch(value),
    )
  );
}
/** Accept an old digest only when its entire original contract still matches.
 * This upgrades metadata without discarding a valid pre-upgrade transcript.
 * @param {{config: BackendConfig, sessionProtocol?: string}} backend @param {StoredSession | null | undefined} session @param {ToolSpec[]} tools @param {SessionContract} [previous] */
export function acceptsSession(backend, session, tools, previous) {
  const next = sessionContract(backend, tools);
  return (
    !!session &&
    session.backend === backend.config.type &&
    (session.signature === sessionSignature(backend, tools) ||
      session.signature === legacySessionSignature(backend, tools) ||
      session.signature === sessionSignature(backend, tools, true) ||
      (previous?.version === 1 &&
        session.signature ===
          prefix(backend) + "contract-v4:" + digest(previous) &&
        previous.backend === next.backend &&
        previous.tools.length === next.tools.length &&
        previous.tools.every(
          (tool, index) =>
            tool.name === next.tools[index].name &&
            compatibleSchema(tool.inputSchema, next.tools[index].inputSchema),
        )))
  );
}
/** Resolve the static session protocol and compatibility check for a configured
 * backend without instantiating its transport or child processes.
 * @param {BackendConfig} config @param {ToolSpec[]} tools */
export function configuredBackendSession(config, tools) {
  const effective = effectiveBackendConfig(config);
  const hasScreen =
    effective.type === "codex" &&
    tools.some(({ name }) => name === DESKTOP_SCREEN_VIEW);
  const sessionProtocol =
    effective.type === "antigravity"
      ? (effective.cliProtocol ?? DEFAULT_ANTIGRAVITY_PROTOCOL) === "acp"
        ? "antigravity-acp-v1"
        : "antigravity-tools-v3"
      : effective.type === "dsh" && effective.dshMode === "cli"
        ? "dsh-acp-v1"
        : effective.type === "opencode2" || effective.type === "claude"
          ? "managed-acp-v1"
          : hasScreen
            ? "desktop-visual-v1"
            : undefined;
  const backend = { config: effective, sessionProtocol };
  const signature = sessionSignature(backend, tools);
  return {
    backend,
    signature,
    accepts: (
      /** @type {StoredSession | null | undefined} */ session,
      /** @type {SessionContract | undefined} */ previous,
    ) =>
      hasScreen
        ? session?.backend === "codex" && session.signature === signature
        : acceptsSession(
            backend,
            session,
            tools,
            // Codex thread/resume keeps thread/start dynamicTools, so startup
            // migration must not rewrite a structural schema diff in place.
            effective.type === "codex" ? undefined : previous,
          ),
  };
}
/** @param {StoredSession | null | undefined} session @param {string} backend @param {string} signature */
export function assertSession(session, backend, signature) {
  if (
    session &&
    (session.backend !== backend || session.signature !== signature)
  )
    throw Error("SESSION_REQUIRES_HANDOFF");
}
