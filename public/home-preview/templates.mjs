import { areaKind } from "../home-space/area-kinds.mjs";

export const families = {
  desk: ["desk", "desk-simple"],
  shelf: ["shelf", "shelf-wide"],
  plant: ["plant", "plant-tall"],
  curtains: ["curtains", "curtains-short"],
};
/** @param {string} type @param {number} count @param {number} page @param {string[]|null} residentIds @returns {import("./scene.mjs").Template} */
export function createTemplate(type, count = 3, page = 1, residentIds = null) {
  const { furniture, route } = areaKind(type);
  const capacity = areaKind("hall").route.layout.residentsPerPage;
  if (
    !furniture.paper ||
    !Number.isInteger(count) ||
    count < 0 ||
    count > 1000 ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > Math.max(1, Math.ceil(count / capacity))
  )
    throw Error("HOME_SCENE_INVALID");
  const {
    parents,
    objects,
    hotspots = { ...furniture.actions },
  } = furniture.paper(count, page);
  const template = { objects, hotspots };
  const directory = Boolean(route.layout.residentsPerPage);
  if (residentIds) {
    if (
      residentIds.length !== count ||
      new Set(residentIds).size !== count ||
      residentIds.some((id) => !/^[A-Za-z0-9_.-]{1,64}$/.test(id))
    )
      throw Error("HOME_SCENE_INVALID");
    const rename = (id) =>
      id.replace(
        /^(door|sign)-(\d+)$/,
        (_, prefix, n) => `${prefix}-${residentIds[Number(n) - 1]}`,
      );
    template.objects = template.objects.map((o) => ({
      ...o,
      id: rename(o.id),
    }));
    template.hotspots = Object.fromEntries(
      Object.entries(template.hotspots).map(([id, action]) => [
        rename(id),
        action,
      ]),
    );
  }

  return {
    ...template,
    templateId: `paperbook-${type}-v1`,
    boardAssetId: "room-board",
    allInstanceIds: directory
      ? [
          "plant",
          ...Array.from(
            { length: Math.max(count, residentIds ? 0 : 7) },
            (_, i) => [
              `door-${residentIds?.[i] ?? i + 1}`,
              `sign-${residentIds?.[i] ?? i + 1}`,
            ],
          ).flat(),
        ]
      : template.objects.map((o) => o.id),
    objects: template.objects.map((o) => ({
      ...o,
      anchorId: o.id,
      parentId:
        directory && o.id.startsWith("sign-")
          ? `door-${o.id.slice(5)}`
          : (parents[o.id] ?? null),
      variants: families[o.asset] || [o.asset],
    })),
  };
}
