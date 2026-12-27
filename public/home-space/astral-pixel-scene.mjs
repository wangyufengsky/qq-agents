import { astralPetPortrait } from "./astral-pet.mjs";
import {
  pixelHeight,
  pixelSymbols,
  pixelWidth,
  pixelWalkable,
  tileSize,
} from "./astral-tiles.mjs";
import {
  bubbleDelay,
  greetingOffset,
  tileCenter,
  visualFrame,
  visualPath,
} from "./astral-pixel-motion.mjs";
import { npcIllustrations } from "./astral-npc-view.mjs";
import { paintedSignFrame } from "./astral-sign-art.mjs";

const pixelScenes = new WeakMap();
const townSprites = {
  flowers: [
    "..1....1..",
    ".111..111.",
    "..1.1..1..",
    "..2111.2..",
    ".32.1.32..",
    "..2333323.",
    ".32333323.",
  ],
  eave: [
    "...1...",
    "...1...",
    "..111..",
    ".12221.",
    ".12321.",
    ".13331.",
    "..111..",
  ],
  basket: [
    ".1.1.1.1.",
    "112121211",
    "333333333",
    ".3222223.",
    ".3232323.",
    "..33333..",
  ],
  beacon: [
    "..111..",
    ".12221.",
    ".12321.",
    ".12221.",
    "..111..",
    "...3...",
    "...3...",
    "..333..",
    "..333..",
  ],
  starlight: ["...3...", "..232..", ".23332.", "..222..", "..111..", ".11111."],
  "yuzu-tub": ["..111..", ".12321.", ".13331.", ".12221.", "..111.."],
  "book-chime": ["...1...", "..111..", ".2.3.2.", ".2.3.2.", "...3..."],
  "glass-lantern": ["..111..", ".12221.", ".12321.", ".12221.", "..111.."],
  "shell-cairn": ["...3...", "..232..", ".12221.", "1111111"],
  "wind-pennant": ["1......", "12223..", "1223...", "1......", "1......"],
};
const townColors = {
  flowers: ["#a0ccfa", "#7fa479", "#496e49"],
  eave: ["#734e36", "#ffd991", "#efa95a"],
  basket: ["#efb383", "#bb7c4a", "#734c36"],
  beacon: ["#664b46", "#a2e6db", "#fff0b6"],
  starlight: ["#666888", "#79b9dd", "#fff2ad"],
  "yuzu-tub": ["#684b40", "#e59a4c", "#ecc77c"],
  "book-chime": ["#a77c53", "#68bee8", "#c8f0ff"],
  "glass-lantern": ["#462f26", "#68bee8", "#fff0b6"],
  "shell-cairn": ["#bfa078", "#d68786", "#eee3c8"],
  "wind-pennant": ["#684b40", "#d68786", "#ecc77c"],
};
const seasonalTints = {
  spring: "rgba(179,219,138,0.055)",
  summer: "rgba(128,221,237,0.065)",
  autumn: "rgba(230,163,91,0.085)",
  winter: "rgba(156,176,242,0.085)",
};
const skyTints = {
  "sea-fog": "rgba(199,222,222,0.23)",
  "after-rain": "rgba(255,213,135,0.14)",
  meteors: "rgba(86,75,141,0.12)",
};

