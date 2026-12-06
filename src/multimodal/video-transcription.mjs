import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { readVideoProcess, videoAudioClip } from "./video-frames.mjs";
import { srtCues } from "./video-subtitles.mjs";

export async function transcribeVideoSegment(audio, startMs, endMs, signal) {
  const model = process.env.QQ_VIDEO_WHISPER_MODEL;
  if (!model) return { status: "transcription-unconfigured" };
  const dir = await mkdtemp(path.join(tmpdir(), "qq-video-asr-"));
  const phase = (ms) => AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  try {
    const download = phase(30_000);
    let source;
    try {
      source = await audio(dir, download);
    } catch (error) {
      if (download.aborted && !signal.aborted)
        return {
          status: "transcription-failed",
          code: "VIDEO_DOWNLOAD_TIMEOUT",
        };
      throw error;
    }
    if (!source) return { status: "transcription-unavailable" };
    const wav = path.join(dir, "clip.wav");
    await videoAudioClip(source, startMs, endMs, wav, signal);
    const prefix = path.join(dir, "clip");
    await readVideoProcess(
      process.env.QQ_VIDEO_WHISPER_CLI || "whisper-cli",
      [
        "-m",
        model,
        "-f",
        wav,
        "-l",
        "auto",
        "-t",
        "4",
        "-ng",
        "-osrt",
        "-of",
        prefix,
      ],
      signal,
      256 * 1024,
    );
    const srt = prefix + ".srt";
    if ((await stat(srt)).size > 64 * 1024)
      return { status: "transcription-unavailable" };
    const cues = srtCues(await readFile(srt, "utf8"), endMs, startMs);
    return cues.length
      ? { status: "machine-transcription", cues }
      : { status: "transcription-empty" };
  } catch (error) {
    signal.throwIfAborted();
    return {
      status: "transcription-failed",
      code: [
        "VIDEO_DECODER_UNAVAILABLE",
        "VIDEO_DECODE_TIMEOUT",
        "VIDEO_DECODE_FAILED",
      ].includes(error.message)
        ? error.message
        : "VIDEO_TRANSCRIPTION_FAILED",
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
