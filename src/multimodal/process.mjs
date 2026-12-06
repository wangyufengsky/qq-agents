import { spawn } from "node:child_process";
import { buildChildEnv } from "../core/child-env.mjs";

export function mediaCommand(tool, command) {
  if (command && command !== tool) return command;
  if (tool !== "ffmpeg" && tool !== "ffprobe") return tool;
  return (
    process.env[tool === "ffprobe" ? "FFPROBE_PATH" : "FFMPEG_PATH"] || tool
  );
}

export function runMediaProcess(
  tool,
  args,
  { command, input, signal, timeoutMs, maxBytes, errors },
) {
  if (signal?.aborted) return Promise.reject(Error("ABORTED"));
  return new Promise((resolve, reject) => {
    const child = spawn(mediaCommand(tool, command), args, {
      stdio: [input ? "pipe" : "ignore", "pipe", "ignore"],
      env: buildChildEnv("media"),
      windowsHide: true,
    });
    const chunks = [];
    let size = 0,
      failure;
    const stop = (error) => {
      failure ??= Error(error);
      child.kill("SIGKILL");
    };
    const abort = () => stop("ABORTED");
    const timer =
      timeoutMs && setTimeout(() => stop(errors.timeout), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) stop(errors.limit);
      else if (!failure) chunks.push(chunk);
    });
    child.on("error", (error) => {
      failure ??= Error(
        error.code === "ENOENT" ? errors.unavailable : errors.failed,
      );
    });
    child.stdin?.on("error", (error) => {
      if (error.code !== "EPIPE") stop(errors.failed);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else if (code !== 0) reject(Error(errors.failed));
      else resolve(Buffer.concat(chunks, size));
    });
    child.stdin?.end(input);
  });
}

export const ffmpegSingleThread = ["-threads", "1", "-filter_threads", "1"];
