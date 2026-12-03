import { openHabitat } from "./habitat.js";
import { createSocialView } from "./social.mjs";
import { decorateSceneObject } from "./scene-decoration.mjs";
import { catalog, paperAssetUrl } from "../home-preview/catalog.mjs";
import {
  createProjectionPoll,
  projectionAccessDenied,
} from "./projection-poll.mjs";
import { createTemplate } from "../home-preview/templates.mjs";
import { makeScene } from "../home-preview/scene.mjs";
import { paperElement as el } from "../home-preview/paper-board.mjs";
import { renderBookScene, createPageTurn, turnDirection } from "./book.mjs";
import {
  renderGuide,
  renderBoardPreferences,
  renderGiftShelf,
} from "./interiors.mjs";
const pageTurn = createPageTurn(document.getElementById("stage"));
const $ = (id) => document.getElementById(id),
  mobile = matchMedia("(max-width:640px)");
const astralMode = $("astral-home")?.hidden === false;
let astralFacility;
let closeStoryLibrary;
const labels = {
  living: "返回客厅",
  study: "去书房",
  "write-story": "写书",
  "read-story": "读书",
  hall: "去房间走廊",
  back: "返回走廊",
  board: "打开留言板",
  guide: "翻开参观小册",
  intro: "查看介绍卡",
  works: "查看作品展示",
  letters: "查看往来信件",
};
const pages = {
  living: {
    folio: "01",
    title: "客厅",
    chapter: "第 一 页",
    corner: ["去书房", "study"],
  },
  study: {
    folio: "02",
    title: "书房",
    chapter: "第 二 页",
    corner: ["去走廊", "hall"],
    back: ["← 客厅", "living"],
  },
  hall: {
    folio: "03",
    title: "走廊",
    chapter: "第 三 页",
    corner: ["回书房", "study"],
    back: ["← 书房", "study"],
  },
  room: {
    folio: "04",
    chapter: "第 四 页",
    corner: ["回走廊", "back"],
    back: ["← 走廊", "back"],
  },
};
const hints = {
  HOME_REVISION_CONFLICT:
    "布局已有新版本，请重读后核对，旧草稿没有覆盖新布置。",
  HOME_ROSTER_CONFLICT: "居民列表已变化，请重读后再布置。",
  HOME_REQUEST_CONFLICT: "这个保存请求与已处理的内容不同，请重读后再操作。",
  HOME_LAYOUT_BOUNDS: "部分纸片超出纸板，请缩小或调整位置。",
  HOME_LAYOUT_OVERLAP: "家具重叠过多，请调整位置。",
  HOME_SCENE_INVALID: "布置不符合素材或配置规则。",
  HOME_ITEM_CONFLICT: "条目已变化，请重新读取后核对。",
  HOME_IDENTITY_CHANGED: "房间身份已变化，请重新读取。",
  HOME_WRITE_DENIED: "当前没有修改此空间的权限。",
  HOME_ROOM_NOT_FOUND: "房间已不存在，请返回走廊。",
  UPDATE_IN_PROGRESS: "服务维护中，请稍后重试。",
};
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
  epoch = 0,
  projectionCredential,
  toastTimer,
  returnHall = null,
  lastFocus = null,
  readerAction = "",
  boardView = null,
  socialView = null,
  pending = null,
  contentTimer,
  contentDeadline,
  contentRevision,
  contentTicket = 0;
