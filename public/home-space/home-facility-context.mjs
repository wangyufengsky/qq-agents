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
  const { residentsPerPage } = areaKind(scope.type).route.layout;
  const residents = residentsPerPage
    ? overview.residents.map(({ id }) => id)
    : null;
  return createTemplate(
    scope.type,
    residents?.length,
    scope.page || 1,
    residents,
  );
}

export function homeSceneDemand(scope, reading, receive) {
  const params = new URLSearchParams({ homeType: scope.type });
  if (areaKind(scope.type).route.ownedRoom)
    params.set("homeOwner", scope.agentId);
  if (reading) params.set("homeReader", reading.action);
  return { params, receive };
}
