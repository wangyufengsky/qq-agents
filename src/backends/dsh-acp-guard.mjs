// @ts-check
import { writeSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// This module runs in the CLI, never in the model. The extra pipe carries only
// local readiness and durable turn markers, independently of ACP message text.
export const name = "qq-agents-acp-guard";
export const inject = ["tools", "llm"];
const allowed = new Set([
  "mcp__qq-unified__bridge_tools",
  "mcp__qq-unified__bridge_call",
]);
/** @param {unknown} value */
function report(value) {
  writeSync(3, JSON.stringify(value) + "\n");
}

/** @param {any} ctx @param {{provider:string,model:string}} config */
export function apply(ctx, config) {
  ctx.tools.guard((/** @type {{name:string}} */ exec) =>
    allowed.has(exec?.name) ? undefined : "Tool outside QQ bridge",
  );
  ctx.on(
    "session/event",
    (/** @type {any} */ session, /** @type {any} */ event) => {
      if (event.type === "turn/start" || event.type === "turn/end") {
        const reason = event.data.reason;
        report({
          type: event.type,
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
