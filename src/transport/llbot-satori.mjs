// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { imageAsset } from "../multimodal/image.mjs";
import { milkyPeer, milkyRefusal, uin } from "./milky-content.mjs";
import { validTime } from "./milky-events.mjs";

const identifier = z.string().trim().min(1).max(200);
const feedList = z.object({
  uin: z.string(),
  feeds: z.array(
    z.object({
      uin: z.string(),
      feedId: identifier,
      content: z.string(),
      createdAt: z.number().int().nonnegative().nullish(),
      commentCount: z.number().int().min(0).max(1_000_000_000),
      media: z.array(z.object({ type: z.enum(["image", "video"]) })),
    }),
  ),
});

/** A per-attachment HTTP client. No event stream or arbitrary native method
 * is exposed to callers. Login failures never close the Milky socket.
 * @param {string} accountId
 * @param {{port:number, tokenEnv:string}} options
 * @param {typeof fetch} fetchImpl
 */
export function createSatori(accountId, { port, tokenEnv }, fetchImpl) {
  const base = "http://127.0.0.1:" + port + "/v1/";
  const lifetime = new AbortController();
  /** @type {{verified:boolean, error:string|null}} */
  const status = { verified: false, error: null };
  /** @type {{online:boolean|null, checkedAt:number|null}} */
  const loginState = { online: null, checkedAt: null };

  /** @param {string} route @param {unknown} body
   * @param {{signal?:AbortSignal, write?:boolean, maxBytes?:number}} [opts] */
  async function request(
    route,
    body,
    { signal, write = false, maxBytes = 65536 } = {},
  ) {
    const token = process.env[tokenEnv];
    if (lifetime.signal.aborted || signal?.aborted)
      throw milkyRefusal("SATORI_UNAVAILABLE");
    if (!token) {
      status.verified = false;
      status.error = "SATORI_TOKEN_ENV_MISSING";
      throw milkyRefusal(status.error);
    }
    // Once dispatched, a write must retain its real receipt even on detach.
    const timeout = AbortSignal.timeout(write ? 30000 : 10000);
    const abort = write
      ? timeout
      : AbortSignal.any([
          timeout,
          lifetime.signal,
          ...(signal ? [signal] : []),
        ]);
    let code = "SATORI_UNAVAILABLE";
    let refused = false;
    try {
      const response = await fetchImpl(base + route, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer " + token,
          "Satori-Platform": "ntqq",
          "Satori-User-ID": accountId,
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: abort,
      });
      if (!response.ok) {
        refused = [401, 403, 404].includes(response.status);
        if (response.status === 404) code = "SATORI_UNSUPPORTED";
        else if (refused) {
          status.verified = false;
          code = "SATORI_ACCESS_DENIED";
        }
        await response.body?.cancel().catch(() => {});
        throw Error(code);
      }
      code = "SATORI_INVALID_RESPONSE";
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > maxBytes) throw Error(code);
        chunks.push(chunk);
      }
      abort.throwIfAborted();
      const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      status.error = null;
      return result;
    } catch {
      // Response bodies and fetch errors can include paths, credentials or text.
      if (!signal?.aborted) status.error = code;
      if (refused)
        throw milkyRefusal(
          code,
          code === "SATORI_UNSUPPORTED" ? "ACTION_UNSUPPORTED" : undefined,
        );

      throw Error(code);
    }
  }

  async function checkLogin() {
    // Keep a transport error distinct from an explicit offline response.
    let online = null;
    try {
      const login = await request("login.get", {});
      if (login?.platform !== "ntqq" || login.user?.id !== accountId)
        status.error = "SATORI_ACCOUNT_MISMATCH";
      else if (login.status === 1) online = true;
      else {
        if (login.status === 0) online = false;
        status.error = "SATORI_UNAVAILABLE";
      }
    } catch {
      status.error ??= "SATORI_UNAVAILABLE";
    }
    status.verified = online === true;
    loginState.online = online;
    loginState.checkedAt = Date.now();
  }
  // Share one probe between the connection monitor and tool readiness.
  /** @type {Promise<void>|undefined} */
  let checking;
  const check = () =>
    (checking ??= checkLogin().finally(() => {
      checking = undefined;
    }));
  void check();
  async function ready() {
    if (lifetime.signal.aborted) throw milkyRefusal("SATORI_UNAVAILABLE");
    if (!status.verified) await check();
    if (!status.verified || lifetime.signal.aborted)
      throw milkyRefusal(
        status.error ?? "SATORI_UNAVAILABLE",
        status.error === "SATORI_ACCOUNT_MISMATCH"
          ? "QQ_ACCOUNT_MISMATCH"
          : "QZONE_LOGIN_REQUIRED",
      );
  }

  /** @param {string} target
   * @param {{limit:number,signal?:AbortSignal,validate?:()=>void}} options */
  async function recent(target, { limit, signal, validate }) {
    uin(target);
    if (!Number.isInteger(limit) || limit < 1 || limit > 10)
      throw Error("INVALID_TARGET");
    await ready();
    validate?.();
    const result = feedList.safeParse(
      await request(
        "internal/web/getQzoneUserFeeds",
        [{ uin: target, count: limit, filterAds: true }],
        { signal, maxBytes: 2 * 1024 * 1024 },
      ),
    );
    validate?.();
    if (!result.success)
      throw milkyRefusal(
        "SATORI_INVALID_RESPONSE",
        "QZONE_RESPONSE_UNREADABLE",
      );
    // The top-level uin only echoes our request; validate individual authors too.
    const { uin: owner, feeds } = result.data;
    if (owner !== target || feeds.some((item) => item.uin !== target))
      throw milkyRefusal("SATORI_INVALID_RESPONSE", "QZONE_TARGET_MISMATCH");
    return feeds.slice(0, limit).map((item) => ({
      id: item.feedId,
      text: item.content.slice(0, 1000),
      createdAt:
        item.createdAt && validTime(item.createdAt)
          ? new Date(item.createdAt * 1000).toISOString()
          : null,
      comments: item.commentCount,
      images: item.media.filter((m) => m.type === "image").length,
    }));
  }

  return {
    status,
    loginState,
    checkLogin: check,
    close: () => lifetime.abort(),
    /** @param {{limit:number,signal?:AbortSignal,validate?:()=>void}} args */
    qzoneRecent: (args) => recent(accountId, args),
    /** @param {{userId:string,limit:number,signal?:AbortSignal,validate?:()=>void}} args */
    peerQzoneRecent: (args) => recent(args.userId, args),
    /** @param {{content:string}} post @param {AbortSignal} [signal] */
    async qzonePost({ content }, signal) {
      await ready();
      const r = await request(
        "internal/web/publishQzoneMood",
        [{ content, visibility: "public" }],
        { write: true, signal, maxBytes: 2 * 1024 * 1024 },
      );
      // -1 is also returned when the plugin could not decode a live publish response.
      if (
        r?.ok === false &&
        Number.isInteger(r.code) &&
        r.code !== 0 &&
        r.code !== -1
      )
        throw milkyRefusal("QZONE_REJECTED", "QZONE_REJECTED");
      return {
        confirmed:
          r?.ok === true &&
          r.code === 0 &&
          identifier.safeParse(r.feedId).success,
      };
    },
    /** @param {{bytes:Buffer,mimeType:string}} asset @param {AbortSignal} [signal] */
    async collectSticker(asset, signal) {
      await ready();
      let dir;
      try {
        let file;
        try {
          const image = imageAsset(asset.bytes, asset.mimeType);
          dir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-sticker-"));
          file = path.join(dir, "image." + image.mimeType.slice(6));
          fs.writeFileSync(file, image.bytes, { mode: 0o600, flag: "wx" });
        } catch {
          status.error = "SATORI_TEMP_FILE_ERROR";
          throw milkyRefusal(status.error);
        }
        const r = await request("internal/messages/addCustomFace", [file], {
          write: true,
          signal,
        });
        if (Number.isInteger(r?.retCode) && r.retCode !== 0 && r.retCode !== -1)
          throw milkyRefusal("SATORI_UNAVAILABLE");
        return {
          confirmed:
            r?.retCode === 0 && identifier.safeParse(r.emojiId).success,
        };
      } finally {
        // A cleanup failure must never turn a confirmed collection into a retry.
        try {
          if (dir) fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          status.error = "SATORI_TEMP_FILE_ERROR";
        }
      }
    },
    /** @param {string} conversation @param {{signal:AbortSignal}} options */
    async setTyping(conversation, { signal }) {
      const peer = milkyPeer(conversation);
      if (peer.group || signal.aborted) return;
      await ready();
      const uid = await request("internal/users/getUidByUin", [peer.id], {
        signal,
      });
      if (!identifier.safeParse(uid).success)
        throw Error("SATORI_INVALID_RESPONSE");
      const result = await request(
        "internal/messages/setPrivateInputStatus",
        [uid, 1],
        { signal },
      );
      if (result?.retCode !== 0) throw Error("TYPING_INDICATOR_UNAVAILABLE");
    },
  };
}
