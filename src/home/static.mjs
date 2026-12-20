// @ts-check
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { catalog } from "../../public/home-preview/catalog.mjs";
import {
  assetQuery,
  readStaticAsset,
  sendStaticAsset,
  writeStaticHeaders,
} from "./static-response.mjs";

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

// Native media queries do not resolve CSS custom properties. Resolve these
// aliases as part of the same static response rewrite as bundled art URLs.
/** @type {Record<string, string>} */
const mediaBreakpoints = {
  "--letters-compact": "(max-width: 480px)",
  "--garden-compact": "(max-width: 520px)",
  "--home-compact": "(max-width: 640px)",
  "--home-narrow": "(max-width: 740px)",
  "--home-shell-narrow": "(max-width: 760px)",
  "--stories-compact": "(max-width: 620px)",
  "--stories-narrow": "(max-width: 850px)",
  "--stories-medium": "(max-width: 1480px)",
};

/** @param {string} css */
export function resolveMediaBreakpoints(css) {
  return css.replace(/@media \((--[a-z-]+)\)/g, (match, name) =>
    Object.hasOwn(mediaBreakpoints, name)
      ? "@media " + mediaBreakpoints[name]
      : match,
  );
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
  const responseHeaders = { ...headers, "content-type": contentType };
  if (contentType.startsWith("text/html")) {
    const body = await readFile(source);
    writeStaticHeaders(req, res, {
      headers: responseHeaders,
      size: body.length,
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }

  const image = stylesheetImage.get(file);
  const ref = image ?? buildStylesheetImage.get(file);
  const query = image
    ? assetQuery((await readStaticAsset(new URL(image, source))).hash)
    : buildQuery;
  const rewriteCss = file.endsWith(".css");
  const rewriteScript = query && buildScripts.has(file);
  const asset = await readStaticAsset(
    source,
    ref || rewriteScript ? query : "",
    rewriteCss
      ? (css) => {
          css = resolveMediaBreakpoints(css);
          return ref && query
            ? css.replaceAll(`url("${ref}")`, `url("${ref}${query}")`)
            : css;
        }
      : rewriteScript
        ? (script) =>
            script.replace(
              'const bundledArtQuery = "";',
              `const bundledArtQuery = "${query}";`,
            )
        : undefined,
  );
  sendStaticAsset(
    req,
    res,
    url,
    asset,
    responseHeaders,
    buildQuery,
    contentType === "image/webp" || contentType === "font/woff2",
  );
}

// Only packaged shells and assets are served. No user-controlled filesystem paths.
const liveShells = new Map([
  ["", "index.html"],
  ["stories/", "stories.html"],
]);
const previewFiles = new Set([
  "catalog.mjs",
  "scene.mjs",
  "templates.mjs",
  ...Object.values(catalog).map((asset) => asset.file),
]);
const liveFiles = new Set([
  "area-kinds.mjs",
  "astral-admin-chat.mjs",
  "astral-camera.mjs",
  "astral-chat-page.mjs",
  "astral-diy-panel.mjs",
  "astral-facility.mjs",
  "astral-garden.mjs",
  "astral-map.mjs",
  "astral-map-view.mjs",
  "astral-patterns.mjs",
  "astral-pixel-scene.mjs",
  "astral-pixel-motion.mjs",
  "astral-npc-view.mjs",
  "astral-gazette.mjs",
  "astral-place.mjs",
  "astral-game-panel.mjs",
  "astral-site-panel.mjs",
  "astral-series-panel.mjs",
  "astral-sign-art.mjs",
  "astral-sync.mjs",
  "astral-today.mjs",
  "astral-theme-art.mjs",
  "astral-tile-overlay.mjs",
  "astral-tiles.mjs",
  "astral-workshop.mjs",
  "astral-workshop-blueprint.mjs",
  "astral-workshop-npc-rules.mjs",
  "astral-workshop-npcs.mjs",
  "room-presets.mjs",
  ...["world", "design", "art", "blueprint", "scene", "topology", "pet"].map(
    (name) => `astral-${name}.mjs`,
  ),
  "astral-world.css",
  "dom.mjs",
  "habitat.js",
  "home-api-lease.mjs",
  "home-content-panel.mjs",
  "home-desktop-panel.mjs",
  "home-facility-context.mjs",
  "home-layout-editor.mjs",
  "home-panels.mjs",
  "home-reader.mjs",
  "home-router.mjs",
  "interiors.mjs",
  "lazy-module.js",
  "letters.css",
  "paper-font.css",
  "paper-nest-hand-common.woff2",
  "projection-poll.mjs",
  "responsive.css",
  "social.mjs",
  "stories.css",
  "stories.mjs",
  "story-header.webp",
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
  if (pathname === "/home-space/")
    headers["content-security-policy"] = headers[
      "content-security-policy"
    ].replace("img-src 'self'", "img-src 'self' blob:");
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { ...headers, allow: "GET, HEAD" });
    res.end();
  } else if (live && pathname === prefix) {
    res.writeHead(302, { ...headers, location: prefix + "/" });
    res.end();
  } else {
    const resource = pathname.slice(prefix.length + 1);
    const shell = live ? liveShells.get(resource) : undefined;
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
