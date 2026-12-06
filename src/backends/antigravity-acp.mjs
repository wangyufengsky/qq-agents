// @ts-check
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MAX_DESKTOP_CAPTURE_BYTES,
  MAX_DESKTOP_CAPTURE_DISPLAYS,
  MAX_DESKTOP_CAPTURE_ENCODED,
} from "../home/desktop-capture-protocol.mjs";
import { MAX_VIDEO_DETAIL_FRAMES } from "../video/policy.mjs";

export const ACP_TOOL_CALL = "qq_tool_call";
export const acpToolFallback = `If a native MCP name is missing or returns unknown tool before execution, use mcp_qq-agents_${ACP_TOOL_CALL} with name equal to the logical tool name and argumentsJson containing the same serialized arguments.`;

export const acpFailureCategories = new Map([
  ["ANTIGRAVITY_ACP_SESSION_UNAVAILABLE", "session-unavailable"],
  ["ANTIGRAVITY_ACP_AUTHENTICATION", "authentication"],
  ["ANTIGRAVITY_ACP_RATE_LIMIT", "rate-limit"],
  ["ANTIGRAVITY_ACP_QUOTA", "quota"],
  ["ANTIGRAVITY_ACP_CONTEXT_LIMIT", "context-limit"],
  ["ANTIGRAVITY_ACP_PAYLOAD_TOO_LARGE", "invalid-request"],
  ["ANTIGRAVITY_ACP_REQUEST_REJECTED", "invalid-request"],
  ["ANTIGRAVITY_ACP_PERMISSION", "permission"],
  ["ANTIGRAVITY_ACP_MAX_TOKENS", "output-limit"],
  ["ANTIGRAVITY_ACP_CANCELLED", "cancelled"],
  ["ANTIGRAVITY_ACP_TIMEOUT", "response-stream"],
]);

/** @param {string} method @param {any} error @param {string} stderr */
function acpFailure(method, error, stderr) {
  const message =
    typeof error?.message === "string" ? error.message.slice(0, 2048) : "";
  const details = message + "\n" + stderr;
  const status = error?.data?.status ?? error?.code;
  if (
    ["session/load", "session/prompt"].includes(method) &&
    /\b(?:session|conversation)(?: id)? (?:not found|does not exist|is unavailable|has expired)\b|\b(?:unknown|expired|invalid) (?:session|conversation) id\b|^(?:unknown|expired|invalid) (?:session|conversation)[.!]?$/i.test(
      message,
    )
  )
    return "ANTIGRAVITY_ACP_SESSION_UNAVAILABLE";
  if (
    status === 401 ||
    error?.code === -32000 ||
    /\bUNAUTHENTICATED\b|authentication required|sign.?in required/i.test(
      details,
    )
  )
    return "ANTIGRAVITY_ACP_AUTHENTICATION";
  if (/insufficient.quota|quota exhausted/i.test(details))
    return "ANTIGRAVITY_ACP_QUOTA";
  if (status === 429 || /\bRESOURCE_EXHAUSTED\b|rate limit/i.test(details))
    return "ANTIGRAVITY_ACP_RATE_LIMIT";
  if (
    /context.{0,40}(?:limit|exceed)|too many (?:input )?tokens/i.test(details)
  )
    return "ANTIGRAVITY_ACP_CONTEXT_LIMIT";
  if (
    status === 413 ||
    /payload too large|request entity too large/i.test(details)
  )
    return "ANTIGRAVITY_ACP_PAYLOAD_TOO_LARGE";
  if (status === 403 || /\bPERMISSION_DENIED\b/i.test(details))
    return "ANTIGRAVITY_ACP_PERMISSION";
  if (status === 400 || error?.code === -32602)
    return "ANTIGRAVITY_ACP_REQUEST_REJECTED";
  return "ANTIGRAVITY_PROTOCOL_ERROR";
}

/** @param {string} stopReason */
function requireAcpEnd(stopReason) {
  if (stopReason === "end_turn") return;
  if (stopReason === "max_tokens") throw Error("ANTIGRAVITY_ACP_MAX_TOKENS");
  if (stopReason === "cancelled") throw Error("ANTIGRAVITY_ACP_CANCELLED");
  throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
}

