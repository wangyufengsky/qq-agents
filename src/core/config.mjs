// @ts-check
import { desktopHomePolicy } from "../home/desktop-home-policy.mjs";
import { homePolicySchema } from "../home/policy.mjs";
import { gamePolicy, agentGamePolicy } from "../games/framework/policy.mjs";
import fs from "node:fs";
import {
  CREATIVE_INTENTION,
  GAIA_INTENTION,
  TOOL_NAMES,
} from "../tools/names.mjs";
import { appsPolicySchema } from "../apps/policy.mjs";
import { githubPolicySchema } from "../github/policy.mjs";
import {
  sharedWorkspacesSchema,
  workspaceCreationSchema,
} from "../workspace/policy.mjs";
import {
  selfPolicySchema,
  contextPolicySchema,
  subjectPolicySchema,
} from "./mind-policy.mjs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DEFAULT_ANTIGRAVITY_PROTOCOL,
  validAcpModel,
} from "../backends/capabilities.mjs";
import { supportsIndependentNpc } from "../gaia/astral-npc-model-policy.mjs";
import {
  allowed,
  behaviorSchema,
  schedulerSchema,
  voiceSchema,
  filesSchema,
  crossGroupSchema,
  operationsSchema,
} from "./policy.mjs";
export { allowed, allowedGroups, isPrivateLikeGroup } from "./policy.mjs";

import {
  MEMORY_AGENT_LIMITS,
  MEMORY_AGENT_TOOLS,
  memoryModelSelection,
} from "./functional-agents.mjs";

const id = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const qq = z.string().regex(/^\d{1,20}$/);
const envName = z.string().regex(/^[A-Z][A-Z0-9_]{0,100}$/);
export const satoriSchema = z.strictObject({
  port: z.number().int().min(1024).max(65535),
  tokenEnv: envName,
});
const loopback = z.string().refine((s) => {
  try {
    const u = new URL(s);
    return (
      ["http:", "ws:"].includes(u.protocol) &&
      ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  } catch {
    return false;
  }
}, "Loopback URL required");
const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];
/** @param {string | undefined} value */
function loopbackPort(value) {
  if (!value) return undefined;
  const url = new URL(value);
  // Localhost may resolve to either address family. Treat aliases on the
  // same port as overlapping instead of relying on host resolver order.
  if (loopbackHosts.includes(url.hostname))
    return url.port || (url.protocol === "https:" ? "443" : "80");
}
// Names a container network can reach without leaving the machine or LAN: a
// single-label Docker service name, host.docker.internal, an RFC 1918 IPv4
// address or an IPv6 unique-local address. Link-local (cloud metadata),
// CGNAT and public addresses are never private here.
/** @param {string} hostname */
export function privateNetworkHost(hostname) {
  const h = String(hostname).toLowerCase();
  if (loopbackHosts.includes(h) || h === "host.docker.internal") return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    );
  }
  if (h.startsWith("[")) return /^\[f[cd][0-9a-f]{0,2}:/.test(h);
  return /^[a-z0-9_]([a-z0-9_-]{0,62})$/.test(h);
}
// QQ endpoints carry the access token in clear text, so the host must stay
// on loopback unless the connection explicitly opts into a private network.
const onebotUrl = z.string().refine((s) => {
  try {
    const u = new URL(s);
    return (
      ["http:", "ws:"].includes(u.protocol) &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  } catch {
    return false;
  }
}, "http:// or ws:// URL without credentials, query or hash required");
/** @param {any} c @param {any} ctx */
function gatewayFields(c, ctx) {
  /** @param {string} key @param {string} message */
  const invalid = (key, message) =>
    ctx.addIssue({ code: "custom", path: [key], message });
  if (c.gateway === "milky") {
    // Milky exposes both endpoints under a single prefix. Never accept a second
    // host for the socket or reuse the anonymous OneBot defaults.
    if (!c.tokenEnv) invalid("tokenEnv", "Milky token variable required");
    if (c.satori) {
      if (c.satori.tokenEnv === c.tokenEnv)
        invalid("satori", "Use a separate Satori token variable");
      if (!loopbackHosts.includes(URL.parse(c.httpUrl)?.hostname ?? ""))
        invalid("satori", "Satori requires a local LLBot instance");
    }
    if (c.wsUrl !== undefined || c.webUrl !== undefined)
      invalid("wsUrl", "Use only the Milky HTTP base URL");
    if (c.process || c.container || c.deployment !== "external")
      invalid("deployment", "LLBot manages its own instances");
    if (c.messageIdNamespace === "onebot")
      invalid("messageIdNamespace", "Use a separate Milky message namespace");
    if (!/^http:\/\/[^?#\\\s]+$/.test(c.httpUrl))
      invalid("httpUrl", "Milky HTTP base URL required");
    if (
      Number(c.accountId) < 10001 ||
      !Number.isSafeInteger(Number(c.accountId)) ||
      Number(c.accountId) > 4294967295 ||
      String(Number(c.accountId)) !== c.accountId
    )
      invalid("accountId", "Invalid Milky account");
  } else {
    if (c.satori) invalid("satori", "Satori requires Milky");
    if (!c.wsUrl) invalid("wsUrl", "OneBot WebSocket URL required");
  }
  for (const key of ["httpUrl", "wsUrl", "webUrl"]) {
    // An unparsable URL was already reported by the field-level check.
    if (c[key] === undefined || !URL.canParse(c[key])) continue;
    const host = new URL(c[key]).hostname;
    if (loopbackHosts.includes(host)) continue;
    if (c.allowPrivateNetwork === true && privateNetworkHost(host)) continue;
    ctx.addIssue({
      code: "custom",
      path: [key],
      message:
        c.allowPrivateNetwork === true
          ? "Loopback or private-network URL required"
          : "Loopback URL required",
    });
  }
}
// Remote model APIs must use TLS; plain HTTP is only for a local server.
const apiUrl = z.string().refine((s) => {
  try {
    const u = new URL(s);
    return (
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash &&
      (u.protocol === "https:" ||
        (u.protocol === "http:" &&
          ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)))
    );
  } catch {
    return false;
  }
}, "HTTPS or loopback HTTP URL required");
const toolServer = z
  .object({
    id,
    transport: z.enum(["stdio", "http", "sse"]).default("stdio"),
    command: z.string().min(1).optional(),
    url: z
      .string()
      .url()
      .refine((s) => {
        const u = new URL(s);
        return (
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash &&
          (u.protocol === "https:" ||
            (u.protocol === "http:" &&
              ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)))
        );
      })
      .optional(),
    headers: z.record(z.string().regex(/^[A-Za-z0-9-]+$/), envName).default({}),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), envName).default({}),
    allowedTools: z.array(z.string()).min(1),
  })
  .strict()
  .refine(
    (s) =>
      s.transport === "stdio" ? !!s.command && !s.url : !!s.url && !s.command,
    "Select a command for stdio or URL for HTTP/SSE",
  );
