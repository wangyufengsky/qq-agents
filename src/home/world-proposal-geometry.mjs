// @ts-check
import { isDeepStrictEqual } from "node:util";
import { palette as builtInPalette } from "../../public/home-space/astral-art.mjs";
import { validateSavedBlueprint } from "./astral-layout.mjs";

/** @typedef {import("zod").infer<typeof import("./policy.mjs").homeDesignPatch>} Operations */
const approvals = new WeakMap();

/** @param {unknown} value */
function projectBlueprint(value) {
  const source = validateSavedBlueprint(value);
  const blueprint = structuredClone(source);
  // A private room has no garden plots or dynamically named facilities.
  if (
    blueprint.anchors.some(
      (/** @type {any} */ anchor) => !anchor.slot.startsWith("visitor."),
    ) ||
    Object.keys(blueprint.skins ?? {}).length
  )
    throw Error("HOME_SCENE_INVALID");

  const definitions = new Map(
    blueprint.definitions.map(
      (/** @type {any} */ entry, /** @type {number} */ index) => [
        entry.id,
        "wp-" + (index + 1),
      ],
    ),
  );
  const colors = new Map(
    Object.keys(blueprint.palette)
      .filter((name) => !Object.hasOwn(builtInPalette, name))
      .map((name, index) => [name, "wc-" + (index + 1)]),
  );
  const reference = (/** @type {string} */ id) => definitions.get(id) ?? id;
  const paint = (/** @type {string} */ color) =>
    color.startsWith("$")
      ? "$" + (colors.get(color.slice(1)) ?? color.slice(1))
      : color;
  blueprint.palette = Object.fromEntries(
    Object.entries(blueprint.palette).map(([name, hex]) => [
      colors.get(name) ?? name,
      hex,
    ]),
  );
  blueprint.base = reference(blueprint.base);
  for (const definition of blueprint.definitions) {
    definition.id = reference(definition.id);
    for (const part of definition.parts) {
      if (part.ref !== undefined) part.ref = reference(part.ref);
      if (part.fill !== undefined) part.fill = paint(part.fill);
      if (part.stroke !== undefined) part.stroke = paint(part.stroke);
      if (part.faces !== undefined) part.faces = part.faces.map(paint);
    }
  }
  blueprint.objects.forEach(
    (/** @type {any} */ object, /** @type {number} */ index) => {
      object.id = "wo-" + (index + 1);
      object.name = "摆件 " + (index + 1);
      object.ref = reference(object.ref);
      if (object.params) {
        for (const key of ["color", "accent"])
          if (object.params[key] !== undefined)
            object.params[key] = paint(object.params[key]);
      }
    },
  );
  for (const anchor of blueprint.anchors)
    if (anchor.ref !== undefined) anchor.ref = reference(anchor.ref);
  return validateSavedBlueprint(blueprint);
}

/** @param {Operations} operations */
export function projectWorldProposalGeometry(operations) {
  return operations.map((entry) =>
    entry.action === "blueprint" && entry.value !== null
      ? { ...entry, value: projectBlueprint(entry.value) }
      : entry,
  );
}

/** @param {Operations} operations */
export function hasWorldProposalGeometry(operations) {
  return operations.some(
    (entry) => entry.action === "blueprint" && entry.value !== null,
  );
}

/** @template T
 * @param {any} ctx @param {string} requestId @param {Operations} operations
 * @param {()=>Promise<T>} apply */
export async function withWorldProposalGeometry(
  ctx,
  requestId,
  operations,
  apply,
) {
  if (
    !hasWorldProposalGeometry(operations) ||
    !isDeepStrictEqual(operations, projectWorldProposalGeometry(operations))
  )
    throw Error("HOME_SOURCE_DENIED");
  const requests = approvals.get(ctx) ?? new Map();
  approvals.set(ctx, requests);
  const existing = requests.get(requestId);
  if (existing && !isDeepStrictEqual(existing.operations, operations))
    throw Error("HOME_REQUEST_CONFLICT");
  const approval = existing ?? {
    operations: structuredClone(operations),
    count: 0,
  };
  approval.count++;
  requests.set(requestId, approval);
  try {
    return await apply();
  } finally {
    if (--approval.count === 0) requests.delete(requestId);
  }
}

/** @param {any} ctx @param {string} requestId @param {Operations} operations */
export function isApprovedWorldProposalGeometry(ctx, requestId, operations) {
  const approval = approvals.get(ctx)?.get(requestId);
  return Boolean(
    approval && isDeepStrictEqual(approval.operations, operations),
  );
}
