import { areaAction, areaKind } from "./area-kinds.mjs";

export const hallPageSize = areaKind("hall").route.paper.residentsPerPage;

export function parseRoute(info) {
  const [type, value] = location.hash.slice(1).split("/");
  const { paper, ownedRoom } = areaKind(type).route;
  if (!paper) return { type: "living" };
  if (ownedRoom) {
    let agentId = "";
    try {
      agentId = decodeURIComponent(value || "");
    } catch {
      /* Invalid links never select another owner. */
    }
    return { type, agentId };
  }
  if (paper.residentsPerPage)
    return {
      type,
      page: Math.max(
        1,
        Math.min(
          info
            ? Math.ceil(info.residents.length / paper.residentsPerPage) || 1
            : Infinity,
          Math.trunc(Number(value) || 1),
        ),
      ),
    };
  return {
    type,
    ...(paper.focus && { focus: paper.focus.includes(value) ? value : null }),
  };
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

export function canLeaveHome(dirty) {
  return !dirty || confirm("离开后会放弃尚未保存的草稿，继续吗？");
}

export function createHomeRouter({
  current,
  canLeave,
  closeEntries,
  openReader,
}) {
  let returnHall;
  function navigate(hash) {
    if (`#${hash}` === location.hash) return;
    if (!canLeave()) return;
    const { route } = current();
    if (route?.page && hash.startsWith("room/"))
      returnHall = {
        hash: `#${route.type}/${route.page}`,
        y: scrollY,
        id: decodeURIComponent(hash.slice(5)),
      };
    location.hash = hash;
  }
  function act(action) {
    closeEntries();
    const destination = areaKind(action).route.paper?.path;
    const href = areaAction(action)?.paperHref;
    if (destination) navigate(destination);
    else if (href) location.assign(href);
    else if (action === "back") {
      const { route, overview } = current();
      const at = overview.residents.findIndex((r) => r.id === route.agentId);
      navigate(`hall/${Math.max(1, Math.floor(at / hallPageSize) + 1)}`);
    } else if (action.startsWith("room:")) {
      const r = current().overview.residents[Number(action.slice(5)) - 1];
      if (r) navigate("room/" + encodeURIComponent(r.id));
    } else openReader(action);
  }
  return {
    navigate,
    act,
    get returnHall() {
      return returnHall;
    },
  };
}

export function visitHomeLocation(place, id) {
  if (place === "garden") location.assign("/?view=garden");
  else if (place.startsWith("room:"))
    location.hash = "room/" + encodeURIComponent(id);
  else location.hash = place;
}

export function watchHomeRoute(onChange) {
  window.addEventListener("hashchange", () => {
    if (
      ["#world", ""].includes(location.hash) ||
      location.hash.startsWith("#place/")
    )
      return;
    onChange();
  });
}

export function readHomeBookmark(route) {
  const action = new URLSearchParams(location.search).get("open");
  if (
    action === "edit" ||
    areaKind(route.type).route.paper.openActions?.includes(action)
  ) {
    history.replaceState(
      null,
      "",
      "/home-space/" + (location.hash || "#living"),
    );
    return action;
  }
}
