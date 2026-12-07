export function mapRoute(route) {
  const kind = route?.kind ?? "legacy";
  return {
    kind,
    ferry: kind === "sea-route" && route.requiresBoat,
    ...(kind === "sea-route" && route.openWhen && { openWhen: route.openWhen }),
  };
}

export function macroGardenPlots(plots) {
  return plots?.map(({ id, sheltered, plant }) => ({
    id,
    sheltered,
    plant: plant && {
      cropId: plant.cropId,
      stage: plant.stage,
      soil: plant.soil,
    },
  }));
}

export function macroPreviewPlace(place, dayPhase) {
  const { kind, name, id, canDesign, marketActive, mapSlot, blueprint } = place;
  return {
    kind,
    name,
    id,
    dayPhase,
    mapSlot,
    ...(canDesign && {
      marketActive,
      ...(kind === "garden" && { plots: macroGardenPlots(place.plots) }),
      ...(blueprint && {
        blueprint: {
          version: blueprint.version,
          base: blueprint.base,
          palette: blueprint.palette,
          objects: blueprint.objects?.map(({ name, ...shape }) =>
            blueprint.grid ? shape : { ...shape, name: "摆件" },
          ),
          definitions: blueprint.definitions?.map(
            ({ label, ...shape }) => shape,
          ),
          anchors: blueprint.anchors?.map(({ label, ...anchor }) => anchor),
          ...(blueprint.grid
            ? {
                grid: blueprint.grid,
                tiles: blueprint.tiles,
                access: blueprint.access,
              }
            : blueprint.skins
              ? { skins: blueprint.skins }
              : {}),
        },
      }),
    }),
  };
}
