// @ts-check
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";

/** @typedef {{body:Buffer,hash:string}} StaticAsset */
/** @type {Map<string, {key:string,size:number,asset:Promise<StaticAsset>}>} */
const assets = new Map();
const assetCacheBytes = 32 * 1024 * 1024;
let cachedBytes = 0;

/**
 * @param {URL} file
 * @param {string} [variant]
 * @param {(source:string)=>string} [rewrite]
 */
export async function readStaticAsset(file, variant = "", rewrite) {
  const info = await stat(file);
  const key = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${variant}`;
  const cached = assets.get(file.href);
  assets.delete(file.href);
  if (cached?.key === key) {
    assets.set(file.href, cached);
    return cached.asset;
  }
  if (cached) cachedBytes -= cached.size;
  const asset = readFile(file).then((source) => {
    const body = rewrite ? Buffer.from(rewrite(source.toString())) : source;
    return {
      body,
      hash: createHash("sha256").update(body).digest("hex"),
    };
  });
  if (info.size > assetCacheBytes) return asset;
  assets.set(file.href, { key, size: info.size, asset });
  cachedBytes += info.size;
  // A normal page loads many small modules. Evict by source bytes so loading
  // those modules does not drop the entire previous page from the cache.
  for (const [url, entry] of assets) {
    if (cachedBytes <= assetCacheBytes) break;
    assets.delete(url);
    cachedBytes -= entry.size;
  }
  try {
    return await asset;
  } catch (error) {
    if (assets.get(file.href)?.asset === asset) {
      assets.delete(file.href);
      cachedBytes -= info.size;
    }
    throw error;
  }
}

/** @param {string|null|undefined} version */
export const assetQuery = (version) =>
  version ? "?v=" + version.slice(0, 16) : "";

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {{headers: import("node:http").OutgoingHttpHeaders, size: number, etag?: string, immutable?: boolean}} resource
 */
export function writeStaticHeaders(
  req,
  res,
  { headers, size, etag, immutable },
) {
  const response = { ...headers };
  if (etag) {
    response["cache-control"] = immutable
      ? "public, max-age=31536000, immutable"
      : "no-cache";
    response.etag = etag;
    const current = etag.replace(/^W\//, "");
    if (
      req.headers["if-none-match"]?.split(",").some((entry) => {
        const tag = entry.trim().replace(/^W\//, "");
        return tag === "*" || tag === current;
      })
    ) {
      res.writeHead(304, response).end();
      return false;
    }
  }
  res.writeHead(200, { ...response, "content-length": size });
  return true;
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {URL} url
 * @param {StaticAsset} asset
 * @param {import("node:http").OutgoingHttpHeaders} headers
 * @param {string} buildQuery
 * @param {boolean} [allowImmutable]
 */
export function sendStaticAsset(
  req,
  res,
  url,
  { body, hash },
  headers,
  buildQuery,
  allowImmutable = false,
) {
  const immutable =
    allowImmutable &&
    (url.search === assetQuery(hash) ||
      (!!buildQuery && url.search === buildQuery));
  if (
    writeStaticHeaders(req, res, {
      headers,
      size: body.length,
      etag: '"' + hash + '"',
      immutable,
    })
  )
    res.end(req.method === "HEAD" ? undefined : body);
}
