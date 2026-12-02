// @ts-check
/** @param {import("node:sqlite").DatabaseSync} memory */
export function registeredWorldId(memory) {
  if (
    !memory
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='gaia_host_identity'",
      )
      .get()
  )
    return undefined;
  return memory
    .prepare("SELECT world_id FROM gaia_host_identity WHERE singleton=1")
    .get()?.world_id;
}
