// @ts-check
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { NodeApiClient } from "../../vendor/dsh-qq/dsh-client.js";
import { openNoFollow } from "../core/no-follow.mjs";
import { assertDesktopOwner, localDshUrl } from "./dsh-discovery.mjs";

/** @typedef {import("./dsh-discovery.mjs").DshCandidate} Candidate */
/** @param {Candidate} host */
export function desktopIdentity(host) {
  if (
    !host.pairing ||
    host.id !== "relay:desktop" ||
    !host.pid ||
    !host.authorityId ||
    !Number.isSafeInteger(host.ownerEpoch) ||
    !host.home
  )
    throw Error("DSH_INSTANCE_UNAVAILABLE");
  return JSON.stringify([
    localDshUrl(host.url),
    host.home,
    host.pid,
    host.authorityId,
    host.ownerEpoch,
    host.startedAt,
  ]);
}

/** @param {string} root */
const filename = (root) => path.join(root, "credentials.dsh-desktop");
/** @param {unknown} value */
function validCookie(value) {
  return (
    typeof value === "string" &&
    value.length < 8192 &&
    /^dsh-remote-[\w-]{43}=v[23]\.[\w-]+\.[\w-]+$/.test(value)
  );
}

/** @param {string} root @param {Candidate} host @param {string} cookie */
export function savePairing(root, host, cookie) {
  if (!validCookie(cookie)) throw Error("DSH_PAIRING_REQUIRED");
  const file = filename(root),
    tmp = file + "." + randomUUID();
  const record = JSON.stringify({ identity: desktopIdentity(host), cookie });
  fs.writeFileSync(tmp, record, { flag: "wx", mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** @param {string} root @param {Candidate} host */
function readPairing(root, host) {
  try {
    const fd = openNoFollow(filename(root));
    try {
      const st = fs.fstatSync(fd);
      if (
        !st.isFile() ||
        st.size > 16384 ||
        (process.platform !== "win32" &&
          ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()))
      )
        throw Error();
      const record = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (
        record.identity === desktopIdentity(host) &&
        validCookie(record.cookie)
      )
        return String(record.cookie);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Missing, unreadable and invalid credentials all require a new owner decision.
  }
  throw Error("DSH_PAIRING_REQUIRED");
}

// A paired Host must never fall through to the legacy Web authentication path.
// Both the HTTP transport and the inherited mux use ensureAuth.

export class DesktopClient extends NodeApiClient {
  /** @param {Candidate} host @param {string} root */
  constructor(host, root) {
    super(localDshUrl(host.url), 30000, {});
    this.desktopHost = host;
    this.root = root;
  }
  invalidateAuth() {
    this.cookie = null;
  }
  /** @param {AbortSignal} [signal] */
  async ensureAuth(signal) {
    signal?.throwIfAborted();
    if (this.baseUrl !== this.desktopHost.url)
      throw Error("DSH_INSTANCE_UNAVAILABLE");
    await assertDesktopOwner(this.desktopHost);
    signal?.throwIfAborted();
    this.cookie = readPairing(this.root, this.desktopHost);
    return this.cookie;
  }
  /** @param {URL} input @param {RequestInit} init */
  async doFetch(input, init) {
    if (input.origin !== this.desktopHost.url)
      throw Error("DSH_INSTANCE_UNAVAILABLE");
    const headers = new Headers(init.headers);
    headers.set("cookie", await this.ensureAuth(init.signal ?? undefined));
    const response = await fetch(input, {
      ...init,
      headers,
      redirect: "error",
    });
    if (response.status === 401) {
      await response.body?.cancel();
      throw Error("DSH_PAIRING_REQUIRED");
    }
    return response;
  }
}

/** @param {Awaited<ReturnType<typeof import("./dsh-discovery.mjs").resolveDshInstance>>} found @param {string} [root] */
export function createDshClient(found, root) {
  if (!found.pairing) return new NodeApiClient(found.url, 30000, {});
  if (!root) throw Error("DSH_PAIRING_REQUIRED");
  return new DesktopClient(found, root);
}
