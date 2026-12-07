import { astralPetPortrait } from "./astral-pet.mjs";
import {
  pixelHeight,
  pixelSymbols,
  pixelWidth,
  tileSize,
} from "./astral-tiles.mjs";

const pixelScenes = new WeakMap();

export function astralPixelPhase(date = new Date()) {
  const hour = date.getUTCHours();
  if (hour < 6 || hour >= 20) return "night";
  if (hour < 10) return "morning";
  return hour < 17 ? "afternoon" : "dusk";
}

export function renderAstralPixelScene(
  place,
  blueprint,
  {
    document,
    preview,
    onActivate,
    pixelPhase = astralPixelPhase(),
    pixelScale = 1,
  },
) {
  const root = document.createElement("div");
  root.className = "astral-scene astral-pixel-scene";
  if (preview) root.setAttribute("aria-hidden", "true");
  else {
    root.setAttribute("role", onActivate ? "group" : "img");
    root.setAttribute("aria-label", place.name);
  }
  const canvas = document.createElement("canvas");
  const buffer = document.createElement("canvas");
  buffer.width = pixelWidth;
  buffer.height = pixelHeight;
  root.append(canvas);
  const output = canvas.getContext("2d");
  const paint = buffer.getContext("2d");
  paint.imageSmoothingEnabled = false;
  const artwork = new WeakMap();
  const palette = blueprint.palette.map(({ hex }) =>
    Number.parseInt(hex.slice(1), 16),
  );
  function bitmap(frame) {
    if (artwork.has(frame)) return artwork.get(frame);
    const sprite = document.createElement("canvas");
    sprite.width = sprite.height = tileSize;
    const context = sprite.getContext("2d");
    const pixels = context.createImageData(tileSize, tileSize);
    for (const [y, row] of frame.entries())
      for (let x = 0; x < tileSize; x++) {
        const color = palette[pixelSymbols.indexOf(row[x])];
        if (color === undefined) continue;
        const i = (y * tileSize + x) * 4;
        pixels.data[i] = color >> 16;
        pixels.data[i + 1] = (color >> 8) & 255;
        pixels.data[i + 2] = color & 255;
        pixels.data[i + 3] = 255;
      }
    context.putImageData(pixels, 0, 0);
    artwork.set(frame, sprite);
    return sprite;
  }

  const layers = { ground: [], standing: [], overhead: [] };
  const lights = [];
  const prefabs = new Map(
    blueprint.definitions.map((prefab) => [prefab.id, prefab]),
  );
  for (const [y, row] of blueprint.base.rows.entries())
    Array.from(row).forEach((symbol, x) =>
      layers.ground.push({ ref: blueprint.base.legend[symbol].ref, x, y }),
    );
  for (const { id, ref, at } of blueprint.objects) {
    const prefab = prefabs.get(ref);
    const sortY =
      (at[1] + Math.max(...prefab.parts.map(({ at }) => at[1])) + 1) * tileSize;
    for (const part of prefab.parts)
      layers[part.layer ?? "standing"].push({
        ref: part.ref,
        id,
        x: at[0] + part.at[0],
        y: at[1] + part.at[1],
        sortY,
      });
    for (const light of prefab.lights ?? [])
      lights.push({
        x: at[0] * tileSize + light.at[0],
        y: at[1] * tileSize + light.at[1],
        radius: light.radius,
        kind: light.kind,
      });
  }
  const tiles = blueprint.tiles;
  let residents = [];
  let ready = Promise.resolve();
  let elapsed = 0,
    phase = pixelPhase,
    previous = [];
  let previousPhase;
  let multiplier = pixelScale;
  function present() {
    const { width, height } = canvas;
    output.imageSmoothingEnabled = false;
    output.clearRect(0, 0, width, height);
    output.drawImage(buffer, 0, 0, width, height);
    if (phase === "afternoon") return;
    if (phase === "dusk") {
      const dusk = output.createLinearGradient(0, 0, 0, height);
      dusk.addColorStop(0, "rgba(164,82,84,0.20)");
      dusk.addColorStop(1, "rgba(40,36,74,0.24)");
      output.fillStyle = dusk;
    } else
      output.fillStyle =
        phase === "morning" ? "rgba(255,224,178,0.10)" : "rgba(18,28,58,0.46)";
    output.fillRect(0, 0, width, height);
    if (phase === "morning") return;
    output.globalCompositeOperation = "lighter";
    const strength = phase === "night" ? 0.54 : 0.36;
    for (const light of lights) {
      const x = light.x * multiplier,
        y = light.y * multiplier,
        radius = light.radius * multiplier;
      const glow = output.createRadialGradient(x, y, 0, x, y, radius);
      if (light.kind === "warm") {
        glow.addColorStop(0, "rgba(255,202,104," + strength + ")");
        glow.addColorStop(1, "rgba(255,186,84,0)");
      } else {
        glow.addColorStop(0, "rgba(116,214,255," + strength * 0.65 + ")");
        glow.addColorStop(1, "rgba(116,214,255,0)");
      }
      output.fillStyle = glow;
      output.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    }
    output.globalCompositeOperation = "source-over";
  }
  function resize(scale) {
    multiplier = scale;
    canvas.width = pixelWidth * scale;
    canvas.height = pixelHeight * scale;
    present();
  }
  function draw(force = false) {
    const frames = tiles.map((tile) => {
      const variants =
        (phase === "dusk" || phase === "night") && tile.nightFrames
          ? tile.nightFrames
          : tile.frames;
      return variants[
        Math.floor(elapsed / (tile.frameMs ?? 500)) % variants.length
      ];
    });
    if (
      !force &&
      phase === previousPhase &&
      frames.every((frame, i) => frame === previous[i])
    )
      return;
    previous = frames;
    previousPhase = phase;
    const sprites = new Map(tiles.map(({ id }, i) => [id, bitmap(frames[i])]));
    const drawPart = ({ ref, x, y }) =>
      paint.drawImage(sprites.get(ref), x * tileSize, y * tileSize);
    paint.clearRect(0, 0, pixelWidth, pixelHeight);
    layers.ground.forEach(drawPart);
    const ordered = [...layers.standing, ...residents].sort(
      (a, b) => a.sortY - b.sortY || a.id.localeCompare(b.id),
    );
    for (const { ref, x, y, image } of ordered) {
      if (ref) {
        drawPart({ ref, x, y });
        continue;
      }
      if (image?.complete && image.naturalWidth)
        paint.drawImage(image, 140, 0, 360, 360, x - 8, y - 14, 16, 16);
      else {
        paint.fillStyle = "#f4d894";
        paint.fillRect(x - 3, y - 8, 6, 8);
        paint.fillStyle = "#553641";
        paint.fillRect(x - 2, y - 6, 1, 1);
        paint.fillRect(x + 1, y - 6, 1, 1);
      }
    }
    layers.overhead.forEach(drawPart);
    present();
  }

  const entry = blueprint.anchors.find(
    ({ id }) => id === blueprint.access.entry,
  );
  const buttons = document.createElement("div");
  if (onActivate && !preview) {
    buttons.className = "astral-pixel-residents";
    root.append(buttons);
  }
  function updateResidents(next) {
    const focused = document.activeElement?.dataset.residentId;
    buttons.replaceChildren();
    const pending = [];
    const gap = 28;
    const columns = Math.max(
      1,
      Math.min(
        next.length,
        Math.max(4, Math.ceil(Math.sqrt(next.length * 1.7))),
      ),
    );
    const rows = Math.ceil(next.length / columns);
    const [entryX, entryY] = entry.at.map(
      (cell) => cell * tileSize + tileSize / 2,
    );
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const xSpan = (columns - 1) * gap;
    const ySpan = (Math.max(rows, 1) - 1) * gap;
    const south = entryY > pixelHeight / 2;
    const startX = clamp(entryX - xSpan / 2, 14, pixelWidth - 14 - xSpan);
    const startY = south
      ? clamp(entryY, 16 + ySpan, pixelHeight - 14)
      : clamp(entryY, 16, pixelHeight - 14 - ySpan);
    residents = next.map((resident, i) => {
      // Residency is still place-wide. The marker is anchored to the entrance
      // for display and does not assign an avatar a tile in the world.
      const x = startX + (i % columns) * gap;
      const y = startY + Math.floor(i / columns) * gap * (south ? -1 : 1);
      const url = astralPetPortrait(resident);
      const image = url && document.createElement("img");
      if (image) {
        image.src = url;
        pending.push(image.decode().catch(() => {}));
      }
      if (buttons.parentNode) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.residentId = resident.id;
        button.setAttribute("aria-label", resident.name);
        button.title = resident.name;
        button.style.left = (100 * x) / pixelWidth + "%";
        button.style.top = (100 * (y - 6)) / pixelHeight + "%";
        button.onclick = () => onActivate("resident:" + resident.id);
        buttons.append(button);
        if (focused === resident.id) button.focus({ preventScroll: true });
      }
      return { id: resident.id, sortY: y, x, y, image };
    });
    draw(true);
    ready = Promise.all(pending).then(() => {
      root.toggleAttribute(
        "data-astral-pixel-portraits",
        residents.some(({ image }) => image?.naturalWidth > 0),
      );
      draw(true);
    });
  }
  resize(pixelScale);
  updateResidents(place.residents ?? []);
  pixelScenes.set(root, {
    updateResidents,
    ready: () => ready,
    resize(scale) {
      if (scale !== multiplier) resize(scale);
    },
    advance(ms) {
      phase = astralPixelPhase();
      elapsed = ms;
      draw();
    },
  });
  return root;
}

