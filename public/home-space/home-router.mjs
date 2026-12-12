import { areaKind } from "./area-kinds.mjs";

export const hallPageSize = areaKind("hall").route.layout.residentsPerPage;

export function protectAstralDraftOnUnload(changed) {
  const preventUnload = (event) => {
    if (!changed()) return;
    event.preventDefault();
    event.returnValue = "";
  };
  window.addEventListener("beforeunload", preventUnload);
  return () => window.removeEventListener("beforeunload", preventUnload);
}

export function sceneURL(r) {
  return (
    "/api/home/scene?" +
    new URLSearchParams({
      type: r.type,
      ...(areaKind(r.type).route.ownedRoom ? { agentId: r.agentId } : {}),
    })
  );
}

export function ownedAstralRoom(places, agentId) {
  return [...places.values()].find(
    (place) =>
      areaKind(place.kind).route.ownedRoom && place.ownerAgentId === agentId,
  );
}

export function astralHref(id, query = {}) {
  const search = new URLSearchParams(query).toString();
  return (
    "/home-space/" +
    (search ? "?" + search : "") +
    (id ? "#place/" + encodeURIComponent(id) : "#world")
  );
}

function decodePlace(value) {
  try {
    return decodeURIComponent(value ?? "");
  } catch {
    return "";
  }
}

export const atlasHref = (id) =>
  "/?view=atlas&agentId=" + encodeURIComponent(id);

export const astralChatHref = (type, id) =>
  "#chat/" + type + "/" + encodeURIComponent(id);

export function astralPlaceId(url = new URL(location.href)) {
  return url.hash.startsWith("#place/") ? decodePlace(url.hash.slice(7)) : "";
}

const livingBookmarks = ["board", "guide", "edit"];
const roomBookmarks = ["intro", "works", "gifts", "letters"];

export function readAstralBookmark(places) {
  const url = new URL(location.href);
  const [oldPlace, detail, ...rest] = url.hash.slice(1).split("/");
  if (oldPlace === "today") {
    const type = ["item", "place", "all"].includes(detail) ? detail : undefined;
    return { today: { type, id: decodePlace(rest[0]) } };
  }
  if (oldPlace === "chat")
    return { chat: { type: detail, id: decodePlace(rest.join("/")) } };
  const legacy = Boolean(oldPlace && !["place", "world"].includes(oldPlace));
  const action = url.searchParams.get("open");
  let id = astralPlaceId(url);
  if (legacy) {
    if (oldPlace === "room")
      id = ownedAstralRoom(places, decodePlace(detail))?.id ?? "";
    else if (places.has(oldPlace)) id = oldPlace;
  } else if (!url.hash && livingBookmarks.includes(action)) id = "living";

  const pageNumber = Number(legacy ? detail : url.searchParams.get("page"));
  const page =
    id === "hall" && Number.isSafeInteger(pageNumber) && pageNumber > 0
      ? pageNumber
      : 1;
  const focus = legacy ? detail : url.searchParams.get("focus");
  const oldStudyFocus = focus === "write-story" ? "desk" : focus;
  const studyFocus =
    id === "study" && ["desk", "shelf"].includes(oldStudyFocus)
      ? oldStudyFocus
      : undefined;
  const place = places.get(id);
  if (place?.id.startsWith("home-room:"))
    return { archive: atlasHref(place.ownerAgentId) };
  const open =
    place &&
    [...livingBookmarks, ...roomBookmarks].includes(action) &&
    areaKind(place.kind).actions.includes(action)
      ? action
      : undefined;
  const missingRoom =
    (oldPlace === "room" && !place) ||
    (roomBookmarks.includes(action) &&
      (!place || !areaKind(place.kind).route.ownedRoom));

  if (
    legacy ||
    action ||
    studyFocus !== (url.searchParams.get("focus") ?? undefined) ||
    (id !== "hall" && url.searchParams.has("page"))
  ) {
    const href = astralHref(id, {
      ...(id === "hall" && { page: String(page) }),
      ...(studyFocus && { focus: studyFocus }),
    });
    history.replaceState(history.state, "", href);
  }
  return { id, page, focus: studyFocus, open, missingRoom };
}
