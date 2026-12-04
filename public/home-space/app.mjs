import { areaAction, areaKind, usesPackagedPaperScene } from "./area-kinds.mjs";
import { decorateSceneObject } from "./scene-decoration.mjs";
import { catalog, paperAssetUrl } from "../home-preview/catalog.mjs";
import { createProjectionPoll } from "./projection-poll.mjs";
import { createHomeApi } from "./home-api-lease.mjs";
import { createHomeReader } from "./home-reader.mjs";
import { createDesktopControls } from "./home-desktop-panel.mjs";
import {
  canLeaveHome,
  createHomeRouter,
  parseRoute,
  readHomeBookmark,
  sceneURL,
  visitHomeLocation,
  watchHomeRoute,
} from "./home-router.mjs";
import { makeScene } from "../home-preview/scene.mjs";
import { element as el } from "./dom.mjs";
import {
  createHomeToast,
  facilityTemplate,
  paperSceneDemand,
} from "./home-facility-context.mjs";
import { createHomeLayoutEditor } from "./home-layout-editor.mjs";
import { renderBookScene, createPageTurn, turnDirection } from "./book.mjs";
const pageTurn = createPageTurn(document.getElementById("stage"));
const $ = (id) => document.getElementById(id),
  mobile = matchMedia("(max-width:640px)");
let overview = null,
  envelope = null,
  sceneRevision,
  route = null,
  editing = false,
  ticket = 0;

const access = createHomeApi({
  onInvalid: clearView,
  onIdentityChanged: clearView,
});
const { api } = access;
const toast = createHomeToast($("toast"));
const desktop = createDesktopControls({
  root: $("desktop-controls"),
  api,
  toast,
});
const router = createHomeRouter({
  current: () => ({ route, overview }),
  canLeave: () => canLeaveHome(layout.dirty),
  closeEntries: () => {
    if ($("entries").open) $("entries").close();
  },
  openReader,
});
const { act, navigate } = router;

const reader = createHomeReader($("reader"), {
  context: () => ({
    api,
    toast,
    overview,
    route,
    ownerName: name(route.agentId),
    identityGeneration: envelope.identityGeneration,
    poll: () => standalonePoll,
    viewRevision: () => ticket,
    invalidateIdentity: () => clearView("房间身份已变化，请重新读取。"),
    closeReader: () => reader.close(),
    visit: visitHomeLocation,
  }),
  onClose(focus) {
    if (focus?.isConnected && focus.getClientRects().length) focus.focus();
    else if (overview) $("entry-toggle").focus();
  },
});

function button(text, fn) {
  const n = el("button", "", text);
  n.type = "button";
  n.onclick = fn;
  return n;
}
function resetScene() {
  access.reset();
  ticket++;
  overview = null;
  envelope = null;
  sceneRevision = undefined;
  layout.clear();
  editing = false;
}

