const namespace = "http://www.w3.org/2000/svg";
const base = "/home-space/pet-assets/";
const bundledArtQuery = "";
const roles = new Set(["fish", "cat", "dragon"]);
let catalogRequest;

export function astralPetPortrait(role) {
  const art = role && Object.hasOwn(role, "art") ? role.art : role?.id;
  return roles.has(art)
    ? base + art + "/idle.webp" + bundledArtQuery
    : undefined;
}

function xml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[char],
  );
}

export function astralPet(
  role,
  { x = 0, y = 0, width = 48, height = 48, preview = false } = {},
) {
  const art = role && Object.hasOwn(role, "art") ? role.art : role?.id;
  const portrait = astralPetPortrait(role);
  const name = role?.name ?? role?.label ?? "居民";
  if (!portrait) {
    return `<g transform="translate(${Number(x)} ${Number(y)})"><title>${xml(name)}</title><circle cx="${Number(width) / 2}" cy="${Number(height) / 2}" r="${Math.min(Number(width), Number(height)) / 4}" fill="#ffedd2" stroke="#9e7352" /><text x="${Number(width) / 2}" y="${Number(height) / 2}" text-anchor="middle" dominant-baseline="central" fill="#684737" font-size="${Number(height) / 4}">${xml(Array.from(String(name))[0] ?? "•")}</text></g>`;
  }
  return `<svg x="${Number(x)}" y="${Number(y)}" width="${Number(width)}" height="${Number(height)}" viewBox="140 0 360 360" overflow="hidden"${preview ? "" : ` data-astral-pet="${art}"`}><title>${xml(name)}</title><image data-astral-pet-portrait="" width="640" height="360" href="${portrait}"/></svg>`;
}

export function renderAstralResident(
  resident,
  { document = globalThis.document, preview = false } = {},
) {
  const group = document.createElementNS(namespace, "g");
  group.innerHTML = astralPet(resident, {
    x: -21,
    y: -42,
    width: 42,
    height: 42,
    preview,
  });
  return group.firstElementChild;
}

function loadCatalog() {
  catalogRequest ??= fetch(base + "catalog.json")
    .then((response) => {
      if (!response.ok) throw new Error("ASTRAL_PET_ASSETS_UNAVAILABLE");
      return response.json();
    })
    .catch(() => {
      catalogRequest = undefined;
      return undefined;
    });
  return catalogRequest;
}

function loadSheet(url, signal) {
  const image = new Image();
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(undefined);
    const finish = (loaded) => {
      signal.removeEventListener("abort", cancel);
      image.onload = image.onerror = null;
      resolve(loaded ? image : undefined);
    };
    const cancel = () => {
      image.removeAttribute("src");
      finish(false);
    };
    signal.addEventListener("abort", cancel, { once: true });
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = url;
  });
}

export function bindAstralPets(svg, { reducedMotion } = {}) {
  const document = svg.ownerDocument;
  const window = document.defaultView;
  const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let timer;
  let controller;
  let animation;
  let residentIndex = 0;
  let turn = 0;
  const previousActions = new Map();
  const stop = () => {
    window.clearTimeout(timer);
    controller?.abort();
    controller = undefined;
    if (animation) {
      window.cancelAnimationFrame(animation.frame);
      animation.image.remove();
      animation.portrait.removeAttribute("visibility");
      animation = undefined;
    }
  };
  const canPlay = () =>
    !document.hidden && !reducedMotion && !preference?.matches;
  const schedule = (delay) => {
    if (canPlay()) timer = window.setTimeout(play, delay);
  };
  async function play() {
    const pets = Array.from(svg.querySelectorAll("[data-astral-pet]"));
    if (!pets.length || !canPlay()) return;
    controller = new AbortController();
    const { signal } = controller;
    const catalog = await loadCatalog();
    if (signal.aborted) return;
    const pet = pets[residentIndex++ % pets.length];
    const art = pet.dataset.astralPet;
    const pack = catalog?.packs[art];
    if (!pack || !pet.isConnected) return schedule(15000);
    const portrait = pet.querySelector("[data-astral-pet-portrait]");
    const previous = previousActions.get(art);
    const small = pack.actions.filter(
      (action) => action.category && action.name !== previous,
    );
    const isIdle = turn++ % (pets.length + 1) < pets.length;
    const action =
      !isIdle && small.length
        ? small[Math.floor(Math.random() * small.length)]
        : pack.actions.find(({ name }) => name === pack.idle);
    if (!action) return schedule(15000);
    const sheet = await loadSheet(action.url, signal);
    if (signal.aborted) return;
    if (!sheet || !portrait || !pet.isConnected) return schedule(15000);
    if (!isIdle) previousActions.set(art, action.name);
    const { width, height, columns } = catalog.frame;
    const image = document.createElementNS(namespace, "image");
    image.setAttribute("width", String(sheet.naturalWidth));
    image.setAttribute("height", String(sheet.naturalHeight));
    image.setAttribute("href", action.url);
    image.setAttribute("data-astral-pet-animation", "");
    portrait.setAttribute("visibility", "hidden");
    pet.append(image);
    animation = { image, portrait };
    const started = window.performance.now();
    let last = -1;
    function paint(now) {
      const step = Math.floor(((now - started) * action.fps) / 1000);
      if (step >= action.frames) {
        stop();
        schedule(2500 + Math.random() * 4000);
        return;
      }
      if (step !== last) {
        last = step;
        image.setAttribute("x", String(-(step % columns) * width));
        image.setAttribute("y", String(-Math.floor(step / columns) * height));
      }
      animation.frame = window.requestAnimationFrame(paint);
    }
    animation.frame = window.requestAnimationFrame(paint);
  }
  const visibilityChanged = () => {
    stop();
    schedule(1200);
  };
  preference?.addEventListener("change", visibilityChanged);
  document.addEventListener("visibilitychange", visibilityChanged);
  visibilityChanged();
  return () => {
    stop();
    preference?.removeEventListener("change", visibilityChanged);
    document.removeEventListener("visibilitychange", visibilityChanged);
  };
}