export function updateAstralPixelResidents(root, residents) {
  pixelScenes.get(root).updateResidents(residents);
}

export function astralPixelReady(root) {
  return pixelScenes.get(root)?.ready();
}

export function bindAstralPixelScene(root) {
  const scene = pixelScenes.get(root);
  const frame = root.parentElement;
  const window = root.ownerDocument.defaultView;
  const resize = () => {
    const dpr = window.devicePixelRatio;
    const width = frame.clientWidth;
    const fit = Math.min(
      width / pixelWidth,
      (window.innerHeight * 0.67) / pixelHeight,
    );
    const scale = Math.min(3, Math.max(1, Math.floor(fit)));
    const physicalScale = Math.max(1, Math.floor(scale * dpr));
    scene.resize(physicalScale);
    root.style.width =
      (width < pixelWidth
        ? width
        : Math.min(width, (pixelWidth * physicalScale) / dpr)) + "px";
    root.style.translate = "";
    const box = root.getBoundingClientRect();
    const snap = (position) => Math.round(position * dpr) / dpr - position;
    root.style.translate = snap(box.left) + "px " + snap(box.top) + "px";
  };
  const observer = new window.ResizeObserver(resize);
  observer.observe(frame);
  window.addEventListener("resize", resize);
  resize();
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const start = window.performance.now();
  const timer = window.setInterval(() => {
    if (!root.ownerDocument.hidden)
      scene.advance(reduced.matches ? 0 : window.performance.now() - start);
  }, 100);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", resize);
    window.clearInterval(timer);
  };
}
