// @ts-check
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  dshHomeDir,
  looksLikeDsh,
  dshBaseUrlCandidates,
  listDesktopListenPorts,
} from "../../vendor/dsh-qq/dsh-endpoint.mjs";

const exec = promisify(execFile);
/**
 * @typedef {{pid: number | null | undefined, url: string}} DshListener
 * @typedef {{id: string, label: string, url: string, pid: number | null,
 *   pairing?: boolean, authorityId?: string, ownerEpoch?: number, startedAt?: unknown, home?: string, followsRestart: boolean}} DshCandidate
 */
/** @param {string} text */
export function parseDshListeners(text) {
  /** @type {number | undefined} */
  let pid;
  /** @type {string | undefined} */
  let command;
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("c")) command = line.slice(1);
    const m = /^n(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/.exec(line);
    if (m && pid !== undefined && pid > 0 && command?.startsWith("DeepSeek"))
      rows.push({ pid, url: `http://127.0.0.1:${Number(m[1])}` });
  }
  return rows;
}
/** @returns {Promise<DshListener[]>} */
async function listeners() {
  const fallback = async () => {
    const ports = await listDesktopListenPorts();
    return [
      ...new Set([
        ...ports.map((p) => `http://127.0.0.1:${p}`),
        ...dshBaseUrlCandidates(),
      ]),
    ].map((url) => ({ pid: null, url }));
  };
  if (process.platform !== "darwin") return fallback();
  try {
    const { stdout } = await exec(
      "/usr/sbin/lsof",
      ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-c", "DeepSeek", "-Fpcn"],
      { timeout: 3000, maxBuffer: 1024 * 1024 },
    );
    const rows = parseDshListeners(stdout);
    return rows.length ? rows : fallback();
  } catch {
    return fallback();
  }
}
/** @param {string} file */
async function json(file) {
  const stat = await fs.stat(file);
  if (stat.size > 65536) throw Error("DSH_DESCRIPTOR_INVALID");
  return JSON.parse(await fs.readFile(file, "utf8"));
}
/** @param {string} value */
export function localDshUrl(value) {
  const u = new URL(value);
  if (
    u.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.pathname !== "/"
  )
    throw Error("DSH_ENDPOINT_INVALID");
  return u.origin;
}
// A cached client can outlive the listener. Never send its credential to a reused port.
/** @param {DshCandidate} host */
export async function assertDesktopOwner(host) {
  try {
    if (!host.home || !host.pid) throw Error();
    const dir = path.join(host.home, "plugins", "dsh-relay", "desktop");
    const [endpoint, status] = await Promise.all([
      json(path.join(dir, "relay-endpoint.json")),
      json(path.join(dir, "relay-status.json")),
    ]);
    if (
      status.state !== "ready" ||
      status.profile !== "desktop" ||
      status.ownerPid !== host.pid ||
      status.processStartedAt !== host.startedAt ||
      localDshUrl(endpoint.hostWebUrl) !== host.url ||
      path.resolve(status.dshHome) !== path.resolve(host.home) ||
      ![endpoint, status].every(
        (x) =>
          x.mode === "embedded" &&
          x.authorityId === host.authorityId &&
          x.ownerEpoch === host.ownerEpoch,
      )
    )
      throw Error();
    process.kill(host.pid, 0);
  } catch {
    throw Error("DSH_INSTANCE_UNAVAILABLE");
  }
}

// Only a verified desktop descriptor can opt into the device pairing protocol.
/** @param {string} url */
async function pairingPage(url) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(1500),
    headers: { accept: "text/html" },
  });
  try {
    if (
      ![200, 401].includes(response.status) ||
      !response.headers.get("content-type")?.startsWith("text/html") ||
      !response.body
    )
      return false;
    let page = "";
    for await (const chunk of response.body) {
      page += Buffer.from(chunk).toString();
      if (page.length > 131072) return false;
    }
    return (
      page.includes("<dsh-device-pairing>") &&
      page.includes('src="./pairing/client.js"')
    );
  } finally {
    await response.body?.cancel();
  }
}

// Read published routing metadata, never Relay credentials or conversation data.
/**
 * @param {{home?: string, list?: () => Promise<DshListener[]>,
 *   probe?: (url: string) => Promise<boolean>, configuredUrl?: string}} [options]
 * @returns {Promise<DshCandidate[]>}
 */
