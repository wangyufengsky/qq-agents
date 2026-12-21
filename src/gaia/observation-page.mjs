// @ts-check
// Keep a little room for the MCP envelope. Include the second JSON encoding,
// since quotes, line breaks and backslashes also count on the wire.
/** @param {unknown} value */
export function fitsInline(value) {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value))) <= 7800;
}

// A single authorized object may itself exceed the inline budget, even after
// removing adjacent rows. Preserve every code point and the original fields.
/** @param {any} value @param {any} query @param {number} [part] */
export function jsonPart(value, query, part = 1) {
  const text = [...JSON.stringify(value)];
  const width = 1100;
  const parts = Math.ceil(text.length / width);
  if (part > parts) throw Error("GAIA_TARGET_UNAVAILABLE");
  return {
    format: "json",
    part,
    parts,
    fragment: text.slice((part - 1) * width, part * width).join(""),
    ...(part < parts && { next: { ...query, part: part + 1 } }),
  };
}

export const societySections = /** @type {const} */ ([
  "items",
  "templates",
  "exhibitions",
  "groups",
  "proposals",
  "shelf",
  "activities",
  "invitations",
  "appointments",
  "careRequests",
  "standLoans",
  "gifts",
  "websites",
  "games",
  "commissions",
  "availableActions",
]);

/** @param {any} value */
function location(value) {
  const { id, label } = value.here ?? value.place;
  return { worldId: value.worldId, here: { id, label } };
}

/** @param {any} draft */
export function isCommissionDraft(draft) {
  return (
    draft.action.startsWith("commission.") ||
    (draft.action === "decision.defer" && draft.kind === "commission")
  );
}

/** @param {any} society @param {string} section */
function entries(society, section) {
  if (section === "shelf") return society.shelf?.entries ?? [];
  if (section === "availableActions")
    return society.availableActions.filter(
      (/** @type {any} */ a) => !isCommissionDraft(a),
    );
  if (section === "games" || section === "commissions")
    return (society[section] ?? []).map((/** @type {any} */ row) => ({
      id: row.id,
      title: row.title,
      status: row.status,
      observe:
        section === "games" ? { gameId: row.id } : { commissionId: row.id },
    }));
  return society[section] ?? [];
}

/** @param {any} view @param {{section:string,offset?:number,itemAfter?:string,gameAfter?:string,part?:number,rowId?:string}} query */
export function societyPage(
  view,
  { section, offset = 0, itemAfter, gameAfter, part, rowId },
) {
  const s = view.society;
  const rows = entries(s, section);
  const base = location(view);
  const selected = /** @type {any[]} */ ([]);
  const cursor = section === "games" ? { gameAfter } : { itemAfter };
  const query = { section, ...cursor, offset };
  if (part) {
    if (!rows[offset] || (rowId && rowId !== rows[offset].id)) return;
    return jsonPart(rows[offset], { ...query, rowId }, part);
  }
  const page = (actions = true) => {
    const ids = new Set(selected.map((row) => row.id).filter(Boolean));
    const next = offset + selected.length;
    const after =
      section === "items"
        ? s.itemPage?.nextAfter
        : section === "games"
          ? s.gamePage?.nextAfter
          : null;
    return {
      ...base,
      society: {
        availableActions: actions
          ? s.availableActions.filter(
              (/** @type {any} */ a) =>
                !isCommissionDraft(a) &&
                (ids.has(a.target ?? a.source?.id) ||
                  (a.action === "exhibition.contribute" &&
                    ids.has(a.source.id))),
            )
          : [],
        [section]:
          section === "shelf" && s.shelf
            ? { ...s.shelf, entries: selected }
            : selected,
      },
      ...(next < rows.length
        ? { next: { section, ...cursor, offset: next } }
        : after
          ? {
              next: {
                section,
                ...(section === "games"
                  ? { gameAfter: after }
                  : { itemAfter: after }),
              },
            }
          : {}),
    };
  };
  for (let i = offset; i < rows.length; i++) {
    selected.push(rows[i]);
    if (fitsInline(page())) continue;
    if (selected.length === 1) {
      const lean = {
        ...page(false),
        more: { availableActions: { section: "availableActions", ...cursor } },
      };
      if (fitsInline(lean)) return lean;
      // Page the individual object separately from the list cursor. The
      // visible summary and the next object must also fit before any click.
      const { id, version, name, title, work, placeId } = rows[i];
      selected[0] = {
        id,
        version,
        name,
        title,
        placeId,
        ...(work && {
          work: {
            name: work.name,
            description: work.description,
            creatorAvatarId: work.creatorAvatarId,
          },
        }),
      };
      return { ...lean, read: { ...query, rowId: id, part: 1 } };
    }
    selected.pop();
    break;
  }
  return page();
}

/** Only include decisions with their actual target and version. This index never
 * claims delivery of the surrounding history, texts or source material.
 * @param {any} value */
