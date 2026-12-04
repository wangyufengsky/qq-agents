import { areaKind } from "./area-kinds.mjs";
import { createTemplate } from "../home-preview/templates.mjs";

export function createHomeToast(root) {
  let timer;
  return (text) => {
    root.textContent = text;
    root.classList.toggle("show", Boolean(text));
    clearTimeout(timer);
    if (text) timer = setTimeout(() => root.classList.remove("show"), 3500);
  };
}

export function facilityTemplate(scope, overview) {
  const { residentsPerPage, hotspotOverrides } = areaKind(scope.type).route
    .paper;
  const residents = residentsPerPage
    ? overview.residents.map(({ id }) => id)
    : null;
  const result = createTemplate(
    scope.type,
    residents?.length,
    scope.page || 1,
    residents,
  );
  if (hotspotOverrides) Object.assign(result.hotspots, hotspotOverrides);
  return result;
}

export function paperSceneDemand(scope, reading, receive) {
  const params = new URLSearchParams({ paperType: scope.type });
  if (areaKind(scope.type).route.ownedRoom)
    params.set("paperOwner", scope.agentId);
  if (reading) params.set("paperReader", reading.action);
  return { params, receive };
}
