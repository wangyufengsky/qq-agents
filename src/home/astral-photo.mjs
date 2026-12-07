// @ts-check
/* global document */
import { readFile } from "node:fs/promises";
import { isGardenArtImage } from "../../public/garden-art/art.js";
import { astralPixelPhase } from "../../public/home-space/astral-pixel-scene.mjs";
import {
  astralPetAssetFiles,
  astralPetAttribution,
} from "./astral-pet-assets.mjs";

const origin = "http://astral-photo.invalid";
const scripts = new Set([
  "/home-space/area-kinds.mjs",
  "/home-space/astral-patterns.mjs",
  "/home-space/astral-theme-art.mjs",
  "/home-space/room-presets.mjs",
  ...[
    "art",
    "blueprint",
    "pet",
    "npc-view",
    "pixel-motion",
    "pixel-scene",
    "scene",
    "sign-art",
    "tiles",
  ].map((name) => "/home-space/astral-" + name + ".mjs"),
  ...["catalog", "scene", "templates"].map(
    (name) => "/home-preview/" + name + ".mjs",
  ),
  ...["art", "gifts", "stages"].map((name) => "/garden-art/" + name + ".js"),
]);
const portraits = new Map(
  Array.from(astralPetAssetFiles).filter(([url]) => url.endsWith("/idle.webp")),
);

const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
body{margin:0;background:#efe6d4;color:#57436b;font-family:system-ui,sans-serif}
#photo{background:#efe6d4}
#photo svg.astral-scene{display:block;width:100%;height:auto}
#photo canvas{display:block;width:100%;height:auto;image-rendering:pixelated}
#photo .astral-pixel-scene{position:relative}
#photo .astral-pixel-facilities{position:absolute;inset:0;width:100%;height:100%}
#photo footer{padding:4px 12px 8px;font-size:10px;text-align:center;overflow-wrap:anywhere}
</style><body><main id="photo"></main></body></html>`;

/** @param {import("playwright-core").BrowserContext} context
 * @param {any} place
 * @param {AbortSignal} [signal]
 * @param {Date} [capturedAt] */
export async function drawAstralPhoto(context, place, signal, capturedAt) {
  await context.route("**/*", async (route) => {
    const {
      origin: requested,
      pathname,
      search,
    } = new URL(route.request().url());
    if (requested !== origin || route.request().method() !== "GET" || search)
      return route.abort();
    if (pathname === "/")
      return route.fulfill({ contentType: "text/html", body: html });
    const portrait = portraits.get(pathname);
    const gardenArt =
      pathname.startsWith("/garden-art/") &&
      isGardenArtImage(pathname.slice("/garden-art/".length));
    const script = scripts.has(pathname);
    if (!portrait && !gardenArt && !script) return route.abort();
    try {
      return await route.fulfill({
        contentType: script ? "text/javascript" : "image/webp",
        body: await readFile(
          portrait ?? new URL("../../public" + pathname, import.meta.url),
        ),
      });
    } catch {
      return route.abort();
    }
  });
  const page = await context.newPage();
  await page.goto(origin, { waitUntil: "load", timeout: 10000 });
  await page.evaluate(
    async ({ place, attribution, pixelPhase }) => {
      const { renderAstralScene, astralPixelReady } = await import(
        String("/home-space/astral-scene.mjs")
      );
      const gardenArt =
        place.kind === "garden"
          ? await import(String("/garden-art/art.js"))
          : undefined;
      const canvas = renderAstralScene(place, {
        document,
        preview: true,
        gardenArt,
        pixelPhase,
        pixelScale: 3,
      });
      const root = document.getElementById("photo");
      if (!root) throw Error("photo");
      root.append(canvas);
      await astralPixelReady(canvas);
      const images = /** @type {SVGImageElement[]} */ (
        Array.from(canvas.querySelectorAll("image"))
      );
      await Promise.all(
        [...new Set(images.map((node) => node.href.baseVal))].map(
          async (src) => {
            const image = document.createElement("img");
            image.src = src;
            await image.decode();
          },
        ),
      );
      if (
        canvas.hasAttribute("data-astral-pixel-portraits") ||
        canvas.querySelector("[data-astral-pet-portrait]")
      ) {
        const words = document.createElement("footer");
        const roles = new Set(
          (place.residents ?? []).map((/** @type {any} */ resident) =>
            Object.hasOwn(resident, "art") ? resident.art : resident.id,
          ),
        );
        const credits = new Set(
          Object.entries(attribution.credits)
            .filter(([role]) => roles.has(role))
            .map(([, people]) => people),
        );
        words.textContent = [
          "桌宠首帧节选",
          ...credits,
          attribution.source,
          "CC BY-NC-SA 4.0 " + attribution.license,
        ].join(" · ");
        root.append(words);
      }
      await document.fonts.ready;
    },
    {
      place,
      attribution: astralPetAttribution,
      pixelPhase: astralPixelPhase(capturedAt),
    },
  );
  signal?.throwIfAborted();
  return page.locator("#photo").screenshot({
    type: "png",
    timeout: 10000,
    animations: "disabled",
  });
}