export function societyGuide(value) {
  const s = value.society;
  const more = /** @type {Record<string,any>} */ ({
    ...(!s && { society: { detail: "l1", focus: "society" } }),
    creation: { detail: "l1", focus: "creation" },
    services: { detail: "l1", focus: "services" },
    history: { history: {} },
  });
  const shelfConstruction =
    value.shelfConstruction ?? value.seen?.shelfConstruction;
  const guide = {
    ...location(value),
    ...(shelfConstruction && { shelfConstruction }),
    as_of: value.as_of,
    startHere: value.startHere,
    observe: value.observe,
    more,
  };
  if (!s) {
    // Repeating the same oversized focus would lead straight back to this menu.
    for (const key of ["creation", "services", "map", "npcs"]) {
      if (value[key] === undefined) continue;
      const focus = key === "npcs" ? "npc" : key;
      more[focus] = { focus, part: 1 };
    }
    if (shelfConstruction && more.creation?.part)
      guide.shelfConstruction = {
        ...shelfConstruction,
        observe: more.creation,
      };
    const { works, websites } = value.seen ?? {};
    if (works?.length) more.items = { section: "items" };
    if (websites?.length) more.websites = { section: "websites" };
    // Long passages from nearby works may crowd an invitation out of a brief.
    if (value.my?.groupDecisions?.length) {
      const { groupInvites, groupDecisions } = value.my;
      more.groups = { section: "groups" };
      const brief = { ...guide, my: { groupInvites, groupDecisions } };
      if (fitsInline(brief)) Object.assign(guide, { my: brief.my });
    }
    if (works?.length || websites?.length) {
      const seen = {
        websites,
        ...(works?.length && { works: works.slice(0, 1) }),
      };
      if (fitsInline({ ...guide, seen })) return { ...guide, seen };
    }
    return guide;
  }
  for (const section of societySections) {
    if (s[section]?.length || (section === "shelf" && s.shelf))
      more[section] = {
        section,
        ...(section === "items" &&
          s.itemPage?.after && { itemAfter: s.itemPage.after }),
      };
  }
  const society = /** @type {Record<string,any>} */ ({ availableActions: [] });
  const result = { ...guide, society };
  const residents =
    value.seen?.residents ??
    value.residents?.map((/** @type {any} */ r) => ({
      id: r.agentId,
      name: r.name,
    }));
  const add = (
    /** @type {string} */ key,
    /** @type {any} */ row,
    /** @type {any[]} */ drafts = [],
  ) => {
    const list = (society[key] ??= []);
    list.push(row);
    society.availableActions.push(...drafts);
    if (fitsInline(result)) return true;
    society.availableActions.length -= drafts.length;
    list.pop();
    return false;
  };
  for (const key of [
    "exhibitions",
    "groups",
    "proposals",
    "invitations",
    "gifts",
    "appointments",
    "careRequests",
    "standLoans",
  ]) {
    for (const row of s[key] ?? []) {
      if (row.deferred) continue;
      const actions = s.availableActions.filter(
        (/** @type {any} */ d) =>
          d.target === row.id && /\.(respond|defer|vote)$/.test(d.action),
      );
      if (!actions.length && !row.invitationHint) continue;
      const summary = Object.fromEntries(
        [
          "id",
          "version",
          "theme",
          "name",
          "reason",
          "placeId",
          "canRespond",
          "canAccept",
          "full",
          "invited",
          "pending",
          "invitationHint",
          "deferred",
          "eligibleToVote",
          "dueMs",
          "shelfMode",
          "itemId",
          "useLimit",
          "proposerName",
          "host",
          "recipient",
        ]
          .filter((k) => row[k] !== undefined)
          .map((k) => [k, row[k]]),
      );
      add(key, summary, actions);
    }
  }
  if (
    s.starters &&
    fitsInline({ ...result, society: { ...society, starters: s.starters } })
  )
    society.starters = s.starters;
  if (residents?.length && fitsInline({ ...result, residents }))
    Object.assign(result, { residents });
  for (const key of [
    "commissions",
    "games",
    "websites",
    "activities",
    "groups",
    "exhibitions",
    "items",
    "templates",
  ]) {
    for (const row of s[key] ?? []) {
      if (society[key]?.some((/** @type {any} */ r) => r.id === row.id))
        continue;
      const { id, version, name, theme, title, status, phase, kind, work } =
        row;
      const observe =
        key === "games"
          ? { gameId: id }
          : key === "commissions"
            ? { commissionId: id }
            : key === "websites"
              ? { websiteId: id }
              : undefined;
      if (
        !add(
          key,
          {
            id,
            version,
            name: name ?? work?.name,
            theme,
            title,
            status,
            phase,
            kind,
            observe,
            ...(key === "websites" && {
              playable: row.playable,
              rooms: row.rooms,
              allowRemix: row.allowRemix,
            }),
          },
          key === "items"
            ? s.availableActions.filter(
                (/** @type {any} */ d) =>
                  d.action === "item.use" && d.target === id,
              )
            : [],
        )
      )
        break;
    }
  }
  return result;
}
