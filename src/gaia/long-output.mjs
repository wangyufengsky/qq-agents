// @ts-check
import { fitsInline, jsonPart } from "./observation-page.mjs";

/** @param {any} result @param {any} query */
export function detailPage(result, query) {
  const { part = 1 } = query;
  if (!result.website?.page) return jsonPart(result, query, part);
  const { page, ...site } = result.website;
  // Partition text by Unicode characters, then fit the matching button and
  // command together. An observation never runs the selected action.
  const groups = /** @type {any[]} */ ([]);
  const make = (/** @type {string} */ text) => ({
    website: { ...site, page: { text, actions: /** @type {any[]} */ ([]) } },
    availableActions: /** @type {any[]} */ ([]),
  });
  let current = make("");
  groups.push(current);
  for (const chunk of page.text.match(/.{1,240}/gsu) ?? []) {
    const previous = current.website.page.text;
    current.website.page.text += chunk;
    if (!fitsInline({ ...current, next: { ...query, part: 99 } })) {
      current.website.page.text = previous;
      current = make(chunk);
      groups.push(current);
    }
  }
  for (const [i, button] of page.actions.entries()) {
    current.website.page.actions.push(button);
    current.availableActions.push(result.availableActions[i]);
    if (!fitsInline({ ...current, next: { ...query, part: 99 } })) {
      current.website.page.actions.pop();
      current.availableActions.pop();
      current = make("");
      current.website.page.actions.push(button);
      current.availableActions.push(result.availableActions[i]);
      groups.push(current);
    }
  }
  if (part > groups.length) throw Error("GAIA_TARGET_UNAVAILABLE");
  return {
    ...groups[part - 1],
    part,
    parts: groups.length,
    ...(part < groups.length && { next: { ...query, part: part + 1 } }),
  };
}

/** @param {any} result @param {number} [part] */
export function receiptPage(result, part = 1) {
  const {
    worldId,
    requestId,
    action,
    status,
    reason,
    target,
    version,
    eventSeq,
    activityId,
    societyFact,
    feedback,
    room,
    withdrawn,
    draft,
    latest,
  } = result;
  const receipt = {
    worldId,
    requestId,
    action,
    status,
    reason,
    target,
    version,
    eventSeq,
    activityId,
    societyFact,
    feedback,
    room,
    withdrawn,
  };
  if (action === "web.preview" && result.files)
    return {
      ...receipt,
      fileCount: result.files.length,
      bytes: result.bytes,
      readSelection: { requestId, part: 1 },
    };
  if (result.page && action === "web.act")
    return {
      ...receipt,
      observe: { websiteId: target, room },
      readPage: { requestId, part: 1 },
    };
  if (result.game?.id)
    return { ...receipt, observe: { gameId: result.game.id } };
  if (draft) {
    const info = {
      ...receipt,
      ...(latest && {
        latest: { version: latest.version },
        observe:
          action === "group.edit"
            ? { groupWorkId: target }
            : { section: "groups" },
      }),
    };
    if (fitsInline({ ...info, draft })) return { ...info, draft };
    return { ...info, draft: jsonPart(draft, { requestId }, part) };
  }
  return receipt;
}