function actorOffsets(entries) {
  const groups = new Map();
  for (const { at, id } of entries) {
    if (!at) continue;
    const key = at.join(",");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(id);
  }
  const offsets = new Map();
  for (const group of groups.values())
    if (group.length > 1)
      group.forEach((id, i) =>
        offsets.set(id, (i / (group.length - 1) - 0.5) * 14),
      );
  return offsets;
}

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
  const walkable = pixelWalkable(blueprint);
  const lights = [];
  const shore = [];
  const oven = blueprint.objects.find(({ ref }) => ref === "pastry-shop");
  const pool = blueprint.objects.find(({ ref }) => ref === "hotspring-pool");
  const kiln = blueprint.objects.find(({ ref }) => ref === "glass-kiln");
  const prefabs = new Map(
    blueprint.definitions.map((prefab) => [prefab.id, prefab]),
  );
  for (const [y, row] of blueprint.base.rows.entries())
    Array.from(row).forEach((symbol, x) => {
      const terrain = blueprint.base.legend[symbol];
      layers.ground.push({ ref: terrain.ref, x, y });
      if (terrain.ref === "shore") shore.push(tileCenter([x, y]));
    });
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
        id,
        x: at[0] * tileSize + light.at[0],
        y: at[1] * tileSize + light.at[1],
        radius: light.radius,
        kind: light.kind,
      });
  }
  const tiles = blueprint.tiles;
  let residents = [];
  let npcs = [];
  let paintedSigns = [];
  let atmosphere = place;
  const actors = new Map();
  let ready = Promise.resolve();
  let elapsed = 0,
    phase = pixelPhase,
    previous = [];
  let previousPhase;
  let previousAmbient;
  let multiplier = pixelScale;
  function drawTown(ambient) {
    if (atmosphere.season && oven) {
      const [x, y] = tileCenter(oven.at);
      const drift = ambient % 3;
      paint.fillStyle = "#e9e4d380";
      paint.fillRect(x + 13 + drift, y - 5 - drift * 2, 4, 2);
      paint.fillRect(x + 15 + drift, y - 8 - drift * 2, 3, 1);
    }
    if (atmosphere.season && pool) {
      const [x, y] = tileCenter(pool.at);
      const drift = ambient % 3;
      paint.fillStyle = "#dff1eb70";
      paint.fillRect(x + 12 + drift, y - 2 - drift * 2, 3, 2);
      paint.fillRect(x + 26 - drift, y - 4 - drift * 2, 4, 1);
    }
    if (atmosphere.season && kiln) {
      const [x, y] = tileCenter(kiln.at);
      const drift = ambient % 3;
      paint.fillStyle = "#e9e4d378";
      paint.fillRect(x + 16 + drift, y - 7 - drift * 2, 4, 2);
      paint.fillRect(x + 18 + drift, y - 10 - drift * 2, 3, 1);
    }
    for (const { kind, at } of atmosphere.growth ?? []) {
      const [x, y] = tileCenter(at);
      const art = kind === "post-lantern" ? "beacon" : kind;
      const sprite = townSprites[art];
      const colors = townColors[art];
      if (kind === "eave") {
        paint.fillStyle = colors[0];
        paint.fillRect(x + 1, y - 3, 8, 1);
      }
      sprite.forEach((row, dy) => {
        for (let dx = 0; dx < row.length; dx++) {
          const color = colors[Number(row[dx]) - 1];
          if (!color) continue;
          paint.fillStyle = color;
          paint.fillRect(
            x + dx - (row.length >> 1),
            y + dy - (sprite.length >> 1),
            1,
            1,
          );
        }
      });
    }
  }
  function present() {
    const { width, height } = canvas;
    output.imageSmoothingEnabled = false;
    output.clearRect(0, 0, width, height);
    output.drawImage(buffer, 0, 0, width, height);
    if (phase === "dusk") {
      const dusk = output.createLinearGradient(0, 0, 0, height);
      dusk.addColorStop(0, "rgba(164,82,84,0.20)");
      dusk.addColorStop(1, "rgba(40,36,74,0.24)");
      output.fillStyle = dusk;
    } else
      output.fillStyle =
        {
          dawn: "rgba(255,214,170,0.14)",
          morning: "rgba(255,228,185,0.08)",
          night: "rgba(18,28,58,0.46)",
        }[phase] ?? "transparent";
    if (phase !== "afternoon") output.fillRect(0, 0, width, height);
    const seasonColor = seasonalTints[atmosphere.season?.id];
    const skyColor = skyTints[atmosphere.sky];
    for (const color of [seasonColor, skyColor]) {
      if (!color) continue;
      output.fillStyle = color;
      output.fillRect(0, 0, width, height);
    }
    if (atmosphere.sky === "meteors") {
      output.fillStyle = "#c3cdfa90";
      for (const [x, y] of [
        [33, 14],
        [237, 8],
      ])
        for (let i = 0; i < 5; i++)
          output.fillRect(
            (x + i) * multiplier,
            (y - i) * multiplier,
            (i < 3 ? 1 : 2) * multiplier,
            multiplier,
          );
    }
    if (["drizzle", "storm"].includes(atmosphere.weather)) {
      output.fillStyle = "rgba(58,78,102,0.18)";
      output.fillRect(0, 0, width, height);
      output.fillStyle = "rgba(187,212,230,0.55)";
      const tick = Math.floor(elapsed / 100);
      for (let i = 0; i < 10; i++) {
        const x = (i * 37 + tick * 2) % pixelWidth;
        const y = (i * 29 + tick * 6) % pixelHeight;
        for (let step = 0; step < 4; step++)
          output.fillRect(
            (x + Math.floor(step / 2)) * multiplier,
            (y + step) * multiplier,
            multiplier,
            multiplier,
          );
      }
    }
    const night = phase === "dusk" || phase === "night";
    const occupied = new Set(atmosphere.litWindows ?? []);
    output.fillStyle = "#ffda82";
    for (const light of lights)
      if (occupied.has(light.id)) {
        const size = multiplier * 5;
        output.fillRect(
          light.x * multiplier - size / 2,
          light.y * multiplier - size / 2,
          size,
          size,
        );
      }
    const gathering = atmosphere.gathering;
    if (!night && !gathering) return;
    output.globalCompositeOperation = "lighter";
    const strength = phase === "night" ? 0.54 : 0.36;
    const grownLights = (atmosphere.growth ?? []).flatMap(({ kind, at }) => {
      if (
        ![
          "eave",
          "beacon",
          "starlight",
          "post-lantern",
          "yuzu-tub",
          "book-chime",
          "glass-lantern",
          "shell-cairn",
        ].includes(kind)
      )
        return [];
      const [x, y] = tileCenter(at);
      return [
        {
          x,
          y,
          radius: 11,
          kind: ["eave", "yuzu-tub", "glass-lantern"].includes(kind)
            ? "warm"
            : "star",
        },
      ];
    });
    const lamps = gathering
      ? [
          [-12, -3],
          [0, -9],
          [12, -3],
        ].map(([dx, dy]) => {
          const [x, y] = tileCenter(gathering.at);
          return { x: x + dx, y: y + dy, radius: 10, kind: "gathering" };
        })
      : [];
    for (const light of night ? [...lights, ...grownLights, ...lamps] : lamps) {
      if (
        (light.id?.endsWith("-home") || light.id === "tide-inn") &&
        !occupied.has(light.id)
      )
        continue;
      const x = light.x * multiplier,
        y = light.y * multiplier,
        radius = light.radius * multiplier;
      const glow = output.createRadialGradient(x, y, 0, x, y, radius);
      if (light.kind === "warm" || light.kind === "gathering") {
        glow.addColorStop(
          0,
          "rgba(255,202,104," +
            strength * (light.kind === "gathering" ? 0.6 : 1) +
            ")",
        );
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
    const ambient =
      atmosphere.season && (shore.length || oven || pool || kiln)
        ? Math.floor(elapsed / 900)
        : 0;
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
      ambient === previousAmbient &&
      frames.every((frame, i) => frame === previous[i])
    )
      return;
    previous = frames;
    previousPhase = phase;
    previousAmbient = ambient;
    const sprites = new Map(tiles.map(({ id }, i) => [id, bitmap(frames[i])]));
    const drawPart = ({ ref, x, y }) =>
      paint.drawImage(sprites.get(ref), x * tileSize, y * tileSize);
    paint.clearRect(0, 0, pixelWidth, pixelHeight);
    layers.ground.forEach(drawPart);
    if (atmosphere.tide) {
      paint.fillStyle = atmosphere.tide === "low" ? "#b9d8ccaa" : "#8ecbdb66";
      shore.forEach(([x, y], i) => {
        if ((i + ambient) % 3 === 0)
          paint.fillRect(x - 3, y + (atmosphere.tide === "low" ? 3 : -2), 5, 1);
      });
    }
    const fixtures =
      atmosphere.marketActive || atmosphere.shops?.length
        ? layers.standing.filter(({ id }) => !npcIllustrations.has(id))
        : layers.standing;
    const spritesForNpcs = [];
    const perched = [];
    for (const actor of npcs) {
      // A roosting bird is sitting on the canopy, above its overhead tiles.
      const layer = actor.perched && !actor.motion ? perched : spritesForNpcs;
      const [dx, dy] = actor.offset ?? [0, 0];
      const x = actor.x + dx;
      const y = actor.y + dy;
      if (actor.pixels?.length) {
        layer.push({ ...actor, x, y });
        continue;
      }
      const parts = prefabs.get(actor.sprite)?.parts ?? [];
      const cart =
        actor.cart && ["walking", "trade"].includes(actor.state)
          ? (prefabs.get(actor.cart)?.parts ?? [])
          : [];
      for (const part of [
        ...parts,
        ...cart.map((part) => ({ ...part, at: [part.at[0] + 1, part.at[1]] })),
      ])
        layer.push({
          id: actor.id,
          ref: part.ref,
          sortY: actor.y,
          x: (x - tileSize / 2) / tileSize + part.at[0],
          y: (y - tileSize / 2 - (actor.hop ?? 0)) / tileSize + part.at[1],
        });
    }
    const ordered = [...fixtures, ...residents, ...spritesForNpcs].sort(
      (a, b) => a.sortY - b.sortY || a.id.localeCompare(b.id),
    );
    ordered.push(...layers.overhead, ...perched);
    for (const { ref, x, y, image, pixels, hop = 0 } of ordered) {
      if (ref) {
        drawPart({ ref, x, y });
        continue;
      }
      if (pixels?.length) {
        for (const pixel of pixels) {
          paint.fillStyle = pixel.color;
          paint.fillRect(
            Math.round(x - tileSize / 2 + pixel.x),
            Math.round(y - tileSize / 2 - hop + pixel.y),
            1,
            1,
          );
        }
        continue;
      }
      if (image?.complete && image.naturalWidth)
        paint.drawImage(image, 140, 0, 360, 360, x - 8, y - 14 - hop, 16, 16);
      else {
        paint.fillStyle = "#f4d894";
        paint.fillRect(x - 3, y - 8, 6, 8);
        paint.fillStyle = "#553641";
        paint.fillRect(x - 2, y - 6, 1, 1);
        paint.fillRect(x + 1, y - 6, 1, 1);
      }
    }
    drawTown(ambient);
    for (const { at, state } of atmosphere.shops ?? []) {
      const [x, y] = tileCenter(at);
      paint.fillStyle = "#533d32";
      paint.fillRect(x - 21, y - 17, 14, 9);
      paint.fillStyle =
        { trade: "#9cbc79", settling: "#dfa761", closed: "#8f9bad" }[state] ??
        "#8bd4c4";
      paint.fillRect(x - 19, y - 15, 10, 5);
    }
    for (const { frame, at, flag } of paintedSigns)
      paint.drawImage(
        bitmap(frame),
        at[0] * tileSize - (flag ? 0 : 12),
        at[1] * tileSize - (flag ? 0 : 15),
      );
    present();
  }

  const entry = blueprint.anchors.find(
    ({ id }) => id === blueprint.access.entry,
  );
  const controls = document.createElement("div");
  const bubbles = document.createElement("div");
  const shopButtons = new Map();
  let innPlaque;
  if (onActivate && !preview) {
    controls.className = "astral-pixel-residents";
    bubbles.className = "astral-pixel-bubbles";
    root.append(controls, bubbles);
    for (const { at, name, id } of blueprint.objects) {
      if (
        !name ||
        !(
          Array.isArray(place.litWindows) ||
          place.postOffice ||
          id === "reef-plaque" ||
          id.endsWith("-plaque")
        )
      )
        continue;
      const plaque = document.createElement("details");
      plaque.className = "astral-house-plaque";
      const [x, y] = tileCenter(at);
      if (x > pixelWidth / 2) plaque.dataset.align = "left";
      const button = document.createElement("summary");
      button.setAttribute("aria-label", name);
      const detail = document.createElement("p");
      detail.textContent = name;
      if (id === "inn-plaque") innPlaque = { button, detail, empty: name };
      plaque.append(button, detail);
      controls.append(plaque);
      position(plaque, x, y);
    }
  }
  const window = document.defaultView;
  const reduced = window?.matchMedia("(prefers-reduced-motion: reduce)");
  const time = () => window?.performance.now() ?? 0;
  const instant = () =>
    preview || !onActivate || reduced?.matches || document.hidden;
  function position(node, x, y) {
    if (!node) return;
    node.style.left = (100 * x) / pixelWidth + "%";
    node.style.top = (100 * y) / pixelHeight + "%";
  }
  function updateActor(entry, positionAt, kind) {
    const id = kind + ":" + entry.id;
    const previous = actors.get(id);
    const goal = entry.at;
    const trip = entry.journey;
    const motion = trip
      ? trip.kind === "walk" &&
        !instant() &&
        atmosphere.clockMoving && {
          points: trip.path.map(tileCenter),
          startedAt: time() - (atmosphere.logicalMs - trip.start),
          duration: trip.end - trip.start,
        }
      : goal && visualPath(walkable, previous, goal, time(), instant());
    const [x, y] = positionAt;
    const actor = Object.assign(previous ?? { id, bubbleSeq: 0 }, {
      sprite: entry.sprite,
      pixels: entry.pixels,
      state: entry.state,
      cart: entry.cart,
      goal,
      end: trip?.kind === "walk" && motion ? motion.points.at(-1) : positionAt,
      motion,
      ...(motion ? {} : { x, y, hop: 0 }),
    });
    actors.set(id, actor);
    if (!actor.button && controls.parentNode) {
      const button = document.createElement("button");
      button.type = "button";
      if (kind === "resident") button.dataset.residentId = entry.id;
      else button.dataset.npcId = entry.id;
      const displayLabel = entry.name ?? entry.label;
      button.setAttribute("aria-label", displayLabel);
      button.dataset.actorLabel = displayLabel;
      button.title = displayLabel;
      button.onclick = () => onActivate(id);
      controls.append(button);
      actor.button = button;
    }
    position(actor.button, actor.x, actor.y - 6);
    return actor;
  }
  function acceptBubble(actor, message, kind = false) {
    if (!bubbles.parentNode || !message?.text) return;
    const bubbleKind =
      typeof kind === "string" ? kind : kind ? "ambient" : "npc";
    const ambient = bubbleKind === "ambient";
    if (ambient) {
      if (message.seq <= (actor.pulseSeq ?? 0)) return;
      actor.pulseSeq = message.seq;
      if (actor.pending || actor.bubble) return;
    } else if (message.source === "dialogue") {
      if (
        message.seq < (actor.dialogueSeq ?? 0) ||
        (message.seq === (actor.dialogueSeq ?? 0) &&
          message.text === actor.dialogueText)
      )
        return;
      actor.dialogueSeq = message.seq;
      actor.dialogueText = message.text;
    } else {
      if (
        message.seq < actor.bubbleSeq ||
        (message.seq === actor.bubbleSeq && message.text === actor.bubbleText)
      )
        return;
      actor.bubbleSeq = message.seq;
      actor.bubbleText = message.text;
    }
    const now = time();
    actor.pending = {
      ...message,
      ambient,
      bubbleKind,
      until:
        now +
        (actor.motion
          ? bubbleDelay(visualFrame(actor.motion, now).remaining)
          : 0),
    };
  }
  function positionBubble(node, x, y) {
    if (!node) return;
    if (node.dataset.gesture) {
      // Absolute auto-width shrinks to the space on the right of the actor.
      // Keep the whole exchange on the canvas, even at the edge of a phone.
      const half = "min(25%, 8rem)";
      const below = y < pixelHeight * 0.24;
      node.toggleAttribute("data-below", below);
      position(node, x, below ? y + 26 : y);
      node.style.left =
        "clamp(" + half + "," + node.style.left + ",100% - " + half + ")";
      return;
    }
    const clampedX = Math.max(
      pixelWidth * 0.16,
      Math.min(pixelWidth * 0.84, x),
    );
    const clampedY = Math.max(pixelHeight * 0.16, y);
    position(node, clampedX, clampedY);
  }
  // Dialogue polling may race the world view. Only play fresh, co-located
  // encounters once, and never turn a historical card into a live conversation.
  let lastEncounter = 0;
  let exchange;
  function updateEncounter(next, present) {
    const latest = next.npcDialogues?.findLast((entry) => entry.encounter);
    if (!latest || latest.atMs > next.logicalMs) {
      exchange = undefined;
      return;
    }
    const { lead, reply, anchor } = latest.encounter;
    const together = [lead, reply].every(({ id, label }) =>
      present.some(
        (npc) =>
          npc.id === id &&
          npc.label === label &&
          npc.anchor === anchor &&
          !npc.journey,
      ),
    );
    if (
      !next.clockMoving ||
      document.hidden ||
      !together ||
      next.logicalMs - latest.atMs >= 20000
    ) {
      exchange = undefined;
      lastEncounter = Math.max(lastEncounter, latest.seq);
      return;
    }
    if (latest.seq <= lastEncounter) return;
    lastEncounter = latest.seq;
    exchange = {
      seq: latest.seq,
      lines: [lead, reply],
      index: 0,
      started: time(),
    };
  }
  function playEncounter(now) {
    if (!exchange) return;
    const { seq, lines, index, started } = exchange;
    const [actor, other] = [lines[index], lines[1 - index]].map(({ id }) =>
      actors.get("npc:" + id),
    );
    if (
      !actor ||
      !other ||
      document.hidden ||
      now - started >= 10000 ||
      actor.pulseSeq >= seq ||
      other.pulseSeq > seq
    ) {
      exchange = undefined;
      return;
    }
    if (
      actor.motion ||
      other.motion ||
      actor.pending ||
      other.pending ||
      actor.bubble ||
      other.bubble
    )
      return;
    const { label, text, gesture } = lines[index];
    acceptBubble(actor, { seq, text, speaker: label, gesture }, "ambient");
    if (!instant())
      actor.reaction = {
        gesture,
        at: now,
        toward: Math.sign(other.x - actor.x),
      };
    if (++exchange.index === lines.length) exchange = undefined;
  }
  function step(now, snap = false) {
    playEncounter(now);
    for (const actor of actors.values()) {
      if (actor.reaction) {
        actor.offset =
          snap || actor.motion || !atmosphere.clockMoving
            ? undefined
            : greetingOffset(actor.reaction, now);
        if (!actor.offset) actor.reaction = undefined;
      }
      if (actor.motion) {
        const frame = snap ? { remaining: 0 } : visualFrame(actor.motion, now);
        [actor.x, actor.y] = frame.remaining ? frame.at : actor.end;
        actor.hop = frame.hop ?? 0;
        if (!frame.remaining) actor.motion = undefined;
        position(actor.button, actor.x, actor.y - 6);
      }
      if (
        actor.pending &&
        (snap || !actor.motion || actor.pending.until <= now)
      ) {
        let label = actor.bubble;
        if (!label) {
          label = document.createElement("span");
          label.addEventListener("mouseenter", () => {
            actor.pinned = true;
          });
          label.addEventListener("mouseleave", () => {
            actor.pinned = false;
            actor.expires = time() + 2600;
          });
        }
        label.replaceChildren();
        if (actor.pending.speaker) {
          const speakerEl = document.createElement("strong");
          speakerEl.className = "astral-bubble-speaker";
          speakerEl.textContent = actor.pending.speaker;
          label.append(speakerEl);
        }
        label.append(document.createTextNode(actor.pending.text));
        label.dataset.bubbleKind = actor.pending.bubbleKind;
        if (actor.pending.gesture)
          label.dataset.gesture = actor.pending.gesture;
        else {
          delete label.dataset.gesture;
          label.removeAttribute("data-below");
        }
        label.toggleAttribute("data-ambient", actor.pending.ambient);
        if (!label.parentNode) bubbles.append(label);
        actor.bubble = label;
        actor.expires =
          now +
          (actor.pending.gesture ? 3100 : actor.pending.ambient ? 5500 : 7500);
        actor.pending = undefined;
      }
      if (actor.bubble && !actor.pinned && actor.expires <= now) {
        actor.bubble.remove();
        actor.bubble = undefined;
      }
      positionBubble(actor.bubble, actor.x, actor.y - 15);
      actor.sortY = actor.y;
    }
    root.toggleAttribute("data-astral-moving", activeMotion());
  }
  const activeMotion = () =>
    [...actors.values()].some(
      ({ motion, pending, reaction }) => motion || pending || reaction,
    );
  function updateActivity(next) {
    atmosphere = next;
    phase = next.dayPhase ?? pixelPhase;
    if (innPlaque) {
      const text = next.innPlaque ?? innPlaque.empty;
      innPlaque.detail.textContent = text;
      innPlaque.button.setAttribute("aria-label", text);
    }
    if (Array.isArray(next.litWindows))
      root.dataset.litWindows = next.litWindows.join(" ");
    if (atmosphere.growth?.length)
      root.dataset.worldGrowth = atmosphere.growth
        .map(({ kind }) => kind)
        .join(" ");
    else delete root.dataset.worldGrowth;
    paintedSigns = (next.surfaces ?? []).flatMap(({ id, at, pixels }) =>
      pixels
        ? [
            {
              at,
              flag: id.startsWith("flag:"),
              frame: paintedSignFrame(pixels, blueprint.palette),
            },
          ]
        : [],
    );
    if (controls.parentNode) {
      const visible = new Set();
      for (const { id, at, label, state, text } of next.shops ?? []) {
        visible.add(id);
        let sign = shopButtons.get(id);
        if (!sign) {
          sign = document.createElement("button");
          sign.className = "astral-shop-sign";
          sign.type = "button";
          sign.onclick = () => onActivate("npc:" + id);
          controls.append(sign);
          shopButtons.set(id, sign);
        }
        const [x, y] = tileCenter(at);
        position(sign, x - 14, y - 10);
        sign.setAttribute("aria-label", label + "门牌");
        sign.title = text;
        sign.textContent =
          state === "closed" ? "闭" : state === "trade" ? "开" : "牌";
      }
      for (const [id, sign] of shopButtons)
        if (!visible.has(id)) {
          sign.remove();
          shopButtons.delete(id);
        }
    }
    const roster = next.residents ?? [];
    const pending = [];
    const gap = 28;
    const columns = Math.max(
      1,
      Math.min(
        roster.length,
        Math.max(4, Math.ceil(Math.sqrt(roster.length * 1.7))),
      ),
    );
    const rows = Math.ceil(roster.length / columns);
    const [entryX, entryY] = tileCenter(entry.at);
    const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
    const xSpan = (columns - 1) * gap;
    const ySpan = (Math.max(rows, 1) - 1) * gap;
    const south = entryY > pixelHeight / 2;
    const startX = clamp(entryX - xSpan / 2, 14, pixelWidth - 14 - xSpan);
    const startY = south
      ? clamp(entryY, 16 + ySpan, pixelHeight - 14)
      : clamp(entryY, 16, pixelHeight - 14 - ySpan);
    const residentOffsets = actorOffsets(roster);
    residents = roster.map((resident, i) => {
      const [x, y] = resident.at
        ? tileCenter(resident.at)
        : [
            startX + (i % columns) * gap,
            startY + Math.floor(i / columns) * gap * (south ? -1 : 1),
          ];
      const offset = residentOffsets.get(resident.id) ?? 0;
      const actor = updateActor(resident, [x + offset, y], "resident");
      const url = astralPetPortrait(resident);
      if (actor.url !== url) {
        actor.url = url;
        actor.image = url && document.createElement("img");
        if (actor.image) {
          actor.image.src = url;
          pending.push(actor.image.decode().catch(() => {}));
        }
      }
      return actor;
    });
    const activeNpcs = (next.npcs ?? []).filter(
      ({ at, state }) => at && !["closed", "stranded"].includes(state),
    );
    const npcOffsets = actorOffsets(activeNpcs);
    npcs = activeNpcs.map((npc) => {
      const [x, y] = tileCenter(npc.at);
      const perched =
        npc.id === "tail-bird" && npc.state === "roost" && !npc.appearance;
      const actor = updateActor(
        npc,
        [x + (npcOffsets.get(npc.id) ?? 0), perched ? y - 3 * tileSize : y],
        "npc",
      );
      actor.perched = perched;
      acceptBubble(actor, npc.bubble, "npc");
      const latestDialogue = (next.npcDialogues ?? []).findLast(
        (entry) =>
          entry.npcId === npc.id || entry.encounter?.reply.id === npc.id,
      );
      // Don't replay a departure bubble over the subsequent meeting on entry.
      if (!latestDialogue?.encounter || npc.pulse?.seq > latestDialogue.seq)
        acceptBubble(actor, npc.pulse, "ambient");
      if (latestDialogue && !latestDialogue.encounter) {
        const text =
          latestDialogue.kind === "npc-talk"
            ? latestDialogue.reply
            : (latestDialogue.reply ?? latestDialogue.momentText);
        if (text)
          acceptBubble(
            actor,
            {
              seq: latestDialogue.seq,
              text,
              speaker: latestDialogue.npcLabel,
              source: "dialogue",
            },
            latestDialogue.kind === "npc-talk" ? "npc" : "ambient",
          );
      }
      return actor;
    });
    if (bubbles.parentNode) updateEncounter(next, activeNpcs);
    const summary = next.chatSummary;
    const actor = actors.get("resident:" + summary?.speaker?.agentId);
    if (actor && Date.now() - summary.lastAtMs < 12000)
      acceptBubble(
        actor,
        {
          seq: summary.lastSeq,
          text: summary.preview,
          speaker: summary.speaker?.name,
        },
        "resident",
      );
    const live = new Set([...residents, ...npcs].map(({ id }) => id));
    for (const [id, actor] of actors)
      if (!live.has(id)) {
        actor.button?.remove();
        actor.bubble?.remove();
        actors.delete(id);
      }
    step(time(), instant());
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
  updateActivity(place);
  pixelScenes.set(root, {
    updateActivity,
    updateResidents: (residents) =>
      updateActivity({ ...atmosphere, residents }),
    showBubble(actorKey, text, kind = "npc", speaker) {
      const actor = actors.get(actorKey);
      if (!actor || !text) return;
      const seq = (actor.dialogueSeq ?? 0) + 1;
      acceptBubble(actor, { seq, text, speaker, source: "dialogue" }, kind);
      step(time(), instant());
    },
    activeMotion,
    ready: () => ready,
    resize(scale) {
      if (scale !== multiplier) resize(scale);
    },
    advance(ms, now, snap = false, moving = false) {
      phase = atmosphere.dayPhase ?? astralPixelPhase();
      elapsed = ms;
      step(now, snap);
      draw(moving || snap || ["drizzle", "storm"].includes(atmosphere.weather));
    },
  });
  return root;
}

export function updateAstralPixelResidents(root, residents) {
  pixelScenes.get(root).updateResidents(residents);
}

export function updateAstralPixelActivity(root, place) {
  pixelScenes.get(root).updateActivity(place);
}

export function showAstralPixelBubble(
  root,
  actorKey,
  text,
  kind = "npc",
  speaker,
) {
  pixelScenes.get(root)?.showBubble(actorKey, text, kind, speaker);
}

export function astralPixelReady(root) {
  return pixelScenes.get(root)?.ready();
}

export function bindAstralPixelScene(root) {
  const scene = pixelScenes.get(root);
  const window = root.ownerDocument.defaultView;
  const resize = () => {
    // CSS fits the artwork, while the existing raster cap limits repaint cost.
    const scale = Math.min(3, root.clientWidth / pixelWidth);
    scene.resize(Math.max(1, Math.floor(scale * window.devicePixelRatio)));
  };
  const observer = new window.ResizeObserver(resize);
  observer.observe(root);
  window.addEventListener("resize", resize);
  resize();
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const start = window.performance.now();
  let frame;
  const animate = (now) => {
    frame = undefined;
    if (root.ownerDocument.hidden) return;
    scene.advance(now - start, now, reduced.matches, true);
    if (scene.activeMotion()) frame = window.requestAnimationFrame(animate);
  };
  const timer = window.setInterval(() => {
    if (root.ownerDocument.hidden) return;
    const now = window.performance.now();
    if (frame === undefined)
      scene.advance(reduced.matches ? 0 : now - start, now, reduced.matches);
    if (!reduced.matches && frame === undefined && scene.activeMotion())
      frame = window.requestAnimationFrame(animate);
  }, 100);
  const visibility = () => {
    if (root.ownerDocument.hidden) {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = undefined;
    } else scene.advance(0, window.performance.now(), true);
  };
  root.ownerDocument.addEventListener("visibilitychange", visibility);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", resize);
    window.clearInterval(timer);
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    root.ownerDocument.removeEventListener("visibilitychange", visibility);
  };
}
