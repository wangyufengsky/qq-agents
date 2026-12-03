import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream";
import { writeStaticHeaders } from "./static-response.mjs";
import { petPacks } from "../../public/home-space/pet-packs.js";

const base = "/home-space/pet-assets/";
const art = fileURLToPath(new URL("../../desktop/home/art", import.meta.url));

export const astralPetAttribution = {
  source:
    "https://github.com/hunmer/aboutme-pets/tree/df864c0c7db75857854740b301f6677e50d0b29c",
  license: "https://creativecommons.org/licenses/by-nc-sa/4.0/",
  credits: {
    fish: "上善无形（溟月）、ZipZipPipe、PC2005-cloud/dsh-pet、hunmer/aboutme-pets",
    cat: "lokicorvus/crosspet、hunmer/aboutme-pets",
    dragon: "lokicorvus/crosspet、hunmer/aboutme-pets",
  },
};

// Enumerate the bundled assets from the desktop action catalog. No route
// converts caller-provided strings to paths or opens custom packs.
export const astralPetAssetFiles = new Map();
const packs = Object.fromEntries(
  Object.entries(petPacks).map(([role, { states, clips }]) => {
    const portrait = base + role + "/idle.webp";
    astralPetAssetFiles.set(
      portrait,
      path.join(art, "astral-portraits", role + ".webp"),
    );
    const actions = Object.entries(clips)
      .filter(([name, clip]) => name === states.idle || clip.category)
      .map(([name, clip]) => {
        const url = base + role + "/" + clip.file + ".webp";
        astralPetAssetFiles.set(
          url,
          path.join(art, "actions", role, clip.file + ".webp"),
        );
        return {
          name,
          url,
          frames: clip.frames,
          fps: clip.fps,
          ...(clip.category ? { category: clip.category } : {}),
        };
      });
    return [role, { portrait, idle: states.idle, actions }];
  }),
);
export async function serveAstralPetAssets(req, res, url, buildQuery) {
  const { pathname } = url;
  if (!pathname.startsWith(base)) return false;
  const headers = {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (!["GET", "HEAD"].includes(req.method)) {
    res.writeHead(405, { ...headers, allow: "GET, HEAD" });
    res.end();
    return true;
  }
  if (pathname === base + "catalog.json") {
    const catalog = Buffer.from(
      JSON.stringify({
        version: 1,
        frame: { width: 640, height: 360, columns: 8 },
        attribution: astralPetAttribution,
        packs: Object.fromEntries(
          Object.entries(packs).map(([role, pack]) => [
            role,
            {
              ...pack,
              portrait: pack.portrait + buildQuery,
              actions: pack.actions.map((action) => ({
                ...action,
                url: action.url + buildQuery,
              })),
            },
          ]),
        ),
      }),
    );
    res.writeHead(200, {
      ...headers,
      "content-type": "application/json; charset=utf-8",
      "content-length": catalog.length,
    });
    res.end(req.method === "HEAD" ? undefined : catalog);
    return true;
  }
  const file = astralPetAssetFiles.get(pathname);
  const info = file ? await stat(file).catch(() => undefined) : undefined;
  if (!info?.isFile()) {
    res.writeHead(404, { ...headers, "cache-control": "no-store" });
    res.end();
    return true;
  }
  if (
    writeStaticHeaders(req, res, {
      headers: { ...headers, "content-type": "image/webp" },
      size: info.size,
      etag: `W/"${buildQuery}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}"`,
      immutable: !!buildQuery && url.search === buildQuery,
    })
  ) {
    if (req.method === "HEAD") res.end();
    else pipeline(createReadStream(file), res, () => {});
  }
  return true;
}
