import { parentPort, workerData } from "node:worker_threads";
import { decode } from "silk-wasm";

const { input, packets, maxSeconds, maxBytes } = workerData;
const rate = 16000;
function result(pcm) {
  // One channel, 16-bit little endian. Don't trust a duration advertised
  // by a sender, or treat an incomplete decode as a shorter recording.
  if (!pcm.length || pcm.length % 2 || pcm.length < packets * 640)
    return { error: "INVALID_AUDIO" };
  if (pcm.length > maxSeconds * rate * 2) return { error: "AUDIO_TOO_LONG" };
  if (pcm.length + 44 > maxBytes) return { error: "AUDIO_TOO_LARGE" };
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(pcm.length + 36, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(pcm.length, 40);
  wav.set(pcm, 44);
  return { wav };
}
try {
  const response = result((await decode(input, rate)).data);
  parentPort.postMessage(response, response.wav ? [response.wav.buffer] : []);
} catch {
  parentPort.postMessage({ error: "INVALID_AUDIO" });
}
