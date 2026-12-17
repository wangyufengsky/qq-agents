// @ts-check
// What the runtime may rely on beyond run(). Missing features degrade: no
// compaction retires the session under pressure, no image generation hides
// generated_image_list.
export const BACKEND_CAPABILITIES = {
  dsh: { compaction: true, imageGeneration: false },
  codex: { compaction: true, imageGeneration: true },
  openai: { compaction: false, imageGeneration: false },
  opencode2: { compaction: false, imageGeneration: false },
  claude: { compaction: false, imageGeneration: false },
  antigravity: { compaction: false, imageGeneration: false },
};
/** @param {string} type */
export const backendCapabilities = (type) =>
  BACKEND_CAPABILITIES[
    /** @type {keyof typeof BACKEND_CAPABILITIES} */ (type)
  ] || { compaction: false, imageGeneration: false };

export const DEFAULT_ANTIGRAVITY_PROTOCOL = "acp";
export const ACP_INLINE_RESULT_BYTES = 8192;

/** @param {any} backend */
export function supportsMessageImages(backend) {
  const c = backend.config || backend;
  return (
    ["dsh", "codex", "opencode2", "claude"].includes(c.type) ||
    supportsNativeVideo(c)
  );
}

/** @param {any} backend */
export function supportsNativeVideo(backend) {
  return (
    backend?.type === "antigravity" &&
    (backend.cliProtocol ?? DEFAULT_ANTIGRAVITY_PROTOCOL) === "acp"
  );
}

/** Keep backend defaults, independent NPC routes and role overrides on the
 * same model grammar before looking up any provider credentials.
 * @param {{type:string,provider:string,model:string}} config */
export function validAcpModel({ type, provider, model }) {
  if (type === "opencode2")
    return /^[a-zA-Z0-9][a-zA-Z0-9_-]*\/[^\s{}]+$/.test(model);
  if (type === "claude")
    return provider === "deepseek"
      ? /^deepseek-[a-z0-9.-]+(\[1m\])?$/i.test(model)
      : !/^deepseek-/i.test(model);
  return true;
}
