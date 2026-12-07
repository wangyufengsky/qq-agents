import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  loadAstralContent,
  validateAstralContent,
} from "../src/gaia/astral-content.mjs";
import { validateSavedBlueprint } from "../src/home/astral-layout.mjs";
import { adminDiyFlag, astralDiyCommand } from "../src/gaia/astral-diy.mjs";
import { astralDesignGuide } from "../public/home-space/astral-blueprint.mjs";
import { validateAstralTiles } from "../public/home-space/astral-tiles.mjs";
import {
  composeSignTile,
  paintedSignFrame,
  signPalette,
  validSignRow,
} from "../public/home-space/astral-sign-art.mjs";

const sample = () => loadAstralContent().blueprints.get("tide-market");

test("the sign matrix only uses locked colors and restores the unmodified preset", () => {
  const { palette, tiles } = sample();
  const colors = signPalette(palette);
  assert.equal(Object.keys(colors).length, 13);
  assert.equal(validSignRow("6.q0fvbd"), true);
  assert.equal(validSignRow("66666661"), false);
  assert.equal(validSignRow("66666666."), false);
  const [base] = tiles.find(({ id }) => id === "sign-fish-0-0").frames;
  const painted = composeSignTile(base, Array(8).fill("f......."), palette);
  assert.equal(painted[4].slice(4, 12), "f6666666");
  assert.equal(painted[4].slice(12), base[4].slice(12));
  assert.equal(composeSignTile(base, null, palette), base);
  const renamed = palette.map((color) => ({
    ...color,
    id: color.id + "-local",
  }));
  assert.deepEqual(signPalette(renamed), colors);
  assert.deepEqual(
    paintedSignFrame(Array(8).fill("f......."), renamed),
    paintedSignFrame(Array(8).fill("f......."), palette),
  );
  const command = {
    action: "astral.diy",
    operation: "paint",
    requestId: "fixture-flag",
    expectedRevision: 1,
    pixels: null,
  };
  assert.ok(
    astralDiyCommand.safeParse({ ...command, slot: "flag:" + "a".repeat(64) })
      .success,
  );
  assert.ok(
    astralDiyCommand.safeParse({ ...command, slot: adminDiyFlag }).success,
  );
  assert.equal(
    astralDiyCommand.safeParse({ ...command, slot: "flag:" + "a".repeat(65) })
      .success,
    false,
  );
});

test("the tide market keeps the pier, sheltered counter and actual cart footprint connected", () => {
  const blueprint = sample();
  assert.equal(blueprint.palette.length, 32);
  assert.deepEqual(validateAstralTiles(blueprint), {
    ok: true,
    blocked: [],
    blockedCells: [],
    suggest: [],
  });
  assert.deepEqual(
    validateSavedBlueprint(blueprint, { allowGrid: true }),
    blueprint,
  );
  assert.throws(() => validateSavedBlueprint(blueprint), /HOME_SCENE_INVALID/);
  const legacy = astralDesignGuide.example;
  assert.equal(validateAstralTiles(legacy).ok, true);
  assert.deepEqual(validateSavedBlueprint(legacy), legacy);
});

test("placement flags road and water collisions while keeping deck and entrance usable", () => {
  const blueprint = sample();
  blueprint.objects.find(({ id }) => id === "paw").at = [9, 0];
  blueprint.objects.find(({ id }) => id === "blue-fish").at = [0, 0];
  const layout = validateAstralTiles(blueprint);
  assert.equal(layout.ok, false);
  assert.ok(
    layout.blocked.some(({ reason, id }) => reason === "road" && id === "paw"),
  );
  assert.ok(
    layout.blocked.some(
      ({ reason, id }) => reason === "water" && id === "blue-fish",
    ),
  );
  assert.ok(
    layout.blocked.some(
      ({ reason, id }) => reason === "unreachable" && id === "north-entry",
    ),
  );
  assert.ok(layout.blockedCells.some(([x, y]) => x === 9 && y === 0));
  assert.throws(
    () => validateSavedBlueprint(blueprint, { allowGrid: true }),
    (error) => {
      assert.equal(error.message, "HOME_SCENE_INVALID");
      assert.deepEqual(error.cause.layout, layout);
      return true;
    },
  );
});

test("a walking route through a one-cell gap can still block a two-cell cart", () => {
  const blueprint = sample();
  // Put the test on a straight corridor so grass cannot route around the neck.
  blueprint.base.rows = Array.from({ length: 12 }, (_, i) =>
    i === 5
      ? "####################"
      : i === 6
        ? "##########~#########"
        : "~".repeat(20),
  );
  blueprint.objects = [];
  blueprint.anchors = [
    { id: "entry", kind: "entry", at: [0, 5] },
    { id: "destination", kind: "counter", at: [18, 5] },
  ];
  blueprint.access = {
    entry: "entry",
    cart: { from: "entry", to: "destination", ref: "seed-cart" },
  };
  const cart = blueprint.definitions.find(({ id }) => id === "seed-cart");
  cart.footprint = [
    [0, 0],
    [0, 1],
  ];
  const result = validateAstralTiles(blueprint);
  assert.deepEqual(
    result.blocked.map(({ reason }) => reason),
    ["cart"],
  );
  assert.ok(result.blockedCells.some(([x, y]) => x === 10 && y === 6));
  cart.footprint = [[0, 0]];
  assert.equal(validateAstralTiles(blueprint).ok, true);
});

