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
  // Keep the scene geometry from the authorized projection and omit live detail.
  const {
    kind,
    name,
    id,
    mapSlot,
    sceneObjects,
    facilities,
    layout,
    ownerAgentId,
    ownerArt,
    ownerName,
    marketActive,
    blueprint,
    growth,
    season,
    tide,
    sky,
    weather,
  } = place;
  return {
    kind,
    name,
    id,
    dayPhase,
    mapSlot,
    sceneObjects,
    facilities,
    layout,
    ownerAgentId,
    ownerArt,
    ownerName,
    marketActive,
    ...(blueprint?.grid && {
      growth: growth?.map(({ kind, at }) => ({ kind, at })),
      season: season && { id: season.id },
      tide,
      sky,
      weather,
    }),
    ...(kind === "garden" && { plots: macroGardenPlots(place.plots) }),
    ...(blueprint && {
      blueprint: {
        version: blueprint.version,
        ...(blueprint.base !== undefined && { base: blueprint.base }),
        palette: blueprint.palette,
        objects: blueprint.objects?.map(({ name, ...shape }) =>
          blueprint.grid ? shape : { ...shape, name: "摆件" },
        ),
        definitions: blueprint.definitions?.map(({ label, ...shape }) => shape),
        anchors: blueprint.anchors?.map(({ label, ...anchor }) => anchor),
        ...(blueprint.preset && { preset: blueprint.preset }),
        ...(blueprint.skins && { skins: blueprint.skins }),
        ...(blueprint.grid && {
          grid: blueprint.grid,
          tiles: blueprint.tiles,
          access: blueprint.access,
        }),
      },
    }),
  };
}
