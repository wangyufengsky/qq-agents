import { readCredential } from "./home-api-lease.mjs";
import { byId } from "./astral-map.mjs";
import {
  createProjectionPoll,
  homeRequestSignal,
  projectionAccessDenied,
} from "./projection-poll.mjs";

const worldEndpoint = "/api/gaia/astral-world";

export function createAstralSync({
  shell,
  gate,
  routePlace,
  shouldDefer,
  onWorld,
  onVerified,
  onClear,
}) {
  const status = byId("astral-status");
  let activeToken, scene, current, pendingWorld;

  function hideAccess() {
    projection.invalidate("登录已失效或当前没有权限。", { login: true });
  }

  const projection = createProjectionPoll({
    root: shell,
    clear(message, options) {
      current = activeToken = pendingWorld = undefined;
      globalThis.clearOptionalModuleNotice(byId("astral-scene-status"));
      gate.hidden = false;
      gate.removeAttribute("aria-busy");
      status.textContent = message;
      byId("astral-login").hidden = !options?.login;
      byId("astral-retry").hidden = !options?.retry;
      onClear();
    },
    async read(signal) {
      try {
        await readWorld(signal);
      } finally {
        gate.removeAttribute("aria-busy");
      }
    },
  });
  const { refresh } = projection;

  async function readWorld(signal) {
    const token = readCredential();
    if (!token) {
      projection.invalidate("请先在管理台登录。", { login: true });
      return;
    }
    if (activeToken && activeToken !== token) {
      hideAccess();
      return;
    }
    if (!current) {
      gate.setAttribute("aria-busy", "true");
      byId("astral-retry").hidden = true;
      byId("astral-login").hidden = true;
      status.textContent = "正在读取世界…";
    }
    const result = await projection.fetch(worldEndpoint, {
      headers: { "x-admin-token": token },
      signal: homeRequestSignal(signal),
    });
    const { response } = result;
    if (projectionAccessDenied(response)) {
      hideAccess();
      return;
    }
    if (signal.aborted) return;
    if (!response.ok && response.status !== 304) {
      const error = await response.json();
      if (error.error === "GAIA_ACTIVATION_REQUIRED") {
        projection.invalidate("Gaia 世界尚未启用。", { retry: true });
        return;
      }
      throw Error(error.error || "ASTRAL_WORLD_UNAVAILABLE");
    }
    const { homeProjection, ...value } = result.value;
    const placeId = routePlace();
    const place = current?.viewPlaces.get(placeId);
    const next =
      value.places.find(({ id }) => id === placeId) ??
      value.homeRooms.find(({ id }) => id === placeId);
    if (
      (current && current.world.worldId !== value.worldId) ||
      (place && (!next || place.ownerAgentId !== next.ownerAgentId))
    ) {
      projection.invalidate("星屿世界已更新，请重新读取。", { retry: true });
      return;
    }
    if (!scene) {
      status.textContent = "";
      scene = await globalThis.loadOptionalModule(
        new URL("./astral-scene.mjs", import.meta.url),
        {
          status: byId("astral-scene-status"),
          message: "暂时无法加载星屿画面。",
          busy: gate,
          signal,
        },
      );
      // A delayed module retry needs a fresh authorization response.
      if (scene && !signal.aborted && result.signal.aborted)
        return readWorld(signal);
    }
    if (!scene || signal.aborted) return;
    if (readCredential() !== token) {
      hideAccess();
      return;
    }
    activeToken = token;
    projection.renew();
    if (response.status !== 304) {
      if (shouldDefer()) pendingWorld = value;
      else applyWorld(value);
    }
    await projection.accept(result);
    onVerified?.();
  }

  function authorizedToken() {
    const token = readCredential();
    if (token !== activeToken) return hideAccess();
    return token;
  }

  function applyWorld(world) {
    const previous = current?.places;
    const places = new Map(world.places.map((place) => [place.id, place]));
    // Home rooms are readable scenes, so keep the map and topology on real places.
    const viewPlaces = new Map([
      ...world.homeRooms.map((place) => [place.id, place]),
      ...places,
    ]);
    current = { world, scene, token: activeToken, places, viewPlaces };
    gate.removeAttribute("aria-busy");
    onWorld(current, previous);
  }

  function flush() {
    if (!pendingWorld) return;
    const latest = pendingWorld;
    pendingWorld = undefined;
    applyWorld(latest);
  }

  async function loadLatestDesign({ signal, token, worldId, placeId }) {
    const response = await globalThis.fetchBrowserResponse(worldEndpoint, {
      headers: { "x-admin-token": token },
      cache: "no-store",
      signal: homeRequestSignal(signal),
    });
    if (projectionAccessDenied(response)) {
      hideAccess();
      throw Error("UNAUTHORIZED");
    }
    const data = await response.json();
    if (!response.ok) throw Error(data.error || "ASTRAL_WORLD_UNAVAILABLE");
    if (readCredential() !== token) {
      hideAccess();
      throw Error("UNAUTHORIZED");
    }
    const latest =
      data.worldId === worldId &&
      data.places.find((entry) => entry.id === placeId && entry.canDesign);
    if (!latest) throw Error();
    return latest;
  }

  byId("astral-retry").onclick = () => void refresh();
  return {
    credential: readCredential,
    authorizedToken,
    hideAccess,
    projection,
    refresh,
    flush,
    loadLatestDesign,
    get current() {
      return current;
    },
  };
}
