// @ts-check
import { createHash } from "node:crypto";
import { finalizeMcpOutput, toolOutputText } from "../backends/tool-output.mjs";
import { MAX_DESKTOP_CAPTURE_WIRE_BYTES } from "../home/desktop-capture-protocol.mjs";
import {
  MAX_VIDEO_RELAY_FRAME,
  VIDEO_READ,
} from "../multimodal/video-policy.mjs";
import { scopedCatalog } from "../tools/catalog.mjs";
import { safeToolFailure } from "../tools/errors.mjs";
import { mcpResult } from "../tools/index.mjs";
import { DESKTOP_SCREEN_VIEW } from "../tools/names.mjs";
import { equal } from "./http-helpers.mjs";

/** @param {any} srv @param {any} reqCtx */
export async function handleAgentRoutes(srv, reqCtx) {
  const { runtime, relayToken } = srv;
  const { req, res, url, send, deny, readBody, requestId, startedAt } = reqCtx;

  if (url.pathname === "/agent/catalog") {
    const ctx = runtime.capability(req.headers["x-agent-capability"]);
    if (req.method !== "POST") return send({ error: "METHOD" }, 405);
    if (
      ctx.runtimeKind === "desktop" &&
      !equal(req.headers["x-agent-relay-token"], relayToken)
    )
      return deny("MCP_RELAY_AUTH_REQUIRED", 403);
    try {
      const catalogRequest = await readBody(undefined, ctx);
      return send(mcpResult(scopedCatalog(runtime, ctx, catalogRequest)));
    } catch (e) {
      runtime.diagnostics.report(e, {
        component: "http",
        requestId,
        agentId: ctx.agentId,
        conversation: ctx.conversation,
        durationMs: Date.now() - startedAt,
      });
      return send({
        isError: true,
        content: [{ type: "text", text: JSON.stringify(safeToolFailure(e)) }],
      });
    }
  }
  if (url.pathname === "/agent/output-ack") {
    if (req.method !== "POST") return send({ error: "METHOD" }, 405);
    if (!equal(req.headers["x-agent-relay-token"], relayToken))
      return send({ accepted: false, error: "MCP_RELAY_AUTH_REQUIRED" }, 403);
    const ctx = runtime.capability(req.headers["x-agent-capability"]);
    const data = await readBody(2048, ctx);
    if (
      typeof data?.receipt !== "string" ||
      typeof data.requestId !== "string" ||
      typeof data.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(data.digest)
    )
      return send({ accepted: false }, 400);
    const pending = ctx.relayOutputReceipts?.get(data.receipt);
    ctx.relayOutputReceipts?.delete(data.receipt);
    const accepted =
      !!pending &&
      pending.requestId === data.requestId &&
      pending.epoch === ctx.inputEpoch &&
      runtime.commitToolOutputDigest(ctx, data.receipt, data.digest);
    return send({ accepted });
  }
  if (url.pathname === "/agent/tools") {
    const ctx = runtime.capability(req.headers["x-agent-capability"]);
    if (req.method !== "POST") return send({ error: "METHOD" }, 405);
    const epoch = ctx.inputEpoch;
    const data = await readBody(undefined, ctx);
    const relayRequest = req.headers["x-agent-output-request"];
    const stdio = req.headers["x-agent-output-protocol"] === "stdio-v1";
    const relay =
      stdio &&
      equal(req.headers["x-agent-relay-token"], relayToken) &&
      typeof relayRequest === "string" &&
      relayRequest.length > 0 &&
      relayRequest.length <= 256;
    /** @param {any} original */
    const present = async (original) => {
      const { wire, receipt } = await finalizeMcpOutput(
        {
          finalizeToolOutput: (
            /** @type {any} */ value,
            /** @type {any} */ options,
          ) =>
            runtime.finalizeToolOutput(ctx, value, {
              ...options,
              maxBytes:
                relay && data.name === VIDEO_READ
                  ? MAX_VIDEO_RELAY_FRAME - 512
                  : relay &&
                      ctx.runtimeKind === "desktop" &&
                      data.name === DESKTOP_SCREEN_VIEW
                    ? MAX_DESKTOP_CAPTURE_WIRE_BYTES - 512
                    : 65024,
            }),
        },
        original,
      );
      if (ctx.inputEpoch !== epoch) throw Error("INPUT_EPOCH_CHANGED");
      if (receipt) {
        const text = toolOutputText(wire);
        if (relay) {
          (ctx.relayOutputReceipts ??= new Map()).set(receipt, {
            requestId: relayRequest,
            epoch,
          });
          res.setHeader("x-agent-output-receipt", receipt);
          res.setHeader(
            "x-agent-output-digest",
            createHash("sha256").update(text).digest("hex"),
          );
        } else if (!ctx.requiresInputSubmission) {
          res.once("finish", () =>
            runtime.commitToolOutput(ctx, receipt, text),
          );
        }
      }
      return send(wire);
    };
    try {
      if (ctx.inputEpoch !== epoch) throw Error("INPUT_EPOCH_CHANGED");
      if (ctx.runtimeKind === "desktop") {
        if (!relay) throw Error("MCP_RELAY_AUTH_REQUIRED");
        // Authenticated relay tools can prove input arrived before the
        // DSH prompt acknowledgement is returned over HTTP.
        scopedCatalog(runtime, ctx, { names: [data.name] });
        await ctx.desktopConsumeInput?.();
      }
      if (
        ctx.requiresInputSubmission &&
        ctx.backendInputEpoch !== ctx.inputEpoch
      )
        throw Error("BACKEND_INPUT_NOT_SUBMITTED");
      if (!relay && (stdio || ctx.requiresInputSubmission))
        throw Error("MCP_RELAY_AUTH_REQUIRED");
      const result = await runtime.callModelTool(
        ctx,
        data.name,
        data.arguments,
        {
          deferInput: true,
        },
      );
      return await present(result);
    } catch (e) {
      runtime.diagnostics.report(e, {
        component: "http",
        requestId,
        agentId: ctx.agentId,
        conversation: ctx.conversation,
        durationMs: Date.now() - startedAt,
      });
      if (ctx.inputEpoch === epoch) return await present(e);
      return send({
        isError: true,
        content: [{ type: "text", text: JSON.stringify(safeToolFailure(e)) }],
      });
    }
  }
  return false;
}
