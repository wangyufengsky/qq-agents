import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { gardenPlantSnapshot } from "../src/home/garden-catalog.mjs";
import { defaultGardenSettings } from "../src/home/garden-rules.mjs";
import {
  gardenArtMarkup,
  gardenGifts,
  gardenIconFile,
  gardenLayers,
  gardenPlantArt,
  isGardenArtImage,
  isGardenArtResource,
} from "../public/garden-art/art.js";

test("all runtime garden artwork is WebP and individually allowlisted", async () => {
  const directory = new URL("../public/garden-art/", import.meta.url);
  const files = (await readdir(directory)).filter((file) =>
    file.endsWith(".webp"),
  );
  assert.equal(files.length, 137);
  assert.equal(isGardenArtResource("gifts.js"), true);
  assert.equal(isGardenArtResource("workspace.js"), true);
  assert.equal(isGardenArtResource("stages.js"), true);
  for (const [group, id] of [
    ["event", "stray-cat"],
    ["gift", "dried-fish"],
    ["supply", "fertilizer"],
    ["crop", "mint"],
    ["crop", "catnip"],
    ["crop", "mistbell"],
  ])
    assert.ok(files.includes(gardenIconFile(group, id)));
  assert.equal(Object.keys(gardenGifts).length, 43);
  for (const [id, gift] of Object.entries(gardenGifts)) {
    if (gift.eventOnly) {
      assert.equal(
        gift.usable,
        [
          "craft-strawberry-jam",
          "craft-mint-tea",
          "craft-roasted-corn",
        ].includes(id),
      );
      assert.equal(gardenIconFile("gift", id), "gift-wrapped.webp");
      assert.equal(isGardenArtImage(`gift-${id}.webp`), false);
      continue;
    }
    const specific = `gift-${id}.webp`;
    assert.equal(gardenIconFile("gift", id), specific);
    assert.ok(files.includes(specific), specific);
    assert.ok(isGardenArtResource(specific), specific);
  }
  assert.equal(gardenIconFile("crop", "custom-crop"), null);
  assert.equal(gardenIconFile("gift", "../gift"), null);
  assert.equal(gardenIconFile("gift", "constructor"), null);
  for (const file of files) {
    assert.equal(isGardenArtImage(file), true, file);
    const bytes = await readFile(new URL(file, directory));
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF", file);
    assert.equal(bytes.toString("ascii", 8, 12), "WEBP", file);
  }
  assert.equal(isGardenArtResource("art.js"), true);
  assert.equal(isGardenArtResource("../art.js"), false);
  assert.equal(isGardenArtResource("unlisted.webp"), false);
});

test("garden artwork layers follow crop stages and use shared art for an unillustrated crop", () => {
  const plant = {
    cropId: "clover",
    status: "growing",
    growth: 1,
    crop: { name: "三叶草", hours: 12 },
    water: 9,
    rules: { lowWater: 10 },
  };
  assert.deepEqual(
    gardenLayers({ plant: gardenPlantSnapshot(plant), sheltered: true }).map(
      ({ file }) => file,
    ),
    [
      "soil-low.webp",
      "shelter-back.webp",
      "plant-seedling.webp",
      "shelter-front.webp",
    ],
  );
  assert.deepEqual(
    gardenLayers({
      plant: gardenPlantSnapshot({ ...plant, growth: 9, water: 100 }),
      sheltered: false,
    }).map(({ file }) => file),
    ["soil-saturated.webp", "plant-clover-growing.webp"],
  );
  const custom = gardenLayers({
    plant: gardenPlantSnapshot({
      ...plant,
      cropId: "new-crop",
      status: "mature",
    }),
    sheltered: false,
  });
  assert.deepEqual(
    custom.map(({ file }) => file),
    ["soil-low.webp", "plant-seedling.webp"],
  );
  assert.equal(
    gardenArtMarkup(custom, () => undefined),
    "",
  );
});

test("the shared plant view uses the public variety name, stage, size and soil class", () => {
  const plant = {
    cropId: "hydrangea",
    status: "growing",
    growth: 1,
    crop: { name: "蓝雨绣球", hours: 4 },
    variantName: "雾紫绣球",
    water: 9,
    rules: { lowWater: 10 },
  };
  const view = gardenPlantSnapshot(plant);
  assert.deepEqual(gardenPlantArt(view), {
    file: "plant-hydrangea-seedling.webp",
    size: 17,
    soil: "low",
    label: { name: "雾紫绣球", stage: "发芽", moisture: "缺水" },
  });
  assert.deepEqual(
    gardenPlantSnapshot({ ...plant, water: 2, growth: 1.1 }),
    view,
  );
  assert.deepEqual(
    gardenPlantArt(
      gardenPlantSnapshot({ ...plant, status: "mature", water: 100 }),
    ),
    {
      file: "plant-hydrangea-mature.webp",
      size: 26,
      soil: "saturated",
      label: { name: "雾紫绣球", stage: "开花", moisture: "水分饱和" },
    },
  );
});

test("every built-in crop resolves to its own installed art through all four stages", async () => {
  const assets = new Set(
    await readdir(new URL("../public/garden-art/", import.meta.url)),
  );
  for (const cropId of Object.keys(defaultGardenSettings().crops)) {
    assert.equal(gardenIconFile("crop", cropId), `plant-${cropId}-mature.webp`);
    for (const [growth, status, file] of [
      [0, "growing", "plant-seedling.webp"],
      [20, "growing", `plant-${cropId}-seedling.webp`],
      [75, "growing", `plant-${cropId}-growing.webp`],
      [100, "mature", `plant-${cropId}-mature.webp`],
      [40, "withered", `plant-${cropId}-withered.webp`],
    ]) {
      const plant = {
        cropId,
        growth,
        status,
        crop: { name: cropId, hours: 100 },
        water: 50,
        rules: { lowWater: 20 },
      };
      assert.equal(
        gardenLayers({
          plant: gardenPlantSnapshot(plant),
          sheltered: false,
        }).find((layer) => layer.layer === "plant")?.file,
        file,
      );
      assert.ok(assets.has(file), file);
    }
  }
});
