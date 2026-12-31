// @ts-check
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { readLocalSecrets } from "../core/local-secrets.mjs";

// Operator-only bindings live outside editable world config. Neither the
// browser nor a model can supply a manager URL, a credential or an instance.
const schema = z.strictObject({
  port: z.number().int().min(1).max(65535),
  bindings: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        accountId: z.string().min(1),
        httpUrl: z.string(),
        satoriPort: z.number().int().positive(),
        instance: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
      }),
    )
    .min(1),
});
/** @typedef {{id:string,accountId:string,httpUrl:string,gateway:string,satori?:{port:number}}} Route */

export class LLBotManager {
  /** @type {z.infer<typeof schema>|undefined} */
  #config;
  #password = "";
  #denied = false;
  /** @param {string} root @param {typeof fetch} [fetchImpl] */
  constructor(root, fetchImpl = fetch) {
    this.fetch = fetchImpl;
    const dir = path.join(root, "llbot-recovery");
    const file = path.join(dir, "bindings.json");
    if (!fs.existsSync(file)) return;
    try {
      const config = schema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
      for (const key of /** @type {const} */ ([
        "id",
        "accountId",
        "instance",
      ])) {
        if (
          new Set(config.bindings.map((b) => b[key])).size !==
          config.bindings.length
        )
          return;
      }
      this.#password =
        readLocalSecrets(dir).QQ_AGENTS_LLBOT_WEBUI?.trim() || "";
      if (this.#password) this.#config = config;
    } catch {
      /* A broken optional binding must not affect the QQ transport. */
    }
  }
  /** @param {Route} c */
  bound(c) {
    return (
      (c.gateway === "milky" &&
        !!c.satori &&
        this.#config?.bindings.find(
          (b) =>
            b.id === c.id &&
            b.accountId === c.accountId &&
            b.httpUrl === c.httpUrl &&
            b.satoriPort === c.satori?.port,
        )?.instance) ||
      null
    );
  }
  /** @param {string} route @param {boolean} write */
  async #request(route, write) {
    if (this.#denied) throw Error("LLBOT_MANAGER_DENIED");
    try {
      const response = await this.fetch(
        "http://127.0.0.1:" + this.#config?.port + route,
        {
          method: write ? "POST" : "GET",
          redirect: "error",
          signal: AbortSignal.timeout(write ? 20000 : 5000),
          headers: {
            "x-webui-token": createHash("sha256")
              .update(this.#password)
              .digest("hex"),
          },
        },
      );
      if (!response.ok) {
        if ([401, 403].includes(response.status)) this.#denied = true;
        await response.body?.cancel();
        throw Error();
      }
      const result = await response.json();
      if (result?.success !== true) throw Error();
      return result.data;
    } catch {
      throw Error(
        this.#denied ? "LLBOT_MANAGER_DENIED" : "LLBOT_MANAGER_UNAVAILABLE",
      );
    }
  }
  /** @param {Route} c @param {()=>boolean} current @param {()=>void} dispatched */
  async restart(c, current, dispatched) {
    const instance = this.bound(c);
    if (!instance) throw Error("LLBOT_MANAGER_UNBOUND");
    const bots = await this.#request("/i/" + instance + "/api/bots", false);
    const bot = Array.isArray(bots) && bots.length === 1 ? bots[0] : null;
    if (bot?.platform !== "ntqq" || String(bot.selfId) !== c.accountId)
      throw Error("QQ_ACCOUNT_MISMATCH");
    if (!current()) throw Error("CONNECTION_CANCELLED");
    if (bot.status !== 0) return false;
    dispatched();
    await this.#request(
      "/api/manager/instances/" + instance + "/restart",
      true,
    );
    return true;
  }
}
