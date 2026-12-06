import { createReadStream, openSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaLimits } from "./limits.mjs";
import { probeVideo } from "./video-frames.mjs";

// Preparation owns the directory until it publishes an asset. Expiration
// revokes new readers immediately, but in-flight readers still own the file.
export async function prepareVideoAsset(load, signal) {
  const dir = await mkdtemp(join(tmpdir(), "qq-video-"));
  const file = join(dir, "video");
  const remove = () => rm(dir, { recursive: true, force: true, maxRetries: 5 });
  try {
    const source = await load(file);
    signal.throwIfAborted();
    const { size } = await stat(file);
    if (size < 1 || size > mediaLimits.videoBytes) throw Error("VIDEO_LIMIT");
    const info = await probeVideo(file, signal);
    const identity = Symbol();
    let readers = 0;
    let retired = false;
    const acquire = () => {
      if (retired) throw Error("VIDEO_SOURCE_UNAVAILABLE");
      readers++;
      return () => {
        if (--readers === 0 && retired) void remove().catch(() => {});
      };
    };
    return {
      file,
      info,
      size,
      source,
      acquire,
      reference(check, signal, cleanups) {
        const release = acquire();
        let held = true;
        const detach = () => {
          held = false;
          cleanups.delete(dispose);
          signal.removeEventListener("abort", dispose);
        };
        const dispose = () => {
          if (!held) return;
          detach();
          release();
        };
        cleanups.add(dispose);
        signal.addEventListener("abort", dispose, { once: true });
        if (signal.aborted) dispose();
        return {
          kind: "video",
          identity,
          mimeType: "video/mp4",
          size,
          open() {
            try {
              if (!held) throw Error("VIDEO_SOURCE_UNAVAILABLE");
              check();
              const fd = openSync(file, "r");
              const stream = createReadStream(file, { fd }).once(
                "close",
                release,
              );
              detach();
              return stream;
            } catch (error) {
              dispose();
              throw error;
            }
          },
          dispose,
        };
      },
      drop() {
        retired = true;
        return readers ? Promise.resolve() : remove();
      },
    };
  } catch (error) {
    await remove();
    throw error;
  }
}

export function releaseVideoTransfers(ctx) {
  for (const dispose of ctx.videoTransfers ?? []) dispose();
}

export class VideoAssets {
  #entries = new Map();
  #bytes = 0;

  get(key) {
    const entry = this.#entries.get(key);
    return entry?.asset;
  }

  put(key, asset) {
    this.drop(key);
    while (
      this.#bytes + asset.size > mediaLimits.videoCacheBytes ||
      this.#entries.size >= mediaLimits.videoCacheEntries
    )
      this.drop(this.#entries.keys().next().value);
    this.#bytes += asset.size;
    this.#entries.set(key, {
      asset,
      timer: setTimeout(() => this.drop(key), mediaLimits.videoCacheMs).unref(),
    });
  }

  drop(key) {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    this.#bytes -= entry.asset.size;
    clearTimeout(entry.timer);
    return entry.asset.drop().catch(() => {});
  }

  close() {
    return Promise.all([...this.#entries.keys()].map((key) => this.drop(key)));
  }
}
