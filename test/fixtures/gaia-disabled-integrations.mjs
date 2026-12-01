import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (
      /^node:(?:net|http|https|http2|tls|dgram|child_process)$/.test(
        result.url,
      ) ||
      /\/src\/(?:main\.mjs$|server\.mjs$|core\/runtime\.mjs$|backends\/|transport\/)/.test(
        result.url,
      )
    ) {
      throw Error("GAIA_INTEGRATION_LOADED");
    }
    return result;
  },
});

globalThis.fetch = async () => {
  throw Error("GAIA_INTEGRATION_CALLED");
};
