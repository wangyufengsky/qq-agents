// @ts-check
import { DshAcpProcess } from "./dsh-acp-process.mjs";
import { openAcpSession, standalonePrompt } from "./dsh-acp-session.mjs";
import { SessionUnavailableFailure } from "./turn-failure.mjs";
import {
  ProjectWorkOutput,
  projectWorkPrompt,
  projectWorkResumeRejected,
  projectWorkTimeoutMs,
} from "./project-work-native.mjs";

/** Local work has its own native tools and no bridge MCP, inbox or chat credentials. */
export class DshAcpProjectWork {
  /** @param {import("./session-contract.mjs").BackendConfig} config @param {string} cwd @param {typeof import("cross-spawn")} [spawn] */
  constructor(config, cwd, spawn) {
    this.create = () => new DshAcpProcess(config, cwd, spawn, { kind: "work" });
  }
  /** @param {import("./project-work-native.mjs").ProjectWorkOptions} options */
  async run(options) {
    const { signal } = options;
    signal.throwIfAborted();
    const w = (this.worker = this.create());
    const abort = () => {
      this.interrupt();
      void w.close();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      await w.ready;
      let id;
      try {
        id = await openAcpSession(
          w,
          { cwd: w.cwd, mcpServers: [] },
          options.session,
          signal,
          w.config.effort,
        );
      } catch (error) {
        if (options.session && error instanceof SessionUnavailableFailure)
          throw projectWorkResumeRejected();
        throw error;
      }
      const output = new ProjectWorkOutput();
      w.update = ({ sessionId, update }) => {
        if (sessionId !== id || signal.aborted) return;
        options.onProgress?.("working");
        if (
          update?.sessionUpdate === "agent_message_chunk" &&
          update.content?.type === "text" &&
          typeof update.content.text === "string"
        )
          output.append(update.content.text);
      };
      w.workSession = id;
      const end = await standalonePrompt(
        w,
        id,
        projectWorkPrompt(options),
        signal,
        options.timeoutMs ?? projectWorkTimeoutMs,
        () => options.onProgress?.("submitted"),
      );
      w.workSession = undefined;
      if (end.reason !== "completed")
        throw Error("PROJECT_WORK_BACKEND_FAILED");
      await w.rpc.request("session/close", { sessionId: id }, 5000);
      signal.throwIfAborted();
      return output.result(id);
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof Error &&
        error.message === "PROJECT_WORK_RESUME_REJECTED"
      )
        throw error;
      throw Error("PROJECT_WORK_BACKEND_FAILED", { cause: error });
    } finally {
      w.workSession = undefined;
      w.update = undefined;
      signal.removeEventListener("abort", abort);
      await w.close();
    }
  }
  interrupt() {
    if (!this.worker) return;
    this.worker.workSession = undefined;
    this.worker.cancelPrompt?.();
  }
  async close() {
    await this.worker?.close();
  }
}
