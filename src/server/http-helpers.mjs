// @ts-check
import fs from "node:fs";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isGardenArtResource } from "../../public/garden-art/art.js";
import { serveAstralPetAssets } from "../home/astral-pet-assets.mjs";
import { serveHomePreview, servePackagedFile } from "../home/static.mjs";

export const publicDir = fileURLToPath(
  new URL("../../public/", import.meta.url),
);
// The running release, shown in the console's sidebar.
export const packageVersion = JSON.parse(
  fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
).version;

export const CONSOLE_STATIC_PATHS = new Set([
  "/",
  "/app.js",
  "/role-atlas.css",
  "/role-atlas.js",
  "/role-art/fish.webp",
  "/role-art/dragon.webp",
  "/role-art/cat.webp",
  "/visits-ui.js",
  "/parity.js",
  "/agent-form.js",
  "/files-ui.js",
  "/document-reader.js",
  "/apps-ui.js",
  "/mind-ui.js",
  "/dream-ui.js",
  "/dream.css",
  "/dream-art/moon-lake.webp",
  "/dream-art/paper-boat.webp",
  "/dream-art/shore.webp",
  "/session-transcripts-ui.js",
  "/session-transcripts.css",
  "/projects-ui.js",
  "/project-participation.js",
  "/mood-ui.js",
  "/people-ui.js",
  "/onboarding-ui.js",
  "/updates-ui.js",
  "/activity-ui.js",
  "/board-ui.js",
  "/workspaces-ui.js",
  "/garden-ui.js",
  "/garden-weather-ui.js",
  "/garden.css",
  "/board.css",
  "/workspaces.css",
  "/style.css",
  "/agent-form.css",
]);

/** @param {any} a @param {string} b */
export const equal = (a, b) =>
  typeof a === "string" &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** @param {import("node:http").IncomingMessage} req @param {number} [maxBytes] @param {boolean} [form] */
export async function body(req, maxBytes = 1024 * 1024, form = false) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Error("BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  try {
    const text = Buffer.concat(chunks).toString("utf8");
    return form
      ? Object.fromEntries(new URLSearchParams(text))
      : JSON.parse(text || "{}");
  } catch (cause) {
    throw Error("INVALID_JSON_BODY", { cause });
  }
}

/** @param {any} srv @param {any} reqCtx */
export async function serveConsoleStatic(srv, reqCtx) {
  const { req, res, url, deny } = reqCtx;
  if (await serveAstralPetAssets(req, res, url, srv.buildQuery)) return true;
  if (await serveHomePreview(req, res, url, srv.buildQuery)) return true;
  const gardenResource =
    url.pathname.startsWith("/garden-art/") &&
    isGardenArtResource(url.pathname.slice("/garden-art/".length));
  if (
    ["GET", "HEAD"].includes(req.method) &&
    (gardenResource || CONSOLE_STATIC_PATHS.has(url.pathname))
  ) {
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const resource = path.join(publicDir, file);
    if (!fs.existsSync(resource)) return deny("NOT_FOUND", 404);
    await servePackagedFile(
      req,
      res,
      url,
      file,
      {
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      },
      srv.buildQuery,
    );
    return true;
  }
  return false;
}
