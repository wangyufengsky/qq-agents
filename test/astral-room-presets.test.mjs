import assert from "node:assert/strict";
import test from "node:test";
import { areaKind } from "../public/home-space/area-kinds.mjs";
import { validateAstralBlueprint } from "../public/home-space/astral-blueprint.mjs";
import {
  resolveRoomBlueprint,
  roomPresets,
} from "../public/home-space/room-presets.mjs";

test("each registered owner theme has both walls, the approved objects and an under-8 KB standalone blueprint", () => {
  const subjects = {
    fish: [
      "tide",
      "porthole",
      "net",
      "chart",
      "floats",
      "tank",
      "lighthouse",
      "coral",
      "pouf",
      "anchor",
    ],
    cat: [
      "sun",
      "clock",
      "portraits",
      "sunbeam",
      "cat-tree",
      "basket",
      "yarn",
      "bowls",
      "window-seat",
      "grass",
    ],
    dragon: [
      "star",
      "dipper",
      "constellation",
      "crescent",
      "scroll",
      "hoard",
      "crystals",
      "orrery",
      "medallion",
    ],
  };
  for (const [ownerArt, [id, ...objects]] of Object.entries(subjects)) {
    const selected = areaKind("room").presets[ownerArt];
    assert.equal(selected, id);
    const blueprint = resolveRoomBlueprint(undefined, selected);
    const serialized = JSON.stringify(blueprint);
    assert.ok(Buffer.byteLength(serialized) <= 8000, id);
    assert.deepEqual(
      validateAstralBlueprint(JSON.parse(serialized)),
      blueprint,
    );
    assert.ok(blueprint.definitions.length === 0);
    for (const wall of ["wall-left", "wall-right"]) {
      assert.ok(
        blueprint.objects.some(
          (object) =>
            object.surface === wall &&
            object.at[1] === 46 &&
            (object.ref.startsWith("wallpaper-") ||
              object.ref === "wall-stars"),
        ),
      );
      assert.ok(
        blueprint.objects.some(
          (object) => object.surface === wall && object.ref === "wainscot",
        ),
      );
    }
    for (const key of objects)
      assert.ok(
        blueprint.objects.some((object) => object.id === key),
        id + "/" + key,
      );
  }
});

test("an explicit preset supports partial overrides and a plain custom v1 takes precedence over the room default", () => {
  const base = roomPresets.tide.blueprint;
  const old = {
    version: 1,
    base: "room-shell",
    palette: { paper: "#dedccb" },
    definitions: [],
    objects: [],
    anchors: [],
  };
  assert.deepEqual(validateAstralBlueprint(old), old);
  assert.equal(resolveRoomBlueprint(old, "tide"), old);
  const tank = base.objects.find((object) => object.id === "tank");
  const draft = {
    version: 1,
    preset: "tide",
    palette: { glass: "#bae6db" },
    skins: { bed: "hammock" },
    objects: [
      { ...tank, at: [0.95, 5.3] },
      { id: "portrait-lamp", name: "灯", ref: "desk-lamp", at: [2.3, 4.0] },
    ],
    anchors: [{ slot: "visitor.1", at: [2.8, 3.7] }],
  };
  assert.deepEqual(validateAstralBlueprint(draft), draft);
  const result = resolveRoomBlueprint(draft, "star");
  assert.equal(result.palette.glass, "#bae6db");
  assert.equal(result.palette.tile, base.palette.tile);
  assert.equal(result.skins.bed, "hammock");
  assert.equal(result.objects.length, base.objects.length + 1);
  assert.deepEqual(
    result.objects.find(({ id }) => id === "tank").at,
    [0.95, 5.3],
  );
  assert.deepEqual(tank.at, [0.7, 5.6]);
  assert.deepEqual(result.anchors, draft.anchors);
  assert.equal(resolveRoomBlueprint(undefined, undefined), undefined);
});