let desktopState = null,
  desktopRequest = 0,
  desktopTimer,
  desktopChanging = false;
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
function button(text, fn) {
  const n = el("button", "", text);
  n.type = "button";
  n.onclick = fn;
  return n;
}
function token() {
  try {
    return sessionStorage.getItem("qq-unified-token") || "";
  } catch {
    return "";
  }
}
function toast(text) {
  $("toast").textContent = text;
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("show"), 3500);
}
function clearView(message = "登录或连接需要重新验证。") {
  epoch++;
  ticket++;
  standalonePoll?.reset();
  projectionCredential = undefined;
  overview = null;
  envelope = null;
  sceneRevision = undefined;
  draft = null;
  pending = null;
  dirty = false;
  blocked = false;
  closeHabitat?.();
  resetContentLease();
  socialView?.close();
  socialView = null;
  boardView?.close();
  boardView = null;
  if ($("reader").open) $("reader").close();
  if (astralMode && $("astral-furniture").open) $("astral-furniture").close();
  if (astralFacility) finishAstralFacility(message);
  readerAction = "";
  pageTurn.clear();
  for (const id of ["entries", "menu"]) if ($(id).open) $(id).close();
  editing = false;
  $("editor").hidden = true;
  document.body.classList.remove("editing");
  $("home-tools").hidden = true;
  $("desktop-controls").hidden = true;
  clearTimeout(desktopTimer);
  desktopRequest++;
  desktopState = null;
  desktopChanging = false;
  $("stage").inert = false;
  for (const id of [
    "stage",
    "scene-actions",
    "pagination",
    "reader-content",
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

async function api(url, body, method, signal, poll) {
  const startEpoch = epoch,
    credential = token();
  if (!credential) {
    invalidateAccess("请先在管理台登录，再返回小窝。");
    throw Error("UNAUTHORIZED");
  }
  if (projectionCredential && projectionCredential !== credential) {
    invalidateAccess("登录已变化，请重新读取。");
    throw Error("UNAUTHORIZED");
  }
  let result;
  try {
    const options = {
      method: method || (body === undefined ? "GET" : "POST"),
      headers: {
        "x-admin-token": credential,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: "no-store",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
        : AbortSignal.timeout(8000),
    };
    result = poll
      ? await poll.fetch(url, options)
      : { response: await fetch(url, options) };
  } catch {
    throw Error("连接中断，请重试。");
  }
  const { response } = result;
  if (startEpoch !== epoch || signal?.aborted) throw Error("HOME_VIEW_EXPIRED");
  if (projectionAccessDenied(response) || credential !== token()) {
    invalidateAccess("登录已失效或当前没有权限，请重新登录。");
    throw Error("UNAUTHORIZED");
  }
  if (response.status === 304) return result;
  const value = poll && response.ok ? result.value : await response.json();
  if (!response.ok) {
    if (
      method === undefined &&
      body === undefined &&
      ["HOME_IDENTITY_CHANGED", "HOME_ROOM_NOT_FOUND"].includes(value.error)
    )
      clearView(hints[value.error]);
    const e = Error(hints[value.error] || "请求失败，请重新读取后重试。");
    e.code = value.error;
    throw e;
  }
  return poll ? result : value;
}
function parseRoute(info = overview) {
  const parts = location.hash.slice(1).split("/");
  if (parts[0] === "room") {
    let id = "";
    try {
      id = decodeURIComponent(parts[1] || "");
    } catch {
      /* Invalid links never select another owner. */
    }
    return { type: "room", agentId: id };
  }
  if (parts[0] === "study")
    return {
      type: "study",
      focus: ["desk", "shelf"].includes(parts[1]) ? parts[1] : null,
    };
  if (parts[0] === "hall")
    return {
      type: "hall",
      page: Math.max(
        1,
        Math.min(
          info ? Math.ceil(info.residents.length / 3) || 1 : Infinity,
          Math.trunc(Number(parts[1]) || 1),
        ),
      ),
    };
  return { type: "living" };
}
function sceneURL(r) {
  return (
    "/api/home/scene?" +
    new URLSearchParams({
      type: r.type,
      ...(r.type === "room" ? { agentId: r.agentId } : {}),
    })
  );
}
function template(r = route) {
  const scene = createTemplate(
    r.type,
    r.type === "hall" ? overview.residents.length : 3,
    r.page || 1,
    r.type === "hall"
      ? overview.residents.map((resident) => resident.id)
      : null,
  );
  if (r.type === "living") scene.hotspots.door = "study";
  return scene;
}
function name(id) {
  return overview?.residents.find((r) => r.id === id)?.name || "房间已不存在";
}
function actionLabel(action) {
  return action.startsWith("room:")
    ? `进入 ${overview.residents[Number(action.slice(5)) - 1]?.name || "住户"} 的房间`
    : labels[action];
}
function navigate(hash) {
  if (`#${hash}` === location.hash) return;
  if (dirty && !confirm("离开后会放弃尚未保存的草稿，继续吗？")) return;
  if (route?.type === "hall" && hash.startsWith("room/"))
    returnHall = {
      hash: `#hall/${route.page}`,
      y: scrollY,
      id: decodeURIComponent(hash.slice(5)),
    };
  location.hash = hash;
}
function act(action) {
  if ($("entries").open) $("entries").close();
  if (["living", "study", "hall"].includes(action))
    navigate(action === "hall" ? "hall/1" : action);
  else if (action === "write-story" || action === "read-story")
    location.assign(
      "/home-space/stories/" +
        (action === "read-story" ? "?shelf=library" : ""),
    );
  else if (action === "back") {
    const at = overview.residents.findIndex((r) => r.id === route.agentId);
    navigate(`hall/${Math.max(1, Math.floor(at / 3) + 1)}`);
  } else if (action.startsWith("room:")) {
    const r = overview.residents[Number(action.slice(5)) - 1];
    if (r) navigate("room/" + encodeURIComponent(r.id));
  } else openReader(action);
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
  const {
    chapter,
    title: roomTitle,
    corner: nextPage,
    folio,
    back,
  } = pages[route.type];
  const title = roomTitle || `${name(route.agentId)} 的房间`;
  const heading = el("div", "book-heading");
  heading.append(el("span", "", chapter), el("h2", "", title));
  const corner = button(nextPage[0], () => act(nextPage[1]));
  corner.className = "page-corner";
  corner.setAttribute("aria-label", `翻页${corner.textContent}`);
  face.append(scene, heading, corner);
  page.append(face);
  if (route.type === "hall" && !overview.residents.length) {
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
  for (const type of ["living", "study", "hall"]) {
    const active =
      route.type === type || (type === "hall" && route.type === "room");
    if (active) $("bookmark-" + type).setAttribute("aria-current", "page");
    else $("bookmark-" + type).removeAttribute("aria-current");
  }
  $("page-back").hidden = !back;
  $("page-back").textContent = back?.[0] || "";
  $("page-back").onclick = back ? () => act(back[1]) : null;
  $("subtitle").textContent =
    route.type === "hall"
      ? `${overview.residents.length} 位居民 · 离线也保留房间`
      : route.type === "room"
        ? "房间由主人格布置，介绍和作品只展示主人格明确发布的文字。"
        : overview.boardEnabled
          ? "翻翻留言，再去走廊逛一逛。"
          : "留言板对角色暂未开放；管理员仍可浏览和管理。";
  const nav = $("scene-actions");
  nav.replaceChildren();
  const actions =
    route.type === "living"
      ? ["board", "guide", "study"]
      : route.type === "study"
        ? ["write-story", "read-story", "living", "hall"]
        : route.type === "hall"
          ? ["study", ...new Set(Object.values(t.hotspots))]
          : ["back", "living", "intro", "works", "letters"];
  actions.forEach((a) => nav.append(button(actionLabel(a), () => act(a))));
  $("pagination").replaceChildren();
  if (route.type === "hall" && overview.residents.length > 3) {
    const max = Math.max(1, Math.ceil(overview.residents.length / 3)),
      prev = button("← 上一段走廊", () => navigate(`hall/${route.page - 1}`)),
      next = button("下一段走廊 →", () => navigate(`hall/${route.page + 1}`));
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
    oldFocus = returnHall;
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
    if (paper?.desktop && !desktopChanging) applyDesktopStatus(paper.desktop);
    const next =
      nextRoute.type === "study" && !astralMode
        ? {
            rosterRevision: info.rosterRevision,
            layout: makeScene(template(nextRoute), "study"),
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
    projectionCredential = token();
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
      else if (!readerAction) openReader(action);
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
    if (oldRoute?.type === "room" && oldFocus?.hash === location.hash) {
      document
        .querySelector(`[data-instance="${CSS.escape("door-" + oldFocus.id)}"]`)
        ?.focus({ preventScroll: true });
      window.scrollTo(0, oldFocus.y);
    } else if (nextRoute.type === "study" && nextRoute.focus) {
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
      activePoll()?.failed(() => refresh(animate));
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
const roomReaders = ["intro", "works", "gifts"];

function resetContentLease() {
  clearTimeout(contentTimer);
  contentDeadline = undefined;
  contentRevision = undefined;
  contentTicket++;
  if (roomReaders.includes(readerAction)) activePoll()?.forget();
}

function expireContent() {
  resetContentLease();
  $("reader-content").replaceChildren(
    el(
      "p",
      "",
      readerAction === "gifts"
        ? "展示验证已到期，连接恢复后重新读取。"
        : "内容验证已到期，已隐藏旧正文；连接恢复后重新读取。",
    ),
  );
}

function contentExpired() {
  if (contentDeadline === undefined || Date.now() < contentDeadline)
    return false;
  expireContent();
  return true;
}

function renewContent() {
  clearTimeout(contentTimer);
  contentDeadline = Date.now() + 15000;
  contentTimer = setTimeout(expireContent, 15000);
}

function renderContentCard(item, proof, value) {
  const card = el("section", "home-text-card");
  card.dataset.slot = item.slot;
  card.dataset.revision = String(item.itemRevision);
  card.dataset.proof = proof;
  card.append(
    el(
      "h3",
      "",
      item.visible
        ? item.title
        : item.slot === "tagline"
          ? "门牌短语"
          : item.slot === "intro"
            ? "介绍卡"
            : `作品 ${item.slot.slice(5)}`,
    ),
  );
  card.append(
    el(
      "p",
      "home-text",
      item.visible
        ? item.body
        : item.state === "hidden"
          ? "内容已被管理员隐藏。"
          : item.state === "retracted"
            ? "主人格已撤回此内容。"
            : "尚未展示文字。",
    ),
  );
  const management = el("details", "item-management");
  if (item.source)
    management.append(
      el(
        "p",
        "display-note",
        `来源：项目原稿 ${item.source.id} · 固定版本 ${item.source.revision}`,
      ),
    );
  management.append(
    el("summary", "", "管理这张纸"),
    el("small", "", `条目版本 ${item.itemRevision}`),
  );
  if (item.state === "published" || item.state === "hidden")
    management.append(
      button(
        item.state === "hidden" ? "解除隐藏限制（不恢复正文）" : "隐藏此内容",
        async () => {
          if (
            !confirm(
              item.state === "hidden"
                ? "解除后仍为空白，需要主人格重新选择发布，继续吗？"
                : "隐藏会清除当前展示正文，并阻止普通重发，继续吗？",
            )
          )
            return;
          redactContentCard(card);
          contentRevision = undefined;
          contentTicket++;
          try {
            await api(
              "/api/home/moderate?" +
                new URLSearchParams({ agentId: value.ownerAgentId }),
              {
                identityGeneration: value.identityGeneration,
                slot: item.slot,
                expectedItemRevision: item.itemRevision,
                requestId: crypto.randomUUID(),
                action: item.state === "hidden" ? "release" : "hide",
              },
            );
          } catch (e) {
            toast(e.message);
          }
          requestContent();
        },
      ),
    );
  card.append(management);
  return card;
}

function redactContentCard(card) {
  const details = card.querySelector("details");
  if (!details) return;
  card.dataset.expanded = String(details.open);
  card.style.minHeight = card.offsetHeight + "px";
  card.replaceChildren(el("p", "", "正在确认这张纸的当前版本…"));
}

function reconcileContent(root, value) {
  const bounds = root.getBoundingClientRect();
  const visible = [...root.querySelectorAll(".home-text-card")].filter(
    (card) => {
      const box = card.getBoundingClientRect();
      return box.top < bounds.bottom && box.bottom > bounds.top;
    },
  );
  const anchor =
    visible.find((card) => card.contains(document.activeElement)) ||
    visible.find((card) => card.querySelector(".home-text")?.scrollTop > 0) ||
    (root.scrollTop > 0 && visible[0]);
  const anchorTop = anchor && anchor.getBoundingClientRect().top;
  const cards = new Map();
  let notice;
  for (const child of root.children) {
    if (child.dataset.slot) cards.set(child.dataset.slot, child);
    else if (child.classList.contains("display-note")) notice = child;
  }
  for (const child of [...root.children])
    if (!child.dataset.slot && child !== notice) child.remove();
  if (value.publishing) {
    notice?.remove();
    notice = undefined;
  } else if (!notice) {
    notice = el("p", "display-note", "这里暂时安静，等主人放上新的文字。");
    root.prepend(notice);
  }
  const versions = new Map(
    value.slots.map(({ slot, revision }) => [slot, revision]),
  );
  let cursor =
    notice?.nextElementSibling ?? root.querySelector(".home-text-card");
  for (const item of value.items) {
    const previous = cards.get(item.slot);
    cards.delete(item.slot);
    const proof = versions.get(item.slot);
    if (
      previous &&
      previous.dataset.proof === proof &&
      !Object.hasOwn(previous.dataset, "expanded")
    ) {
      cursor = previous.nextElementSibling;
      continue;
    }
    const card = renderContentCard(item, proof, value);
    if (previous) {
      card.querySelector("details").open =
        previous.querySelector("details")?.open ??
        previous.dataset.expanded === "true";
      previous.replaceWith(card);
    } else root.insertBefore(card, cursor);
    cursor = card.nextElementSibling;
  }
  for (const card of cards.values()) card.remove();
  if (anchor?.isConnected)
    root.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
}

function contentBelongs(value, owner, action) {
  return (
    value.ownerAgentId === owner &&
    value.reader === action &&
    value.identityGeneration === envelope.identityGeneration
  );
}

async function loadContent(signal) {
  const request = ++contentTicket;
  const page = ticket;
  const owner = route.agentId;
  const action = readerAction;
  const value = await api(
    "/api/home/content?" +
      new URLSearchParams({ agentId: owner, reader: action }),
    undefined,
    undefined,
    signal,
  );
  if (
    request !== contentTicket ||
    page !== ticket ||
    signal?.aborted ||
    !$("reader").open ||
    contentExpired()
  )
    return;
  if (!contentBelongs(value, owner, action)) {
    clearView("房间身份已变化，请重新读取。");
    return;
  }

  const root = $("reader-content");
  if (action === "gifts") renderGiftShelf(root, value.giftShelf);
  else reconcileContent(root, value);
  contentRevision = value.revision;
  renewContent();
}

function requestContent() {
  const owner = route.agentId;
  const action = readerAction;
  const active = () =>
    $("reader").open && readerAction === action && route.agentId === owner;
  void loadContent().catch(() => {
    if (active()) activePoll()?.failed(requestContent);
  });
}

async function receiveContent(proof, signal) {
  if (!contentBelongs(proof, route.agentId, readerAction) || contentExpired())
    return;
  const root = $("reader-content");
  const cards = [...root.querySelectorAll(".home-text-card")];
  const versions = new Map(
    proof.slots.map(({ slot, revision }) => [slot, revision]),
  );
  const matches = ({ dataset }) =>
    !Object.hasOwn(dataset, "expanded") &&
    versions.get(dataset.slot) === dataset.proof;
  if (
    proof.revision === contentRevision &&
    cards.length === versions.size &&
    cards.every(matches)
  ) {
    renewContent();
    return;
  }
  for (const card of cards) if (!matches(card)) redactContentCard(card);
  if (readerAction === "gifts") root.replaceChildren();
  await loadContent(signal);
}

function renderDesktopControls(loading = false) {
  const toggle = $("desktop-toggle"),
    reopen = $("desktop-reopen");
  const link = $("desktop-world-room");
  link.hidden = !desktopState?.worldDoor;
  if (!link.hidden)
    link.textContent = `管理员房间 · ${desktopState.worldDoor.online ? "在线" : "离线"} · ${desktopState.residentCount} 人`;
  toggle.disabled = desktopChanging || loading;
  toggle.textContent = desktopState
    ? desktopState.enabled
      ? "关闭桌面小窝"
      : "开启桌面小窝"
    : loading
      ? "桌面小窝"
      : "重试读取桌面小窝";
  toggle.dataset.enabled = String(desktopState?.enabled === true);
  reopen.hidden =
    !desktopState?.enabled ||
    !desktopState.canLaunch ||
    desktopState.window === "open";
  reopen.disabled = desktopChanging || desktopState?.window === "opening";
  reopen.textContent =
    {
      opening: "打开中…",
      failed: "重试打开",
    }[desktopState?.window] ?? "打开窗口";
}

function applyDesktopStatus(status) {
  const { room, residentCount, ...state } = status;
  desktopState = {
    ...state,
    residentCount: room ? room.residents.length : residentCount,
  };
  renderDesktopControls();
}

async function refreshDesktopControls(enabled) {
  if (document.hidden && typeof enabled !== "boolean") return;
  clearTimeout(desktopTimer);
  const request = ++desktopRequest;
  const changing = typeof enabled === "boolean";
  desktopChanging = changing;
  renderDesktopControls(!changing && !desktopState);
  try {
    const next = await api(
      "/api/desktop-home",
      changing ? { enabled } : undefined,
    );
    if (request !== desktopRequest) return;
    if (
      changing ||
      (desktopState?.window === "opening" && next.window !== "opening")
    ) {
      toast(
        next.enabled
          ? {
              open: "桌面窗口已打开。",
              opening: "正在打开桌面窗口…",
              failed: "桌面窗口启动失败，可以再试一次。",
              idle: "桌面小窝已开启。",
            }[next.window]
          : "桌面小窝已关闭。",
      );
    }
    applyDesktopStatus(next);
  } catch (error) {
    if (changing && request === desktopRequest)
      toast(
        error.code === "DESKTOP_VISIT_UNAVAILABLE"
          ? "请先在管理台恢复运行，再打开桌面小窝。"
          : error.message,
      );
  } finally {
    if (request === desktopRequest) {
      desktopChanging = false;
      renderDesktopControls();
      if (!document.hidden && desktopState?.window === "opening")
        desktopTimer = setTimeout(() => void refreshDesktopControls(), 1000);
    }
  }
}

async function desktopSettings(root, ticket) {
  const active = () => readerAction === "desktop" && contentTicket === ticket;
  root.append(el("p", "", "正在读取桌面小窝设置…"));
  try {
    const current = await api("/api/config");
    if (!active()) return;
    const policy = current.config.desktopHome;
    const unified = current.desktopUnified === true;
    const form = el("form", "social-settings desktop-settings");
    const fields = [
      ["maxTurns", "共用回合上限", 1, 24],
      ["refreshMinutes", "额度补满间隔（分钟）", 0, 1440],
      ...(unified
        ? [["autonomyMinutes", "自主唤醒间隔（分钟）", 1, 1440]]
        : []),
    ];
    const inputs = {};
    for (const [key, title, min, max] of fields) {
      const label = el("label", "desktop-field", title);
      const input = document.createElement("input");
      input.type = "number";
      input.required = true;
      input.min = String(min);
      input.max = String(max);
      input.value = String(policy[key] ?? (key === "maxTurns" ? 6 : 10));
      label.append(input);
      inputs[key] = input;
      form.append(label);
    }
    form.append(
      el(
        "p",
        "social-notice",
        "你发新消息也会补满额度。间隔设为 0 时，由新消息补满。",
      ),
    );
    const { read, changed } = unified
      ? unifiedDesktopPermissions(form, policy)
      : legacyDesktopPermissions(form, current, policy);
    const status = el("p", "social-notice");
    status.setAttribute("role", "status");
    const save = el("button", "primary", "保存桌面设置");
    save.type = "submit";
    form.append(save, status);
    root.replaceChildren(form);
    let busy = false;
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (busy || !form.reportValidity()) return;
      const limits = {
        ...Object.fromEntries(
          Object.entries(inputs).map(([key, field]) => [
            key,
            field.valueAsNumber,
          ]),
        ),
        ...read(),
      };
      busy = true;
      const enabledFields = [...form.elements].filter(
        (field) => "disabled" in field && !field.disabled,
      );
      for (const field of enabledFields) field.disabled = true;
      status.textContent = "";
      try {
        const current = await api("/api/config");
        if (!active()) return;
        const existing = current.config.desktopHome;
        if (
          (current.desktopUnified === true) !== unified ||
          Object.keys(inputs).some((key) => existing[key] !== policy[key]) ||
          changed(existing)
        ) {
          await desktopSettings(root, ticket);
          if (active()) toast("桌面小窝设置已更新，请核对后再保存。");
          return;
        }
        await api(
          "/api/config",
          {
            config: {
              ...current.config,
              desktopHome: { ...existing, ...limits },
            },
            revision: current.revision,
          },
          "PUT",
        );
        if (active()) {
          await desktopSettings(root, ticket);
          if (active()) toast("桌面小窝设置已保存。");
        }
      } catch (error) {
        if (active()) status.textContent = error.message;
      } finally {
        busy = false;
        for (const field of enabledFields) field.disabled = false;
      }
    };
  } catch (error) {
    if (active()) root.replaceChildren(el("p", "", error.message));
  }
}

function unifiedDesktopPermissions(form, policy) {
  const label = el("label", "desktop-field", "允许观察整个桌面");
  const observe = document.createElement("input");
  observe.type = "checkbox";
  observe.checked = policy.observeDesktop === true;
  label.prepend(observe);
  form.append(
    label,
    el(
      "p",
      "social-notice",
      "所有在场角色可以按你的请求或自主查看全部显示器。操作窗口或网页请在桌面小窝中选择目标并授权。",
    ),
  );
  return {
    read: () => ({ observeDesktop: observe.checked }),
    changed: (existing) => existing.observeDesktop !== policy.observeDesktop,
  };
}

function legacyDesktopPermissions(form, current, policy) {
  function roleCheckboxes(title, enabled) {
    const group = el("fieldset", "desktop-tools");
    group.append(el("legend", "", title));
    const checkboxes = current.config.agents.map((agent) => {
      const label = el("label", "", agent.name);
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = agent.id;
      input.checked = enabled.includes(agent.id);
      label.prepend(input);
      group.append(label);
      return input;
    });
    form.append(group);
    return checkboxes;
  }
  const checkedRoles = (checkboxes) =>
    checkboxes.filter((input) => input.checked).map((input) => input.value);
  const roleInputs = roleCheckboxes("允许在桌面使用额外工具", policy.toolRoles);
  form.append(
    el(
      "p",
      "social-notice",
      "角色仍受自己的工具和文件权限约束。联系 QQ 由同角色的主人格审阅，再交给目标 QQ 会话。",
    ),
  );
  const bodyInputs = roleCheckboxes(
    "允许控制自己的桌宠",
    policy.bodyControlRoles,
  );
  const activityInputs = roleCheckboxes(
    "允许在场时自主活动",
    policy.activityRoles,
  );
  const interactionsLabel = el("label", "desktop-field", "启用桌宠互动");
  const interactionsEnabled = document.createElement("input");
  interactionsEnabled.type = "checkbox";
  interactionsEnabled.checked = policy.interactionsEnabled;
  interactionsLabel.prepend(interactionsEnabled);
  const preferencesGroup = el("fieldset", "social-budget");
  preferencesGroup.append(el("legend", "", "角色生活偏好"));
  const preferenceInputs = current.config.agents.map(({ id, name }) => {
    const preference = Object.hasOwn(policy.residentPreferences, id)
      ? policy.residentPreferences[id]
      : {};
    const group = el("fieldset", "desktop-tools");
    group.append(el("legend", "", name));
    const quietLabel = el("label", "desktop-field", "安静模式");
    const quiet = document.createElement("input");
    quiet.type = "checkbox";
    quiet.checked = preference.quiet === true;
    quietLabel.prepend(quiet);
    const cadenceLabel = el("label", "desktop-field", "自主活动间隔");
    const cadence = document.createElement("select");
    const defaultOption = el("option", "", "使用小窝默认间隔");
    defaultOption.value = "";
    cadence.append(defaultOption);
    for (let minutes = 2; minutes <= 30; minutes++) {
      const option = el("option", "", `${minutes} 分钟`);
      option.value = String(minutes);
      cadence.append(option);
    }
    cadence.value = preference.activityMinutes ?? "";
    cadenceLabel.append(cadence);
    group.append(quietLabel, cadenceLabel);
    preferencesGroup.append(group);
    return { id, quiet, cadence };
  });
  preferencesGroup.append(
    el(
      "p",
      "social-notice",
      "安静模式暂停该角色的自主活动。活动仍受每小时额度和休息时段限制。",
    ),
  );
  form.append(interactionsLabel);
  form.append(preferencesGroup);
  const perception = policy.publicPerception;
  const perceptionGroup = el("fieldset", "social-budget");
  perceptionGroup.append(el("legend", "", "公共感知与自主唤醒"));
  const perceptionLabel = el(
    "label",
    "desktop-field",
    "启用公共感知与自主唤醒",
  );
  const perceptionEnabled = document.createElement("input");
  perceptionEnabled.type = "checkbox";
  perceptionEnabled.checked = perception.enabled;
  perceptionLabel.prepend(perceptionEnabled);
  perceptionGroup.append(
    perceptionLabel,
    el(
      "p",
      "social-notice",
      "桌边发言对所有在场角色公开。自主活动与休息仍按角色设置。",
    ),
  );
  const advanced = el("details", "board-settings");
  advanced.append(el("summary", "", "高级设置"));
  const perceptionInputs = Object.fromEntries(
    Object.entries(current.desktopPublicFields ?? {}).map(
      ([key, [title, min, max]]) => {
        const label = el("label", "desktop-field", title);
        const input = document.createElement("input");
        input.type = "number";
        input.required = true;
        input.min = String(min);
        input.max = String(max);
        input.value = String(perception[key]);
        label.append(input);
        advanced.append(label);
        return [key, input];
      },
    ),
  );
  const cadenceLabel = el("label", "desktop-field", "公共活动节奏");
  const cadence = document.createElement("select");
  for (const [value, title] of [
    ["quiet", "安静"],
    ["normal", "正常"],
    ["clingy", "黏人"],
    ["custom", "自定义"],
  ]) {
    const option = el("option", "", title);
    option.value = value;
    option.disabled = value === "custom";
    cadence.append(option);
  }
  const presets = current.desktopPublicCadences;
  const syncCadence = () => {
    cadence.value =
      Object.entries(presets).find(([, values]) =>
        Object.entries(values).every(
          ([key, value]) => perceptionInputs[key].valueAsNumber === value,
        ),
      )?.[0] ?? "custom";
  };
  cadence.onchange = () => {
    if (cadence.value === "custom") return;
    for (const [key, value] of Object.entries(presets[cadence.value]))
      perceptionInputs[key].value = String(value);
  };
  for (const input of Object.values(perceptionInputs))
    input.addEventListener("input", syncCadence);
  syncCadence();
  cadenceLabel.append(cadence);
  perceptionGroup.append(cadenceLabel, advanced);
  form.append(perceptionGroup);
  const screenLabel = el("label", "desktop-field", "允许在本机授权看桌面");
  const screenEnabled = document.createElement("input");
  screenEnabled.type = "checkbox";
  screenEnabled.checked = policy.screenView.enabled;
  screenLabel.prepend(screenEnabled);
  const nativeLabel = el("label", "desktop-field", "允许在本机授权操作窗口");
  const nativeEnabled = document.createElement("input");
  nativeEnabled.type = "checkbox";
  nativeEnabled.checked = policy.nativeControl.enabled;
  nativeLabel.prepend(nativeEnabled);
  const browserLabel = el("label", "desktop-field", "允许在本机授权浏览网页");
  const browserEnabled = document.createElement("input");
  browserEnabled.type = "checkbox";
  browserEnabled.checked = policy.browserControl.enabled;
  browserLabel.prepend(browserEnabled);
  const observationLabel = el(
    "label",
    "desktop-field",
    "允许在本机授权自主观察窗口",
  );
  const observationEnabled = document.createElement("input");
  observationEnabled.type = "checkbox";
  observationEnabled.checked = policy.autonomousObservation;
  observationLabel.prepend(observationEnabled);
  form.append(screenLabel);
  form.append(nativeLabel, browserLabel, observationLabel);
  const legacyObservation = policy.observationRoles === undefined;
  const separateObservation = document.createElement("input");
  separateObservation.type = "checkbox";
  if (legacyObservation) {
    const separateLabel = el("label", "desktop-field", "使用独立观察角色名单");
    separateLabel.prepend(separateObservation);
    form.append(separateLabel);
  }
  const observationInputs = roleCheckboxes(
    "可获窗口观察授权的角色",
    policy.observationRoles ?? policy.activityRoles,
  );
  const initialObservationRoles = JSON.stringify(
    checkedRoles(observationInputs),
  );
  const updateObservationInputs = () => {
    for (const input of observationInputs)
      input.disabled = legacyObservation && !separateObservation.checked;
  };
  if (legacyObservation) {
    separateObservation.addEventListener("change", updateObservationInputs);
    updateObservationInputs();
    form.append(
      el(
        "p",
        "social-notice",
        "当前沿用自主活动角色。勾选后可以单独选择可观察的角色。",
      ),
    );
  }
  form.append(
    el(
      "p",
      "social-notice",
      "角色须获准自主活动和看屏。每次到访仍需在桌面小窝选定窗口或显示器。",
    ),
  );
  const displayLimits = policy.displayObservation;
  const displayInputs = {};
  for (const [key, title, max] of [
    ["minutes", "显示器观察授权时长（分钟）", 60],
    ["attempts", "显示器观察最多取图尝试次数", 12],
  ]) {
    const label = el("label", "desktop-field", title);
    const input = document.createElement("input");
    input.type = "number";
    input.required = true;
    input.min = "1";
    input.max = String(max);
    input.value = String(displayLimits[key]);
    displayInputs[key] = input;
    label.append(input);
    form.append(label);
  }
  const retentionLabel = el(
    "label",
    "desktop-field",
    "已保存观察摘要的保留期限",
  );
  const retention = document.createElement("select");
  for (let days = 1; days <= 30; days++) {
    const option = el("option", "", `${days} 天`);
    option.value = String(days);
    retention.append(option);
  }
  retention.value = String(policy.observationRetentionDays);
  retentionLabel.append(retention);
  form.append(retentionLabel);
  return {
    read() {
      const observationRoles = checkedRoles(observationInputs);
      const residentPreferences = { ...policy.residentPreferences };
      for (const { id, quiet, cadence } of preferenceInputs) {
        delete residentPreferences[id];
        if (quiet.checked || cadence.value)
          residentPreferences[id] = {
            ...(quiet.checked && { quiet: true }),
            ...(cadence.value && { activityMinutes: Number(cadence.value) }),
          };
      }
      return {
        interactionsEnabled: interactionsEnabled.checked,
        screenView: { enabled: screenEnabled.checked },
        publicPerception: {
          enabled: perceptionEnabled.checked,
          ...Object.fromEntries(
            Object.entries(perceptionInputs).map(([key, field]) => [
              key,
              field.valueAsNumber,
            ]),
          ),
        },
        residentPreferences,
        autonomousObservation: observationEnabled.checked,
        observationRetentionDays: Number(retention.value),
        displayObservation: {
          minutes: displayInputs.minutes.valueAsNumber,
          attempts: displayInputs.attempts.valueAsNumber,
        },
        ...((legacyObservation
          ? separateObservation.checked
          : JSON.stringify(observationRoles) !== initialObservationRoles) && {
          observationRoles,
        }),
        nativeControl: { enabled: nativeEnabled.checked },
        browserControl: { enabled: browserEnabled.checked },
        activityRoles: checkedRoles(activityInputs),
        bodyControlRoles: checkedRoles(bodyInputs),
        toolRoles: checkedRoles(roleInputs),
      };
    },
    changed: (existing) =>
      existing.interactionsEnabled !== policy.interactionsEnabled ||
      JSON.stringify(existing.publicPerception) !==
        JSON.stringify(perception) ||
      JSON.stringify(existing.residentPreferences) !==
        JSON.stringify(policy.residentPreferences) ||
      existing.screenView.enabled !== policy.screenView.enabled ||
      existing.autonomousObservation !== policy.autonomousObservation ||
      existing.displayObservation.minutes !== displayLimits.minutes ||
      existing.displayObservation.attempts !== displayLimits.attempts ||
      existing.observationRetentionDays !== policy.observationRetentionDays ||
      JSON.stringify(existing.observationRoles) !==
        JSON.stringify(policy.observationRoles) ||
      existing.nativeControl.enabled !== policy.nativeControl.enabled ||
      existing.browserControl.enabled !== policy.browserControl.enabled ||
      JSON.stringify(existing.activityRoles) !==
        JSON.stringify(policy.activityRoles) ||
      JSON.stringify(existing.bodyControlRoles) !==
        JSON.stringify(policy.bodyControlRoles) ||
      JSON.stringify(existing.toolRoles) !== JSON.stringify(policy.toolRoles),
  };
}

let closeHabitat;
function openStoryLibrary() {
  const root = $("reader-content");
  const surface = el("div", "story-surface astral-story-library");
  const nav = el("nav", "story-nav");
  nav.setAttribute("aria-label", "书架操作");
  const refresh = el("button", "refresh", "刷新书架");
  refresh.type = "button";
  refresh.dataset.action = "refresh";
  nav.append(refresh);
  const workspace = el("div", "", "正在打开故事会…");
  workspace.id = "story-workspace";
  const status = el("p");
  status.id = "story-status";
  status.setAttribute("role", "status");
  surface.append(nav, workspace, status);
  root.append(surface);
  const current = astralFacility;
  const active = () =>
    astralFacility === current && surface.isConnected && $("reader").open;
  async function load() {
    const loaded = await globalThis.loadOptionalModule(
      new URL("./stories.mjs", import.meta.url),
      { status, message: "暂时无法打开书架。", retry: load, active },
    );
    if (loaded) closeStoryLibrary = loaded.mountStories(surface);
    else if (active()) workspace.textContent = "";
  }
  void load();
}

function finishAstralFacility(message) {
  if (!astralFacility) return;
  const current = astralFacility;
  astralFacility = undefined;
  closeStoryLibrary?.();
  closeStoryLibrary = undefined;
  resetContentLease();
  socialView?.close();
  socialView = null;
  boardView?.close();
  boardView = null;
  readerAction = "";
  $("reader-content").replaceChildren();
  current.unregister();
  projectionCredential = undefined;
  ticket++;
  epoch++;
  overview = null;
  envelope = null;
  sceneRevision = undefined;
  draft = null;
  pending = null;
  dirty = false;
  blocked = false;
  editing = false;
  $("editor").hidden = true;
  $("astral-furniture-content").replaceChildren($("editor"));
  for (const dialog of [$("reader"), $("astral-furniture")])
    if (dialog.open) dialog.close();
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
    type: ["living", "hall", "room"].includes(place.kind)
      ? place.kind
      : "study",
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
  } else {
    $("reader").dataset.kind = action;
    $("reader-title").textContent = "正在读取…";
    $("reader-content").replaceChildren();
    $("reader").showModal();
  }
  void projection.refresh();
  return () => {
    if (astralFacility === current) finishAstralFacility();
  };
}

function openReader(action) {
  closeHabitat?.();
  if (!overview || !envelope || $("stage").inert) return;
  $("reader").dataset.kind = action;
  const dialog = $("reader");
  if (!astralMode && !dialog.open) lastFocus = document.activeElement;
  resetContentLease();
  readerAction = action;
  socialView?.close();
  socialView = null;
  boardView?.close();
  boardView = null;
  $("reader-content").replaceChildren();
  const shelfPages = $("shelf-pages");
  shelfPages.hidden = !["works", "gifts"].includes(action);
  shelfPages.replaceChildren();
  if (!shelfPages.hidden) {
    for (const [page, label] of [
      ["works", "作品"],
      ["gifts", "礼物"],
    ]) {
      const tab = button(label, () => {
        if (readerAction === page) return;
        openReader(page);
        shelfPages.querySelector('[aria-current="page"]')?.focus();
      });
      if (page === action) tab.setAttribute("aria-current", "page");
      shelfPages.append(tab);
    }
  }
  $("reader-title").textContent = {
    habitat: "居民所在地",
    board: "客厅留言板",
    guide: "参观小册",
    intro: "介绍卡",
    works: "作品展示",
    gifts: "礼物展示",
    social: "往来管理",
    desktop: "桌面小窝设置",
    letters: `${name(route.agentId)}的信件`,
    library: "故事书架",
    facility:
      astralFacility?.facility?.label ||
      astralFacility?.facility?.name ||
      "场所摆件",
  }[action];
  if (action === "library") {
    openStoryLibrary();
    return;
  }
  if (action === "facility") {
    $("reader-content").append(
      el("p", "", "所在场所 · " + astralFacility.place.name),
    );
    return;
  }
  if (action === "habitat") {
    if (!dialog.open) dialog.showModal();
    closeHabitat = openHabitat($("reader-content"), {
      residents: overview.habitatResidents || [],
      read: (id, itemAfter) => {
        const params = new URLSearchParams({ agentId: id });
        if (itemAfter) params.set("itemAfter", itemAfter);
        return api("/api/home/habitat?" + params);
      },
      current: () => dialog.open && readerAction === action && !!overview,
      visit: (place, id) => {
        dialog.close();
        if (place === "garden") location.assign("/?view=garden");
        else if (place.startsWith("room:"))
          location.hash = "room/" + encodeURIComponent(id);
        else location.hash = place;
      },
    });
    return;
  }
  if (action === "desktop") {
    if (!dialog.open) dialog.showModal();
    void desktopSettings($("reader-content"), contentTicket);
    return;
  }
  if (action === "social" || action === "letters") {
    socialView = createSocialView({
      root: $("reader-content"),
      api,
      isActive: () => dialog.open && readerAction === action && !!overview,
      ...(action === "letters"
        ? {
            roomOwnerAgentId: route.agentId,
            presentation: "letters",
          }
        : {}),
    });
    if (!dialog.open) dialog.showModal();
    socialView.render();
    return;
  }
  if (action === "board") {
    boardView = window.createBoardView({
      getRoot: () => $("reader-content"),
      isActive: () => dialog.open && readerAction === "board" && !!overview,
      api,
      esc,
      notice: toast,
      action: (fn) =>
        Promise.resolve()
          .then(fn)
          .catch((e) => toast(e.message)),
      fold: (id, title, body, { summary }) =>
        `<details class="board-settings"><summary>留言板约定</summary><div class="board-settings-body"><p>${esc(summary)}</p>${body}</div></details>`,
      operate: () =>
        renderBoardPreferences({
          root: $("reader-content").querySelector(".board-settings-body"),
          api,
          isActive: () => dialog.open && readerAction === "board" && !!overview,
          onSaved: () => boardView?.render(),
          onError: (error) => toast(error.message),
        }),
    });
    if (!dialog.open) dialog.showModal();
    boardView.render().catch((e) => toast(e.message));
    return;
  }
  if (roomReaders.includes(action)) {
    $("reader-content").append(
      el(
        "p",
        "",
        action === "gifts" ? "正在查看展示架…" : "正在读取已发布文字…",
      ),
    );
    if (!dialog.open) dialog.showModal();
    requestContent();
    return;
  }
  renderGuide($("reader-content"));
  if (!dialog.open) dialog.showModal();
}
$("reader").addEventListener("close", () => {
  if (astralMode && $("reader").open) return;
  closeHabitat?.();
  closeHabitat = undefined;
  resetContentLease();
  socialView?.close();
  socialView = null;
  boardView?.close();
  boardView = null;
  readerAction = "";
  $("reader-content").replaceChildren();
  if (astralMode) {
    finishAstralFacility();
    return;
  }
  if (lastFocus?.isConnected && lastFocus.getClientRects().length)
    lastFocus.focus();
  else if (overview) $("entry-toggle").focus();
});
$("close-reader").onclick = $("reader-back").onclick = () =>
  $("reader").close();
$("brand-home").onclick = (e) => {
  e.preventDefault();
  if (overview) act("living");
};
$("paper-world").onclick = $("console-return").onclick = (event) => {
  if (dirty && !confirm("离开后会放弃尚未保存的草稿，继续吗？"))
    event.preventDefault();
};
$("bookmark-living").onclick = () => act("living");
$("bookmark-study").onclick = () => act("study");
$("bookmark-hall").onclick = () => act(route.type === "room" ? "back" : "hall");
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
  window.addEventListener("hashchange", () => {
    if (
      ["#world", ""].includes(location.hash) ||
      location.hash.startsWith("#place/")
    )
      return;
    if ($("reader").open) $("reader").close();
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
        clearTimeout(desktopTimer);
      },
    });

function activePoll() {
  return astralFacility?.projection ?? standalonePoll;
}

function paperDemand() {
  const scope = astralFacility?.route ?? parseRoute();
  const params = new URLSearchParams({ paperType: scope.type });
  const sameRoom = scope.type === "room" && scope.agentId === route?.agentId;
  const reader =
    sameRoom && roomReaders.includes(readerAction) ? readerAction : null;
  if (scope.type === "room") params.set("paperOwner", scope.agentId);
  if (reader) params.set("paperReader", reader);
  const page = ticket;
  const content = contentTicket;
  const desktop = desktopRequest;
  return {
    params,
    receive: (value, signal) =>
      receivePaper(value, signal, page, content, desktop),
  };
}

function paperSceneDenied(scene, target) {
  return scene
    ? scene.capabilities.read === false
    : astralMode || target.type !== "study";
}

async function receivePaper(value, signal, page, content, desktop) {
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
    (route.type === "room" &&
      paper.scene?.identityGeneration !== envelope.identityGeneration) ||
    info.rosterRevision !== overview.rosterRevision
  ) {
    const inWorld = astralMode;
    clearView("房间身份或居民列表已变化，请重新读取。");
    if (!inWorld) await refresh();
    return;
  }

  if (paper.desktop && desktop === desktopRequest && !desktopChanging)
    applyDesktopStatus(paper.desktop);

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
  if (residentsChanged && readerAction === "habitat") openReader("habitat");
  if (paper.content && content === contentTicket && $("reader").open)
    await receiveContent(paper.content, signal);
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
  await standalonePoll.accept(result);
  if (!signal.aborted) standalonePoll.renew();
}

if (standalonePoll) {
  standalonePoll.registerPaper(paperDemand);
  standalonePoll.refresh().then(() => {
    const action = new URLSearchParams(location.search).get("open");
    const allowedActions = {
      living: ["board", "guide"],
      room: ["intro", "works", "gifts", "letters"],
    };
    if (
      overview &&
      (action === "edit" || allowedActions[route.type]?.includes(action))
    ) {
      history.replaceState(
        null,
        "",
        "/home-space/" + (location.hash || "#living"),
      );
      if (action === "edit") {
        if (!$("edit-toggle").disabled) $("edit-toggle").click();
      } else openReader(action);
    }
  });
}

$("desktop-toggle").onclick = () =>
  refreshDesktopControls(desktopState ? !desktopState.enabled : undefined);
$("desktop-reopen").onclick = () => refreshDesktopControls(true);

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
