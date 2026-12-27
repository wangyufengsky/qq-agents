import { homeRequestSignal } from "./projection-poll.mjs";
import { seriesButton, pastSeries } from "./astral-series-panel.mjs";
import { updateSitePanel } from "./astral-site-panel.mjs";
import { updateGamePanel } from "./astral-game-panel.mjs";
import {
  astralHref,
  atlasHref,
  hallPageSize,
  ownedAstralRoom,
} from "./home-router.mjs";
import { doorLabel } from "./astral-admin-chat.mjs";
import { bindAstralPets } from "./astral-pet.mjs";
import { areaAction, areaKind, facilityDefinition } from "./area-kinds.mjs";
import { buildNpcCardModel } from "./astral-npc-view.mjs";
import { astralDiyPanel } from "./astral-diy-panel.mjs";
import {
  todayHref,
  showTitle,
  appendExhibits,
  time as worldTime,
} from "./astral-today.mjs";
import { openAstralGazette } from "./astral-gazette.mjs";
import {
  byId,
  element,
  panel,
  placeHref,
  row,
  updateRows,
} from "./astral-map.mjs";

const gardenStyles = ["/garden-art/art.css"];
const privateDoorLabels = { open: "随时欢迎", knock: "需敲门", dnd: "勿扰" };

// A visitor's cursor belongs to this panel. A new visit opens with the public first entry.
function updateShelf(panel, place, openFacility) {
  const { shelf } = place;
  panel.hidden = !shelf;
  if (!shelf) return;
  const key = JSON.stringify(shelf);
  if (panel.shelfKey === key) return;
  panel.shelfKey = key;
  const items = shelf.entries;
  const current = items.findIndex((e) => e.id === panel.dataset.selection);
  if (current < 0) delete panel.dataset.selection;
  const title = element("h3", {}, shelf.name);
  const purpose = element("p", {}, shelf.purpose);
  const spread = element("article", {
    "aria-live": "polite",
    "aria-atomic": "true",
  });
  const pager = element("div", { class: "astral-actions" });
  const counter = element("small");
  const prev = element("button", { type: "button" }, "上一件");
  const next = element("button", { type: "button" }, "下一件");
  pager.append(prev, counter, next);
  pager.hidden = items.length < 2;
  let index = Math.max(0, current);
  const turn = (step) => {
    if (items.length) index = (index + step + items.length) % items.length;
    const item = items[index];
    if (!item) {
      spread.textContent = "还没有投稿";
      return;
    }
    panel.dataset.selection = item.id;
    counter.textContent = index + 1 + " / " + items.length;
    spread.replaceChildren(
      element("strong", {}, item.title),
      element("small", {}, item.authorName ? "作者 · " + item.authorName : ""),
      element("p", {}, item.description ?? ""),
    );
    const facility = place.placedItems?.find((p) => p.id === item.source.id);
    if (facility) {
      const open = element("button", { type: "button" }, "打开摆件");
      open.onclick = () =>
        void openFacility(place, { action: "facility", facility }, open);
      spread.append(open);
    }
  };
  prev.onclick = () => turn(-1);
  next.onclick = () => turn(1);
  turn(0);
  const label = (rule) =>
    rule.shelfMode === "daily" ? "每日轮展" : "按投稿顺序";
  const explain = (r) =>
    label(r) +
    (r.reason
      ? " · " +
        r.proposerName +
        " 提议，第 " +
        r.effectiveDay +
        " 天起生效 · " +
        r.reason
      : "");
  const rule = element("p", {}, "首展 · " + explain(shelf.rule));
  panel.replaceChildren(title, purpose, rule, spread, pager);
  if (shelf.previous)
    panel.append(element("small", {}, "上次决定 · " + explain(shelf.previous)));
}

function placeActions(place) {
  const area = areaKind(place.kind);
  const actions = area.actions.map((action) => [
    action === "edit" ? area.openParams.editLabel : areaAction(action).label,
    { action, href: actionHref(place, action) },
  ]);
  const facilities = place.facilities.flatMap((facility) => {
    const label = facility.label ?? facility.name;
    if (!label) return [];
    const type = facility.kind ?? facility.id;
    return [
      [
        label,
        {
          action: "facility",
          facility,
          href:
            type === "display-shelf"
              ? undefined
              : actionHref(place, "facility:" + type),
        },
      ],
    ];
  });
  return area.openParams.facility === "garden"
    ? [...actions, ...facilities]
    : [...facilities, ...actions];
}

function facilityLandmark(node) {
  if (node.dataset.instance)
    return `[data-instance="${CSS.escape(node.dataset.instance)}"]`;
  if (node.dataset.astralFacility)
    return `[data-astral-facility="${CSS.escape(node.dataset.astralFacility)}"]`;
}

function placeLandmark(node) {
  if (node.id === "astral-place-chat-open") return "#astral-place-chat-open";
  if (node.dataset.residentId)
    return `[data-resident-id="${CSS.escape(node.dataset.residentId)}"]`;
  if (node.dataset.chatMember)
    return `[data-chat-member="${CSS.escape(node.dataset.chatMember)}"]`;
  const landmark = facilityLandmark(node);
  if (landmark) return landmark;
  if (node.matches("[data-astral-design-trigger]"))
    return "[data-astral-design-trigger]";
  if (node.matches("h1")) return "h1";
  if (node.matches("a[href]"))
    return `a[href="${CSS.escape(node.getAttribute("href"))}"]`;
}

function gardenHref(place) {
  return (
    areaAction("garden").href +
    "&gardenId=" +
    encodeURIComponent(place.gardenId)
  );
}

function actionHref(place, action) {
  const area = areaKind(place.kind);
  if (area.openParams.facility === "garden" && action.startsWith("facility:"))
    return (
      gardenHref(place) +
      "&facility=" +
      facilityDefinition(action.slice(9)).gardenView
    );
  if (action.startsWith("resident:")) return atlasHref(action.slice(9));
  return action === "garden" ? gardenHref(place) : areaAction(action)?.href;
}

function hallOwners(place) {
  return place.sceneObjects
    .filter(({ id }) => id.startsWith("door-"))
    .map(({ id }) => id.slice(5));
}

function hallPage(place, requestedPage) {
  const owners = hallOwners(place);
  const count = Math.max(1, Math.ceil(owners.length / hallPageSize));
  const page = Math.min(requestedPage, count);
  const residentIds = owners.slice(
    (page - 1) * hallPageSize,
    page * hallPageSize,
  );
  const included = new Set(residentIds);
  const sceneObjects = place.sceneObjects.filter(({ id }) =>
    id.startsWith("door-") || id.startsWith("sign-")
      ? included.has(id.slice(5))
      : true,
  );
  return { page, count, residentIds, sceneObjects };
}

function roomHallHref(places, ownerAgentId) {
  const hall = places.get("hall");
  if (!hall) return;
  const index = hallOwners(hall).indexOf(ownerAgentId);
  if (index >= 0)
    return astralHref(hall.id, { page: Math.floor(index / hallPageSize) + 1 });
}

