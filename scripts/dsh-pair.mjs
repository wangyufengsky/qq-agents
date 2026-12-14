import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { discoverDshInstances } from "../src/backends/dsh-discovery.mjs";
import { desktopIdentity, savePairing } from "../src/backends/dsh-desktop.mjs";

// This is an operator action, never a side effect of discovery or automatic recovery.
export async function pairDesktop(
  root,
  { discover = discoverDshInstances, display, signal },
) {
  const find = async () => {
    const hosts = (await discover()).filter(
      (h) => h.id === "relay:desktop" && h.pairing,
    );
    if (hosts.length !== 1) throw Error("DSH_INSTANCE_UNAVAILABLE");
    return hosts[0];
  };
  const host = await find(),
    identity = desktopIdentity(host);
  const id = randomUUID(),
    secret = randomBytes(32).toString("base64url");
  async function post(action) {
    const timeout = AbortSignal.timeout(5000);
    return fetch(new URL("/pairing/" + action, host.url), {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        origin: host.url,
        "user-agent": "QQ Agents Desktop Pairing",
      },
      body: JSON.stringify({ id, secret }),
      signal:
        action === "cancel" ? timeout : AbortSignal.any([signal, timeout]),
    });
  }
  const request = await post("request");
  if (!request.ok) throw Error("DSH_PAIRING_REQUIRED");
  const ticket = await request.json();
  if (
    ticket.id !== id ||
    ticket.secret !== secret ||
    ticket.authority !== host.url ||
    !/^([A-Z2-9]{8})$/.test(ticket.code) ||
    !Number.isSafeInteger(ticket.expiresInMs) ||
    !Number.isSafeInteger(ticket.pollIntervalMs)
  )
    throw Error("DSH_PAIRING_REQUIRED");
  const deadline = Date.now() + Math.min(300000, ticket.expiresInMs);
  const interval = Math.max(1000, Math.min(30000, ticket.pollIntervalMs));
  try {
    display(ticket.code);
    while (Date.now() < deadline) {
      await delay(interval, undefined, { signal });
      if (Date.now() >= deadline) break;
      const response = await post("status");
      const { status } = await response.json();
      if (response.status === 429 && status === "slow-down") continue;
      if (!response.ok) break;
      if (status === "pending") continue;
      if (status !== "completed") break;
      const cookie = response.headers.get("set-cookie")?.split(";")[0];
      if (desktopIdentity(await find()) !== identity)
        throw Error("DSH_INSTANCE_UNAVAILABLE");
      signal.throwIfAborted();
      savePairing(root, host, cookie);
      return;
    }
    throw Error("DSH_PAIRING_REQUIRED");
  } catch (error) {
    await post("cancel").catch(() => {});
    throw error;
  }
}
if (import.meta.main) {
  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  try {
    const [flag, dir, ...extra] = process.argv.slice(2);
    if (
      flag !== "--data" ||
      !dir ||
      extra.length ||
      !fs.statSync(path.join(dir, "admin-token")).isFile()
    )
      throw Error();
    await pairDesktop(path.resolve(dir), {
      signal: abort.signal,
      display: (code) =>
        console.log(
          "请在 DSH 远程连接中核对配对码 %s。批准将授予本机桥接 Host 所有者权限，取消请按 Ctrl+C。",
          code,
        ),
    });
    console.log("配对成功。请在管理台选择 desktop 实例并检测连接。");
  } catch {
    console.error(
      "未完成配对。请检查 --data 目录、桌面 Relay 和设备配对状态。",
    );
    process.exitCode = 1;
  }
}