/** @param {string[]} names */
function groupToolGuide(names) {
  const replyActions = names.filter((name) => name !== "conversation_read");
  if (!names.length) return "";
  // ACP can omit the native declaration for a complex schema while retaining
  // its simple envelope. Give the model the route tied to this turn's catalogue.
  return (
    [
      "QQ Agents supplies these MCP routes for the current group turn.",
      ...(names.includes("conversation_read")
        ? [
            'For a required history read, including readGap, use mcp_qq-agents_qq_tool_call with name="conversation_read". Pass the original read arguments as argumentsJson and use nextAfterSeq for further pages. Keep the continuous read watermark within the history you actually reviewed.',
          ]
        : []),
      ...(replyActions.length
        ? [
            `When you decide to take a QQ reply or draft action, use mcp_qq-agents_qq_reply_call with name set to ${replyActions.join(" or ")} and argumentsJson containing the serialized original arguments. Reuse the same requestId for the same send. For a pending or unknown delivery, check its receipt before any further send. Ordinary assistant text does not deliver a QQ reply.`,
          ]
        : []),
      "When you need one of these actions, attempt its current route before reporting the tool unavailable. Earlier assistant text about missing tools cannot establish a current tool lookup failure.",
    ].join(" ") + "\n\n"
  );
}

const LIMIT = 128 * 1024 * 1024;

