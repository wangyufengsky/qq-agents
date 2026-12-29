import { Worker } from "node:worker_threads";

// Reject broken packet framing before entering the codec. A packet contains
// at least one 20 ms frame. The actual duration is measured from decoded PCM.
function validate(buffer, limits) {
  if (buffer.length > limits.maxBytes) throw Error("AUDIO_TOO_LARGE");
  let offset = buffer[0] === 2 ? 1 : 0;
  if (buffer.toString("latin1", offset, offset + 9) !== "#!SILK_V3")
    throw Error("INVALID_AUDIO");
  offset += 9;
  let packets = 0;
  while (offset < buffer.length) {
    if (offset + 2 > buffer.length) throw Error("INVALID_AUDIO");
    const size = buffer.readInt16LE(offset);
    offset += 2;
    if (size === -1 && offset === buffer.length) break;
    if (size <= 0 || offset + size > buffer.length)
      throw Error("INVALID_AUDIO");
    offset += size;
    packets++;
    if (packets > limits.maxSeconds * 50) throw Error("AUDIO_TOO_LONG");
    if (packets * 640 + 44 > limits.maxBytes) throw Error("AUDIO_TOO_LARGE");
  }
  if (!packets) throw Error("INVALID_AUDIO");
  return packets;
}

// A decoder failure or timeout must neither hold the event loop nor expose
// codec diagnostics to the calling tool. Only pass the attachment to a worker.
export async function decodeSilk(buffer, limits, signal) {
  signal?.throwIfAborted();
  const packets = validate(buffer, limits);
  const worker = new Worker(new URL("./silk-worker.mjs", import.meta.url), {
    workerData: {
      input: Uint8Array.from(buffer),
      packets,
      maxSeconds: limits.maxSeconds,
      maxBytes: limits.maxBytes,
    },
    env: {},
    execArgv: [],
    stdout: true,
    stderr: true,
  });
  let timer, cancel;
  try {
    return await new Promise((resolve, reject) => {
      const fail = () => reject(Error("INVALID_AUDIO"));
      cancel = () => reject(signal.reason);
      signal?.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => reject(Error("AUDIO_PROBE_FAILED")), 10000);
      worker.once("message", ({ wav, error }) => {
        if (error) reject(Error(error));
        else resolve(Buffer.from(wav));
      });
      worker.once("error", fail);
      worker.once("exit", fail);
    });
  } finally {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener("abort", cancel);
    await worker.terminate();
  }
}
