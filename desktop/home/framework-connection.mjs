import { unwatchFile, watchFile } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { currentFile, selectedWorldPaths } from "../../src/gaia/generation.mjs";

const tokenFile = "desktop-home-token";

export function createFrameworkConnection(root, listenPort) {
  let cached;
  let pending;
  let policyFile;
  const files = [
    join(root, tokenFile),
    ...(listenPort === undefined ? [join(root, currentFile)] : []),
  ];
  let watching = false;
  let closed = false;

  function invalidate(credentials) {
    if (credentials && credentials !== cached) return;
    cached = undefined;
    pending = undefined;
  }

  function changed() {
    invalidate();
  }

  function trackFiles() {
    if (watching) return;
    watching = true;
    // Async stat watches detect atomic replacements even when directory events coalesce.
    for (const file of files)
      watchFile(file, { interval: 1000, persistent: false }, changed);
  }

  async function configuredPort() {
    const { config } = selectedWorldPaths(root);
    if (config !== policyFile) {
      if (policyFile) unwatchFile(policyFile, changed);
      policyFile = config;
      watchFile(config, { interval: 1000, persistent: false }, changed);
    }
    const text = await readFile(config, "utf8");
    return JSON.parse(text).port ?? 3210;
  }

  async function readConnection() {
    try {
      const [port, tokenText] = await Promise.all([
        listenPort ?? configuredPort(),
        readFile(join(root, tokenFile), "utf8"),
      ]);
      const token = tokenText.trim();
      if (
        Number.isInteger(port) &&
        port >= 1 &&
        port <= 65535 &&
        /^[a-f0-9]{64}$/.test(token)
      ) {
        return Object.freeze({ port, token });
      }
    } catch {
      // Keep local file paths and parser input out of connection errors.
    }
    throw Error("DESKTOP_CONNECTION_INVALID");
  }

  async function get() {
    if (closed) throw Error("DESKTOP_CONNECTION_FAILED");
    trackFiles();
    if (cached) return cached;
    if (!pending) {
      const loading = readConnection()
        .then(
          (credentials) => {
            if (pending !== loading) return get();
            cached = credentials;
            return credentials;
          },
          (error) => {
            if (pending !== loading) return get();
            throw error;
          },
        )
        .finally(() => {
          if (pending === loading) pending = undefined;
        });
      pending = loading;
    }
    return pending;
  }

  return {
    get,
    invalidate,
    close() {
      closed = true;
      if (watching) for (const file of files) unwatchFile(file, changed);
      if (policyFile) unwatchFile(policyFile, changed);
      invalidate();
    },
  };
}
