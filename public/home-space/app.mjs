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
  hallPageSize,
  parseRoute,
  readHomeBookmark,
  sceneURL,
  visitHomeLocation,
  watchHomeRoute,
} from "./home-router.mjs";
import { createTemplate } from "../home-preview/templates.mjs";
import { makeScene } from "../home-preview/scene.mjs";
import { paperElement as el } from "../home-preview/paper-board.mjs";
import { renderBookScene, createPageTurn, turnDirection } from "./book.mjs";
const pageTurn = createPageTurn(document.getElementById("stage"));
const $ = (id) => document.getElementById(id),
  mobile = matchMedia("(max-width:640px)");
const astralMode = $("astral-home")?.hidden === false;
let astralFacility;
let overview = null,
  envelope = null,
  sceneRevision,
  draft = null,
  route = null,
  dirty = false,
  editing = false,
  blocked = false,
  selection = "",
  ticket = 0,
  toastTimer,
  pending = null;

const access = createHomeApi({
  onInvalid: invalidateAccess,
  onIdentityChanged: clearView,
});
const { api } = access;
const desktop = createDesktopControls({ api, toast });
const router = createHomeRouter({
  current: () => ({ route, overview }),
  canLeave: () => canLeaveHome(dirty),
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
    place: astralFacility?.place,
    facility: astralFacility?.facility,
    poll: activePoll,
    viewRevision: () => ticket,
    invalidateIdentity: () => clearView("房间身份已变化，请重新读取。"),
    closeReader: () => reader.close(),
    visit: visitHomeLocation,
  }),
  onClose(focus) {
    if (astralMode) finishAstralFacility();
    else if (focus?.isConnected && focus.getClientRects().length) focus.focus();
    else if (overview) $("entry-toggle").focus();
  },
});

function button(text, fn) {
  const n = el("button", "", text);
  n.type = "button";
  n.onclick = fn;
  return n;
}
function toast(text) {
  $("toast").textContent = text;
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("show"), 3500);
}
function resetScene() {
  access.reset();
  ticket++;
  overview = null;
  envelope = null;
  sceneRevision = undefined;
  draft = null;
  pending = null;
  dirty = false;
  blocked = false;
  editing = false;
}

function clearView(message = "登录或连接需要重新验证。") {
  standalonePoll?.reset();
  if (astralFacility) finishAstralFacility(message);
  else {
    reader.disposeReader({ close: true });
    resetScene();
  }
  pageTurn.clear();
  for (const id of ["entries", "menu"]) if ($(id).open) $(id).close();
  $("editor").hidden = true;
  document.body.classList.remove("editing");
  $("home-tools").hidden = true;
  $("desktop-controls").hidden = true;
  desktop.reset();
  $("stage").inert = false;
  for (const id of [
    "stage",
    "scene-actions",
    "pagination",
    "object-editor",
    "object-strip",
    "object-select",
  ])
    $(id).replaceChildren();
  for (const id of [
    "title",
    "subtitle",
    "folio",
    "layout-status",
    "selected-object",
    "save-status",
  ])
    $(id).textContent = "";
  $("home-content").hidden = true;
  $("gate").hidden = false;
  $("gate").querySelector("p").textContent = message;
}
function invalidateAccess(message) {
  const onInvalid = astralFacility?.onInvalid;
  clearView(message);
  onInvalid?.();
}