/** @param {string} route @param {{receiptId: string}} [body] */
async function takeAcpMedia(route, body) {
  const endpoint = new URL(process.env.QQ_AGY_ENDPOINT || "http://invalid");
  const token = process.env.QQ_AGY_TOKEN;
  if (
    !token ||
    endpoint.protocol !== "http:" ||
    endpoint.hostname !== "127.0.0.1" ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  const response = await fetch(new URL(route, endpoint), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      ...(body && { "content-type": "application/json" }),
    },
    ...(body && { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  return response.json();
}

/** @typedef {{type: "image", mimeType: "image/jpeg", data: string} | {type: "text", text: string}} DesktopFramePart */
/** @typedef {{content: DesktopFramePart[], receiptId: string}} DesktopFrame */
/** @typedef {{image: Extract<DesktopFramePart, {type: "image"}>, receiptId: string}} LegacyDesktopFrame */

/** @returns {Promise<DesktopFrame | null>} */
async function takeAcpDesktopFrame() {
  const {
    image,
    content = image && [image],
    receiptId,
  } = await takeAcpMedia("/desktop-frame");
  if (content === null) return null;
  if (
    !Array.isArray(content) ||
    !content.some((part) => part?.type === "image") ||
    content.length > MAX_DESKTOP_CAPTURE_DISPLAYS * 2 ||
    content.some((part) =>
      part?.type === "image"
        ? part.mimeType !== "image/jpeg" ||
          typeof part.data !== "string" ||
          part.data.length > MAX_DESKTOP_CAPTURE_ENCODED
        : part?.type !== "text" ||
          typeof part.text !== "string" ||
          part.text.length > 512,
    ) ||
    content.reduce(
      (bytes, part) =>
        bytes +
        (part.type === "image" ? Buffer.byteLength(part.data, "base64") : 0),
      0,
    ) > MAX_DESKTOP_CAPTURE_BYTES ||
    typeof receiptId !== "string" ||
    !/^[a-f0-9]{32}$/.test(receiptId)
  )
    throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  return { content, receiptId };
}

async function takeAcpVideoFrames() {
  const { contents } = await takeAcpMedia("/video-frames");
  // Metadata, one label per image, and one optional timed-text block.
  if (
    !Array.isArray(contents) ||
    contents.length > 2 * MAX_VIDEO_DETAIL_FRAMES + 2
  )
    throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  return contents;
}

/** Translate ACP into the existing supervisor's terminal protocol. The supervisor
 * still owns tool authorization, cancellation, session binding and send settlement.
 * @param {any} options @param {string} prompt
 * @param {(event: any) => void} emit @param {typeof spawn} [launch]
 * @param {import("./session-contract.mjs").InputImage[]} [inputImages]
 * @param {() => Promise<DesktopFrame | LegacyDesktopFrame | null>} [takeDesktopFrame]
 * @param {typeof takeAcpVideoFrames} [takeVideoFrames]
 * @param {(receiptId: string) => Promise<void>} [ackDesktopFrame] */
export async function runAcp(
  options,
  prompt,
  emit,
  launch = spawn,
  inputImages = [],
  takeDesktopFrame = takeAcpDesktopFrame,
  takeVideoFrames = takeAcpVideoFrames,
  ackDesktopFrame = async (receiptId) => {
    await takeAcpMedia("/desktop-frame-ack", { receiptId });
  },
) {
  const child = launch(
    options.command,
    [
      "--settings",
      options.settings,
      "acp",
      "--agent",
      "qq-agents",
      "--gemini-dir",
      options.profile,
      "--app-data-dir",
      "cli",
      "--include-default-customizations=false",
      "--disable-telemetry",
    ],
    {
      cwd: options.workspace,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let serial = 0,
    buffer = "",
    stderr = "",
    bytes = 0,
    closed = false;
  /** @type {Map<number, {method: string, resolve: (value: any) => void, reject: (error: Error) => void}>} */
  const pending = new Map();
  const fail = (code = acpFailure("", undefined, stderr)) => {
    closed = true;
    for (const item of pending.values()) item.reject(Error(code));
    pending.clear();
    child.kill();
  };
  child.once("error", () => fail());
  child.once("close", () => fail());
  child.stdin?.on("error", () => fail());
  // Retain a bounded tail for classification inside this process only.
  child.stderr?.on("data", (data) => {
    stderr = (stderr + data).slice(-8192);
  });
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (data) => {
    bytes += Buffer.byteLength(data);
    buffer += data;
    if (bytes > LIMIT) return fail();
    while (buffer.includes("\n")) {
      const end = buffer.indexOf("\n"),
        line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        if (message.jsonrpc !== "2.0") throw Error();
        if (message.method && message.id !== undefined) {
          // Allow rules and the PreToolUse hook authorize bridge tools. Any
          // additional interactive permission or client filesystem request is denied.
          child.stdin?.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              ...(message.method === "session/request_permission"
                ? { result: { outcome: { outcome: "cancelled" } } }
                : {
                    error: {
                      code: -32601,
                      message: "Client capability unavailable",
                    },
                  }),
            }) + "\n",
          );
        } else if (!message.method) {
          const item = pending.get(message.id);
          if (!item) throw Error();
          pending.delete(message.id);
          if (message.error)
            item.reject(Error(acpFailure(item.method, message.error, stderr)));
          else if (message.result && typeof message.result === "object")
            item.resolve(message.result);
          else {
            item.reject(Error("ANTIGRAVITY_PROTOCOL_ERROR"));
            fail();
          }
        }
      } catch {
        fail();
      }
    }
  });
  /** @param {string} method @param {any} params */
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(Error("ANTIGRAVITY_PROTOCOL_ERROR"));
      const id = ++serial;
      pending.set(id, { method, resolve, reject });
      child.stdin?.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  const timer = setTimeout(() => fail("ANTIGRAVITY_ACP_TIMEOUT"), 660000);
  try {
    const init = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "qq-agents", version: "1" },
    });
    if (
      init.protocolVersion !== 1 ||
      init.agentCapabilities?.promptCapabilities?.image !== true ||
      (options.session && init.agentCapabilities?.loadSession !== true)
    )
      throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
    const session = await request(
      options.session ? "session/load" : "session/new",
      {
        cwd: options.workspace,
        mcpServers: [
          {
            name: "qq-agents",
            command: process.execPath,
            args: [
              fileURLToPath(new URL("./antigravity-mcp.mjs", import.meta.url)),
            ],
            env: ["QQ_AGY_ENDPOINT", "QQ_AGY_TOKEN"].map((name) => ({
              name,
              value: process.env[name] || "",
            })),
          },
        ],
        ...(options.session ? { sessionId: options.session } : {}),
      },
    );
    const id = options.session || session.sessionId;
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id || ""))
      throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
    if (options.model)
      await request("session/set_model", {
        sessionId: id,
        modelId: options.model,
      });
    if (options.effort)
      await request("session/set_config_option", {
        sessionId: id,
        configId: "thought_level",
        value: options.effort,
      });
    emit({ event: "init", conversation_id: id });
    const result = await request("session/prompt", {
      sessionId: id,
      prompt: [
        {
          type: "text",
          text:
            (options.groupToolNames
              ? groupToolGuide(options.groupToolNames) +
                (options.bridgeTools ? acpToolFallback + "\n\n" : "")
              : options.session
                ? "ACP session resumed. For qq_send, qq_send_burst, or qq_draft, prefer mcp_qq-agents_qq_reply_call if listed: pass the logical name and argumentsJson containing the serialized original arguments. For another bridge action, use the native MCP tool if it is listed for this turn. " +
                  (options.bridgeTools ? acpToolFallback + " " : "") +
                  "Reuse the same requestId for the same send. A pending or unknown delivery is not a tool lookup error. Check its receipt before any further send. Tool errors from earlier turns do not determine the current catalogue. Only tools authorized by the current bridge may run.\n\n"
                : "") +
            (options.videoFrames
              ? 'For video_read, use mcp_qq-agents_qq_video_call with name="video_read" and argumentsJson containing the serialized video arguments.\n\n'
              : "") +
            (options.desktop
              ? "For desktop_native_control or desktop_browser_control, use the listed qq_desktop_call with the logical tool name and argumentsJson. If desktop_screen_view says a screenshot is ready, finish that response without a desktop decision so the bridge can supply the image.\n\n"
              : "") +
            prompt,
        },
        ...inputImages.flatMap((image) => [
          { type: "text", text: image.label },
          ...(image.data
            ? [{ type: "image", mimeType: image.mimeType, data: image.data }]
            : []),
        ]),
      ],
    });
    if (closed) throw Error(acpFailure("", undefined, stderr));
    requireAcpEnd(result.stopReason);
    // A desktop prompt may request another observation before it finishes.
    const maxVideoBatches = options.videoFrames ? 2 : 0;
    let videoBatches = 0;
    while (options.desktopScreen || videoBatches < maxVideoBatches) {
      const video =
        videoBatches < maxVideoBatches ? await takeVideoFrames() : [];
      // Claim the screen last so no unrelated media request delays its prompt.
      const frame = options.desktopScreen ? await takeDesktopFrame() : null;
      if (closed) throw Error(acpFailure("", undefined, stderr));
      if (!frame && !video.length) break;
      if (video.length) videoBatches++;
      const parts = [
        ...(frame
          ? [
              {
                type: "text",
                text: "这是当前桌面回合已授权的画面。",
              },
              ...("content" in frame ? frame.content : [frame.image]),
            ]
          : []),
        ...(video.length
          ? [
              {
                type: "text",
                text: "这是刚才已授权读取的视频采样帧。看完概览后可直接交流，或按自己的兴趣选一小段回看一次。只有实际入眼的画面才可作为观察证据。",
              },
              ...video,
            ]
          : []),
      ];
      const result = await request("session/prompt", {
        sessionId: id,
        prompt: parts,
      });
      if (closed) throw Error(acpFailure("", undefined, stderr));
      requireAcpEnd(result.stopReason);
      if (frame) await ackDesktopFrame(frame.receiptId).catch(() => {});
    }
    // ACP turn usage can sum several inferences, so never claim it is the latest
    // context occupancy. The framework retains its conservative estimate.
    emit({
      event: "step_update",
      step_update: {
        conversation_id: id,
        step_index: 0,
        state: "DONE",
        step_type: "agent_response",
      },
    });
    emit({
      event: "result",
      result: { conversation_id: id, status: "SUCCESS" },
    });
  } finally {
    clearTimeout(timer);
    child.stdin?.end();
    child.kill();
  }
}

async function main() {
  let input = "";
  for await (const part of process.stdin) {
    input += part;
    if (Buffer.byteLength(input) > LIMIT)
      throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  }
  const message = JSON.parse(input);
  if (message.event !== "user" || typeof message.message?.content !== "string")
    throw Error("ANTIGRAVITY_PROTOCOL_ERROR");
  await runAcp(
    JSON.parse(process.argv[2]),
    message.message.content,
    (event) => process.stdout.write(JSON.stringify(event) + "\n"),
    undefined,
    message.message.inputImages || [],
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    const code = acpFailureCategories.has(error.message)
      ? error.message
      : "ANTIGRAVITY_PROTOCOL_ERROR";
    process.stderr.write(code + "\n");
    process.exitCode = 1;
  });
