// @ts-check
import { fileURLToPath } from "node:url";
import { z } from "zod";

const runner = fileURLToPath(
  new URL("./web-logic-runner.mjs", import.meta.url),
);
const id = z.string().min(1).max(64);
const output = z.object({
  page: z.object({
    text: z.string().max(4000),
    actions: z
      .array(
        z.union([
          id.transform((id) => ({ id, label: id })),
          z.object({ id, label: z.string().min(1).max(80) }),
        ]),
      )
      .max(24)
      .default([]),
  }),
  state: z.string().max(32768).optional(),
});

/** @param {{source:string,state:string,action:string|null,clock:number}} input */
export async function evaluateLogic(input) {
  try {
    // Standalone worlds load the society rules without process integrations.
    const { execFile } = await import("node:child_process");
    // npm may hoist packages above the code directory. The pinned Wasm modules keep
    // their entry points in dist/ and need their own package.json during loading.
    const dependencies = [
      "quickjs-emscripten-core",
      "@jitl/quickjs-ffi-types",
      "@jitl/quickjs-wasmfile-release-sync",
    ].map(
      (name) =>
        "--allow-fs-read=" +
        fileURLToPath(new URL("../", import.meta.resolve(name))),
    );
    // Spawn a disposable interpreter without holding the bridge event loop or a world write lock.
    const text = await new Promise(
      /** @param {(v:string)=>void} resolve */ (resolve, reject) => {
        // Allow for UTF-8 text and JSON escaping in the envelope around the character-limited state.
        const child = execFile(
          process.execPath,
          ["--permission", ...dependencies, runner],
          {
            encoding: "utf8",
            env: {},
            timeout: 4000,
            killSignal: "SIGKILL",
            maxBuffer: 256 * 1024,
            windowsHide: true,
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
        child.stdin?.on("error", reject);
        child.stdin?.end(JSON.stringify(input));
      },
    );
    const parsed = JSON.parse(text);
    if (parsed?.unavailable) return { error: "GAIA_ACTION_INVALID" };
    const { page, state } = output.parse(parsed);
    if (input.action !== null) {
      const value = state && JSON.parse(state);
      if (!value || Array.isArray(value) || typeof value !== "object")
        throw Error();
    }
    return { page, state };
  } catch {
    return { error: "GAIA_WEB_LOGIC_FAILED" };
  }
}
