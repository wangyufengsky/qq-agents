// @ts-check
import { createHash } from "node:crypto";
import { applyNpcPolicy, npcOutputTokens } from "./dsh-npc-preset.mjs";
import { checkNpcResume, readNpcReply } from "./dsh-npc-session.mjs";
import { writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// This module runs in the CLI, never in the model. The extra pipe carries local
// readiness, durable turn markers and verified text-only NPC receipts.
export const name = "qq-agents-acp-guard";
export const inject = ["tools", "llm"];
/** @typedef {{kind:"role"}|{kind:"work"}|{kind:"npc",continuity?:import("./dsh-npc-session.mjs").NpcContinuity,inputHash:string,bytes:number}} Purpose */
const projectTools = new Set([
  "read",
  "read_image",
  "write",
  "edit",
  "apply_patch",
  "glob",
  "grep",
  "bash",
  "pwsh",
  "web_search",
  "web_fetch",
]);
const allowed = new Set([
  "mcp__qq-unified__bridge_tools",
  "mcp__qq-unified__bridge_call",
]);
/** @param {unknown} value */
function report(value) {
  writeSync(3, JSON.stringify(value) + "\n");
}

/** @param {any} session */
function snapshot(session) {
  const events = session.snapshotEvents();
  return {
    records: events.map((/** @type {any} */ event) => ({ event })),
    projections: { values: {} },
  };
}
/** @param {any} ctx @param {{provider:string,model:string,purpose?:Purpose}} config */
export function apply(ctx, config) {
  const purpose = config.purpose ?? { kind: "role" };
  const selection = {
    provider: config.provider,
    model: config.model,
    effort: "",
  };
  if (purpose.kind === "npc") {
    ctx.tools.guard(() => "NPC dialogue is text only");
    ctx.on("agent/created", (/** @type {any} */ { agent }) => {
      applyNpcPolicy(agent.ctx);
      const { session } = agent;
      let verified;
      try {
        if (purpose.continuity?.previous) {
          if (purpose.continuity.previous.id !== session.id) throw Error();
          checkNpcResume(
            snapshot(session),
            selection,
            purpose.continuity,
            true,
            purpose.bytes,
          );
        }
        verified = true;
      } catch {
        // Uncertain history cannot be admitted into a new turn.
        verified = false;
      }
      report({ type: "npc/open", sessionId: session.id, verified });
    });
  } else {
    const names = purpose.kind === "work" ? projectTools : allowed;
    ctx.tools.guard((/** @type {{name:string}} */ exec) =>
      names.has(exec?.name) ? undefined : "Tool outside active scope",
    );
  }
  ctx.on(
    "session/event",
    (/** @type {any} */ session, /** @type {any} */ event) => {
      if (event.type === "turn/start" || event.type === "turn/end") {
        const reason = event.data.reason;
        let npcReply;
        if (purpose.kind === "npc" && event.type === "turn/end") {
          try {
            const view = snapshot(session);
            const latest = (/** @type {string} */ type) =>
              view.records.findLast(
                (/** @type {any} */ r) => r.event.type === type,
              )?.event.data;
            const input = view.records.findLast(
              (/** @type {any} */ r) =>
                r.event.type === "user/message" &&
                r.event.data.source?.kind === "user",
            )?.event.data.content?.[0]?.text;
            if (
              latest("request/header")?.header?.config?.maxTokens ===
                npcOutputTokens &&
              typeof input === "string" &&
              createHash("sha256").update(input).digest("hex") ===
                purpose.inputHash
            ) {
              npcReply = readNpcReply(
                view,
                selection,
                purpose.continuity,
                session.id,
                String(event.data.turn),
                input,
                true,
              );
            }
          } catch {
            // Omit unverifiable output; the host will use a rules-only reply.
          }
        }
        report({
          type: event.type,
          npcReply,
          reason: event.type === "turn/end" ? reason?.kind : undefined,
          sessionId: session.id,
          turn: String(event.data.turn),
          ...(reason?.kind === "error" && {
            code: [
              "TRANSPORT",
              "CONTEXT_WINDOW_EXCEEDED",
              "CONTENT_REFUSED",
              "MALFORMED_RESPONSE",
            ].includes(reason.error?.code)
              ? reason.error.code
              : "TURN_FAILED",
          }),
        });
      }
    },
  );
  // Provider registration can finish after ACP has begun accepting input.
  // initialize freezes image support, so do not let the client race it.
  const { provider, model } = config;
  const controller = new AbortController();
  ctx.on("dispose", () => controller.abort());
  async function ready() {
    const { signal } = controller;
    while (!signal.aborted) {
      let info;
      try {
        const route = await ctx.llm.resolveCallConfig(
          { provider, model },
          signal,
        );
        if (route.provider === provider && route.model === model)
          info = await ctx.llm.resolveModelInfo(provider, model, signal);
      } catch {
        // The parent bounds startup and never exposes native diagnostics.
      }
      if (info && !signal.aborted) {
        report({
          type: "ready",
          provider,
          model,
          image: info.inputModalities?.includes("image") === true,
          efforts:
            info.reasoning?.efforts?.map(
              (/** @type {any} */ item) => item.id,
            ) ?? [],
        });
        return;
      }
      await delay(150, undefined, { signal });
    }
  }
  void ready().catch(() => controller.abort());
}