function source() {
  return Object.fromEntries(
    ["traits", "character", "prefab", "island", "event"].map((id) => [
      id,
      JSON.parse(
        readFileSync(
          new URL(
            "../src/gaia/astral-content/" + id + ".json",
            import.meta.url,
          ),
        ),
      ),
    ]),
  );
}

test("versioned content validates references, templates and legal trait pairs", () => {
  const input = source();
  assert.equal(validateAstralContent(input).traits.size, 10);
  const merchant = input.character.characters[0];
  merchant.traits = ["optimistic", "pessimistic"];
  assert.throws(() => validateAstralContent(input), /没有合法的二性格组合/);
  merchant.traits = ["optimistic", "optimistic"];
  assert.throws(() => validateAstralContent(input), /性格不存在或重复/);
  merchant.traits = ["optimistic", "unknown"];
  assert.throws(() => validateAstralContent(input), /性格不存在或重复/);
  merchant.traits = { from: ["optimistic", "pessimistic", "calm"] };
  assert.deepEqual(validateAstralContent(input).characters[0].traitPairs, [
    ["optimistic", "calm"],
    ["pessimistic", "calm"],
  ]);
  input.character.templates[0].traits = { from: ["warm", "quiet"] };
  assert.throws(() => validateAstralContent(input), /没有合法的二性格组合/);
  input.character.templates[0].traits = ["warm", "calm"];
  input.traits.traits[1].conflictsWith = [];
  assert.throws(() => validateAstralContent(input), /互斥引用无效/);
});

test("content rejects schema versions, executable fields, runtime state and dangling global anchors", () => {
  const input = source();
  const event = input.event.events[0];
  event.actions[0].anchor = "tide-market/missing";
  assert.throws(() => validateAstralContent(input), /move 的引用不存在/);
  event.actions[0].anchor = "tide-market/pier";
  event.actions.push({ type: "schedule", event: "missing" });
  assert.throws(() => validateAstralContent(input), /schedule 的引用不存在/);
  event.actions.pop();
  event.actions[0].script = "return 1";
  assert.throws(() => validateAstralContent(input), /Unrecognized key.*script/);
  delete event.actions[0].script;
  input.character.characters[0].stock = [];
  assert.throws(() => validateAstralContent(input), /Unrecognized key.*stock/);
  delete input.character.characters[0].stock;
  input.island.version = 2;
  assert.throws(() => validateAstralContent(input), /expected 1/);
});

test("each island packs only its own used terrain and prefab tiles under the blueprint limit", () => {
  const input = source();
  const original = validateAstralContent(input).blueprints.get("tide-market");
  const grass = input.prefab.tiles.find(({ id }) => id === "grass");
  const tiles = Array.from({ length: 24 }, (_, i) => ({
    id: "cliff-" + i,
    frames: Array(8).fill(grass.frames[0]),
  }));
  input.prefab.tiles.push(...tiles);
  input.prefab.prefabs.push({
    id: "cliff-art",
    parts: tiles.map(({ id }) => ({
      shape: "tile",
      ref: id,
      at: [0, 0],
      layer: "standing",
    })),
  });
  input.island.islands.push({
    id: "cliff",
    label: "悬崖岛",
    base: {
      legend: {
        g: { ref: "grass", terrain: "land" },
        s: { ref: "sea", terrain: "water" },
      },
      rows: Array(12).fill("g".repeat(20)),
    },
    objects: [{ id: "art", ref: "cliff-art", at: [4, 4] }],
    anchors: [{ id: "entry", kind: "entry", at: [5, 5] }],
    access: { entry: "entry" },
  });
  const { blueprints } = validateAstralContent(input);
  assert.deepEqual(blueprints.get("tide-market"), original);
  assert.equal(blueprints.get("cliff").tiles.length, tiles.length + 1);
  assert.ok(!blueprints.get("cliff").tiles.some(({ id }) => id === "sea"));
  for (const tile of tiles) tile.nightFrames = tile.frames;
  assert.throws(() => validateAstralContent(input), /64,000/);
});

test("animal characters accept zero or one trait and human characters require a legal pair", () => {
  const input = source();
  const animal = { id: "sample-animal", label: "示例小鸟", kind: "animal" };
  input.character.characters.push(animal);
  const resolved = () =>
    validateAstralContent(input).characters.find(({ id }) => id === animal.id);
  assert.deepEqual(resolved().traits, []);
  animal.traits = ["curious"];
  assert.deepEqual(resolved().traits, ["curious"]);
  animal.traits = ["curious", "warm"];
  assert.throws(resolved, /最多使用一个动物习性/);
  animal.traits = ["unknown"];
  assert.throws(resolved, /性格不存在或重复/);
  animal.traits = [];
  input.character.characters[0].traits = ["curious"];
  assert.throws(resolved, /没有合法的二性格组合/);
});
