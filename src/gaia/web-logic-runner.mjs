// @ts-check
import { readFileSync } from "node:fs";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";

const { source, state, action, clock } = JSON.parse(readFileSync(0, "utf8"));
const wasm = await newQuickJSWASMModuleFromVariant(
  import("@jitl/quickjs-wasmfile-release-sync"),
);
// Only JSON crosses the interpreter boundary. Observe receives a separate copy
// so a read can never change the player's bookmark.
const invoke = `
;((saved,action,clock)=>{
 const page=observe(JSON.parse(saved),clock);
 if (action===null) return JSON.stringify({page});
 if(!page.actions?.some(a=>(typeof a==="string"?a:a.id)===action))return JSON.stringify({unavailable:true});
 const next=JSON.stringify(act(JSON.parse(saved),action,clock));
 return JSON.stringify({state:next,page:observe(JSON.parse(next),clock)});
})`;
try {
  const args = [state, action, clock].map((v) => JSON.stringify(v)).join(",");
  // Charge guest execution, not time descheduled by the host. The parent
  // independently bounds elapsed time for the entire interpreter process.
  const start = process.threadCpuUsage();
  const result = wasm.evalCode(source + invoke + "(" + args + ")", {
    memoryLimitBytes: 8 * 1024 * 1024,
    maxStackSizeBytes: 256 * 1024,
    shouldInterrupt: () => {
      const { system, user } = process.threadCpuUsage(start);
      return system + user >= 80_000;
    },
  });
  if (typeof result !== "string" || result.length > 128 * 1024) throw Error();
  process.stdout.write(result);
} catch {
  // Guest exceptions and source must never enter service logs.
  process.exitCode = 1;
}
