// @ts-check
import { CodexRpc } from "../../vendor/local-bridge/codex-rpc.mjs";
// Reuse stdio framing and request settlement. ACP has its own handshake and
// no `initialized` notification, and requires the JSON-RPC version field.
export class AcpRpc extends CodexRpc {
  /** @param {any} message @param {Parameters<CodexRpc["write"]>[1]} [onSent] */
  write(message, onSent) {
    if (message.method === "initialized") return;
    if (message.method === "initialize")
      message = {
        ...message,
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "qq-agents-project-work", version: "1" },
        },
      };
    return super.write({ jsonrpc: "2.0", ...message }, onSent);
  }
}
