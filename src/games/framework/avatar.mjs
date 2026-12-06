// @ts-check
import { digest } from "../core/value.mjs";
import { imageMime } from "../../multimodal/image-format.mjs";

const maxBytes = 262144;
const hosts = ["qlogo.cn", "qpic.cn"];

/** The served type comes from the bytes, never from the remote content-type.
 * @param {Buffer} body */
export function avatarType(body) {
  try {
    return imageMime(body);
  } catch {
    return null;
  }
}

/** Content-addressed path: the page can show the image without learning the QQ account.
 * @param {{type:string,body:Buffer}} avatar */
export function avatarPath(avatar) {
  const ext = avatar.type.split("/")[1].replace("jpeg", "jpg");
  return `/avatars/${digest(avatar.body).slice(0, 32)}.${ext}`;
}

/** Chunked responses may omit Content-Length; stop reading as soon as the cap is crossed.
 * @param {Response} response */
async function readCapped(response) {
  if (!response.body) return null;
  const reader = response.body.getReader(),
    chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

/** Fixed URL with no model-controlled input; any failure leaves the letter fallback.
 * @param {string} accountId @param {{fetch?:typeof fetch,timeoutMs?:number}} [options] */
export async function fetchQqAvatar(
  accountId,
  { fetch: request = fetch, timeoutMs = 5000 } = {},
) {
  if (!/^[1-9][0-9]{4,11}$/.test(accountId)) return null;
  try {
    const response = await request(
      `https://q1.qlogo.cn/g?b=qq&nk=${accountId}&s=100`,
      { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" },
    );
    const host = new URL(response.url || "https://q1.qlogo.cn/").hostname;
    if (
      !response.ok ||
      !hosts.some((h) => host === h || host.endsWith("." + h)) ||
      Number(response.headers.get("content-length") || 0) > maxBytes
    )
      return null;
    const body = await readCapped(response);
    const type = body ? avatarType(body) : null;
    return body && type ? { type, body } : null;
  } catch {
    return null;
  }
}