function template(r = route) {
  const { residentsPerPage, hotspotOverrides } = areaKind(r.type).route.paper;
  const residents = residentsPerPage
    ? overview.residents.map(({ id }) => id)
    : null;
  const result = createTemplate(
    r.type,
    residents ? residents.length : hallPageSize,
    r.page || 1,
    residents,
  );
  if (hotspotOverrides) Object.assign(result.hotspots, hotspotOverrides);
  return result;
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
    node.classList.toggle("selected-piece", selection === o.id);
    node.tabIndex = 0;
    node.setAttribute("role", "button");
    node.setAttribute("aria-label", `布置${catalog[o.asset].name}`);
    const choose = (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      selection = o.id;
      editor();
      draw();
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
function drawAstralFurniture() {
  const { preview, action } = astralFacility;
  if (action !== "edit") return;
  const writable = envelope.capabilities.write === true;
  $("editor").hidden = !writable;
  $("astral-furniture-status").textContent = writable
    ? ""
    : "这间房由房主自主布置。这里可以查看当前摆设。";
  $("layout-status").textContent = blocked
    ? "布置已有变化，请重读后核对。"
    : dirty
      ? "正在试摆，记得保存。"
      : "布置已收好。";
  $("save").disabled = !dirty || blocked;
  $("undo").disabled = dirty || blocked || envelope.layoutRevision === 0;
  preview(draft, overview);
}

function draw(direction = 0) {
  if (!overview || !envelope) return Promise.resolve();
  if (astralMode) return astralFacility && drawAstralFurniture();
  const t = template(),
    stage = $("stage"),
    page = el("div", "book-page"),
    face = el("div", "book-face"),
    scene = renderBookScene({
      template: t,
      scene: draft,
      mobile: mobile.matches,
      kind: route.type,
      onAction: act,
      label: actionLabel,
      decorate,
    });
  document.body.className = `palette-${draft.palette}`;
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
  $("editor").hidden = !editing || !envelope.capabilities.write;
  $("edit-toggle").hidden = !envelope.capabilities.write;
  $("edit-toggle").textContent =
    `${editing ? "收起布置" : "布置"}${dirty ? " · 未保存" : ""}`;
  $("edit-toggle").setAttribute("aria-expanded", String(editing));
  $("layout-status").textContent = blocked
    ? "布置已有变化，请重读后核对。"
    : dirty
      ? "正在试摆，记得保存。"
      : "布置已收好。";
  $("save").disabled = !dirty || blocked;
  $("undo").disabled = dirty || blocked || envelope.layoutRevision === 0;
  return pageTurn.show(page, direction);
}
function edit(key, value) {
  if (!envelope?.capabilities.write) return;
  pending = null;
  const p = (draft.objects[selection] ||= {});
  p[key] = value;
  dirty = true;
  draw();
}
function editor() {
  if (!envelope?.capabilities.write) return;
  const t = template(),
    select = $("object-select");
  select.replaceChildren();
  for (const o of t.objects) {
    const label = o.id.startsWith("door-")
      ? `房门 · ${name(o.id.slice(5))}`
      : o.id.startsWith("sign-")
        ? `门牌 · ${name(o.id.slice(5))}`
        : catalog[o.asset].name;
    const opt = el("option", "", label);
    opt.value = o.id;
    select.append(opt);
  }
  if (!t.objects.some((o) => o.id === selection))
    selection = t.objects[0]?.id || "";
  select.value = selection;
  const strip = $("object-strip");
  strip.replaceChildren();
  for (const object of t.objects) {
    const asset = catalog[draft.objects[object.id]?.asset || object.asset];
    const choice = button("", () => {
      selection = object.id;
      editor();
      draw();
      strip
        .querySelector(`[data-object="${CSS.escape(object.id)}"]`)
        ?.focus({ preventScroll: true });
    });
    choice.dataset.object = object.id;
    choice.setAttribute("aria-label", `选择${asset.name}`);
    choice.setAttribute("aria-pressed", String(selection === object.id));
    const art = el("img");
    art.src = paperAssetUrl(asset);
    art.alt = "";
    art.loading = "lazy";
    art.decoding = "async";
    art.width = 60;
    art.height = 42;
    choice.append(art, el("span", "", asset.name));
    strip.append(choice);
  }
  $("palette").value = draft.palette;
  editorFields();
}
function editorFields() {
  const root = $("object-editor");
  root.replaceChildren();
  const o = template().objects.find((o) => o.id === selection);
  if (!o) return;
  $("selected-object").textContent =
    catalog[draft.objects[o.id]?.asset || o.asset].name;
  const p = draft.objects[o.id] || {};
  const l = el("label", "", "款式"),
    s = el("select");
  s.id = "asset-variant";
  for (const id of o.variants) {
    const opt = el("option", "", catalog[id].name);
    opt.value = id;
    s.append(opt);
  }
  s.value = p.asset || o.asset;
  s.onchange = () => edit("asset", s.value);
  l.append(s);
  root.append(l);
  for (const [key, title, min, max, step, def] of [
    ["dx", "横向偏移", -6, 6, 1, 0],
    ["dy", "纵向偏移", -5, 5, 1, 0],
    ["scale", "大小", 0.8, 1.15, 0.05, 1],
    ["z", "前后层级", 1, 8, 1, o.z],
  ]) {
    const label = el("label", "", title),
      input = el("input"),
      out = el("output", "", String(p[key] ?? def));
    input.type = "range";
    input.min = min;
    input.max = max;
    input.step = step;
    input.value = p[key] ?? def;
    input.setAttribute("aria-label", title);
    input.oninput = () => {
      out.value = input.value;
      edit(key, Number(input.value));
    };
    label.append(input, out);
    root.append(label);
  }
  for (const [key, title] of [
    ["hidden", "隐藏这张纸片"],
    ["flip", "水平镜像"],
  ]) {
    const label = el("label", "check"),
      input = el("input");
    input.type = "checkbox";
    input.checked = !!p[key];
    input.setAttribute("aria-label", title);
    input.onchange = () => edit(key, input.checked);
    label.append(input, document.createTextNode(title));
    root.append(label);
  }
}
async function refresh(animate = false, signal, projectedPaper) {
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
    const result =
      projectedPaper?.overview ??
      (await api(
        "/api/home/overview",
        undefined,
        undefined,
        signal,
        standalonePoll,
      ));
    const { paperProjection: paper = projectedPaper, ...info } = standalonePoll
      ? result.value
      : result;
    if (request !== ticket || signal?.aborted) return;
    const nextRoute = astralFacility?.route ?? parseRoute(info);
    if (paper && paperSceneDenied(paper.scene, nextRoute)) {
      clearView("当前没有读取此空间的权限。");
      return;
    }
    desktop.apply(paper?.desktop);
    const next =
      !astralMode && usesPackagedPaperScene(nextRoute.type)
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
    draft = structuredClone(next.layout);
    dirty = false;
    blocked = false;
    pending = null;
    access.pinCredential();
    if (standalonePoll) {
      await standalonePoll.accept(result, { paper: false });
      standalonePoll.renew();
    }
    if (astralFacility) {
      const action = astralFacility.action;
      $("stage").inert = false;
      $("editor").inert = false;
      $("editor-more").open = false;
      $("save-status").textContent = "";
      draw();
      if (action === "edit") editor();
      else if (!reader.action) openReader(action);
      return;
    }
    $("gate").hidden = true;
    $("home-content").hidden = false;
    $("home-tools").hidden = false;
    $("desktop-controls").hidden = false;
    if (animate || !next.capabilities.write) editing = false;
    $("editor-more").open = false;
    const drawing = draw(animate ? turnDirection(oldRoute, nextRoute) : 0);
    editor();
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
      activePoll()?.failed(error, () => refresh(animate));
    }
  }
}
async function save(undo = false) {
  if (!envelope?.capabilities.write || blocked) return;
  const start = ticket;
  pending ||= {
    requestId: crypto.randomUUID(),
    expectedRevision: envelope.layoutRevision,
    rosterRevision: envelope.rosterRevision,
    ...(undo
      ? { undoRevision: envelope.layoutRevision - 1 }
      : { layout: structuredClone(draft) }),
  };
  $("save").disabled = true;
  $("undo").disabled = true;
  try {
    await api(sceneURL(route), pending, "PUT");
    if (start !== ticket) return;
    pending = null;
    if (astralFacility) astralFacility.modified = true;
    await refresh();
    const message = undo ? "已生成撤销后的新版本。" : "布置已保存。";
    if (astralFacility) $("astral-furniture-status").textContent = message;
    else toast(message);
  } catch (e) {
    if (start !== ticket) return;
    if (
      [
        "HOME_REVISION_CONFLICT",
        "HOME_ROSTER_CONFLICT",
        "HOME_REQUEST_CONFLICT",
      ].includes(e.code)
    )
      blocked = true;
    else if (e.code) pending = null;
    $("save-status").textContent = e.message;
    draw();
  }
}
function finishAstralFacility(message) {
  if (!astralFacility) return;
  const current = astralFacility;
  reader.disposeReader({ close: true });
  astralFacility = undefined;
  current.unregister();
  resetScene();
  $("editor").hidden = true;
  $("astral-furniture-content").replaceChildren($("editor"));
  if ($("astral-furniture").open) $("astral-furniture").close();
  current.onClose({ message, modified: current.modified });
}