function clearView(message = "登录或连接需要重新验证。") {
  standalonePoll?.reset();
  reader.disposeReader({ close: true });
  resetScene();
  pageTurn.clear();
  for (const id of ["entries", "menu"]) if ($(id).open) $(id).close();
  $("editor").hidden = true;
  document.body.classList.remove("editing");
  $("home-tools").hidden = true;
  $("desktop-controls").hidden = true;
  desktop.reset();
  $("stage").inert = false;
  for (const id of ["stage", "scene-actions", "pagination"])
    $(id).replaceChildren();
  for (const id of ["title", "subtitle", "folio"]) $(id).textContent = "";
  $("home-content").hidden = true;
  $("gate").hidden = false;
  $("gate").querySelector("p").textContent = message;
}
function template(r = route) {
  return facilityTemplate(r, overview);
}
function name(id) {
  return overview?.residents.find((r) => r.id === id)?.name || "房间已不存在";
}
function actionLabel(action) {
  if (action.startsWith("room:"))
    return `进入 ${overview.residents[Number(action.slice(5)) - 1]?.name || "住户"} 的房间`;
  const entry = areaAction(action);
  return entry.paperLabel ?? entry.label;
}
function decorate(node, o) {
  if (editing && envelope?.capabilities.write) {
    node.classList.add("editable-piece");
    node.classList.toggle("selected-piece", layout.selection === o.id);
    node.tabIndex = 0;
    node.setAttribute("role", "button");
    node.setAttribute("aria-label", `布置${catalog[o.asset].name}`);
    const choose = (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      layout.choose(o.id);
      $("stage")
        .querySelector(`[data-instance="${CSS.escape(o.id)}"]`)
        ?.focus({ preventScroll: true });
    };
    node.addEventListener("click", choose, true);
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") choose(event);
    });
  }
  decorateSceneObject(node, o, {
    type: route.type,
    residents: overview.residents,
    ownerAgentId: route.agentId,
  });
}
function draw(direction = 0) {
  if (!overview || !envelope) return Promise.resolve();
  const t = template(),
    stage = $("stage"),
    page = el("div", "book-page"),
    face = el("div", "book-face"),
    scene = renderBookScene({
      template: t,
      scene: layout.draft,
      mobile: mobile.matches,
      kind: route.type,
      onAction: act,
      label: actionLabel,
      decorate,
    });
  document.body.className = `palette-${layout.draft.palette}`;
  document.body.classList.toggle(
    "editing",
    editing && envelope.capabilities.write,
  );
  const paper = areaKind(route.type).route.paper;
  const {
    chapter,
    title: roomTitle,
    corner: nextPage,
    folio,
    back,
    residentsPerPage,
  } = paper;
  const title = roomTitle || `${name(route.agentId)} 的房间`;
  const heading = el("div", "book-heading");
  heading.append(el("span", "", chapter), el("h2", "", title));
  const corner = button(nextPage[0], () => act(nextPage[1]));
  corner.className = "page-corner";
  corner.setAttribute("aria-label", `翻页${corner.textContent}`);
  face.append(scene, heading, corner);
  page.append(face);
  if (residentsPerPage && !overview.residents.length) {
    const note = el("div", "board-note");
    note.append(
      el("strong", "", "走廊还很安静"),
      el("p", "", "当前尚未配置居民。"),
    );
    face.append(note);
  }
  stage.dataset.route = location.hash || "#living";
  $("title").textContent = title;
  $("folio").textContent = `${folio} / ${title}`;
  for (const bookmark of $("bookmarks").children) {
    if (bookmark.id === "bookmark-" + paper.bookmark)
      bookmark.setAttribute("aria-current", "page");
    else bookmark.removeAttribute("aria-current");
  }
  $("page-back").hidden = !back;
  $("page-back").textContent = back?.[0] || "";
  $("page-back").onclick = back ? () => act(back[1]) : null;
  $("subtitle").textContent = paper.subtitle(overview);
  const nav = $("scene-actions");
  const actions = [
    ...paper.actions,
    ...(residentsPerPage ? new Set(Object.values(t.hotspots)) : []),
  ];
  nav.replaceChildren(
    ...actions.map((action) => button(actionLabel(action), () => act(action))),
  );
  $("pagination").replaceChildren();
  if (residentsPerPage && overview.residents.length > residentsPerPage) {
    const max = Math.ceil(overview.residents.length / residentsPerPage);
    const prev = button("← 上一段走廊", () =>
      navigate(`${route.type}/${route.page - 1}`),
    );
    const next = button("下一段走廊 →", () =>
      navigate(`${route.type}/${route.page + 1}`),
    );
    prev.disabled = route.page <= 1;
    next.disabled = route.page >= max;
    $("pagination").append(
      prev,
      el("span", "", `${route.page} / ${max}`),
      next,
    );
  }
  layout.render(editing);
  $("edit-toggle").hidden = !envelope.capabilities.write;
  $("edit-toggle").textContent =
    `${editing ? "收起布置" : "布置"}${layout.dirty ? " · 未保存" : ""}`;
  $("edit-toggle").setAttribute("aria-expanded", String(editing));
  return pageTurn.show(page, direction);
}
async function refresh(animate = false, signal) {
  pageTurn.finish();
  $("stage").inert = true;
  $("editor").inert = true;
  $("entry-toggle").disabled = true;
  $("edit-toggle").disabled = true;
  if ($("entries").open) $("entries").close();
  const request = ++ticket,
    oldRoute = route,
    oldFocus = router.returnHall;
  try {
    const result = await api(
      "/api/home/overview",
      undefined,
      undefined,
      signal,
      standalonePoll,
    );
    const { paperProjection: paper, ...info } = result.value;
    if (request !== ticket || signal?.aborted) return;
    const nextRoute = parseRoute(info);
    if (paper && paperSceneDenied(paper.scene, nextRoute)) {
      clearView("当前没有读取此空间的权限。");
      return;
    }
    desktop.apply(paper?.desktop);
    const next = usesPackagedPaperScene(nextRoute.type)
      ? {
          rosterRevision: info.rosterRevision,
          layout: makeScene(template(nextRoute), nextRoute.type),
          capabilities: { write: false },
          layoutRevision: 0,
        }
      : await api(sceneURL(nextRoute), undefined, undefined, signal);
    if (request !== ticket || signal?.aborted) return;
    if (next.capabilities.read === false) {
      clearView("当前没有读取此空间的权限。");
      return;
    }
    if (next.rosterRevision !== info.rosterRevision)
      throw Error("居民列表已变化，请重试。");
    overview = info;
    $("habitat-open").hidden = !info.habitatResidents?.length;
    route = nextRoute;
    sceneRevision = paper?.scene?.revision;
    envelope = next;
    layout.load(next);
    access.pinCredential();
    await standalonePoll.accept(result, { paper: false });
    standalonePoll.renew();
    $("gate").hidden = true;
    $("home-content").hidden = false;
    $("home-tools").hidden = false;
    $("desktop-controls").hidden = false;
    if (animate || !next.capabilities.write) editing = false;
    $("editor-more").open = false;
    const drawing = draw(animate ? turnDirection(oldRoute, nextRoute) : 0);
    layout.editor();
    await drawing;
    if (request !== ticket) return;
    $("stage").inert = false;
    $("editor").inert = false;
    $("entry-toggle").disabled = false;
    $("edit-toggle").disabled = false;
    $("save-status").textContent = "";
    if (oldRoute?.agentId && oldFocus?.hash === location.hash) {
      document
        .querySelector(`[data-instance="${CSS.escape("door-" + oldFocus.id)}"]`)
        ?.focus({ preventScroll: true });
      window.scrollTo(0, oldFocus.y);
    } else if (nextRoute.focus) {
      $("stage").querySelector(`[data-instance="${nextRoute.focus}"]`)?.focus();
    } else {
      $("title").tabIndex = -1;
      $("title").focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  } catch (error) {
    if (request === ticket && !signal?.aborted) {
      $("stage").inert = false;
      $("editor").inert = false;
      $("entry-toggle").disabled = false;
      $("edit-toggle").disabled = !envelope?.capabilities.write;
      if (signal) throw error;
      standalonePoll.failed(error, () => refresh(animate));
    }
  }
}
function openReader(action) {
  if (overview && envelope && !$("stage").inert) reader.open(action);
}

$("brand-home").onclick = (e) => {
  e.preventDefault();
  if (overview) act("living");
};
$("paper-world").onclick = $("console-return").onclick = (event) => {
  if (!canLeaveHome(layout.dirty)) event.preventDefault();
};
$("bookmark-living").onclick = () => act("living");
$("bookmark-study").onclick = () => act("study");
$("bookmark-hall").onclick = () =>
  act(areaKind(route.type).route.ownedRoom ? "back" : "hall");
$("entry-toggle").onclick = () => $("entries").showModal();
$("menu-toggle").onclick = () => $("menu").showModal();
for (const id of ["entries", "menu"]) {
  $("close-" + id).onclick = () => $(id).close();
  $(id).addEventListener("click", (event) => {
    if (event.target === $(id)) {
      const r = $(id).getBoundingClientRect();
      if (
        event.clientX < r.left ||
        event.clientX > r.right ||
        event.clientY < r.top ||
        event.clientY > r.bottom
      )
        $(id).close();
    }
  });
}
function setEditing(open) {
  editing = open && envelope?.capabilities.write === true;
  $("editor-more").open = false;
  draw();
  if (editing) {
    window.scrollTo(0, 0);
    $("editor-close").focus({ preventScroll: true });
  } else $("edit-toggle").focus({ preventScroll: true });
}
$("edit-toggle").onclick = () => setEditing(!editing);
document.addEventListener("keydown", (event) => {
  if (
    event.key !== "Escape" ||
    !editing ||
    $("paper-home").hasAttribute("data-connection-hidden") ||
    document.querySelector("dialog[open]")
  )
    return;
  event.preventDefault();
  if ($("editor-more").open) {
    $("editor-more").open = false;
    $("editor-more").querySelector("summary").focus();
  } else setEditing(false);
});
$("refresh").onclick = () => {
  if (!layout.dirty || confirm("放弃尚未保存的草稿并重读？")) {
    if ($("menu").open) $("menu").close();
    refresh();
  }
};
const layout = createHomeLayoutEditor($("editor"), {
  template,
  name,
  route: () => route,
  api,
  sceneURL,
  viewRevision: () => ticket,
  draw,
  reload: () => refresh(),
  async onSaved(message) {
    await refresh();
    if (overview) toast(message);
  },
  onClose: () => setEditing(false),
  thumbnail(_object, asset) {
    const art = el("img");
    art.src = paperAssetUrl(catalog[asset]);
    art.alt = "";
    art.loading = "lazy";
    art.decoding = "async";
    art.width = 60;
    art.height = 42;
    return art;
  },
  hideLabel: "隐藏这张纸片",
});
$("retry").onclick = () => refresh();
$("gate-hall").onclick = () => {
  if (location.hash === "#hall/1") refresh();
  else location.hash = "hall/1";
};
watchHomeRoute(() => {
  reader.close();
  void refresh(true);
});
mobile.addEventListener("change", () => {
  if (overview && envelope) draw();
});
document.querySelector(".skip").onclick = (e) => {
  e.preventDefault();
  if (overview) $("entries").showModal();
};

const standalonePoll = createProjectionPoll({
  root: $("paper-home"),
  read: pollPaper,
  clear: clearView,
  onHide() {
    pageTurn.finish();
    desktop.pause();
  },
});

function paperDemand() {
  const scope = parseRoute(overview);
  const sameRoom =
    areaKind(scope.type).route.ownedRoom && scope.agentId === route?.agentId;
  const reading = sameRoom && reader.paperReading();
  const page = ticket;
  const desktopRevision = desktop.revision;
  return paperSceneDemand(scope, reading, (value, signal) =>
    receivePaper(value, signal, page, reading, desktopRevision),
  );
}

function paperSceneDenied(scene, target) {
  return scene
    ? scene.capabilities.read === false
    : !usesPackagedPaperScene(target.type);
}

async function receivePaper(value, signal, page, reading, desktopRevision) {
  if (page !== ticket || signal?.aborted) return;
  const { paperProjection: paper, ...info } = value;
  if (!paper) throw Error("PAPER_PROJECTION_UNAVAILABLE");
  if (!overview || !envelope) return;
  if (paperSceneDenied(paper.scene, route)) {
    clearView("当前没有读取此空间的权限。");
    return;
  }
  if (
    (areaKind(route.type).route.ownedRoom &&
      paper.scene.identityGeneration !== envelope.identityGeneration) ||
    info.rosterRevision !== overview.rosterRevision
  ) {
    clearView("房间身份或居民列表已变化，请重新读取。");
    await refresh();
    return;
  }

  desktop.apply(paper.desktop, desktopRevision);

  const lostWrite =
    envelope.capabilities.write &&
    paper.scene &&
    !paper.scene.capabilities.write;
  if (lostWrite) {
    envelope.capabilities = paper.scene.capabilities;
    layout.load(envelope);
    setEditing(false);
    layout.editor();
  }

  const presentationChanged = JSON.stringify(info) !== JSON.stringify(overview);
  const residentsChanged =
    JSON.stringify(info.habitatResidents) !==
    JSON.stringify(overview.habitatResidents);
  overview = info;
  $("habitat-open").hidden = !info.habitatResidents?.length;
  if (residentsChanged && reader.action === "habitat") openReader("habitat");
  if (paper.content && reading) await reading.receive(paper.content, signal);
  if (page !== ticket || signal?.aborted) return;

  const layoutChanged =
    layout.canReload && paper.scene && paper.scene.revision !== sceneRevision;
  if (layoutChanged) {
    const next = await api(sceneURL(route), undefined, undefined, signal);
    if (page !== ticket || signal?.aborted || !layout.canReload) return;
    if (
      next.capabilities.read === false ||
      next.identityGeneration !== envelope.identityGeneration ||
      next.rosterRevision !== overview.rosterRevision
    ) {
      clearView("房间身份或居民列表已变化，请重新读取。");
      return;
    }
    sceneRevision = paper.scene.revision;
    envelope = next;
    layout.load(next);
  }
  if (presentationChanged || layoutChanged) {
    const { scrollX, scrollY } = window;
    draw();
    layout.editor();
    window.scrollTo(scrollX, scrollY);
  }
}

async function pollPaper(signal) {
  if (!overview || !envelope) return refresh(false, signal);
  const result = await api(
    "/api/home/overview",
    undefined,
    undefined,
    signal,
    standalonePoll,
  );
  if (!signal.aborted) standalonePoll.renew();
  await standalonePoll.accept(result);
}

if (standalonePoll) {
  standalonePoll.registerPaper(paperDemand);
  standalonePoll.refresh().then(() => {
    if (!overview) return;
    const action = readHomeBookmark(route);
    if (action === "edit") {
      if (!$("edit-toggle").disabled) $("edit-toggle").click();
    } else if (action) openReader(action);
  });
}

$("desktop-open").onclick = () => {
  $("menu").close();
  openReader("desktop");
};

$("habitat-open").onclick = () => {
  $("menu").close();
  openReader("habitat");
};
$("social-open").onclick = () => {
  $("menu").close();
  openReader("social");
};
