// @ts-check
import { actionSpec } from "../tools/action-spec.mjs";
import http from "node:http";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  authorizedBridgeRequest,
  bridgeBody,
  bridgeReply,
} from "./antigravity-http.mjs";
import { finalizeMcpOutput, toolOutputText } from "./tool-output.mjs";
import { ACP_INLINE_RESULT_BYTES } from "./capabilities.mjs";

const catalog = [
  {
    name: "bridge_tools",
    description:
      "List the logical tool names allowed in this turn. Pass name for details. For gaia_act choose an action from the returned list and pass name and action together for the exact schema.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, action: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "bridge_call",
    description:
      "Call an allowed logical tool by name with its JSON arguments serialized as argumentsJson. Ordinary assistant text sends nothing. Never repeat a pending or unknown delivery.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        argumentsJson: { type: "string" },
      },
      required: ["name", "argumentsJson"],
      additionalProperties: false,
    },
  },
];

/** The model sees only two small schemas. Authority stays in the parent and
 * expires at the terminal response even if the CLI leaves a helper running.
 * @param {import("./session-contract.mjs").RunParams} params */
export async function acpBridge(params) {
  const token = randomBytes(32).toString("hex");
  /** @type {undefined | (()=>void)} */
  let admitted;
  const live = () => !!admitted && !params.signal.aborted;
  const server = http.createServer(async (req, res) => {
    const reply = bridgeReply(res);
    if (!authorizedBridgeRequest(req, token)) return reply(403, {});
    if (req.method === "GET" && req.url === "/lease")
      return reply(200, { alive: !params.signal.aborted });
    if (req.method === "GET" && req.url === "/catalog")
      return reply(200, { tools: catalog });
    if (req.method !== "POST" || req.url !== "/call") return reply(404, {});
    try {
      const body = await bridgeBody(req);
      if (!live()) return reply(410, {});
      if (body === null) return reply(413, {});
      const { name: method, arguments: input } = JSON.parse(body);
      const spec = params.tools.find((t) => t.name === input?.name);
      if (method === "bridge_tools") {
        const result = input?.name ? spec : params.tools.map((t) => t.name);
        if (!result) return reply(403, {});
        const detail =
          spec?.name === "gaia_act"
            ? {
                ...actionSpec(spec, input.action),
                ...(!input.action && {
                  description: spec.description,
                  hint: "用 bridge_tools 同时传 name=gaia_act 和一个 action 查参数。行动仍由 bridge_call 提交。",
                }),
              }
            : result;
        return reply(200, {
          content: [{ type: "text", text: JSON.stringify(detail) }],
        });
      }
      if (
        method !== "bridge_call" ||
        !spec ||
        typeof input.argumentsJson !== "string"
      )
        return reply(403, {});
      const args = JSON.parse(input.argumentsJson);
      if (!args || typeof args !== "object" || Array.isArray(args))
        return reply(400, {});
      admitted?.();
      if (!live()) return reply(410, {});
      let original;
      try {
        original = await params.callTool(spec.name, args);
      } catch (error) {
        original = error instanceof Error ? error : Error("TOOL_DISABLED");
      }
      if (!live()) return reply(410, {});
      const { wire, receipt } = await finalizeMcpOutput(
        params,
        original,
        undefined,
        ACP_INLINE_RESULT_BYTES,
      );
      if (!live()) return reply(410, {});
      res.once("finish", () => {
        if (live()) params.commitToolOutput?.(receipt, toolOutputText(wire));
      });
      reply(200, wire);
    } catch {
      reply(400, {});
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const port = /** @type {import("node:net").AddressInfo} */ (server.address())
    .port;
  return {
    mcp: {
      name: "qq",
      command: process.execPath,
      args: [fileURLToPath(new URL("./antigravity-mcp.mjs", import.meta.url))],
      env: [
        { name: "QQ_AGY_ENDPOINT", value: "http://127.0.0.1:" + port },
        { name: "QQ_AGY_TOKEN", value: token },
      ],
    },
    /** @param {()=>void} accept */
    activate(accept) {
      admitted = accept;
    },
    close() {
      admitted = undefined;
      server.close();
      server.closeAllConnections();
    },
  };
}