const functionalInstructions = z.string().max(32000).optional();
const conversationAgentFields = {
  instructions: functionalInstructions,
  effort: z.string().trim().min(1).max(80).optional(),
  tools: z.array(z.enum(TOOL_NAMES)).max(TOOL_NAMES.length).optional(),
  delegatesTo: z.array(z.literal("memory")).max(1).optional(),
};
/** @param {number} min @param {number} max @param {number} value */
const dreamNumber = (min, max, value) =>
  z.number().int().min(min).max(max).default(value);
const dreamModel = {
  model: z.string().trim().max(256).nullable().default(null),
  effort: z.string().trim().max(80).nullable().default(null),
};
export const dreamConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    backendId: id.nullable().default(null),
    ...dreamModel,
    cognitive: z
      .strictObject({
        enabled: z.boolean().default(true),
        ...dreamModel,
        napIdleMs: dreamNumber(0, 86400000, 900000),
        napMinEvents: dreamNumber(1, 10000, 20),
        deepDaily: z.boolean().default(true),
        longWeekly: z.boolean().default(true),
        longCognitionThreshold: dreamNumber(1, 10000, 120),
        maxEventsPerBatch: dreamNumber(1, 500, 120),
        maxOpsPerRun: dreamNumber(1, 100, 20),
        timeoutMs: dreamNumber(1, 600000, 600000),
      })
      .prefault({}),
    imaginative: z
      .strictObject({
        enabled: z.boolean().default(false),
        ...dreamModel,
        dailyMax: dreamNumber(1, 100, 1),
        probability: z.number().min(0).max(1).default(0.5),
        timeoutMs: dreamNumber(1, 600000, 600000),
      })
      .prefault({}),
    budget: z
      .strictObject({
        maxRunsPerDay: dreamNumber(1, 100, 6),
        maxGlobalConcurrency: dreamNumber(1, 20, 2),
        contextCoreChars: dreamNumber(0, 10000, 1200),
        contextSceneChars: dreamNumber(0, 10000, 1200),
        awakeningSummaryChars: dreamNumber(0, 1000, 400),
      })
      .prefault({}),
  })
  .prefault({});

