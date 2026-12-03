import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  astralDesignGuide,
  validateAstralBlueprint,
} from "../public/home-space/astral-blueprint.mjs";
import { renderAstralScene } from "../public/home-space/astral-scene.mjs";
import { makeScene } from "../public/home-preview/scene.mjs";
import { createTemplate } from "../public/home-preview/templates.mjs";

class SvgNode {
  children = [];
  attributes = new Map();
  listeners = new Map();

  constructor(tagName) {
    this.tagName = tagName;
  }

  setAttribute(key, value) {
    this.attributes.set(key, value);
  }

  append(...children) {
    this.children.push(...children);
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
const document = {
  createElementNS: (_namespace, tag) => new SvgNode(tag),
};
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
    onActivate: (...args) => calls.push(args),
  });
  const preview = renderAstralScene(place, { document, preview: true });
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

test("an owner palette remains cosmetic and an explicit blueprint can replace its colors", () => {
  const place = { kind: "room", ownerArt: "cat" };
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
  assert.equal(wallColor(original), "#dfbaad");
  assert.equal(
    original.children.some(({ attributes }) =>
      attributes.has("data-resident-id"),
    ),
    false,
  );
  const blueprint = structuredClone(astralDesignGuide.example);
  blueprint.palette.wall = "#adbceb";
  assert.equal(
    wallColor(renderAstralScene({ ...place, blueprint }, { document })),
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
