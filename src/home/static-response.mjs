// @ts-check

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
