// @ts-check
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { catalog } from "../../public/home-preview/catalog.mjs";
import { assetQuery, writeStaticHeaders } from "./static-response.mjs";

const publicRoot = new URL("../../public/", import.meta.url);
/** @type {Record<string, string>} */
const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};
const stylesheetImage = new Map([
  ["home-space/paper-font.css", "./paper-nest-hand-common.woff2"],
  ["home-space/stories.css", "./story-header.webp"],
]);
const buildStylesheetImage = new Map([
  ["garden-art/art.css", "./paper.webp"],
  ["dream.css", "/dream-art/moon-lake.webp"],
]);
const buildScripts = new Set([
  "garden-art/art.js",
  "home-space/astral-pet.mjs",
  "role-atlas.js",
]);

/** @type {Map<string, {key: string, body: Buffer, hash: string}>} */
const assets = new Map();

/** @param {Buffer|string} body */
const sha256 = (body) => createHash("sha256").update(body).digest("hex");

/** @param {URL} file */
async function readAsset(file) {
  const info = await stat(file);
  const key = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const cached = assets.get(file.href);
  if (cached?.key === key) return cached;
  const body = await readFile(file);
  const asset = { key, body, hash: sha256(body) };
  assets.set(file.href, asset);
  return asset;
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {URL} url
 * @param {string} file
 * @param {import("node:http").OutgoingHttpHeaders} headers
 * @param {string} buildQuery
 */
export async function servePackagedFile(
  req,
  res,
  url,
  file,
  headers,
  buildQuery,
) {
  const source = new URL(file, publicRoot);
  const contentType = contentTypes[extname(file)];
  const html = contentType.startsWith("text/html");
  let body, hash;
  if (html) {
    body = await readFile(source);
  } else {
    ({ body, hash } = await readAsset(source));
    const image = stylesheetImage.get(file);
    const buildImage = buildStylesheetImage.get(file);
    if (image || (buildImage && buildQuery)) {
      const ref = image || buildImage;
      const query = image
        ? assetQuery((await readAsset(new URL(image, source))).hash)
        : buildQuery;
      body = body
        .toString()
        .replaceAll(`url("${ref}")`, `url("${ref}${query}")`);
      hash = sha256(body);
    } else if (buildQuery && buildScripts.has(file)) {
      body = body
        .toString()
        .replace(
          'const bundledArtQuery = "";',
          `const bundledArtQuery = "${buildQuery}";`,
        );
      hash = sha256(body);
    }
  }

  const image = contentType === "image/webp" || contentType === "font/woff2";
  const immutable =
    image &&
    !!url.search &&
    (url.search === buildQuery || url.search === assetQuery(hash));
  if (
    writeStaticHeaders(req, res, {
      headers: { ...headers, "content-type": contentType },
      size: Buffer.byteLength(body),
      etag: hash && '"' + hash + '"',
      immutable,
    })
  )
    res.end(req.method === "HEAD" ? undefined : body);
}

// Only packaged shells and assets are served. No user-controlled filesystem paths.
const previewFiles = new Set([
  "app.mjs",
  "catalog.mjs",
  "scene.mjs",
  "templates.mjs",
  "paper-board.mjs",
  "style.css",
  ...Object.values(catalog).map((asset) => asset.file),
]);
const liveFiles = new Set([
  "area-kinds.mjs",
  "astral-admin-chat.mjs",
  "astral-camera.mjs",
  "astral-garden.mjs",
  "astral-map.mjs",
  "astral-patterns.mjs",
  "astral-place.mjs",
  "astral-sync.mjs",
  "astral-theme-art.mjs",
  "room-presets.mjs",
  ...["world", "design", "art", "blueprint", "scene", "topology", "pet"].map(
    (name) => `astral-${name}.mjs`,
  ),
  "app.mjs",
  "astral-world.css",
  "book.mjs",
  "habitat.js",
  "home-api-lease.mjs",
  "home-content-panel.mjs",
  "home-desktop-panel.mjs",
  "home-panels.mjs",
  "home-reader.mjs",
  "home-router.mjs",
  "interiors.css",
  "interiors.mjs",
  "lazy-module.js",
  "letters.css",
  "paper-font.css",
  "paper-nest-hand-common.woff2",
  "projection-poll.mjs",
  "responsive.css",
  "scene-decoration.mjs",
  "social.css",
  "social.mjs",
  "stories.css",
  "stories.mjs",
  "story-header.webp",
  "style.css",
]);

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {URL} url
 * @param {string} buildQuery
 */
export async function serveHomePreview(req, res, url, buildQuery) {
  const { pathname } = url;
  const live =
    pathname === "/home-space" || pathname.startsWith("/home-space/");
  const prefix = live ? "/home-space" : "/home-preview";
  if (pathname !== prefix && !pathname.startsWith(prefix + "/")) return false;
  const headers = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
  if (live)
    headers["content-security-policy"] = headers[
      "content-security-policy"
    ].replace("connect-src 'none'", "connect-src 'self'");
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { ...headers, allow: "GET, HEAD" });
    res.end();
  } else if (pathname === prefix) {
    res.writeHead(302, { ...headers, location: prefix + "/" });
    res.end();
  } else {
    const resource = pathname.slice(prefix.length + 1);
    const shell =
      resource === ""
        ? "index.html"
        : live && resource === "stories/"
          ? "stories.html"
          : null;
    if (!shell && !(live ? liveFiles : previewFiles).has(resource)) {
      res.writeHead(404, headers);
      res.end();
    } else {
      await servePackagedFile(
        req,
        res,
        url,
        prefix.slice(1) + "/" + (shell ?? resource),
        headers,
        buildQuery,
      );
    }
  }
  return true;
}
