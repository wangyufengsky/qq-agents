import { areaKind } from "./area-kinds.mjs";
import { renderAstralFurnitureThumbnail } from "./astral-scene.mjs";
import { createHomeApi } from "./home-api-lease.mjs";
import {
  createHomeToast,
  facilityTemplate,
  homeSceneDemand,
} from "./home-facility-context.mjs";
import { createHomeLayoutEditor } from "./home-layout-editor.mjs";
import { createHomeReader } from "./home-reader.mjs";
import { sceneURL } from "./home-router.mjs";

const globalActions = new Set(["habitat", "social", "desktop"]);
let active;
let panels;

function mountPanels() {
  const furniture = document.getElementById("astral-furniture");
  const content = document.getElementById("astral-furniture-content");
  const status = document.getElementById("astral-furniture-status");
  const toast = createHomeToast(document.getElementById("astral-toast"));
  const access = createHomeApi({
    onInvalid(message) {
      const current = active;
      close(message);
      current?.onInvalid();
    },
    onIdentityChanged: close,
  });
  const { api } = access;
  const reader = createHomeReader(document.getElementById("astral-reader"), {
    context() {
      const { place, facility, route, overview, proof, projection, visit } =
        active;
      return {
        api,
        route,
        place,
        facility,
        onUsed() {
          active.modified = true;
        },
        overview,
        toast,
        visit,
        ownerName: overview.residents.find(({ id }) => id === route.agentId)
          ?.name,
        identityGeneration: proof.identityGeneration,
        poll: () => projection,
        viewRevision: () => active,
        invalidateIdentity: () => close("房间身份已变化，请重新读取。"),
        closeReader: () => reader.close(),
      };
    },
    onClose: () => close(),
  });
  const layout = createHomeLayoutEditor(
    document.getElementById("astral-editor"),
    {
      template: () => facilityTemplate(active.route, active.overview),
      name: (id) =>
        active.overview.residents.find((resident) => resident.id === id)?.name,
      route: () => active.route,
      api,
      sceneURL,
      viewRevision: () => active,
      draw,
      reload,
      onSaved(message) {
        active.modified = true;
        reload(message);
      },
      onClose: requestClose,
      thumbnail: (object, asset) =>
        renderAstralFurnitureThumbnail(
          active.place,
          object.id,
          asset,
          layout.draft,
        ),
    },
  );

  function draw() {
    const { preview, overview } = active;
    const writable = layout.envelope.capabilities.write;
    layout.render(true);
    status.textContent = writable
      ? ""
      : "这间房由房主自主布置。这里可以查看当前摆设。";
    preview(layout.draft, overview);
  }

  async function readLayout(current, proof, signal, preserveDraft = false) {
    const request = ++current.layoutRead;
    const next = await api(
      sceneURL(current.route),
      undefined,
      undefined,
      signal,
    );
    if (
      active !== current ||
      request !== current.layoutRead ||
      signal?.aborted ||
      (preserveDraft && !layout.canReload)
    )
      return false;
    if (
      next.capabilities.read === false ||
      next.identityGeneration !== proof.identityGeneration ||
      next.rosterRevision !== current.overview.rosterRevision
    ) {
      close("房间身份或居民列表已变化，请重新读取。");
      return false;
    }
    current.proof = proof;
    layout.load(next);
    draw();
    layout.editor();
    return true;
  }

  function reload(message) {
    const current = active;
    return readLayout(current, current.proof, current.controller.signal)
      .then((loaded) => {
        if (loaded && message) status.textContent = message;
      })
      .catch((error) => {
        if (active !== current) return;
        const network = globalThis.isBrowserConnectionError(error);
        if (!network) console.error(error);
        globalThis.showRetryNotice(
          status,
          network ? "暂时无法重读布置。" : "重读布置失败：" + error.message,
          () => reload(message),
        );
      });
  }

  function close(message) {
    const current = active;
    if (!current) return;
    active = undefined;
    current.controller.abort();
    current.unregister();
    access.reset();
    reader.disposeReader({ close: true });
    layout.clear();
    content.querySelector(".astral-furniture-preview")?.remove();
    toast("");
    status.textContent = "";
    if (furniture.open) furniture.close();
    current.onClose({ message, modified: current.modified });
  }

  function approveClose() {
    return !layout.dirty || confirm("放弃尚未保存的布置并返回场景？");
  }
  function requestClose() {
    if (approveClose()) close();
  }
  document.getElementById("astral-close-furniture").onclick = requestClose;
  furniture.addEventListener("cancel", (event) => {
    event.preventDefault();
    requestClose();
  });

  async function receive(current, { homeProjection }, signal, reading) {
    if (active !== current || signal.aborted) return;
    if (!homeProjection?.scene || !homeProjection.scene.capabilities.read) {
      close("当前没有读取此空间的权限。");
      return;
    }
    const firstRead = !current.proof;
    const previous = current.proof;
    const { scene, overview } = homeProjection;
    if (
      !firstRead &&
      (scene.identityGeneration !== previous.identityGeneration ||
        overview.rosterRevision !== current.overview.rosterRevision)
    ) {
      close("房间身份或居民列表已变化，请重新读取。");
      return;
    }
    const residentsChanged =
      current.action === "habitat" &&
      !firstRead &&
      JSON.stringify(overview.habitatResidents) !==
        JSON.stringify(current.overview.habitatResidents);
    current.overview = overview;
    if (current.action === "edit") {
      if (previous?.capabilities.write && !scene.capabilities.write) {
        close("当前没有修改此空间的权限。");
        return;
      }
      if (
        (firstRead || scene.revision !== previous.revision) &&
        layout.canReload
      ) {
        await readLayout(
          current,
          scene,
          AbortSignal.any([signal, current.controller.signal]),
          true,
        );
      }
      return;
    }
    current.proof = scene;
    if (firstRead) {
      access.pinCredential();
      reader.open(current.action);
    } else if (residentsChanged && current.action === "habitat") {
      reader.open("habitat");
    } else if (homeProjection.content && reading)
      await reading.receive(homeProjection.content, signal);
  }

  function open(current) {
    active = current;
    access.pinCredential();
    current.unregister = current.projection.registerHomeProjection(() => {
      const reading = reader.activeReading();
      return homeSceneDemand(current.route, reading, (value, signal) =>
        receive(current, value, signal, reading),
      );
    });
    if (current.action === "edit") {
      status.textContent = "正在读取当前布置…";
      furniture.showModal();
      window.addEventListener(
        "beforeunload",
        (event) => {
          if (!layout.dirty) return;
          event.preventDefault();
          event.returnValue = true;
        },
        { signal: current.controller.signal },
      );
    } else reader.prepare(current.action);
    void current.projection.refresh();
    const finish = () => {
      if (active === current) close();
    };
    finish.approveClose = approveClose;
    return finish;
  }

  return { open };
}

export function openAstralFacility({
  place,
  action,
  projection,
  page = 1,
  preview,
  facility,
  onClose,
  onInvalid,
  visit,
}) {
  if (active) return;
  panels ??= mountPanels();
  const route = globalActions.has(action)
    ? { type: "living" }
    : {
        type: areaKind(place.kind).openParams.sceneType,
        agentId: place.ownerAgentId,
        page,
      };
  return panels.open({
    route,
    place,
    action,
    projection,
    preview,
    facility,
    onClose,
    onInvalid,
    visit,
    controller: new AbortController(),
    layoutRead: 0,
  });
}
