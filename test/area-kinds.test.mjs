import assert from "node:assert/strict";
import test from "node:test";
import {
  areaAction,
  areaKind,
  areaKinds,
} from "../public/home-space/area-kinds.mjs";
import { library } from "../public/home-space/astral-art.mjs";
import { renderAstralScene } from "../public/home-space/astral-scene.mjs";
import { catalog } from "../public/home-preview/catalog.mjs";
import { makeScene, resolveScene } from "../public/home-preview/scene.mjs";
import { createTemplate } from "../public/home-preview/templates.mjs";
import {
  astralCurrentPublicIsland,
  astralWorld,
} from "../src/gaia/astral-world.mjs";
import { config, fixture } from "./helpers.mjs";

class Element {
  children = [];
  attributes = new Map();
  listeners = new Map();

  constructor(tagName) {
    this.tagName = tagName;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  prepend(node) {
    this.children.unshift(node);
  }
  setAttribute(key, value) {
    this.attributes.set(key, value);
  }
  addEventListener(type, callback) {
    this.listeners.set(type, callback);
  }
}

test("an observatory can add a layout template, Astral art and an entry by registering one area", (t) => {
  const kind = "observatory";
  const part = "test-observatory-telescope";
  const asset = "guide";
  library[part] = [{ shape: "ellipse", rx: 14, ry: 3, fill: "$glass" }];
  areaKinds[kind] = {
    ...areaKind("workshop"),
    label: "观景台",
    surface: "deck",
    palette: () => ({ glass: "#357885" }),
    actions: ["guide"],
    furniture: {
      paper: () => ({
        objects: [
          {
            id: "telescope",
            asset,
            base: { x: 50, y: 68, w: 26 },
            phone: null,
            z: 3,
            zone: "main",
          },
        ],
        parents: {},
      }),
      world: { telescope: [2.5, 2.5, 1.14, part] },
      actions: { telescope: "guide" },
    },
    route: {
      worldDestination: true,
      layout: { ...areaKind("study").route.layout, path: kind },
    },
  };
  t.after(() => {
    delete areaKinds[kind];
    delete library[part];
  });

  const template = createTemplate(kind);
  const layout = makeScene(template, kind);
  assert.equal(template.templateId, "paperbook-observatory-v1");
  assert.equal(resolveScene(layout, template, catalog)[0].id, "telescope");
  assert.equal(template.hotspots.telescope, areaKind(kind).actions[0]);

  const cfg = config(1);
  cfg.gaia = { avatarRoles: ["agent-0"] };
  const { runtime } = fixture(t, { cfg });
  runtime.syncGaia();
  runtime.gaia.worldFor("agent-0");
  const db = runtime.gaia.layoutDatabase();
  db.prepare("INSERT INTO places(id,access) VALUES(?,'public')").run(kind);
  db.prepare(
    "UPDATE entities SET place_id=? WHERE id=(SELECT entity_id FROM avatars WHERE agent_id=?)",
  ).run(kind, "agent-0");
  const place = astralWorld(runtime).places.find(({ id }) => id === kind);
  assert.equal(place.kind, kind);
  assert.equal(place.name, "观景台");
  const photoPlace = astralCurrentPublicIsland(runtime, "agent-0").place;
  assert.equal(photoPlace.kind, place.kind);
  assert.equal(photoPlace.name, place.name);
  areaKinds[kind].label = "新观景台";
  assert.equal(
    astralWorld(runtime).places.find(({ id }) => id === kind).name,
    "新观景台",
  );
  assert.equal(
    astralCurrentPublicIsland(runtime, "agent-0").place.name,
    "新观景台",
  );

  let opened;
  const scene = renderAstralScene(
    { ...place, layout },
    {
      document: { createElementNS: (_, tag) => new Element(tag) },
      onActivate(action) {
        opened = areaAction(action).title;
      },
    },
  );
  assert.equal(scene.attributes.get("aria-label"), "观景台");
  const telescope = scene.children.find(
    (node) => node.attributes.get("data-instance") === "telescope",
  );
  assert.equal(telescope.attributes.get("data-ref"), part);
  const telescopePart = scene.children[1].children.find((node) =>
    node.attributes.get("id").endsWith("-" + part),
  );
  assert.equal(telescopePart.children[0].attributes.get("fill"), "#357885");
  telescope.listeners.get("click")();
  assert.equal(opened, "参观小册");
});

test("an unknown area shows its placeholder and warns once per type", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const document = { createElementNS: (_, tag) => new Element(tag) };
  const place = { kind: "unregistered-test-area", name: "原名称" };
  for (let render = 0; render < 2; render++) {
    const scene = renderAstralScene(place, { document });
    assert.equal(scene.attributes.get("aria-label"), "未知区域");
  }
  assert.deepEqual(
    warn.mock.calls.map(({ arguments: args }) => args),
    [["未知区域类型", "unregistered-test-area"]],
  );
});

test("a cold world includes its garden before cultivation is initialized", (t) => {
  const { runtime } = fixture(t);
  const garden = astralWorld(runtime).places.find(({ id }) => id === "garden");
  assert.equal(garden.initialized, false);
  assert.deepEqual(garden.cropIds, []);
});
