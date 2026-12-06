import http from "node:http";
import https from "node:https";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip } from "node:zlib";
import { validateFetchUrl } from "../../vendor/social-reader/safe-fetch.js";

export function validateWithSignal(raw, validate, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const finish = (complete, value) => {
      signal.removeEventListener("abort", abort);
      complete(value);
    };
    const abort = () => finish(reject, signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => validate(raw))
      .then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      );
  });
}

const redirects = new Set([301, 302, 303, 307, 308]);

/** @param {import("node:stream").Readable | AsyncIterable<Buffer>} source
 * @param {string} destination
 * @param {{signal: AbortSignal, maxBytes: number, check?: () => void}} options */
export async function writeMediaStream(
  source,
  destination,
  { signal, maxBytes, check },
) {
  let bytes = 0;
  const stage = `${destination}.${randomUUID()}.part`;
  try {
    await pipeline(
      source,
      async function* (chunks) {
        for await (const chunk of chunks) {
          check?.();
          bytes += chunk.length;
          if (bytes > maxBytes) throw Error("FILE_TOO_LARGE");
          yield chunk;
        }
      },
      createWriteStream(stage, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    signal.throwIfAborted();
    await rename(stage, destination);
    return { bytes };
  } finally {
    await rm(stage, { force: true });
  }
}

// The URL still supplies Host and TLS identity; only this validated lookup can
// supply socket addresses. Node bounds each connection attempt before failover.
export function pinnedResponse(url, addresses, { signal, headers }) {
  const pinned = addresses.map((address) => ({
    address,
    family: net.isIP(address),
  }));
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? https : http).get(
      url,
      {
        signal,
        agent: false,
        headers,
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 350,
        lookup: (_host, options, callback) => {
          if (options.all) callback(null, pinned);
          else callback(null, pinned[0].address, pinned[0].family);
        },
      },
      resolve,
    );
    request.on("error", reject);
  });
}

function completeRange(value) {
  const range = /^bytes 0-(\d+)\/(\d+)$/.exec(value || "");
  return range && Number(range[1]) + 1 === Number(range[2]);
}

export async function requestFile(
  url,
  addresses,
  {
    maxBytes,
    signal,
    includeType = false,
    onBytes,
    headers,
    allowFullRange = false,
    destination,
  },
) {
  let stage;
  try {
    const response = await pinnedResponse(url, addresses, {
      signal,
      headers: { ...headers, "accept-encoding": "gzip, br" },
    });
    if (redirects.has(response.statusCode)) {
      response.destroy();
      return { redirect: String(response.headers.location || "") };
    }
    const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
    const decoder =
      encoding === "gzip"
        ? createGunzip
        : encoding === "br"
          ? createBrotliDecompress
          : null;
    if (
      (response.statusCode !== 200 &&
        !(
          allowFullRange &&
          response.statusCode === 206 &&
          completeRange(response.headers["content-range"])
        )) ||
      (encoding && encoding !== "identity" && !decoder)
    ) {
      response.destroy();
      throw Error("FILE_DOWNLOAD_HTTP_ERROR");
    }
    if (Number(response.headers["content-length"]) > maxBytes) {
      response.destroy();
      throw Error("FILE_TOO_LARGE");
    }
    let bytes = 0;
    const bounded = (account) => {
      let size = 0;
      return new Transform({
        transform(chunk, _encoding, done) {
          size += chunk.length;
          try {
            if (account) {
              bytes = size;
              onBytes?.(chunk.length);
            }
          } catch (error) {
            done(error);
            return;
          }
          done(size > maxBytes ? Error("FILE_TOO_LARGE") : null, chunk);
        },
      });
    };
    const chunks = [];
    if (destination) stage = `${destination}.${randomUUID()}.part`;
    const output = stage
      ? createWriteStream(stage, { flags: "wx", mode: 0o600 })
      : new Writable({
          write(chunk, _encoding, done) {
            chunks.push(chunk);
            done();
          },
        });
    await pipeline(
      [
        response,
        ...(decoder ? [bounded(false), decoder()] : []),
        bounded(true),
        output,
      ],
      { signal },
    );
    signal.throwIfAborted();
    if (stage) {
      await rename(stage, destination);
      stage = undefined;
    }
    return {
      ...(destination ? { bytes } : { buffer: Buffer.concat(chunks, bytes) }),
      ...(includeType && {
        contentType: String(
          response.headers["content-type"] || "application/octet-stream",
        ),
      }),
    };
  } catch (error) {
    if (signal.aborted)
      throw Error("FILE_DOWNLOAD_CANCELLED", { cause: error });
    if (/^(FILE_|DESKTOP_)/.test(error.message)) throw error;
    throw Error("FILE_DOWNLOAD_FAILED", { cause: error });
  } finally {
    if (stage) await rm(stage, { force: true });
  }
}

/** @param {string} raw @param {{maxBytes: number, signal?: AbortSignal, destination?: string}} options
 * @param {any} [transport] */
export async function downloadFile(
  raw,
  { maxBytes, signal, destination },
  {
    validate = validateFetchUrl,
    request = requestFile,
    headers,
    allowFullRange,
  } = {},
) {
  const initial = raw;
  const deadline = AbortSignal.timeout(60000);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (let hop = 0; hop <= 5; hop++) {
    combined.throwIfAborted();
    let checked;
    try {
      checked = await validateWithSignal(raw, validate, combined);
    } catch {
      combined.throwIfAborted();
      throw Error("FILE_URL_DENIED");
    }
    combined.throwIfAborted();
    let result;
    try {
      result = await request(checked.url, checked.addresses, {
        maxBytes,
        signal: combined,
        ...(headers && {
          headers:
            hop === 0 || checked.url.origin === new URL(initial).origin
              ? headers
              : Object.fromEntries(
                  Object.entries(headers).filter(([key]) =>
                    ["user-agent", "referer", "range"].includes(
                      key.toLowerCase(),
                    ),
                  ),
                ),
        }),
        ...(allowFullRange && { allowFullRange }),
        ...(destination && { destination }),
      });
    } catch (error) {
      // The response may emit 'aborted' before the request emits AbortError.
      // Preserve cancellation/deadline identity instead of reporting a network failure.
      combined.throwIfAborted();
      throw error;
    }
    combined.throwIfAborted();
    if (result.buffer || Number.isSafeInteger(result.bytes))
      return { ...result, origin: checked.url.origin };
    if (!result.redirect) throw Error("FILE_REDIRECT_INVALID");
    try {
      raw = new URL(result.redirect, checked.url).toString();
    } catch (error) {
      throw Error("FILE_REDIRECT_INVALID", { cause: error });
    }
  }
  throw Error("FILE_REDIRECT_LIMIT");
}