export async function discoverDshInstances({
  home = dshHomeDir(),
  list = listeners,
  probe = looksLikeDsh,
  configuredUrl,
} = {}) {
  const live = await list(),
    result = [],
    claimed = new Set();
  const base = path.join(home, "plugins", "dsh-relay");
  /** @type {string[]} */
  let profiles = [];
  try {
    profiles = await fs.readdir(base);
  } catch {
    // No relay plugin directory: no profiles to discover.
  }
  for (const profile of profiles.sort()) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(profile)) continue;
    try {
      const dir = path.join(base, profile);
      const [endpoint, status] = await Promise.all([
        json(path.join(dir, "relay-endpoint.json")),
        json(path.join(dir, "relay-status.json")),
      ]);
      const url = localDshUrl(endpoint.hostWebUrl);
      if (
        endpoint.mode !== "embedded" ||
        status.mode !== "embedded" ||
        status.state !== "ready" ||
        endpoint.authorityId !== status.authorityId ||
        endpoint.ownerEpoch !== status.ownerEpoch ||
        path.resolve(status.dshHome || "") !== path.resolve(home) ||
        !live.some((x) => x.pid === status.ownerPid && x.url === url)
      )
        continue;
      const pairing = !(await probe(url));
      if (
        pairing &&
        (profile !== "desktop" ||
          status.profile !== profile ||
          !Number.isSafeInteger(status.ownerPid) ||
          status.ownerPid <= 0 ||
          !status.authorityId ||
          typeof status.authorityId !== "string" ||
          !Number.isSafeInteger(status.ownerEpoch) ||
          !(await pairingPage(url)))
      )
        continue;
      result.push({
        ...(pairing
          ? {
              pairing: true,
              authorityId: status.authorityId,
              ownerEpoch: status.ownerEpoch,
            }
          : {}),
        id: "relay:" + profile,
        label: "桌面 DSH · " + profile,
        url,
        pid: status.ownerPid,
        startedAt: status.processStartedAt,
        home,
        followsRestart: true,
      });
      claimed.add(url);
    } catch {
      /* An unpublished/stale descriptor is not a candidate. */
    }
  }
  const urls = new Map(live.map((x) => [x.url, x.pid]));
  if (configuredUrl)
    urls.set(localDshUrl(configuredUrl), urls.get(localDshUrl(configuredUrl)));
  for (const [url, pid] of urls) {
    if (claimed.has(url) || !(await probe(url))) continue;
    result.push({
      id: "endpoint:" + url,
      label: "DSH · " + new URL(url).port,
      url,
      pid: pid || null,
      followsRestart: false,
    });
  }
  return result;
}
/**
 * @param {import("./session-contract.mjs").BackendConfig} config
 * @param {DshCandidate[]} candidates
 * @param {string} [selectedId]
 * @param {{automatic?: boolean}} [options]
 */
export function selectDshInstance(
  config,
  candidates,
  selectedId,
  { automatic = false } = {},
) {
  const binding = selectedId || config.recovery?.dshInstance;
  if (binding) {
    const selected = candidates.find((x) => x.id === binding);
    if (
      !selected &&
      binding === "relay:web" &&
      candidates.some((x) => x.pairing)
    )
      throw Error("DSH_SELECTION_REQUIRED");
    if (!selected) throw Error("DSH_INSTANCE_UNAVAILABLE");
    return selected;
  }
  const configured =
    config.baseUrl &&
    candidates.find(
      (x) =>
        x.url === /** @type {string} */ (config.baseUrl).replace(/\/$/, ""),
    );
  if (configured && !configured.pairing) return configured;
  if (automatic && config.baseUrl) throw Error("DSH_SELECTION_REQUIRED");
  if (candidates.length > 1 || candidates[0]?.pairing)
    throw Error("DSH_SELECTION_REQUIRED");
  if (!candidates.length) throw Error("DSH_NOT_FOUND");
  return candidates[0];
}
/** @param {import("./session-contract.mjs").BackendConfig} config
 * @param {(url: string) => boolean} reserved
 * @returns {Promise<{url:string, pairing?:false} | DshCandidate>} */
export async function resolveDshInstance(config, reserved = () => false) {
  // An explicit endpoint stays explicit until the administrator chooses an instance.
  if (!config.recovery?.dshInstance && config.baseUrl) {
    const url = localDshUrl(config.baseUrl);
    if (reserved(url)) throw Error("DSH_SELECTION_REQUIRED");
    if (!(await looksLikeDsh(url))) throw Error("DSH_NOT_FOUND");
    return { url };
  }
  return selectDshInstance(
    config,
    (await discoverDshInstances()).filter(({ url }) => !reserved(url)),
  );
}