const functionalAgents = z
  .object({
    subject: z
      .object({ kind: z.literal("subject"), ...conversationAgentFields })
      .strict()
      .optional(),
    qq: z
      .object({ kind: z.literal("qq-dialogue"), ...conversationAgentFields })
      .strict()
      .optional(),
    work: z
      .strictObject({
        kind: z.literal("work"),
        backendId: id.optional(),
        model: z.string().trim().min(1).max(256).optional(),
        publicOnly: z.literal(true).default(true),
      })
      .optional(),
    memory: z
      .object({
        kind: z.literal("memory"),
        enabled: z.boolean().default(false),
        backendId: id.optional(),
        model: z.string().trim().min(1).max(256).optional(),
        effort: z.string().trim().min(1).max(80).optional(),
        instructions: functionalInstructions,
        tools: z
          .array(z.enum(MEMORY_AGENT_TOOLS))
          .max(MEMORY_AGENT_TOOLS.length)
          .default(() => [...MEMORY_AGENT_TOOLS]),
        pilot: z
          .object({
            groups: z.array(qq).max(20).default([]),
            semantic: z.boolean().optional(),
            openingTimeoutMs: z.number().int().min(1).max(6000).default(4000),
          })
          .strict()
          .optional(),
        onDemand: z
          .object({
            timeoutMs: z
              .number()
              .int()
              .min(1)
              .max(MEMORY_AGENT_LIMITS.timeoutMs)
              .default(MEMORY_AGENT_LIMITS.timeoutMs),
            maxLookups: z
              .number()
              .int()
              .min(1)
              .max(MEMORY_AGENT_LIMITS.maxLookups)
              .default(MEMORY_AGENT_LIMITS.maxLookups),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .optional(),
  })
  .strict()
  .optional();
export const configSchema = z
  .object({
    version: z.literal(1),
    mode: z.enum(["isolated", "live"]).default("isolated"),
    port: z.number().int().min(0).max(65535).default(3210),
    games: gamePolicy,
    gaia: z
      .object({
        version: z.literal(1).default(1),
        lifeEnabled: z.boolean().default(false),
        lifeRoles: z.record(id, z.enum(["subject", "world"])).optional(),
        npcModelRole: id.optional(),
        npcModel: z
          .union([
            z.enum(["auto", "off"]),
            z.strictObject({
              backendId: id,
              model: z.string().trim().min(1).max(200),
              provider: z.string().trim().min(1).max(128).optional(),
            }),
          ])
          .optional(),
        avatarRoles: z
          .array(id)
          .max(64)
          .default([])
          .refine((ids) => new Set(ids).size === ids.length),
      })
      .strict()
      .prefault({}),
    homeSocial: z
      .strictObject({
        retentionDays: z.number().int().min(1).max(365).default(30),
      })
      .prefault({}),
    desktopHome: desktopHomePolicy,
    sharedWorkspaces: sharedWorkspacesSchema,
    workspaceCreation: workspaceCreationSchema,
    board: z
      .object({
        // Missing persisted fields retain the legacy disabled policy; new installs set true explicitly.
        enabled: z.boolean().default(false),
        dailyPosts: z.number().int().min(0).max(50).default(3),
        dailyComments: z.number().int().min(0).max(200).default(10),
        dailyReactions: z.number().int().min(0).max(500).default(20),
        // Post categories offered to agents and the console; posts keep a
        // tag after it is removed from this list.
        tags: z
          .array(z.string().trim().min(1).max(8))
          .max(12)
          .refine((t) => new Set(t).size === t.length, "DUPLICATE_TAG")
          .default(["日常", "分享", "求助", "提议", "通知"]),
        timezone: z
          .string()
          .refine((s) => {
            try {
              new Intl.DateTimeFormat("en", { timeZone: s });
              return true;
            } catch {
              return false;
            }
          }, "INVALID_TIMEZONE")
          .default("Asia/Shanghai"),
      })
      .strict()
      .prefault({}),
    globalPaused: z.boolean().default(true),
    chatBlockedWords: z
      .array(z.string().trim().min(1).max(128))
      .max(256)
      .default([]),
    privateLikeGroups: z.array(qq).default([]),
    connections: z
      .array(
        z
          .object({
            id,
            label: z.string(),
            accountId: qq,
            messageIdNamespace: id
              .refine(
                (x) => x !== "archive",
                "archive is reserved for imported records",
              )
              .optional(),
            gateway: z.enum(["napcat", "onebot", "milky"]).default("napcat"),
            httpUrl: onebotUrl,
            wsUrl: onebotUrl.optional(),
            // Opt-in for Docker/LAN deployments: the OneBot token then crosses
            // the container network in clear text. No default, so existing
            // configs parse unchanged.
            allowPrivateNetwork: z.boolean().optional(),
            tokenEnv: envName.optional(),
            satori: satoriSchema.optional(),
            enabled: z.boolean().default(false),
            recovery: z
              .object({
                autoReconnect: z.boolean().default(true),
                maxAttempts: z.number().int().min(1).max(20).default(8),
                initialDelayMs: z
                  .number()
                  .int()
                  .min(1000)
                  .max(60000)
                  .default(2000),
                maxDelayMs: z
                  .number()
                  .int()
                  .min(5000)
                  .max(600000)
                  .default(300000),
                // No default, so existing configs parse unchanged; 0 turns the
                // OneBot ping watchdog off.
                heartbeatTimeoutMs: z
                  .union([
                    z.literal(0),
                    z.number().int().min(15000).max(600000),
                  ])
                  .optional(),
              })
              .strict()
              .prefault({})
              .refine((r) => r.maxDelayMs >= r.initialDelayMs, {
                message: "maxDelayMs must be at least initialDelayMs",
              }),
            deployment: z
              .enum(["external", "native", "docker"])
              .default("external"),
            webUrl: onebotUrl.optional(),
            process: z
              .object({
                command: z.string().min(1),
                args: z.array(z.string()).default([]),
                env: z.record(z.string(), envName).default({}),
              })
              .strict()
              .optional(),
            container: z
              .string()
              .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/)
              .optional(),
          })
          .strict()
          .superRefine(gatewayFields)
          .transform((c) => ({
            ...c,
            messageIdNamespace:
              c.messageIdNamespace ??
              (c.gateway === "milky" ? "milky" : "onebot"),
          })),
      )
      .default([]),
    backends: z.array(
      z
        .object({
          id,
          type: z.enum([
            "dsh",
            "codex",
            "openai",
            "antigravity",
            "opencode2",
            "claude",
          ]),
          label: z.string(),
          provider: z.string().default(""),
          baseUrl: z.string().optional(),
          functionalAgentOnly: z.boolean().optional(),
          // OpenAI-compatible only. No schema defaults: existing DSH/Codex
          // configs must parse unchanged so their session signatures hold.
          apiKeyEnv: envName.optional(),
          contextWindow: z.number().int().min(1024).max(10000000).optional(),
          maxToolRounds: z.number().int().min(1).max(200).optional(),
          requestTimeoutMs: z.number().int().min(5000).max(600000).optional(),
          vision: z.boolean().optional(),
          sendEffort: z.boolean().optional(),
          dshMode: z.enum(["desktop", "cli"]).optional(),
          cliProtocol: z.enum(["headless", "acp"]).optional(),
          cliReuse: z
            .object({
              enabled: z.boolean().default(false),
              idleTimeoutMs: z
                .number()
                .int()
                .min(1000)
                .max(3600000)
                .default(600000),
              maxIdleProcesses: z.number().int().min(1).max(16).default(2),
            })
            .strict()
            .optional(),
          recovery: z
            .object({
              autoReconnect: z.boolean().default(false),
              dshInstance: z
                .string()
                .regex(/^relay:[a-zA-Z0-9_-]{1,64}$/)
                .optional(),
            })
            .strict()
            .default({ autoReconnect: false }),
          command: z.string().optional(),
          env: z
            .record(
              z
                .string()
                .regex(/^[A-Za-z_][A-Za-z0-9_]{0,100}$/)
                .refine(
                  (name) => name.toUpperCase() !== "CODEX_HOME",
                  "Codex home is managed by the bridge",
                ),
              envName,
            )
            .optional(),
          home: z.string().optional(),
          preset: z.string().default("qq-unified"),
          model: z.string().default(""),
          effort: z.string().optional(),
          toolServers: z.array(toolServer).default([]),
        })
        .strict()
        .transform((backend) => ({
          ...backend,
          ...(backend.type === "antigravity" && {
            cliProtocol: backend.cliProtocol ?? DEFAULT_ANTIGRAVITY_PROTOCOL,
          }),
          effort:
            backend.effort ??
            (["opencode2", "claude"].includes(backend.type) ? "" : "high"),
          command:
            backend.command ??
            (backend.type === "opencode2"
              ? "opencode2"
              : backend.type === "claude"
                ? "claude-agent-acp"
                : backend.dshMode === "cli"
                  ? "dsh"
                  : backend.type === "antigravity"
                    ? "agy"
                    : "codex"),
        }))
        .refine(
          (backend) => backend.dshMode === undefined || backend.type === "dsh",
          "DSH mode requires DSH",
        )
        .superRefine((backend, ctx) => {
          if (backend.type === "opencode2" || backend.type === "claude") {
            const invalid = (/** @type {string} */ key) =>
              ctx.addIssue({
                code: "custom",
                path: [key],
                message: "Invalid ACP setting",
              });
            if (!backend.command.trim() || /[\r\n\0]/.test(backend.command))
              invalid("command");
            if (backend.baseUrl || backend.recovery.dshInstance || backend.home)
              invalid("baseUrl");
            if (
              backend.provider &&
              !(backend.type === "claude" && backend.provider === "deepseek")
            )
              invalid("provider");
            if (!validAcpModel(backend)) invalid("model");
          }
          if (backend.dshMode !== "cli") return;
          for (const key of /** @type {const} */ ([
            "command",
            "model",
            "provider",
          ])) {
            if (!backend[key].trim())
              ctx.addIssue({
                code: "custom",
                path: [key],
                message: "Required for DSH CLI",
              });
          }
          if (backend.preset !== "qq-unified")
            ctx.addIssue({
              code: "custom",
              path: ["preset"],
              message: "DSH CLI uses qq-unified",
            });
          if (
            backend.baseUrl ||
            backend.recovery.dshInstance ||
            backend.functionalAgentOnly
          )
            ctx.addIssue({
              code: "custom",
              path: ["dshMode"],
              message: "Incompatible DSH host binding",
            });
        })
        .refine(
          (backend) =>
            backend.type !== "antigravity" ||
            (!backend.baseUrl &&
              !backend.home &&
              !backend.provider &&
              ["", "low", "medium", "high", "xhigh", "max"].includes(
                backend.effort,
              )),
          "Antigravity uses its managed CLI profile and a supported effort level",
        )
        .refine(
          (backend) =>
            backend.cliReuse === undefined || backend.type === "antigravity",
          "CLI reuse settings require Antigravity",
        )
        .refine(
          (backend) =>
            backend.cliProtocol === undefined || backend.type === "antigravity",
          "CLI protocol requires Antigravity",
        )
        .refine(
          (backend) =>
            backend.type === "codex" || !Object.keys(backend.env || {}).length,
          "Environment mappings require a Codex subprocess",
        )
        .refine(
          (backend) =>
            backend.baseUrl === undefined ||
            (backend.type === "openai" ? apiUrl : loopback).safeParse(
              backend.baseUrl,
            ).success,
          {
            message: "DSH needs a loopback URL; an OpenAI API needs HTTPS",
            path: ["baseUrl"],
          },
        )
        .refine(
          (backend) =>
            backend.functionalAgentOnly !== true ||
            backend.type === "opencode2" ||
            (backend.type === "dsh" &&
              backend.preset === "qq-unified" &&
              !!backend.baseUrl &&
              URL.canParse(backend.baseUrl) &&
              new URL(backend.baseUrl).protocol === "http:" &&
              new URL(backend.baseUrl).pathname === "/" &&
              !backend.recovery.dshInstance),
          {
            message:
              "A dedicated functional backend requires OpenCode 2 or a fixed DSH loopback origin",
            path: ["functionalAgentOnly"],
          },
        )
        .refine((backend) => backend.type !== "openai" || !!backend.baseUrl, {
          message: "An OpenAI-compatible backend needs baseUrl",
          path: ["baseUrl"],
        })
        .refine(
          (backend) =>
            backend.type === "openai" ||
            /** @type {const} */ ([
              "apiKeyEnv",
              "contextWindow",
              "maxToolRounds",
              "requestTimeoutMs",
              "vision",
              "sendEffort",
            ]).every((k) => backend[k] === undefined),
          "These settings apply to an OpenAI-compatible backend",
        ),
    ),
    agents: z.array(
      z
        .object({
          id,
          name: z.string().min(1).max(120),
          connectionId: id.optional(),
          backendId: id,
          paused: z.boolean().default(true),
          model: z.string().default(""),
          effort: z.string().default(""),
          functionalAgents,
          dream: dreamConfigSchema,
          memoryRecall: z.enum(["auto", "enabled", "disabled"]).optional(),
          persona: z.string().max(32000).default(""),
          appearance: z.string().max(2000).default(""),
          selfPolicy: selfPolicySchema,
          contextPolicy: contextPolicySchema,
          subject: subjectPolicySchema,
          games: agentGamePolicy,
          home: homePolicySchema,
          behavior: behaviorSchema,
          scheduler: schedulerSchema,
          voice: voiceSchema,
          files: filesSchema,
          apps: appsPolicySchema,
          github: githubPolicySchema,
          crossGroup: crossGroupSchema,
          operations: operationsSchema,
          aliases: z.array(z.string().min(1).max(80)).default([]),
          ownerIds: z.array(qq).default([]),
          workDailyLimit: z.number().int().nonnegative().default(3),
          allow: z
            .object({
              groups: z.array(qq).default([]),
              users: z.array(qq).default([]),
            })
            .strict(),
          tools: z
            .array(z.string())
            .default(() =>
              TOOL_NAMES.filter(
                (name) =>
                  ![
                    CREATIVE_INTENTION,
                    GAIA_INTENTION,
                    "video_read",
                    "garden_read",
                    "garden_act",
                    "story_circle",
                    "world_dialogue_read",
                    "story_read",
                  ].includes(name),
              ),
            ),
          wake: z
            .object({
              mentions: z.boolean().default(true),
              names: z.boolean().default(true),
              private: z.boolean().default(true),
              questions: z.boolean().default(false),
              participation: z.number().min(0).max(1).default(0.05),
              peers: z.boolean().default(true),
              keywords: z.array(z.string().min(1).max(80)).max(50).default([]),
              speakerIds: z.array(qq).max(50).default([]),
              poke: z.boolean().default(true),
              joins: z.boolean().default(false),
              cooldownMs: z.number().int().min(0).default(1500),
            })
            .strict()
            .prefault({}),
          silence: z
            .array(
              z
                .object({
                  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
                  end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
                  allDay: z.boolean().optional(),
                  days: z.array(z.number().int().min(0).max(6)),
                  timezone: z
                    .string()
                    .refine((s) => {
                      try {
                        new Intl.DateTimeFormat("en", { timeZone: s });
                        return true;
                      } catch {
                        return false;
                      }
                    })
                    .default("Asia/Shanghai"),
                })
                .strict()
                .refine(
                  (s) =>
                    s.allDay === true ? s.start === s.end : s.start !== s.end,
                  "EXPLICIT_ALL_DAY_REQUIRED",
                ),
            )
            .default([]),
          network: z
            .object({
              autonomous: z.boolean().default(true),
              publicUrls: z.array(z.string().url()).max(100).default([]),
            })
            .strict()
            .prefault({}),
          maxConsecutiveSends: z.number().int().min(1).max(10).optional(),
          // Compatibility alias for the consecutive-reply batch limit.
          maxSendsPerTurn: z.number().int().min(1).max(10).default(3),
        })
        .strict(),
    ),
    peerLimit: z
      .object({
        maxMessages: z.number().int().min(1).max(30).default(6),
        cooldownMs: z.number().int().min(1000).default(60000),
      })
      .strict()
      .prefault({}),
  })
  .strict();

// Remove fields from retired features before applying the current configuration schema.
const retiredHomeTools = new Set([
  "home_social_capabilities",
  "home_visit_invite",
  "home_visit_inbox",
  "home_visit_invitation_read",
  "home_visit_decide",
  "home_visit_read",
  "home_visit_mark_read",
  "home_visit_send",
  "home_visit_end",
  "home_visit_retract",
  "home_visit_room_read",
  "home_visit_grant_reduce",
  "home_social_block",
  "home_social_operation_read",
  "home_exchange_propose",
  "home_exchange_decide",
  "home_exchange_status",
  "home_exchange_yield",
  "home_exchange_close",
  "home_social_process",
]);
/** @param {any} input */
function withoutRetiredConfig(input) {
  if (!Array.isArray(input?.agents)) return input;
  /** @type {any} */
  const normalized = { ...input };
  if (
    input.homeSocial &&
    typeof input.homeSocial === "object" &&
    !Array.isArray(input.homeSocial)
  ) {
    const {
      enabled,
      exchangeEnabled,
      durationMinutes,
      maxTurns,
      maxMessagesPerTurn,
      invitationTtlHours,
      visitTtlHours,
      maxInvitationsPerDay,
      maxMessagesPerVisitPerDay,
      cooldownHours,
      resourceBudget,
      ...archive
    } = input.homeSocial;
    normalized.homeSocial = archive;
  }
  if (Array.isArray(input.backends))
    normalized.backends = input.backends.map((/** @type {any} */ backend) => {
      if (!backend || typeof backend !== "object" || Array.isArray(backend))
        return backend;
      const { socialProfile, ...current } = backend;
      return current;
    });
  normalized.agents = input.agents.map((/** @type {any} */ row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    const { slang, workRequesterIds, ...agent } = row;
    if (agent.connectionId == null) {
      delete agent.connectionId;
      // No QQ fields are needed to create a local role. Keep supplied chat
      // policy for a later binding and still validate it in the schema.
      if (agent.allow === undefined) agent.allow = {};
    }
    if (Array.isArray(agent.tools))
      agent.tools = agent.tools.filter(
        (/** @type {any} */ name) =>
          !retiredHomeTools.has(name) &&
          (typeof name !== "string" || !name.startsWith("slang_")),
      );
    if (
      agent.home &&
      typeof agent.home === "object" &&
      !Array.isArray(agent.home)
    ) {
      const { social, ...home } = agent.home;
      agent.home = home;
    }
    const functional = agent.functionalAgents;
    if (
      functional &&
      typeof functional === "object" &&
      !Array.isArray(functional)
    ) {
      agent.functionalAgents = { ...functional };
      for (const key of ["qq", "subject"])
        if (
          !Array.isArray(functional[key]) &&
          Array.isArray(functional[key]?.tools)
        )
          agent.functionalAgents[key] = {
            ...functional[key],
            tools: functional[key].tools.filter(
              (/** @type {any} */ name) => !retiredHomeTools.has(name),
            ),
          };
    }
    return agent;
  });
  return normalized;
}
// Context, memory and local rooms can have a role without a QQ account.
// QQ actions still require the strict runtime connection lookup.
/** @param {any} config @param {any} agent */
export function qqAccountId(config, agent) {
  return config.connections.find(
    (/** @type {any} */ c) => c.id === agent.connectionId,
  )?.accountId;
}

/** @param {any} input */
export function validateConfig(input) {
  const c = configSchema.parse(withoutRetiredConfig(input));
  for (const rows of [c.connections, c.backends, c.agents, c.sharedWorkspaces])
    if (new Set(rows.map((r) => r.id)).size !== rows.length)
      throw Error("DUPLICATE_ID");
  if (
    c.workspaceCreation?.roles.some((id) => !c.agents.some((a) => a.id === id))
  )
    throw Error("INVALID_REFERENCE");
  for (const workspace of c.sharedWorkspaces)
    if (
      (workspace.maintainerId &&
        (!c.agents.some((a) => a.id === workspace.maintainerId) ||
          (workspace.roles.length > 0 &&
            !workspace.roles.includes(workspace.maintainerId)))) ||
      workspace.roles.some((roleId) => !c.agents.some((a) => a.id === roleId))
    )
      throw Error("INVALID_REFERENCE");
  if (
    new Set(c.connections.map((r) => r.accountId)).size !== c.connections.length
  )
    throw Error("DUPLICATE_QQ_ACCOUNT");
  for (const { id, satori } of c.connections) {
    if (
      satori &&
      (satori.port === c.port ||
        c.connections.some(
          (other) =>
            other.tokenEnv === satori.tokenEnv ||
            loopbackPort(other.httpUrl) === String(satori.port) ||
            (other.id !== id &&
              (other.satori?.port === satori.port ||
                other.satori?.tokenEnv === satori.tokenEnv)),
        ))
    )
      throw Error("SATORI_CONFIG_CONFLICT");
  }
  if (typeof c.gaia.npcModel === "object") {
    const { backendId } = c.gaia.npcModel;
    const backend = c.backends.find(({ id }) => id === backendId);
    if (!backend) throw Error("CONFIG_NPC_BACKEND_MISSING");
    if (
      (["opencode2", "claude"].includes(backend.type) &&
        c.gaia.npcModel.provider &&
        c.gaia.npcModel.provider !== backend.provider) ||
      !validAcpModel({ ...backend, model: c.gaia.npcModel.model })
    )
      throw Error("CONFIG_NPC_BACKEND_UNSUPPORTED");
    if (!supportsIndependentNpc(backend))
      throw Error("CONFIG_NPC_BACKEND_UNSUPPORTED");
  }
  const ordinaryPorts = new Set(
    c.backends
      .filter((backend) => !backend.functionalAgentOnly)
      .map((backend) => loopbackPort(backend.baseUrl)),
  );
  for (const backend of c.backends) {
    if (
      backend.functionalAgentOnly &&
      backend.type === "dsh" &&
      ordinaryPorts.has(loopbackPort(backend.baseUrl))
    )
      throw Error("CONFIG_SCHEMA_INVALID");
  }
  for (const a of c.agents) {
    const roleBackend = c.backends.find((x) => x.id === a.backendId);
    if (
      (a.connectionId && !c.connections.some((x) => x.id === a.connectionId)) ||
      !roleBackend
    )
      throw Error("INVALID_REFERENCE");
    if (roleBackend.functionalAgentOnly) throw Error("CONFIG_SCHEMA_INVALID");
    if (
      a.dream.backendId &&
      !c.backends.some(
        (b) =>
          b.id === a.dream.backendId &&
          !(b.functionalAgentOnly && b.type === "opencode2"),
      )
    )
      throw Error("INVALID_REFERENCE");

    if (
      (a.functionalAgents?.qq?.effort || a.functionalAgents?.subject?.effort) &&
      (roleBackend.type !== "dsh" || !(a.model || roleBackend.model))
    )
      throw Error("CONFIG_SCHEMA_INVALID");

    const workBackendId = a.functionalAgents?.work?.backendId;
    if (
      workBackendId &&
      !c.backends.some((b) => b.id === workBackendId && !b.functionalAgentOnly)
    )
      throw Error("CONFIG_WORK_BACKEND_INVALID");
    const memory = a.functionalAgents?.memory;
    if (!memory) continue;
    if (
      memory.pilot &&
      ((!a.memoryRecall && !memory.pilot.groups.length) ||
        memory.pilot.groups.some((group) => !allowed(a, "group:" + group, c)))
    )
      throw Error("CONFIG_SCHEMA_INVALID");
    if (!memory.backendId) {
      if (memory.enabled) throw Error("CONFIG_SCHEMA_INVALID");
      continue;
    }
    const backend = c.backends.find((x) => x.id === memory.backendId);
    if (!backend) throw Error("INVALID_REFERENCE");
    if (!backend.functionalAgentOnly) throw Error("CONFIG_SCHEMA_INVALID");
    if (memory.enabled) {
      const { provider, model } = memoryModelSelection(memory, backend);
      if (
        backend.type === "opencode2"
          ? model !== backend.model
          : !provider.trim() || !model.trim()
      )
        throw Error("CONFIG_SCHEMA_INVALID");
    }
  }
  // An account is one public identity; multiple backend choices do not create ambiguous authors.
  const bindings = c.agents.flatMap((a) =>
    a.connectionId ? [a.connectionId] : [],
  );
  if (new Set(bindings).size !== bindings.length)
    throw Error("QQ_IDENTITY_ALREADY_BOUND");
  return c;
}
/** @param {string} file @param {any} value */
export function atomicJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", {
      mode: 0o600,
    });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}
