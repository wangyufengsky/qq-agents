import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as gardenArt from "../public/garden-art/art.js";
import {
  astralDesignGuide,
  astralPatternSpecs,
  validateAstralBlueprint,
} from "../public/home-space/astral-blueprint.mjs";
import { renderAstralScene } from "../public/home-space/astral-scene.mjs";
import { makeScene } from "../public/home-preview/scene.mjs";
import { createTemplate } from "../public/home-preview/templates.mjs";
import {
  applyRoomPatch,
  defaultLayout,
  validateLayout,
} from "../src/home/layout.mjs";
import { roomPresets } from "../public/home-space/room-presets.mjs";
import {
  macroPreviewPlace,
  mapRoute,
} from "../public/home-space/astral-map-view.mjs";

test("macro art consumes public geometry and route style without local actor or note details", () => {
  const projection = macroPreviewPlace(
    {
      id: "island:test",
      kind: "island",
      name: "测试岛",
      canDesign: true,
      npcs: [{ at: [10, 5] }],
      residents: [{ at: [4, 7] }],
      shops: [{ text: "private sign", holds: [{ id: "personal hold" }] }],
      shopSign: "private sign",
      shopSigns: [{ text: "private sign" }],
      surfaces: [{ text: "local-only note" }],
      chatSummary: { preview: "unshared text" },
      blueprint: {
        version: 1,
        base: "land",
        objects: [{ id: "object", ref: "bench", name: "local-only label" }],
        anchors: [],
      },
    },
    "dusk",
  );
  assert.equal(projection.dayPhase, "dusk");
  assert.equal(projection.blueprint.objects[0].ref, "bench");
  assert.doesNotMatch(
    JSON.stringify(projection),
    /at":|private sign|personal hold|local-only|unshared text/,
  );
  assert.equal(mapRoute().kind, "legacy");
  assert.equal(mapRoute({ kind: "boardwalk" }).kind, "boardwalk");
  assert.equal(mapRoute({ kind: "stone-path" }).kind, "stone-path");
  assert.deepEqual(
    mapRoute({ kind: "sea-route", requiresBoat: true, openWhen: "night" }),
    {
      kind: "sea-route",
      ferry: true,
      openWhen: "night",
    },
  );
});

class SvgNode {
  children = [];
  attributes = new Map();
  listeners = new Map();
  style = new Map();

  constructor(tagName) {
    this.tagName = tagName;
    this.style.setProperty = this.style.set;
  }

