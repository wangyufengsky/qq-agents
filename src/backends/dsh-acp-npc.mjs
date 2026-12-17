// @ts-check
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { DshAcpProcess } from "./dsh-acp-process.mjs";
import {
  openAcpSession,
  standalonePrompt,
  waitMarker,
} from "./dsh-acp-session.mjs";
import { deferred } from "./dsh-role-sessions.mjs";
import { SessionUnavailableFailure } from "./turn-failure.mjs";

/** @param {import("./session-contract.mjs").BackendConfig} config
 * @param {string} root @param {import("./session-contract.mjs").RunParams} params
 * @param {typeof import("cross-spawn")} [spawn] */
export async function runNpcAcp(config, root, params, spawn) {
  const { modelSelection: route, npcContinuity: continuity, signal } = params;
  signal.throwIfAborted();
  if (!route?.model || !route.provider)
    throw Error("BACKEND_MODEL_UNAVAILABLE");
  const text = [params.instructions, params.prompt]
    .filter(Boolean)
    .join("\n\n");
  const previous = continuity?.previous?.id;
  const cwd = path.join(
    root,
    createHash("sha256")
      .update(continuity?.scope ?? "guest")
      .digest("hex"),
  );
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const worker = new DshAcpProcess(
    {
      ...config,
      model: route.model,
      provider: route.provider,
      effort: route.effort,
    },
    cwd,
    spawn,
    {
      kind: "npc",
      continuity,
      inputHash: createHash("sha256").update(text).digest("hex"),
      bytes: Buffer.byteLength(text),
    },
  );
  const abort = () => {
    worker.cancelPrompt?.();
    void worker.close();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await worker.ready;
    const opened = deferred();
    worker.marker = (event) => {
      if (event.type === "npc/open") opened.resolve(event);
    };
    const id = await openAcpSession(
      worker,
      { cwd, mcpServers: [] },
      previous,
      signal,
      route.effort,
    );
    const check = await waitMarker(opened.promise, signal);
    if (!check?.verified || check.sessionId !== id) {
      if (previous)
        throw new SessionUnavailableFailure("DSH_SESSION_UNAVAILABLE");
      throw Error("DSH_RECOVERY_STATE_UNVERIFIED");
    }
    const result = await standalonePrompt(
      worker,
      id,
      text,
      signal,
      25000,
      params.onInputDispatch,
    );
    if (
      !result.npcReply ||
      (result.npcReply.npcSession && result.npcReply.npcSession.id !== id)
    )
      throw Error("DSH_RECOVERY_STATE_UNVERIFIED");
    await worker.rpc.request("session/close", { sessionId: id }, 5000);
    signal.throwIfAborted();
    return result.npcReply;
  } finally {
    signal.removeEventListener("abort", abort);
    await worker.close();
  }
}