/** @param {any} value */
const configRevision = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** @param {any} input */
export function validatePersistedConfig(input) {
  const legacy = input?.gaia;
  if (
    legacy &&
    typeof legacy === "object" &&
    !Array.isArray(legacy) &&
    legacy.version === undefined
  ) {
    const { enabled, ...policy } = legacy;
    if (enabled !== undefined && typeof enabled !== "boolean")
      throw Error("CONFIG_SCHEMA_INVALID");
    // Before versioned Gaia policy, missing enabled meant that these grants
    // were dormant. Validate their shape before discarding their effect.
    const parsed = validateConfig({ ...input, gaia: policy });
    if (enabled !== true)
      return {
        ...parsed,
        gaia: { version: 1, avatarRoles: [], lifeEnabled: false },
      };
    return parsed;
  }
  return validateConfig(input);
}

/** @param {string} text */
export function parsePersistedConfig(text) {
  let input;
  try {
    input = JSON.parse(text);
  } catch (cause) {
    throw Error("CONFIG_INVALID_JSON", { cause });
  }
  try {
    const migrationWarnings = new Set();
    // Only persisted legacy settings are migrated. New API saves must make
    // the all-day choice explicitly, so an accidental equal pair is rejected.
    for (const a of Array.isArray(input?.agents) ? input.agents : []) {
      for (const s of Array.isArray(a?.silence) ? a.silence : []) {
        if (
          s &&
          typeof s.start === "string" &&
          s.start === s.end &&
          s.allDay === undefined
        ) {
          s.allDay = true;
          migrationWarnings.add("SILENCE_EQUAL_TIME_MIGRATED");
        }
      }
      const s = a?.scheduler;
      if (
        s &&
        typeof s.quietStart === "string" &&
        s.quietStart === s.quietEnd &&
        s.quietAllDay === undefined
      ) {
        s.quietEnabled = false;
        s.quietAllDay = false;
        migrationWarnings.add("SCHEDULER_EQUAL_TIME_MIGRATED");
      }
    }
    return {
      input,
      value: validatePersistedConfig(input),
      migrationWarnings: [...migrationWarnings],
    };
  } catch (cause) {
    throw Error("CONFIG_SCHEMA_INVALID", { cause });
  }
}
/** @param {string} file */
function readConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (cause) {
    throw Error("CONFIG_READ_FAILED", { cause });
  }
  return parsePersistedConfig(text);
}
export class ConfigStore {
  /** @param {string} file @param {any} initial */
  constructor(file, initial) {
    this.file = file;
    const loaded = fs.existsSync(file)
      ? readConfig(file)
      : { value: validateConfig(initial), migrationWarnings: [] };
    this.value = loaded.value;
    this.migrationWarnings = loaded.migrationWarnings;
    // Derived from the persisted configuration, never reset by a process restart.
    this.revision = configRevision(this.value);
    if (!fs.existsSync(file)) atomicJSON(file, this.value);
  }
  /** @param {any} next @param {string} revision */
  save(next, revision) {
    if (revision !== this.revision) throw Error("CONFIG_CONFLICT");
    const c = validateConfig(next);
    try {
      atomicJSON(this.file, c);
    } catch (cause) {
      throw Error("CONFIG_SAVE_FAILED", { cause });
    }
    this.value = c;
    this.revision = configRevision(c);
    return this.value;
  }
}
/** @param {any} agent */
export function inSilence(agent, date = new Date()) {
  return agent.silence.some((/** @type {any} */ s) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: s.timezone,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(date)
        .map((p) => [p.type, p.value]),
    );
    const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
        p.weekday,
      ),
      time = p.hour + ":" + p.minute;
    if (s.start < s.end)
      return s.days.includes(day) && time >= s.start && time < s.end;
    return (
      (s.days.includes(day) && time >= s.start) ||
      (s.days.includes((day + 6) % 7) && time < s.end)
    );
  });
}