  setAttribute(key, value) {
    this.attributes.set(key, value);
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  prepend(child) {
    this.children.unshift(child);
  }

  addEventListener(event, callback) {
    this.listeners.set(event, callback);
  }

  get firstElementChild() {
    return null;
  }
}
const document = globalDocument();
const descendants = (node) => [node, ...node.children.flatMap(descendants)];
const find = (scene, attribute, value) =>
  scene.children.find((child) => child.attributes.get(attribute) === value);

test("the Chinese design guide and the tool return the same accepted v1 example", async () => {
  const guide = await readFile(
    new URL("../docs/ASTRAL-DESIGN.md", import.meta.url),
    "utf8",
  );
  const example = JSON.parse(guide.match(/```json\n([\s\S]+?)\n```/)[1]);
  assert.deepEqual(example, astralDesignGuide.example);
  assert.equal(validateAstralBlueprint(example), example);
  const scene = renderAstralScene(
    { kind: "room", blueprint: example },
    { document },
  );
  const rug = find(scene, "data-instance", "amber-mat");
  assert.equal(rug.attributes.get("data-ref"), "amber-mat");
  assert.equal(rug.children[0].textContent, "暖黄小地毯");
});

test("blueprints reject cyclic references, arbitrary SVG content and repeated anchors", () => {
  const example = structuredClone(astralDesignGuide.example);
  const primitive = example.definitions[0].parts[0];
  primitive.fill = "url(https://example.test/external.svg)";
  assert.throws(() => validateAstralBlueprint(example), /未知颜色/);
  example.definitions[0].parts[0] = { shape: "use", ref: "amber-mat" };
  assert.throws(() => validateAstralBlueprint(example), /循环引用/);
  example.definitions = structuredClone(astralDesignGuide.example.definitions);
  example.anchors = [
    { slot: "visitor.1", at: [4, 4] },
    { slot: "visitor.1", at: [1, 1] },
  ];
  assert.throws(() => validateAstralBlueprint(example), /重复/);
});

test("one garden renderer shares authoritative crops, facilities and residents with its preview", () => {
  const place = {
    kind: "garden",
    name: "<公共花园>",
    plots: Array.from({ length: 12 }, (_, index) => ({
      id: index + 1,
      sheltered: index === 1,
      plant:
        index === 1
          ? {
              cropId: "mint",
              name: "薄荷",
              art: "mint",
              stage: "mature",
              soil: "normal",
            }
          : index === 11
            ? {
                cropId: "syntheticCrop",
                name: "太空蒿",
                art: "generic",
                stage: "developed",
                stageLabel: "长高",
                soil: "low",
              }
            : null,
    })),
    facilities: [{ id: "actual-warehouse", kind: "warehouse", label: "仓库" }],
    residents: [
      { id: "fish", name: "小鱼" },
      ...Array.from({ length: 5 }, (_, index) => ({
        id: "resident-" + index,
        name: "居民" + index,
      })),
    ],
  };
  const calls = [];
  const scene = renderAstralScene(place, {
    document,
    gardenArt,
    onActivate: (...args) => calls.push(args),
  });
  const preview = renderAstralScene(place, {
    document,
    preview: true,
    gardenArt,
  });
  const mapPreview = renderAstralScene(place, { document, preview: true });
  const mapPlot = find(mapPreview, "data-plot", "2");
  assert.ok(
    mapPlot.children.some((node) =>
      node.attributes.get("href").endsWith("-sprout"),
    ),
  );
  assert.ok(mapPlot.children.every((node) => node.tagName !== "image"));
  const designed = renderAstralScene(
    {
      ...place,
      blueprint: {
        version: 1,
        base: "field-island",
        palette: {},
        definitions: [],
        anchors: [{ slot: "plot.2", at: [1, 1] }],
        objects: [],
        skins: { mint: "rose-bush" },
      },
    },
    { document },
  );
  const anchoredMint = find(designed, "data-plot", "2");
  assert.match(
    anchoredMint.attributes.get("transform"),
    /^translate\(0 -46\.4\)/,
  );
  assert.ok(
    anchoredMint.children.some((node) =>
      node.attributes.get("href")?.endsWith("-rose-bush"),
    ),
  );
  assert.ok(anchoredMint.children.every((node) => node.tagName !== "image"));
  assert.equal(scene.children[0].textContent, "<公共花园>");
  for (const root of [scene, preview]) {
    assert.equal(
      root.children.filter(({ attributes }) => attributes.has("data-plot"))
        .length,
      12,
    );
    const mature = find(root, "data-plot", "2");
    assert.equal(mature.attributes.get("data-stage"), "mature");
    assert.ok(
      mature.children
        .find((child) => child.tagName === "image")
        .attributes.get("href")
        .endsWith("/plant-mint-mature.webp"),
    );
    assert.equal(mature.attributes.get("data-sheltered"), "true");
    assert.equal(
      find(root, "data-plot", "3").attributes.get("data-stage"),
      "empty",
    );
    const custom = find(root, "data-plot", "12");
    assert.equal(custom.attributes.get("data-soil"), "low");
    assert.match(
      custom.children
        .find((child) => child.tagName === "image")
        .attributes.get("href"),
      /plant-seedling\.webp$/,
    );
    const residents = root.children.filter(({ attributes }) =>
      attributes.has("data-resident-id"),
    );
    assert.equal(
      new Set(residents.map(({ attributes }) => attributes.get("transform")))
        .size,
      6,
    );
    assert.deepEqual(
      root.children
        .map(({ attributes }) => attributes.get("data-facility"))
        .filter(Boolean),
      ["warehouse"],
    );
    assert.ok(find(root, "data-resident-id", "fish"));
  }
  assert.equal(find(preview, "data-plot", "2").listeners.size, 0);
  find(scene, "data-plot", "2").listeners.get("click")();
  find(scene, "data-plot", "12").listeners.get("click")();
  assert.deepEqual(
    calls.map(([action]) => action),
    ["plot:2", "plot:12"],
  );
  assert.notEqual(
    scene.children[1].children[0].attributes.get("id"),
    preview.children[1].children[0].attributes.get("id"),
  );
});

test("legacy room layout still controls furniture shifts, variants and visibility", () => {
  const layout = {
    ...makeScene(createTemplate("room"), "room"),
    kind: "scene-layout",
  };
  const place = {
    kind: "room",
    layout,
    roomTagline: "潮汐观测室",
    sceneObjects: [{ instanceId: "desk", name: "桌子" }],
  };
  const original = renderAstralScene(place, { document });
  layout.palette = "blue";
  layout.objects.desk = { asset: "desk-simple", dx: 3, scale: 0.9, flip: true };
  layout.objects.shelf = { hidden: true };
  const modified = renderAstralScene(place, { document });
  assert.ok(find(original, "data-instance", "shelf"));
  assert.equal(find(modified, "data-instance", "shelf"), undefined);
  assert.equal(
    find(modified, "data-instance", "desk").attributes.get("data-ref"),
    "light-desk",
  );
  assert.notEqual(
    find(modified, "data-instance", "desk").attributes.get("transform"),
    find(original, "data-instance", "desk").attributes.get("transform"),
  );
  assert.equal(
    find(modified, "data-instance", "nameplate").children.find(
      ({ tagName }) => tagName === "text",
    ).textContent,
    "潮汐观测室",
  );
  layout.objects.nameplate = { hidden: true };
  const privateScene = renderAstralScene(place, { document });
  assert.equal(find(privateScene, "data-instance", "nameplate"), undefined);
});

test("a complete v1 blueprint retains its own palette and furnishings", () => {
  const legacy = {
    version: 1,
    base: "room-shell",
    palette: {},
    definitions: [],
    objects: [],
    anchors: [],
  };
  const place = { kind: "room", ownerArt: "cat", blueprint: legacy };
  function wallColor(scene) {
    const defs = scene.children.find(({ tagName }) => tagName === "defs");
    const shell = defs.children.find(({ attributes }) =>
      attributes.get("id").endsWith("-room-shell"),
    );
    return shell.children
      .filter(({ tagName }) => tagName === "path")[1]
      .attributes.get("fill");
  }
  const original = renderAstralScene(place, { document });
  assert.equal(wallColor(original), "#d5c5a6");
  assert.equal(
    original.children.some(({ attributes }) =>
      attributes.has("data-resident-id"),
    ),
    false,
  );
  const blueprint = { ...legacy, palette: { wall: "#adbceb" } };
  const layout = defaultLayout("room");
  applyRoomPatch(layout, [{ action: "palette", palette: "blue" }]);
  assert.equal(
    wallColor(renderAstralScene({ ...place, blueprint, layout }, { document })),
    "#adbceb",
  );
});

test("the public study shows the reading and writing furnishings with their established actions", () => {
  const place = {
    kind: "study",
    name: "公共书房",
    layout: makeScene(createTemplate("study"), "study"),
  };
  const calls = [];
  const scene = renderAstralScene(place, {
    document,
    onActivate: (action) => calls.push(action),
  });
  for (const [id, ref] of [
    ["desk", "study-writing-desk"],
    ["shelf", "study-library"],
    ["living-entry", "star-gate"],
  ]) {
    const object = find(scene, "data-instance", id);
    assert.equal(object.attributes.get("data-ref"), ref);
    object.listeners.get("click")();
  }
  assert.deepEqual(calls, ["write-story", "read-story", "living"]);
  const preview = renderAstralScene(place, { document, preview: true });
  assert.equal(
    find(preview, "data-instance", "desk").attributes.get("data-ref"),
    "study-writing-desk",
  );
});

test("wall patterns, clipped wall art and furniture skins use the existing scene and interactions", () => {
  const layout = {
    ...makeScene(createTemplate("room"), "room"),
    kind: "scene-layout",
  };
  const layers = Object.keys(astralPatternSpecs).map((ref, index) => ({
    id: "pattern-" + index,
    name: ref,
    ref,
    ...(ref === "floor-caustics" || ref === "window-light"
      ? { surface: "floor", at: [3, 3] }
      : { surface: index % 2 ? "wall-right" : "wall-left", at: [0, 46] }),
    ...(ref === "window-light" && { params: { color: "$glow-cool" } }),
  }));
  const place = {
    kind: "room",
    layout,
    blueprint: {
      version: 1,
      base: "room-shell",
      palette: { glass: "#467bbc", wall: "#547834" },
      definitions: [
        {
          id: "poster",
          parts: [{ shape: "ellipse", rx: 8, ry: 6, fill: "$glow-warm" }],
        },
      ],
      objects: [
        ...layers,
        {
          id: "floor-stripes",
          name: "旧地面纹样",
          ref: "wallpaper-stripes",
          at: [3, 3],
          surface: "floor",
          layer: "floor",
        },
        {
          id: "left-poster",
          name: "挂画",
          ref: "poster",
          at: [0.5, 12],
          surface: "wall-left",
        },
        {
          id: "right-poster",
          name: "挂画",
          ref: "poster",
          at: [0.5, 12],
          surface: "wall-right",
        },
      ],
      anchors: [],
      skins: { bed: "hammock", shelf: "open-shelf" },
    },
  };
  const actions = [];
  const scene = renderAstralScene(place, {
    document,
    onActivate(action) {
      actions.push(action);
    },
  });
  const nodes = descendants(scene);
  for (const { id, ref } of layers) {
    const decal = nodes.find(
      (node) => node.attributes.get("data-instance") === id,
    );
    assert.equal(decal.attributes.get("data-ref"), ref);
    assert.ok(
      decal.children.find((node) => node.tagName === "g").children.length > 0,
    );
  }
  const legacyFloor = find(scene, "data-instance", "floor-stripes");
  assert.equal(
    legacyFloor.attributes.get("transform"),
    "translate(0 0) scale(1 1)",
  );
  assert.equal(legacyFloor.attributes.has("clip-path"), false);
  const wall = (side) =>
    scene.children.find((node) =>
      node.attributes.get("clip-path")?.endsWith(":" + side + ")"),
    );
  for (const [side, x, direction] of [
    ["wall-left", -74.5, -1],
    ["wall-right", 74, 1],
  ]) {
    const poster = find(
      wall(side),
      "data-instance",
      side.replace("wall-", "") + "-poster",
    );
    const components = poster.attributes
      .get("transform")
      .slice(7, -1)
      .split(" ")
      .map(Number);
    assert.equal(components[0], direction);
    assert.ok(components[1] > 0.48 && components[1] < 0.5);
    assert.deepEqual(components.slice(2), [0, 1, x, -50.5]);
  }
  assert.ok(
    scene.children.indexOf(wall("wall-left")) <
      scene.children.indexOf(find(scene, "data-instance", "bed")),
  );
  assert.deepEqual(
    nodes
      .filter((node) => node.tagName === "linearGradient")
      .map(({ attributes }) => attributes.get("id").split(":").at(-1))
      .sort(),
    ["glow-warm", "window-light"],
  );
  assert.equal(
    find(scene, "data-instance", "bed").attributes.get("data-ref"),
    "hammock",
  );
  const shelf = find(scene, "data-instance", "shelf");
  assert.equal(shelf.attributes.get("data-ref"), "open-shelf");
  shelf.listeners.get("click")();
  assert.deepEqual(actions, ["works"]);
});

test("old v1 custom names still take priority over new patterns, artwork and gradient tokens", () => {
  const blueprint = {
    version: 1,
    base: "room-shell",
    palette: { "glow-warm": "#6b46ae" },
    definitions: ["wallpaper-stripes", "hammock"].map((id) => ({
      id,
      parts: [{ shape: "ellipse", rx: 6, ry: 3, fill: "$glow-warm" }],
    })),
    objects: ["wallpaper-stripes", "hammock"].map((ref, index) => ({
      id: "legacy-" + index,
      name: ref,
      ref,
      at: [1 + index, 2],
    })),
    anchors: [],
  };
  const scene = renderAstralScene({ kind: "room", blueprint }, { document });
  const defs = scene.children.find(({ tagName }) => tagName === "defs");
  assert.ok(
    defs.children.every(
      ({ attributes }) => !attributes.get("id").endsWith("gradient:glow-warm"),
    ),
  );
  for (const { id } of blueprint.definitions) {
    const part = defs.children.find(({ attributes }) =>
      attributes.get("id").endsWith("-" + id),
    );
    assert.equal(part.children[0].attributes.get("fill"), "#6b46ae");
  }
});

test("a room palette operation overrides only three preset colors, including explicitly selected cream", () => {
  const document = { ...globalDocument(), body: new SvgNode("body") };
  const layout = defaultLayout("room");
  const place = { kind: "room", ownerArt: "cat", layout };
  const colors = (layout) =>
    renderAstralScene({ ...place, layout }, { document, shared: true }).style;
  const preset = roomPresets.sun.blueprint.palette;
  const baseline = colors(layout);
  const paletteTokens = ["paper", "wall", "fabric"];
  for (const [name, value] of Object.entries(preset))
    assert.equal(baseline.get("--astral-" + name), value);

  applyRoomPatch(layout, [{ action: "palette", palette: "blue" }]);
  const blue = colors(layout);
  assert.deepEqual(
    [...blue]
      .filter(([name, value]) => baseline.get(name) !== value)
      .map(([name]) => name)
      .sort(),
    paletteTokens.map((name) => "--astral-" + name).sort(),
  );
  const { paletteSelected, ...oldBlue } = layout;
  assert.equal(paletteSelected, true);
  assert.deepEqual(colors(oldBlue), blue);

  applyRoomPatch(layout, [{ action: "palette", palette: "cream" }]);
  const persisted = validateLayout(JSON.parse(JSON.stringify(layout)), "room");
  assert.equal(persisted.paletteSelected, true);
  assert.equal(colors(persisted).get("--astral-wall"), "#d5c5a6");
  assert.deepEqual(
    [...colors(persisted)]
      .filter(([name, value]) => baseline.get(name) !== value)
      .map(([name]) => name)
      .sort(),
    paletteTokens.map((name) => "--astral-" + name).sort(),
  );
});

function globalDocument() {
  return { createElementNS: (_namespace, tag) => new SvgNode(tag) };
}

test("all room themes share wall clips and the floor gradient while exported scenes contain their own definitions", () => {
  const document = { ...globalDocument(), body: new SvgNode("body") };
  const kinds = new Set(["clipPath", "linearGradient", "mask"]);
  const definitions = (root) =>
    descendants(root).filter((node) => kinds.has(node.tagName));
  const shared = (ownerArt) =>
    renderAstralScene({ kind: "room", ownerArt }, { document, shared: true });
  const fish = shared("fish");
  const spriteDefinitions = definitions(document.body);
  assert.equal(spriteDefinitions.length, 5);

  for (const scene of [fish, shared("cat"), shared("dragon"), shared("fish")]) {
    assert.equal(definitions(scene).length, 0);
    const decals = descendants(scene).filter((node) =>
      ["window-light", "floor-caustics"].includes(
        node.attributes.get("data-ref"),
      ),
    );
    assert.ok(decals.length);
    for (const decal of decals) {
      assert.match(
        decal.attributes.get("transform"),
        /^matrix\(0\.88 0\.43 -0\.88 0\.43 /,
      );
      const clipped = scene.children.find((node) =>
        node.children.includes(decal),
      );
      assert.match(
        clipped.attributes.get("clip-path"),
        /#astral-shared-clip:floor/,
      );
    }
    const light = decals.find(
      (decal) => decal.attributes.get("data-ref") === "window-light",
    );
    const beam = descendants(light).find((node) => node.attributes.has("mask"));
    assert.equal(
      beam.attributes.get("mask"),
      "url(#astral-shared-mask:window-light)",
    );
    assert.match(beam.attributes.get("d"), /^M 0 0 H \d+ V \d+ H 0 Z$/);
  }
  assert.deepEqual(definitions(document.body), spriteDefinitions);

  for (const ownerArt of ["cat", "fish"]) {
    const standalone = renderAstralScene(
      { kind: "room", ownerArt },
      { document },
    );
    const ids = new Set(
      descendants(standalone).map((node) => node.attributes.get("id")),
    );
    for (const node of descendants(standalone)) {
      for (const key of ["clip-path", "mask", "fill", "href"]) {
        const reference = node.attributes
          .get(key)
          ?.match(/^(?:url\()?#([^)]*)/);
        if (reference && (key !== "fill" || reference[0].startsWith("url(")))
          assert.ok(ids.has(reference[1]), reference[1]);
      }
    }
  }
});