export function openAstralFacility({
  place,
  action,
  projection,
  preview,
  facility,
  onClose,
  onInvalid,
}) {
  if (!astralMode || astralFacility) return;
  const route = {
    type: areaKind(place.kind).openParams.sceneType,
    agentId: place.ownerAgentId,
    page: 1,
  };
  const current = {
    route,
    action,
    preview,
    facility,
    place,
    onClose,
    onInvalid,
    projection,
  };
  astralFacility = current;
  current.unregister = projection.registerPaper(paperDemand);
  if (action === "edit") {
    $("astral-furniture-status").textContent = "正在读取当前布置…";
    $("astral-furniture").showModal();
  } else reader.prepare(action);
  void projection.refresh();
  return () => {
    if (astralFacility === current) finishAstralFacility();
  };
}

function openReader(action) {
  if (overview && envelope && !$("stage").inert) reader.open(action);
}

$("brand-home").onclick = (e) => {
  e.preventDefault();
  if (overview) act("living");
};
$("paper-world").onclick = $("console-return").onclick = (event) => {
  if (!canLeaveHome(dirty)) event.preventDefault();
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
$("editor-close").onclick = () => {
  if (astralMode) requestFurnitureClose();
  else setEditing(false);
};
$("editor-more").addEventListener("click", (event) => {
  if (event.target.closest("button")) {
    $("editor-more").open = false;
    $("editor-more").querySelector("summary").focus({ preventScroll: true });
  }
});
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
$("palette").onchange = () => {
  draft.palette = $("palette").value;
  if (route.type === "room") draft.paletteSelected = true;
  dirty = true;
  pending = null;
  draw();
};
$("object-select").onchange = () => {
  selection = $("object-select").value;
  editor();
  draw();
};
$("save").onclick = () => save();
$("undo").onclick = () => save(true);
$("reset").onclick = () => {
  draft = { ...makeScene(template(), route.type), kind: "scene-layout" };
  dirty = true;
  pending = null;
  draw();
  editor();
};
$("discard").onclick = $("refresh").onclick = () => {
  if (!dirty || confirm("放弃尚未保存的草稿并重读？")) {
    if ($("menu").open) $("menu").close();
    refresh();
  }
};
$("retry").onclick = () => refresh();
$("gate-hall").onclick = () => {
  if (location.hash === "#hall/1") refresh();
  else location.hash = "hall/1";
};
if (!astralMode)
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

const standalonePoll = astralMode
  ? null
  : createProjectionPoll({
      root: $("paper-home"),
      read: pollPaper,
      clear: clearView,
      onHide() {
        pageTurn.finish();
        desktop.pause();
      },
    });

function activePoll() {
  return astralFacility?.projection ?? standalonePoll;
}

function paperDemand() {
  const scope = astralFacility?.route ?? parseRoute(overview);
  const params = new URLSearchParams({ paperType: scope.type });
  const { ownedRoom } = areaKind(scope.type).route;
  const sameRoom = ownedRoom && scope.agentId === route?.agentId;
  const reading = sameRoom && reader.paperReading();
  if (ownedRoom) params.set("paperOwner", scope.agentId);
  if (reading) params.set("paperReader", reading.action);
  const page = ticket;
  const desktopRevision = desktop.revision;
  return {
    params,
    receive: (value, signal) =>
      receivePaper(value, signal, page, reading, desktopRevision),
  };
}

function paperSceneDenied(scene, target) {
  return scene
    ? scene.capabilities.read === false
    : astralMode || !usesPackagedPaperScene(target.type);
}

async function receivePaper(value, signal, page, reading, desktopRevision) {
  if (page !== ticket || signal?.aborted) return;
  const { paperProjection: paper, ...body } = value;
  if (!paper) throw Error("PAPER_PROJECTION_UNAVAILABLE");
  const info = astralFacility ? paper.overview : body;
  if (!overview || !envelope) {
    if (astralFacility) await refresh(false, signal, paper);
    return;
  }
  if (paperSceneDenied(paper.scene, route)) {
    clearView("当前没有读取此空间的权限。");
    return;
  }
  if (
    (areaKind(route.type).route.ownedRoom &&
      paper.scene.identityGeneration !== envelope.identityGeneration) ||
    info.rosterRevision !== overview.rosterRevision
  ) {
    const inWorld = astralMode;
    clearView("房间身份或居民列表已变化，请重新读取。");
    if (!inWorld) await refresh();
    return;
  }

  desktop.apply(paper.desktop, desktopRevision);

  const lostWrite =
    envelope.capabilities.write &&
    paper.scene &&
    !paper.scene.capabilities.write;
  if (lostWrite) {
    envelope.capabilities = paper.scene.capabilities;
    pending = null;
    dirty = false;
    draft = structuredClone(envelope.layout);
    if (astralFacility?.action === "edit") {
      finishAstralFacility("当前没有修改此空间的权限。");
      return;
    }
    setEditing(false);
    editor();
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
    !dirty && paper.scene && paper.scene.revision !== sceneRevision;
  if (layoutChanged) {
    const next = await api(sceneURL(route), undefined, undefined, signal);
    if (page !== ticket || signal?.aborted || dirty) return;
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
    draft = structuredClone(next.layout);
  }
  if (presentationChanged || layoutChanged) {
    const { scrollX, scrollY } = window;
    draw();
    editor();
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

function requestFurnitureClose() {
  if (dirty && !confirm("放弃尚未保存的布置并返回场景？")) return;
  finishAstralFacility();
}

if (astralMode) {
  const shell = $("astral-home");
  $("reader").classList.add("astral-dialog", "astral-room-reader");
  shell.append($("reader"), $("toast"));
  $("astral-furniture-content").append($("editor"));
  $("astral-close-furniture").onclick = requestFurnitureClose;
  $("astral-furniture").addEventListener("cancel", (event) => {
    event.preventDefault();
    requestFurnitureClose();
  });
}
