// @ts-check
/** @typedef {import("zod").infer<typeof import("../core/config.mjs").configSchema>["gaia"]} Gaia */

/** @param {Gaia | undefined} policy @param {string} id */
export function residentLifeMode(policy, id) {
  if (!policy?.lifeEnabled || !policy.avatarRoles.includes(id))
    return undefined;
  // Older installations only let the ordinary subject decide eligibility.
  if (!policy.lifeRoles) return "subject";
  return Object.hasOwn(policy.lifeRoles, id) ? policy.lifeRoles[id] : undefined;
}