export function createAstralPlace({
  placePage,
  data,
  editorSlot,
  chatPage,
  routePlace,
  announce,
  directory,
  onAssetsReady,
  openChronicle,
}) {
  const facilityFeedback = element("p", {
    role: "status",
    class: "astral-facility-feedback",
    "data-astral-facility-feedback": "",
  });
  const gardenArtFeedback = element("p", {
    role: "status",
    class: "astral-facility-feedback",
  });
  const designFeedback = element("p", {
    role: "status",
    class: "astral-facility-feedback",
  });
  const directoryFeedback = element("p", { role: "status" });
  directory.append(directoryFeedback);
  let placeView, gardenArt, sceneCleanup, hallPageNumber;
  let activeNpcId;
  let npcCommand;
  let npcVisit,
    npcDraft = "",
    npcCard = 0;
  let feedFilter = "all";
  let visitDialogues = [];
  let placeDialogues = [];
  let dialogueRequest;
  let dialogueTimer;
  let dialoguePlaceId;
  const feedTimeFormat = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
  const feedFilters = [
    ["all", "全部"],
    ["resident", "居民会话"],
    ["npc", "NPC 对话"],
    ["encounter", "偶遇见闻"],
  ];
  const npcActionLabels = {
    talk: "搭话",
    reserve: "留一包",
    buy: "买一包",
    collect: "取预留",
    feed: "喂一颗草莓",
    taste: "尝一份",
    soak: "泡汤听泉",
    browse: "翻阅书签",
    listen: "听海螺潮音",
  };

  function revokeNpcVisit({ id, token }) {
    if (!id) return;
    void fetch("/api/gaia/astral-npc-visit", {
      method: "DELETE",
      headers: { "x-admin-token": token, "content-type": "application/json" },
      body: JSON.stringify({ id }),
      keepalive: true,
    }).catch(() => {});
  }

  function leaveNpcPlace() {
    if (npcVisit) revokeNpcVisit(npcVisit);
    npcCommand?.controller?.abort();
    dialogueRequest?.abort();
    clearTimeout(dialogueTimer);
    npcVisit = npcCommand = dialogueRequest = dialogueTimer = undefined;
    dialoguePlaceId = undefined;
    npcDraft = "";
    visitDialogues = [];
    placeDialogues = [];
    npcCard++;
    const input = placeView?.npcDetails.querySelector("[data-npc-text]");
    if (input) input.value = "";
    if (placeView) placeView.npcFeedback.textContent = "";
  }

  function schedulePlaceDialogues(placeId, renderer) {
    clearTimeout(dialogueTimer);
    dialogueTimer = undefined;
    if (document.hidden || dialoguePlaceId !== placeId) return;
    dialogueTimer = setTimeout(() => {
      dialogueTimer = undefined;
      const latest = data.current?.viewPlaces.get(placeId);
      if (latest && latest.npcs?.length)
        void refreshPlaceDialogues(latest, renderer);
    }, 5000);
  }

  async function refreshPlaceDialogues(place, renderer) {
    const token = data.authorizedToken();
    if (!token || !placeView || document.hidden) return;
    if (!place.npcs?.length) {
      clearTimeout(dialogueTimer);
      dialogueTimer = undefined;
      dialoguePlaceId = undefined;
      return;
    }
    dialoguePlaceId = place.id;
    clearTimeout(dialogueTimer);
    dialogueTimer = undefined;
    dialogueRequest?.abort();
    const controller = new AbortController();
    dialogueRequest = controller;
    try {
      const response = await fetch(
        "/api/gaia/astral-npc-dialogues?placeId=" +
          encodeURIComponent(place.id),
        {
          headers: { "x-admin-token": token },
          signal: homeRequestSignal(controller.signal),
          cache: "no-store",
        },
      );
      if (
        controller.signal.aborted ||
        token !== data.authorizedToken() ||
        routePlace() !== place.id
      )
        return;
      if ([401, 403].includes(response.status)) {
        data.hideAccess();
        return;
      }
      if (!response.ok) return;
      const result = await response.json();
      if (
        controller.signal.aborted ||
        result.worldId !== data.current?.world.worldId ||
        routePlace() !== place.id ||
        !placeView
      )
        return;
      const nextDialogues = Array.isArray(result.dialogues)
        ? result.dialogues
        : [];
      if (JSON.stringify(nextDialogues) === JSON.stringify(placeDialogues))
        return;
      placeDialogues = nextDialogues;
      const currentPlace = data.current.viewPlaces.get(place.id);
      if (currentPlace) {
        renderer.updateAstralSceneActivity(placeView.scene, {
          ...currentPlace,
          npcDialogues: placeDialogues,
        });
        renderLiveFeed(currentPlace);
      }
    } catch {
      // Keep existing public moments when the dialogue refresh fails transiently.
    } finally {
      if (dialogueRequest === controller) {
        dialogueRequest = undefined;
        schedulePlaceDialogues(place.id, renderer);
      }
    }
  }

  window.addEventListener("pagehide", leaveNpcPlace);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      clearTimeout(dialogueTimer);
      dialogueTimer = undefined;
    } else if (dialoguePlaceId && data.current) {
      const latest = data.current.viewPlaces.get(dialoguePlaceId);
      if (latest && latest.npcs?.length)
        void refreshPlaceDialogues(latest, data.current.scene);
    }
  });

  async function npcVisitId(placeId, worldId, token) {
    if (npcVisit?.deadline > performance.now() + 6000) return npcVisit.id;
    if (npcVisit) revokeNpcVisit(npcVisit);
    const visit = { token };
    npcVisit = visit;
    const response = await fetch("/api/gaia/astral-npc-visit", {
      method: "POST",
      headers: { "x-admin-token": token, "content-type": "application/json" },
      body: JSON.stringify({ placeId, worldId }),
    });
    if (!response.ok) {
      if (npcVisit === visit && [401, 403].includes(response.status))
        data.hideAccess();
      throw Error();
    }
    const { id, validForMs } = await response.json();
    Object.assign(visit, { id, deadline: performance.now() + validForMs });
    if (npcVisit !== visit) {
      revokeNpcVisit(visit);
      return;
    }
    return id;
  }

  async function useNpc(place, id, operation) {
    const token = data.authorizedToken();
    if (!token || npcCommand?.sending) return;
    if (
      npcCommand &&
      (npcCommand.place !== place ||
        npcCommand.id !== id ||
        npcCommand.operation !== operation)
    ) {
      placeView.npcFeedback.textContent = "上一笔尚未确认，请用原按钮重试。";
      return;
    }
    npcCommand ??= {
      place,
      id,
      operation,
      requestId: crypto.randomUUID(),
      text: operation === "talk" ? npcDraft.trim() : "",
      vendorVisitId:
        operation === "buy"
          ? data.current.places.get(place)?.npcs?.find((npc) => npc.id === id)
              ?.visitId
          : undefined,
      world: data.current.world.worldId,
      card: npcCard,
    };
    const sent = npcCommand;
    sent.controller = new AbortController();
    sent.sending = true;
    const stillViewing = () =>
      routePlace() === place &&
      activeNpcId === id &&
      placeView &&
      npcCard === sent.card &&
      data.current?.world.worldId === sent.world &&
      data.credential() === token;
    try {
      if (operation === "talk") {
        placeView.npcFeedback.textContent = "在等回话…";
        sent.visitId ??= await npcVisitId(place, sent.world, token);
        if (!sent.visitId || !stillViewing()) {
          if (npcCommand === sent) npcCommand = undefined;
          return;
        }
      }
      const response = await fetch("/api/gaia/astral-npc", {
        method: "POST",
        signal: sent.controller.signal,
        headers: { "x-admin-token": token, "content-type": "application/json" },
        body: JSON.stringify({
          placeId: place,
          ...(sent.visitId && { visitId: sent.visitId }),
          command: {
            action: "npc.interact",
            target: id,
            operation,
            requestId: sent.requestId,
            ...(sent.text && { text: sent.text }),
            ...(sent.vendorVisitId && { vendorVisitId: sent.vendorVisitId }),
          },
        }),
      });
      if (response.status === 401 || response.status === 403) {
        if (stillViewing()) data.hideAccess();
        return;
      }
      const receipt = await response.json();
      const reason = receipt.reason ?? receipt.error;
      if (
        npcCommand === sent &&
        (receipt.status || (reason && reason !== "GAIA_BACKLOG_PENDING"))
      )
        npcCommand = undefined;
      if (stillViewing()) {
        const messageText =
          receipt.status === "succeeded"
            ? (receipt.message ??
              (receipt.reservation?.status === "waiting"
                ? "缺货待补，补货后会确认留货。"
                : operation === "reserve"
                  ? "留货已记账。"
                  : operation === "collect"
                    ? "预留已结清。"
                    : "已完成。"))
            : ({
                GARDEN_BALANCE_LOW: "花园余额不足。",
                GARDEN_STOCK_UNAVAILABLE: "可用库存已用完。",
                GAIA_NPC_HOLD_UNAVAILABLE: "预留已经取走或过期。",
                GAIA_BACKLOG_PENDING: "时钟正在追赶，请沿用原按钮重试。",
                GAIA_TARGET_UNAVAILABLE: "现在无法办理，请查看店门牌。",
              }[reason] ?? "这次操作暂未完成。");
        placeView.npcFeedback.textContent = messageText;
        if (
          receipt.status === "succeeded" &&
          operation === "talk" &&
          receipt.message
        ) {
          const npcInfo = data.current.places
            .get(place)
            ?.npcs?.find((entry) => entry.id === id);
          const npcLabel = npcInfo?.label ?? id;
          data.current.scene.showAstralSceneBubble?.(
            placeView.scene,
            "npc:" + id,
            receipt.message,
            "npc",
            npcLabel,
          );
          visitDialogues = [
            ...visitDialogues,
            {
              id: "visit:" + sent.requestId,
              kind: "admin-npc",
              atMs: Date.now(),
              npcId: id,
              npcLabel,
              ask: sent.text || "（打了个招呼）",
              reply: receipt.message,
            },
          ].slice(-12);
          renderLiveFeed(data.current.viewPlaces.get(place));
        }
      }
      if (stillViewing()) await data.refresh();
    } catch {
      if (stillViewing())
        placeView.npcFeedback.textContent = "回执尚未确认，请用原按钮重试。";
    } finally {
      sent.sending = false;
    }
  }

  function syncNpcCard(world, place) {
    const { npcPanel, npcButtons, npcDetails, npcFeedback } = placeView;
    const visible = (place.npcs ?? []).map(({ id, label }) => ({ id, label }));
    for (const { id, label } of place.shops ?? [])
      if (!visible.some((entry) => entry.id === id))
        visible.unshift({ id, label: label + "门牌" });
    const buttonsKey = JSON.stringify(visible);
    if (buttonsKey !== placeView.npcListKey) {
      npcButtons.replaceChildren(
        ...visible.map(({ id, label }) => {
          const button = element("button", { type: "button" }, label);
          button.onclick = () => openNpc(id);
          return button;
        }),
      );
      placeView.npcListKey = buttonsKey;
    }
    const model = activeNpcId && buildNpcCardModel(world, place, activeNpcId);
    npcPanel.hidden = !visible.length && !model;
    npcDetails.hidden = !model;
    const key = JSON.stringify([npcCard, model]);
    if (!model || placeView.npcKey === key) return;
    placeView.npcKey = key;
    const focused = document.activeElement?.dataset.npcOperation;
    const writing = document.activeElement?.hasAttribute("data-npc-text");
    const close = element(
      "button",
      { type: "button", "aria-label": "关闭常驻角色卡" },
      "关闭",
    );
    close.onclick = () => {
      activeNpcId = undefined;
      npcDraft = "";
      npcCard++;
      npcFeedback.textContent = "";
      syncNpcCard(world, place);
      npcButtons.querySelector("button")?.focus();
    };
    const title = element("h3", {}, model.label);
    const head = element("div", { class: "astral-npc-heading" });
    head.append(title, close);
    const status = element(
      "p",
      { class: "astral-npc-status", "aria-live": "polite" },
      [model.state, model.location].filter(Boolean).join(" · "),
    );
    const reservations = (model.holds ?? []).map(
      ({ status, name, cropId, notice }) =>
        element(
          "li",
          {},
          (name ?? cropId) +
            " · " +
            {
              held: "已留货",
              collected: "已结清",
              expired: "已过期",
              waiting: "等待补货",
            }[status] +
            (notice ? " · " + notice : ""),
        ),
    );
    const actions = element("div", { class: "astral-actions" });
    let input;
    if (model.actions.talk) {
      input = element("input", {
        type: "text",
        maxlength: "160",
        "aria-label": "想说的话",
        placeholder: "想说的话（选填）",
        "data-npc-text": "",
      });
      input.value = npcDraft;
      input.oninput = () => {
        npcDraft = input.value;
      };
      actions.append(input);
    }
    for (const [operation, allowed] of Object.entries(model.actions)) {
      const button = element(
        "button",
        { type: "button", "data-npc-operation": operation },
        operation === "reserve" && !model.offer?.quantity
          ? "缺货待补"
          : operation === "feed" && model.feedFood && model.id !== "tail-bird"
            ? "喂一份" + model.feedFood.name
            : npcActionLabels[operation],
      );
      button.disabled = !allowed;
      button.onclick = () => void useNpc(place.id, model.id, operation);
      actions.append(button);
    }
    const holds = element("ul", { class: "astral-list" });
    holds.append(...reservations);
    npcDetails.replaceChildren(head, status);
    if (model.sign) npcDetails.append(element("p", {}, model.sign));
    if (model.offer?.purchased)
      npcDetails.append(element("p", {}, "这趟已买过一份。"));
    if (!model.local)
      npcDetails.append(
        element(
          "a",
          { href: astralHref(model.placeId) },
          "前往" + model.location,
        ),
      );
    if (reservations.length) npcDetails.append(holds);
    if (model.offer?.price != null)
      npcDetails.append(
        element(
          "p",
          {},
          model.offer.name +
            " · " +
            model.offer.price +
            " 元 / 包 · 余 " +
            model.offer.quantity +
            " 包",
        ),
      );
    if (model.bubble && model.bubble.text !== npcFeedback.textContent)
      npcDetails.append(element("p", {}, model.bubble.text));
    if (model.snack)
      npcDetails.append(
        element(
          "p",
          {},
          model.snack.name + (model.snack.available ? "" : " · 本季已尝"),
        ),
      );
    if (model.soak && !model.soak.available)
      npcDetails.append(element("p", {}, "今日已泡汤听泉"));
    if (model.browse && !model.browse.available)
      npcDetails.append(element("p", {}, "今日已翻阅书签"));
    if (model.listen && !model.listen.available)
      npcDetails.append(element("p", {}, "本轮潮汐已听过潮音"));
    npcDetails.append(actions, npcFeedback);
    if (model.journal?.length) {
      const journal = element("ul", { class: "astral-list" });
      journal.append(...model.journal.map((line) => element("li", {}, line)));
      npcDetails.append(element("h4", {}, "今日行踪"), journal);
    }
    if (model.relationship) {
      const memories = element("ul", { class: "astral-list" });
      memories.append(
        ...model.relationship.memories.map(({ fact }) =>
          element("li", {}, fact),
        ),
      );
      npcDetails.append(
        element("h4", {}, "街坊小签"),
        element("p", {}, model.relationship.stage),
        memories,
      );
    }
    if (focused)
      npcDetails
        .querySelector(`[data-npc-operation="${CSS.escape(focused)}"]`)
        ?.focus({ preventScroll: true });
    if (writing) input?.focus({ preventScroll: true });
  }

  function openNpc(id) {
    npcDraft = "";
    npcCard++;
    activeNpcId = id;
    placeView.npcFeedback.textContent = "";
    const current = data.current;
    const place = current.viewPlaces.get(placePage.dataset.placeId);
    if (place) syncNpcCard(current.world, place);
  }

  function visit(id, owner) {
    const { viewPlaces } = data.current;
    const target =
      viewPlaces.get(id) ??
      (id.startsWith("room:") && ownedAstralRoom(viewPlaces, owner));
    if (target)
      location.assign(
        data.current.places.has(target.id)
          ? astralHref(target.id)
          : atlasHref(target.ownerAgentId),
      );
    else announce("这个入口目前没有可用地点。");
  }

  for (const trigger of directory.querySelectorAll(
    "[data-astral-directory-action]",
  )) {
    trigger.onclick = () =>
      void openFacility(
        undefined,
        {
          action: trigger.dataset.astralDirectoryAction,
        },
        trigger,
      );
  }

  async function openFacility(place, { action, facility }, trigger) {
    const fromDirectory = directory.contains(trigger);
    if (!fromDirectory && !placePage.contains(trigger)) return;
    if (facility?.kind === "display-shelf") {
      placeView.shelfPanel.focus();
      return;
    }
    const feedback = fromDirectory ? directoryFeedback : facilityFeedback;
    const landmark = fromDirectory ? null : facilityLandmark(trigger);
    const findTrigger = () =>
      landmark ? placePage.querySelector(landmark) : trigger;
    const route = routePlace();
    const worldId = data.current.world.worldId;
    const active = () =>
      routePlace() === route && data.current?.world.worldId === worldId;
    const plot = action.startsWith("plot:");
    const loaded = await globalThis.loadOptionalModule(
      new URL(
        plot ? "./astral-garden.mjs" : "./astral-facility.mjs",
        import.meta.url,
      ),
      {
        status: feedback,
        message: plot ? "暂时无法打开花圃。" : "暂时无法打开场所功能。",
        ...(plot && { styles: gardenStyles }),
        active,
      },
    );
    if (!loaded || editorSlot.close || document.hidden) return;
    const token = data.authorizedToken();
    if (!token) return;
    // A world poll can replace the scene while the facility module loads.
    trigger = findTrigger();
    const { viewPlaces, scene } = data.current;
    if (!fromDirectory) {
      place = viewPlaces.get(place.id);
      if (!trigger || !place) return;
    }
    if (facility) {
      const facilityId = facility.id;
      facility = [...place.facilities, ...(place.placedItems ?? [])].find(
        ({ id }) => id === facilityId,
      );
      if (!facility) return;
    }
    const previousFocus = document.activeElement;
    let editor;
    const onClose = async ({ message, modified } = {}) => {
      if (editorSlot.close !== editor) return;
      editorSlot.release();
      if (modified && !document.hidden) await data.refresh();
      if (routePlace() !== route || !data.current) return;
      if (message) feedback.textContent = message;
      if (
        document.activeElement === document.body ||
        document.activeElement === previousFocus
      )
        (trigger.isConnected ? trigger : findTrigger())?.focus({
          preventScroll: true,
        });
    };
    if (plot) {
      editor = loaded.openAstralGardenPlot({
        place,
        plotId: Number(action.slice(5)),
        token,
        onInvalid: data.hideAccess,
        onChanged: data.refresh,
        onClose,
      });
      editorSlot.close = editor;
      return;
    }
    const hall =
      place?.kind === "hall" ? hallPage(place, hallPageNumber) : undefined;
    editor = loaded.openAstralFacility({
      place,
      page: hall?.page,
      action: areaAction(action)?.panel ?? action,
      facility,
      projection: data.projection,
      visit,
      onInvalid: data.hideAccess,
      preview(layout) {
        const root = byId("astral-furniture-content");
        let stage = root.querySelector(".astral-furniture-preview");
        if (!stage) {
          stage = element("div", {
            class: "astral-stage astral-furniture-preview",
          });
          root.prepend(stage);
        }
        const descriptions = (hall?.sceneObjects ?? place.sceneObjects)?.map(
          ({ id, name }) => ({ id, name }),
        );
        stage.replaceChildren(
          scene.renderAstralScene(
            {
              ...place,
              layout,
              sceneObjects: descriptions,
              residentIds: hall?.residentIds,
            },
            { preview: true, shared: true },
          ),
        );
      },
      onClose,
    });
    if (editor) editorSlot.close = editor;
  }

  function placeNavigation(place, { places, world }) {
    const parent = places.get(place.parentPlaceId) ?? place;
    const areas = [...places.values()].filter(
      (area) => area.parentPlaceId === parent.id,
    );
    const neighbors = [
      ...new Set(
        world.edges
          .filter(
            ({ from, to }) =>
              from === place.id &&
              to !== parent.id &&
              places.has(to) &&
              !places.get(to).parentPlaceId,
          )
          .map(({ to }) => to),
      ),
    ].map((id) => places.get(id));
    return { parent, areas, neighbors };
  }

  function renderLiveFeed(place) {
    if (!placeView?.liveFeed || !place) return;
    const isRealPlace = data.current.places.has(place.id);
    const publicDialogues = place.npcDialogues ?? [];
    const summary = place.chatSummary;
    const showPanel = Boolean(
      summary?.preview ||
      (place.npcs?.length ?? 0) > 0 ||
      publicDialogues.length > 0 ||
      placeDialogues.length > 0 ||
      visitDialogues.length > 0,
    );
    placeView.liveFeed.hidden = !showPanel;
    if (!showPanel) return;

    const filterBtns = placeView.liveFeedFilters.querySelectorAll("button");
    for (const button of filterBtns)
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.feedFilter === feedFilter),
      );

    const nodes = [];
    if (
      summary?.preview &&
      (feedFilter === "all" || feedFilter === "resident")
    ) {
      const card = element("article", {
        class: "astral-feed-card astral-chat-preview-card",
      });
      const meta = element("div", { class: "astral-feed-meta" });
      meta.append(
        element("strong", {}, "居民世界会话"),
        summary.lastAtMs
          ? element(
              "time",
              {},
              feedTimeFormat.format(new Date(summary.lastAtMs)),
            )
          : element("span", {}, ""),
      );
      card.append(meta, element("p", {}, summary.preview));
      if (isRealPlace) {
        const openBtn = element(
          "button",
          { type: "button", class: "astral-chat-control" },
          "展开对话",
        );
        openBtn.style.marginTop = "6px";
        openBtn.onclick = () => chatPage.openFloat(place, openBtn);
        card.append(openBtn);
      }
      nodes.push(card);
    }

    const seenIds = new Set();
    const combined = [];
    for (const entry of [
      ...(placeDialogues.length ? placeDialogues : (place.npcDialogues ?? [])),
      ...visitDialogues,
    ]) {
      if (seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      combined.push(entry);
    }
    if (feedFilter === "encounter") combined.reverse();
    for (const entry of combined) {
      const bucket = entry.kind === "npc-moment" ? "encounter" : "npc";
      if (feedFilter !== "all" && feedFilter !== bucket) continue;
      if (entry.kind === "npc-moment") {
        const card = element("article", {
          class: "astral-feed-card astral-encounter-card",
        });
        const meta = element("div", { class: "astral-feed-meta" });
        card.append(meta);
        if (entry.encounter) {
          const { spot, lead, reply } = entry.encounter;
          meta.append(
            element("strong", {}, "偶遇见闻 · " + spot),
            element("span", {}, worldTime(entry.atMs)),
          );
          for (const { label, text } of [lead, reply]) {
            const line = element("p", { class: "astral-encounter-line" });
            line.append(element("strong", {}, label), text);
            card.append(line);
          }
        } else {
          meta.append(element("strong", {}, "偶遇见闻 · " + entry.npcLabel));
          card.append(element("p", {}, entry.reply || entry.momentText || ""));
        }
        nodes.push(card);
      } else {
        const card = element("article", {
          class: "astral-feed-card astral-exchange-card",
        });
        const meta = element("div", { class: "astral-feed-meta" });
        meta.append(
          element(
            "strong",
            {},
            entry.kind === "admin-npc"
              ? "本次搭话 · " + entry.npcLabel
              : "居民 ↔ NPC · " + entry.npcLabel,
          ),
        );
        card.append(meta);
        if (entry.ask) {
          const speaker =
            entry.kind === "admin-npc"
              ? "管理员"
              : entry.speakerName || entry.speakerAgentId || "居民";
          card.append(
            element(
              "p",
              { class: "astral-feed-ask" },
              speaker + "：" + entry.ask,
            ),
          );
        }
        if (entry.reply) {
          card.append(
            element(
              "p",
              { class: "astral-feed-reply" },
              entry.npcLabel + "：" + entry.reply,
            ),
          );
        }
        nodes.push(card);
      }
    }

    if (!nodes.length)
      nodes.push(
        element(
          "p",
          { class: "astral-feed-empty" },
          "当前筛选下还没有对话记录。",
        ),
      );
    placeView.liveFeedList.replaceChildren(...nodes);
  }

  function updatePlaceActivity(place, { scene: renderer, world }) {
    for (const button of placeView.privateDoor?.children ?? [])
      button.setAttribute(
        "aria-pressed",
        String(button.value === place.privateDoorMode),
      );
    updateShelf(placeView.shelfPanel, place, openFacility);
    updateSitePanel(placeView.sitePanel, place.websites ?? [], data);
    updateGamePanel(placeView.gamePanel, place.games ?? [], data);
    const pieces = place.placedItems ?? [];
    const pieceKey = JSON.stringify(pieces);
    if (placeView.pieceKey !== pieceKey) {
      placeView.pieceKey = pieceKey;
      placeView.piecePanel.hidden = !pieces.length;
      placeView.piecePanel.replaceChildren(
        element("h3", {}, "展厅摆件"),
        ...pieces.map((facility) => {
          const button = element(
            "button",
            { type: "button", "data-astral-facility": facility.id },
            facility.label +
              " · " +
              facility.work.creatorName +
              " · " +
              facility.work.interaction.label,
          );
          button.addEventListener(
            "click",
            () =>
              void openFacility(
                place,
                { action: "facility", facility },
                button,
              ),
          );
          return button;
        }),
      );
    }
    const shows = place.exhibitions ?? [];
    const key = JSON.stringify([shows, place.exhibitionSeries]);
    if (placeView.showKey !== key) {
      placeView.showKey = key;
      placeView.exhibitionPanel.hidden =
        !shows.length && !place.exhibitionSeries;
      placeView.exhibitionPanel.replaceChildren(
        element("h3", {}, "展场进度"),
        ...shows.map((show) => {
          const row = appendExhibits(
            element(
              show.quiet ? "small" : "p",
              {},
              [showTitle(show), show.statusLabel].filter(Boolean).join(" · "),
            ),
            show,
          );
          if (show.series) row.append(seriesButton(data, show.series.id));
          return row;
        }),
        ...(place.exhibitionSeries ? [pastSeries(data, place.id)] : []),
      );
    }
    const subtitle = [
      ...shows
        .filter((s) => !s.quiet)
        .map((s) => showTitle(s) + " · " + s.statusLabel),
      place.description,
      { offline: "房主离线", paused: "房主已暂停" }[place.ownerStatus],
      place.blueprint?.grid && place.season?.label,
      place.gathering?.label,
      place.flowerShow?.label,
      place.blueprint?.grid && { low: "退潮", high: "涨潮" }[place.tide],
      place.blueprint?.grid &&
        { "sea-fog": "海雾晨", "after-rain": "雨后晴光", meteors: "流星夜" }[
          place.sky
        ],
    ]
      .filter(Boolean)
      .join(" · ");
    if (placeView.subtitle.textContent !== subtitle)
      placeView.subtitle.textContent = subtitle;
    placeView.subtitle.hidden = !subtitle;
    const residents = JSON.stringify(place.residents);
    if (residents !== placeView.residents) {
      const { scene, attendees, residentList, nobody } = placeView;
      const oldPets = scene.querySelector("[data-astral-pet]");
      if (!scene.classList.contains("astral-pixel-scene"))
        renderer.updateAstralSceneResidents(scene, place.residents);
      const newPets = scene.querySelector("[data-astral-pet]");
      if (Boolean(oldPets) !== Boolean(newPets)) {
        sceneCleanup?.();
        sceneCleanup = newPets ? bindAstralPets(scene) : undefined;
      }
      updateRows(
        residentList,
        place.residents.map(({ id, name }) => ({
          key: id,
          name,
        })),
        ({ key, name }, item) => {
          if (!item) {
            item = element("li", { "data-key": key });
            if (placeView.preview) {
              const mention = element("button", {
                type: "button",
                "data-chat-member": key,
              });
              mention.onclick = () => chatPage.openFloat(place, mention, key);
              item.append(
                mention,
                element(
                  "a",
                  { href: atlasHref(key), class: "astral-chat-control" },
                  "档案",
                ),
              );
            } else item.append(element("a", { href: atlasHref(key) }));
          }
          item.firstElementChild.textContent = name;
          return item;
        },
      );
      attendees.hidden = !place.residents.length && !placeView.preview;
      nobody.hidden = Boolean(place.residents.length);
      placeView.residents = residents;
    }
    const activity = JSON.stringify([
      place.npcs,
      place.npcDialogues,
      place.weather,
      place.dayPhase,
      place.season,
      place.tide,
      place.sky,
      place.growth,
      place.gathering,
      place.litWindows,
      place.innPlaque,
      place.clockMoving,
      place.npcs?.some(({ journey }) => journey?.kind === "walk") &&
        place.logicalMs,
      place.shopSign,
      place.shops,
      place.surfaces,
      place.chatSummary,
      residents,
    ]);
    if (activity !== placeView.activity) {
      renderer.updateAstralSceneActivity(placeView.scene, {
        ...place,
        npcDialogues: placeDialogues.length
          ? placeDialogues
          : place.npcDialogues,
      });
      renderLiveFeed(place);
      placeView.activity = activity;
    }
    if (place.npcs?.length) {
      if (dialoguePlaceId !== place.id || (!dialogueRequest && !dialogueTimer))
        void refreshPlaceDialogues(place, renderer);
    } else {
      clearTimeout(dialogueTimer);
      dialogueTimer = undefined;
      dialoguePlaceId = undefined;
    }
    const blackboard = place.surfaces?.find(({ id }) => id === "tea-stall");
    const boardState = JSON.stringify([blackboard?.notes, blackboard?.news]);
    placeView.teaBoard.hidden = !blackboard;
    placeView.teaBoardBody.hidden = !blackboard;
    const wishes = JSON.stringify(place.wishes ?? []);
    placeView.wishBoard.hidden = !place.wishes?.length;
    if (placeView.wishes !== wishes) {
      const list = element("ul", { class: "astral-list" });
      for (const { text, target, label } of place.wishes ?? []) {
        const wish = element("li", {}, text);
        if (target !== place.id)
          wish.append(" ", element("a", { href: placeHref(target) }, label));
        list.append(wish);
      }
      placeView.wishBoard.replaceChildren(element("h4", {}, "小镇心愿"), list);
      placeView.wishes = wishes;
    }
    if (placeView.boardState !== boardState) {
      const notes = element("ul", { class: "astral-list" });
      notes.append(
        ...(blackboard?.notes ?? []).map(({ text, author }) =>
          element("li", {}, author + " · " + text),
        ),
      );
      const news = element("ul", {
        class: "astral-list",
        "data-astral-tea-news": "",
      });
      news.append(
        ...(blackboard?.news ?? []).map(({ text }) => element("li", {}, text)),
      );
      placeView.teaBoardBody.replaceChildren(
        element("h4", {}, "手写留言"),
        notes.childElementCount ? notes : element("p", {}, "还没有留言。"),
        element("h4", {}, "街坊小事"),
        news.childElementCount
          ? news
          : element("p", {}, "今天还没听到新鲜事。"),
      );
      placeView.boardState = boardState;
    }

    const { door } = place;
    placeView.door.hidden = !door;
    if (door) {
      const label = doorLabel(door);
      if (placeView.sign.textContent !== label)
        placeView.sign.textContent = label;
    }
    updateChatPreview();
    syncNpcCard(world, place);
    placeView.diy?.update(place);
  }

  function privateDoorControl(place) {
    if (!place.privateDoorMode || !data.current.places.has(place.id)) return;
    const group = element("div", {
      class: "astral-private-door",
      role: "group",
      "aria-label": "私房门牌",
    });
    for (const [mode, label] of Object.entries(privateDoorLabels)) {
      const button = element("button", { type: "button", value: mode }, label);
      button.onclick = async () => {
        const token = data.authorizedToken();
        if (!token) return;
        for (const peer of group.children) peer.disabled = true;
        try {
          const response = await globalThis.fetchBrowserResponse(
            "/api/gaia/private-room-door",
            {
              method: "PUT",
              headers: {
                "x-admin-token": token,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                placeId: place.id,
                requestId: crypto.randomUUID(),
                mode,
              }),
            },
          );
          if (response.status === 401 || response.status === 403)
            return data.hideAccess();
          if (!response.ok || (await response.json()).status !== "succeeded")
            throw Error("ASTRAL_ROOM_DOOR_UNAVAILABLE");
          for (const peer of group.children)
            peer.setAttribute("aria-pressed", String(peer === button));
          await data.refresh();
        } catch {
          announce("暂时无法更新私房门牌。");
        } finally {
          for (const peer of group.children) peer.disabled = false;
        }
      };
      group.append(button);
    }
    return group;
  }

  function updateChatPreview() {
    if (!placeView?.preview) return;
    const placeId = placePage.dataset.placeId;
    const { open, dot } = placeView.preview;
    open.title = chatPage.summary(placeId)?.preview ?? "暂无消息";
    dot.hidden = !chatPage.unread(placeId);
    if (dot.hidden) open.removeAttribute("aria-describedby");
    else open.setAttribute("aria-describedby", dot.id);
  }

  function openPostOffice(place, trigger) {
    const token = data.authorizedToken();
    if (!token) return;
    const controller = new AbortController();
    const dialog = element("dialog", {
      class: "astral-dialog",
      "aria-label": "漂流邮局",
    });
    const title = element("h2", {}, "漂流邮局");
    const status = element("p", { role: "status" });
    const labels = element("div", { class: "astral-actions" });
    const close = element("button", { type: "button" }, "关闭");
    close.onclick = () => dialog.close();
    const illustration = element("div", {
      class: "astral-postcard-art",
      "aria-hidden": "true",
    });
    illustration.hidden = true;
    dialog.append(title, illustration, status, labels, close);
    placePage.append(dialog);
    dialog.addEventListener(
      "close",
      () => {
        controller.abort();
        dialog.remove();
        if (trigger.isConnected) trigger.focus();
      },
      { once: true },
    );
    dialog.showModal();
    const headers = {
      "x-admin-token": token,
      "content-type": "application/json",
    };
    async function post(url, payload) {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        dialog.close();
        data.hideAccess();
      }
      if (!response.ok) throw Error("POST_UNAVAILABLE");
      const result = await response.json();
      if (result.reason === "GAIA_BACKLOG_PENDING") throw Error(result.reason);
      return result;
    }
    const command = (payload) =>
      post("/api/gaia/astral-post", {
        placeId: place.id,
        command: { action: "astral.post", ...payload },
      });
    async function refresh({ bottle } = {}) {
      labels.replaceChildren();
      illustration.hidden = !bottle || bottle.status === "sailing";
      illustration.dataset.motif = bottle?.motif ?? "";
      if (bottle?.status === "sailing") {
        status.textContent = "漂流瓶还在海上。";
        const read = element("button", { type: "button" }, "查看到岸");
        read.onclick = () => void submit(read, { operation: "read" });
        labels.append(read);
        return;
      }
      if (bottle?.status === "ready") {
        status.textContent = "远方来信到了。";
        const claim = element("button", { type: "button" }, "领取明信片");
        const requestId = crypto.randomUUID();
        claim.onclick = () =>
          submit(claim, { operation: "claim", requestId, bottleId: bottle.id });
        labels.append(claim);
        return;
      }
      status.textContent = bottle?.text
        ? [bottle.book?.title && `《${bottle.book.title}》的回信`, bottle.text]
            .filter(Boolean)
            .join(" · ")
        : "从书房的入馆作品里选一本送往远海。";
      const book = element("select", { "aria-label": "书房作品" });
      const motif = element("select", { "aria-label": "明信片图案" });
      for (const [value, label] of [
        ["lighthouse", "灯塔"],
        ["sail", "远帆"],
        ["shore", "浅滩"],
      ])
        motif.append(element("option", { value }, label));
      const send = element("button", { type: "button" }, "投漂流瓶");
      send.disabled = true;
      labels.append(book, motif, send);
      let pending;
      let offset = 0;
      const more = element("button", { type: "button" }, "更多作品");
      const load = async () => {
        more.disabled = true;
        const page = await command({ operation: "books", offset });
        for (const item of page.items)
          book.append(element("option", { value: item.id }, item.title));
        send.disabled = !book.options.length;
        if (!book.options.length && !bottle?.text)
          status.textContent = "书房还没有入馆作品，等新书上架后再来投瓶。";
        offset = page.nextOffset;
        more.hidden = offset === null;
        more.disabled = false;
      };
      more.onclick = () => void load().catch(failed);
      labels.append(more);
      send.onclick = () => {
        const key = [book.value, motif.value].join("/");
        if (pending?.key !== key)
          pending = { key, requestId: crypto.randomUUID() };
        void submit(send, {
          operation: "send",
          bookId: book.value,
          motif: motif.value,
          requestId: pending.requestId,
        });
      };
      await load();
    }
    function failed() {
      if (dialog.open)
        status.textContent = "邮局暂时未能确认这次操作，请重试。";
    }
    async function submit(button, payload) {
      button.disabled = true;
      try {
        await refresh(await command(payload));
      } catch {
        failed();
        button.disabled = false;
      }
    }
    void command({ operation: "read" }).then(refresh).catch(failed);
  }

  function designButton(place) {
    const design = element(
      "button",
      { type: "button", "data-astral-design-trigger": "" },
      "编辑星屿图纸",
    );
    const worldId = data.current.world.worldId;
    const openDesign = async () => {
      const active = () =>
        data.current?.world.worldId === worldId &&
        routePlace() === place.id &&
        data.current.places.get(place.id)?.canDesign;
      const loaded = await globalThis.loadOptionalModule(
        new URL("./astral-design.mjs", import.meta.url),
        {
          status: designFeedback,
          message: "暂时无法打开星屿图纸。",
          active,
        },
      );
      if (!loaded || editorSlot.close || document.hidden) return;
      const token = data.authorizedToken();
      if (!token) return;
      const editor = loaded.openAstralDesign({
        place: data.current.places.get(place.id),
        routeAnchors: () =>
          data.current.world.edges
            .flatMap(({ from, to, route }) => [
              from === place.id ? route?.fromAnchorId : undefined,
              to === place.id ? route?.toAnchorId : undefined,
            ])
            .filter(Boolean),
        gardenArt,
        token,
        onInvalid: data.hideAccess,
        loadLatest: (signal) =>
          data.loadLatestDesign({
            signal,
            token,
            worldId,
            placeId: place.id,
          }),
        onSaved: async (blueprint) => {
          await data.refresh();
          if (
            !data.current ||
            data.credential() !== token ||
            routePlace() !== place.id
          )
            return;
          placePage
            .querySelector("[data-astral-design-trigger]")
            ?.focus({ preventScroll: true });
          announce(
            blueprint === null ? "已清除星屿图纸。" : "已保存星屿图纸。",
          );
        },
        onClose: (conflict) => {
          if (editorSlot.close !== editor) return;
          editorSlot.release();
          if (routePlace() === place.id) {
            placePage
              .querySelector("[data-astral-design-trigger]")
              ?.focus({ preventScroll: true });
            if (conflict) void data.refresh();
          }
        },
      });
      editorSlot.close = editor;
    };
    design.onclick = () => void openDesign();
    return design;
  }

  function renderPlace(place, navigation, hall, previousDiy, previousSites) {
    placePage.dataset.placeId = place?.id || "";
    const header = element("header");
    const back = element(
      "a",
      { href: "#world", class: "astral-back" },
      "← 返回星图",
    );
    const title = element(
      "h1",
      { tabindex: "-1" },
      place?.name || "找不到地点",
    );
    const titleRow = element("div", { class: "astral-place-title" });
    titleRow.append(title);
    const privateDoor = place && privateDoorControl(place);
    header.append(back, titleRow);
    placePage.replaceChildren(header);
    if (!place) return title;
    const toolbar = element("div", {
      class: "astral-actions astral-place-tools",
      role: "group",
      "aria-label": "场所操作",
    });
    if (privateDoor) header.append(privateDoor);
    const subtitle = element("p", { class: "astral-place-subtitle" });
    header.append(subtitle);
    if (data.current.world.townExpansion?.reef === place.id)
      header.append(
        element(
          "p",
          { class: "astral-ferry-note" },
          "日间夜船停航，入夜亮灯开船。",
        ),
      );
    if (data.current.world.archipelagoExpansion?.cove === place.id)
      header.append(
        element(
          "p",
          { class: "astral-ferry-note" },
          "涨潮时石路没入海水，退潮时可从灯塔浅滩涉石而来。",
        ),
      );
    const { parent, areas, neighbors } = navigation;
    const area = areaKind(place.kind);
    if (areas.length) {
      title.textContent = parent.name;
      const nav = element("nav", {
        class: "astral-areas",
        "aria-label": parent.name + "区域",
      });
      for (const area of [parent, ...areas]) {
        const link = element("a", { href: placeHref(area.id) }, area.name);
        if (area.id === place.id) link.setAttribute("aria-current", "page");
        nav.append(link);
      }
      header.append(nav);
    }

    if (hall && hall.count > 1) {
      const pager = element("nav", {
        class: "astral-areas",
        "aria-label": "门廊分页",
      });
      if (hall.page > 1)
        pager.append(
          element(
            "a",
            { href: astralHref(place.id, { page: hall.page - 1 }) },
            "上一页",
          ),
        );
      pager.append(
        element(
          "span",
          { "aria-current": "page" },
          `第 ${hall.page} / ${hall.count} 页`,
        ),
      );
      if (hall.page < hall.count)
        pager.append(
          element(
            "a",
            { href: astralHref(place.id, { page: hall.page + 1 }) },
            "下一页",
          ),
        );
      header.append(pager);
    }

    const grid = element("div", { class: "astral-place-grid" });
    const stage = element("div", { class: "astral-stage" });
    const scene = data.current.scene.renderAstralScene(place, {
      shared: true,
      gardenArt,
      onActivate(action, detail) {
        if (action.startsWith("npc:")) {
          openNpc(action.slice(4));
          return;
        }
        const { world, places, viewPlaces } = data.current;
        if (action.startsWith("resident:") && places.has(place.id)) {
          const id = action.slice(9);
          const resident = stage.querySelector(
            `[data-resident-id="${CSS.escape(id)}"]`,
          );
          chatPage.openFloat(place, resident, id);
          return;
        }
        const trigger = stage.querySelector(
          `[data-instance="${CSS.escape(detail?.id || "")}"]`,
        );
        if (action.startsWith("plot:") || areaAction(action)?.local) {
          void openFacility(place, { action }, trigger);
          return;
        }
        if (
          action.startsWith("facility:") &&
          (area.openParams.facility === "local" ||
            action === "facility:display-shelf")
        ) {
          const facility = place.facilities?.find(
            ({ id }) => id === detail?.id,
          );
          if (facility)
            void openFacility(place, { action: "facility", facility }, trigger);
          return;
        }
        const owner = action.startsWith("room:") ? action.slice(5) : null;
        const destinationId = action === "back" ? world.entryPlaceId : action;
        const destination = owner
          ? ownedAstralRoom(viewPlaces, owner)
          : areaKind(places.get(destinationId)?.kind).route.worldDestination
            ? places.get(destinationId)
            : undefined;
        const hallHref =
          action === "back" && !places.has(place.id)
            ? roomHallHref(places, place.ownerAgentId)
            : undefined;
        const href =
          hallHref ||
          (destination
            ? places.has(destination.id)
              ? placeHref(destination.id)
              : atlasHref(destination.ownerAgentId)
            : actionHref(place, action));
        if (href) {
          location.assign(href);
          return;
        }
        const message = "这个入口目前没有可用地点。";
        const feedback = placePage.querySelector(
          "[data-astral-facility-feedback]",
        );
        if (feedback) feedback.textContent = message;
        else announce(message);
      },
    });
    stage.append(scene);
    const aside = element("aside", { class: "astral-place-aside" });
    const liveFeed = panel("现场对话与街坊动态");
    liveFeed.className = "astral-live-feed";
    const liveFeedFilters = element("div", {
      class: "astral-feed-filters",
      role: "group",
      "aria-label": "对话筛选",
    });
    for (const [value, label] of feedFilters) {
      const filterBtn = element(
        "button",
        {
          type: "button",
          "data-feed-filter": value,
          "aria-pressed": String(feedFilter === value),
        },
        label,
      );
      filterBtn.onclick = () => {
        feedFilter = value;
        renderLiveFeed(data.current.viewPlaces.get(place.id));
      };
      liveFeedFilters.append(filterBtn);
    }
    const liveFeedList = element("div", { class: "astral-feed-list" });
    liveFeed.append(liveFeedFilters, liveFeedList);
    aside.append(liveFeed);
    const exhibitionPanel = element("section", { class: "astral-exhibitions" });
    const piecePanel = element("section", { class: "astral-pieces" });
    const gamePanel = element("section", { class: "astral-games" });
    const shelfPanel = element("section", {
      class: "astral-shelf",
      tabindex: "-1",
      "aria-label": "公共展架",
    });
    const sitePanel =
      previousSites ?? element("section", { class: "astral-sites" });
    if (!previousSites) sitePanel.append(element("h3", {}, "居民网页"));
    aside.append(exhibitionPanel, shelfPanel, piecePanel, sitePanel, gamePanel);
    const diy =
      place.canDesign && place.kind === "island" && place.blueprint?.grid
        ? (previousDiy ??
          astralDiyPanel({ place, scene, renderer: data.current.scene, data }))
        : undefined;
    if (diy) {
      if (previousDiy) diy.rebind(place, scene);
      aside.append(diy.root);
    }
    const npcPanel = panel("常驻角色");
    const npcButtons = element("div", { class: "astral-actions" });
    const npcDetails = element("div", { class: "astral-npc-card" });
    const npcFeedback = element("p", { role: "status" });
    npcPanel.append(npcButtons, npcDetails);
    aside.append(npcPanel);
    const teaBoard = panel("茶摊黑板");
    const teaBoardBody = element("div", {
      class: "astral-diy-note",
      "data-blackboard": "",
    });
    teaBoard.append(teaBoardBody);
    aside.append(teaBoard);
    const wishBoard = element("div", {
      class: "astral-diy-note",
      "data-astral-wishes": "",
    });
    if (place.surfaces?.some(({ id }) => id === "tea-stall"))
      teaBoardBody.before(wishBoard);
    else aside.append(wishBoard);
    const door = panel("管理员门牌");
    const sign = element("p");
    door.append(sign);
    aside.append(door);
    const attendees = panel("当前在场");
    const nobody = element("p", {}, "屋内暂无居民");
    const residentList = element("ul", {
      class: "astral-list astral-chat-members",
    });
    attendees.append(nobody, residentList);
    placeView = {
      scene,
      aside,
      liveFeed,
      liveFeedFilters,
      liveFeedList,
      exhibitionPanel,
      piecePanel,
      shelfPanel,
      sitePanel,
      gamePanel,
      diy,
      worldId: data.current.world.worldId,
      subtitle,
      door,
      sign,
      privateDoor,
      attendees,
      nobody,
      residentList,
      npcPanel,
      npcButtons,
      npcDetails,
      npcFeedback,
      teaBoard,
      teaBoardBody,
      wishBoard,
    };
    if (data.current.places.has(place.id)) {
      const dot = element("span", {
        id: "astral-place-unread",
        class: "astral-unread",
        title: "有新消息",
        "aria-label": "有新消息",
        hidden: "",
      });
      const open = element(
        "button",
        {
          type: "button",
          id: "astral-place-chat-open",
          "aria-label": "打开现场对话",
        },
        "打开现场对话",
      );
      open.prepend(
        element("span", {
          class: "astral-place-chat-icon",
          "aria-hidden": "true",
        }),
      );
      open.append(dot);
      open.onclick = () => chatPage.openFloat(place, open);
      toolbar.append(open);
      placeView.preview = { open, dot };
    }
    if (place.canDesign) {
      toolbar.append(designButton(place));
      const chronicle = element(
        "button",
        { type: "button", class: "astral-place-ghost" },
        "小镇志",
      );
      chronicle.onclick = openChronicle;
      toolbar.append(
        chronicle,
        element(
          "a",
          { href: todayHref("place", place.id), class: "astral-place-ghost" },
          "地点往事",
        ),
      );
      if (place.postOffice) {
        const post = element(
          "button",
          { type: "button", class: "astral-place-ghost" },
          "漂流邮局",
        );
        post.onclick = () => openPostOffice(place, post);
        toolbar.append(post);
      }
      header.append(designFeedback);
    }
    if (toolbar.childElementCount) titleRow.append(toolbar);
    if (place.kind === "study") {
      const studyGazette = panel("星屿风物志");
      const open = element("button", { type: "button" }, "翻阅风物志");
      open.onclick = () => openAstralGazette(data, open);
      studyGazette.append(open);
      aside.append(studyGazette);
    }
    const actions = placeActions(place);
    if (actions.length) {
      const facilities = panel("场所功能");
      const links = element("div", { class: "astral-actions" });
      for (const [label, target] of actions) {
        if (target.href) {
          links.append(
            element(
              "a",
              {
                href: target.href,
                "data-astral-facility": target.action,
              },
              label,
            ),
          );
          continue;
        }
        const trigger = element(
          "button",
          {
            type: "button",
            "data-astral-facility": target.facility?.id || target.action,
          },
          label,
        );
        trigger.onclick = () => void openFacility(place, target, trigger);
        links.append(trigger);
      }
      facilities.append(facilityFeedback);
      if (area.panels.plots) facilities.append(gardenArtFeedback);
      facilities.append(links);
      aside.append(facilities);
    }
    aside.append(attendees);
    if (!placeView.preview && place.ownerAgentId) {
      const owner = panel("房主");
      owner.append(
        element(
          "a",
          { href: atlasHref(place.ownerAgentId), class: "astral-chat-control" },
          place.ownerName,
        ),
      );
      aside.append(owner);
    }
    if (area.panels.plots && place.plots.length) {
      const section = panel("花圃");
      const list = element("ul", { class: "astral-list" });
      for (const plot of place.plots) {
        const label = plot.plant && gardenArt?.gardenPlantArt(plot.plant).label;
        const action = "plot:" + plot.id;
        const button = element(
          "button",
          { type: "button", "data-astral-facility": action },
          `第 ${plot.id} 块花圃`,
        );
        const summary = label
          ? [label.name, label.stage, label.moisture]
              .filter(Boolean)
              .join(" · ")
          : plot.plant
            ? "正在读取作物信息…"
            : "空地";
        button.append(element("small", {}, summary));
        button.onclick = () => void openFacility(place, { action }, button);
        const item = element("li");
        item.append(button);
        list.append(item);
      }
      section.append(list);
      aside.append(section);
    }
    const routes = panel("相邻航路");
    if (neighbors.length) {
      const list = element("ul", { class: "astral-list" });
      for (const { id, name } of neighbors) row(list, name, placeHref(id));
      routes.append(list);
    } else
      routes.append(
        element("p", { class: "astral-empty" }, "此处暂时没有相邻航路。"),
      );
    aside.append(routes);
    grid.append(stage, aside);
    placePage.append(grid);
    return title;
  }

  async function loadGardenArt(placeId, worldId) {
    const loaded = await globalThis.loadOptionalModule("/garden-art/art.js", {
      styles: gardenStyles,
      status: gardenArtFeedback,
      message: "暂时无法加载作物画面。",
      active: () =>
        routePlace() === placeId && data.current?.world.worldId === worldId,
    });
    if (!loaded) return;
    if (!data.authorizedToken()) return;
    gardenArt = loaded;
    onAssetsReady();
  }

  const refreshAfterReading = () => onAssetsReady();

  function update(id, requestedPage) {
    const current = data.current;
    const enteringPlace = !placeView || placePage.dataset.placeId !== id;
    const samePlace =
      !enteringPlace && placeView.worldId === current.world.worldId;
    const scrollTop = samePlace ? placeView.aside.scrollTop : 0;
    if (enteringPlace) {
      activeNpcId = undefined;
      leaveNpcPlace();
    }
    let heading;
    let place = current.viewPlaces.get(id);
    if (!place) {
      sceneCleanup?.();
      sceneCleanup = undefined;
      placeView = undefined;
      heading = renderPlace();
    } else {
      const hall =
        place.kind === "hall" ? hallPage(place, requestedPage) : undefined;
      if (hall) {
        hallPageNumber = hall.page;
        place = { ...place, sceneObjects: hall.sceneObjects };
      }
      const navigation = placeNavigation(place, current);
      const garden = areaKind(place.kind).panels.plots;
      const {
        residents,
        messages,
        door,
        connectionId,
        ownerStatus,
        chatSummary,
        npcs,
        npcDialogues,
        weather,
        dayPhase,
        season,
        tide,
        sky,
        growth,
        exhibitions,
        exhibitionSeries,
        placedItems,
        shelf,
        websites,
        games,
        litWindows,
        logicalMs,
        clockMoving,
        nightFerryOpen,
        shopSign,
        shops,
        surfaces,
        ...layout
      } = place;
      const structure = JSON.stringify([
        layout,
        hall?.page,
        hall?.count,
        garden && Boolean(gardenArt),
        navigation.parent.name,
        navigation.areas.map(({ id, name }) => [id, name]),
        navigation.neighbors.map(({ id, name }) => [id, name]),
      ]);
      if (structure !== placeView?.structure) {
        // Redrawing the place destroys the iframe and any state held by the
        // open page. Keep processing withdrawals while the visitor is reading.
        const reader =
          samePlace && placeView.sitePanel.querySelector("dialog[open]");
        if (reader) {
          updateSitePanel(placeView.sitePanel, place.websites ?? [], data);
          if (reader.isConnected) {
            reader.addEventListener("close", refreshAfterReading, {
              once: true,
            });
            return placePage.querySelector("h1");
          }
        }
        const landmark =
          placePage.dataset.placeId === place.id &&
          placePage.contains(document.activeElement) &&
          placeLandmark(document.activeElement);
        sceneCleanup?.();
        sceneCleanup = undefined;
        const diy = samePlace ? placeView.diy : undefined;
        const diyOpen = diy?.root.open;
        const previousDiy = diy?.hasDraft() ? diy : undefined;
        const focusedDiy = previousDiy?.root.contains(document.activeElement)
          ? document.activeElement
          : undefined;
        // New furniture or late crop art can rebuild the view during the same visit.
        const selection = samePlace && placeView.shelfPanel.dataset.selection;
        // Keep the original button and its pending request through a repaint.
        const sites = samePlace ? placeView.sitePanel : undefined;
        const focusedSite = sites?.contains(document.activeElement)
          ? document.activeElement
          : undefined;
        heading = renderPlace(place, navigation, hall, previousDiy, sites);
        focusedSite?.focus({ preventScroll: true });
        if (selection) placeView.shelfPanel.dataset.selection = selection;
        if (diyOpen && placeView.diy) placeView.diy.root.open = true;
        focusedDiy?.focus({ preventScroll: true });
        placeView.structure = structure;
        if (placeView.scene.classList.contains("astral-pixel-scene"))
          sceneCleanup = current.scene.bindAstralPixelScene(placeView.scene);
        else if (placeView.scene.querySelector("[data-astral-pet]"))
          sceneCleanup = bindAstralPets(placeView.scene);
        if (landmark && document.activeElement === document.body)
          placePage.querySelector(landmark)?.focus({ preventScroll: true });
      } else heading = placePage.querySelector("h1");
      updatePlaceActivity(place, current);
      placeView.aside.scrollTop = scrollTop;
      if (enteringPlace && garden && !gardenArt)
        void loadGardenArt(place.id, current.world.worldId);
    }
    return heading;
  }

  function openBookmark(action) {
    placePage.querySelector(`[data-astral-facility="${action}"]`)?.click();
  }

  function focusStudy(target) {
    const hotspot = placePage.querySelector(
      `[data-instance="${target}"][role="button"]`,
    );
    const action = target === "desk" ? "write-story" : "read-story";
    const trigger = hotspot?.getClientRects().length
      ? hotspot
      : placePage.querySelector(`[data-astral-facility="${action}"]`);
    if (!trigger) return false;
    trigger.focus();
    return true;
  }

  function clearFeedback() {
    globalThis.clearOptionalModuleNotice(facilityFeedback);
    globalThis.clearOptionalModuleNotice(designFeedback);
    globalThis.clearOptionalModuleNotice(directoryFeedback);
    globalThis.clearOptionalModuleNotice(gardenArtFeedback);
  }

  function clear() {
    leaveNpcPlace();
    sceneCleanup?.();
    sceneCleanup = undefined;
    placeView = undefined;
    placePage.replaceChildren();
  }

  return {
    update,
    clear,
    clearFeedback,
    focusStudy,
    openBookmark,
    updateChatPreview,
  };
}
