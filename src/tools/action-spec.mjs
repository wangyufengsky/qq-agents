// @ts-check
// Work only from the current turn's exported schema. In particular, keep all
// operations of a matching action, and never fill gaps from the global registry.
/** @param {any} spec @param {unknown} [action] */
export function actionSpec(spec, action) {
  const { name, inputSchema } = spec;
  if (name !== "gaia_act" || !inputSchema?.oneOf) return { name, inputSchema };
  const actions = new Set();
  const branches = inputSchema.oneOf.filter((/** @type {any} */ option) => {
    const id = option.properties?.action?.const;
    if (typeof id !== "string") return false;
    actions.add(id);
    return id === action;
  });
  return branches.length
    ? { name, inputSchema: { ...inputSchema, oneOf: branches } }
    : { name, actions: [...actions] };
}
