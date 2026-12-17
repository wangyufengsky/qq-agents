// @ts-check
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const npcOutputTokens = 1024;
export const inject = ["tools", "llm"];

/** @typedef {{provider:string,model:string}} Selection */
/** @typedef {{session:{header:{cwd:string}},model:{select:(value:Selection)=>void}}} Agent */
/** @typedef {{effect:(mount:()=>()=>void)=>void,tools:{guard:(deny:()=>string)=>()=>void,
 * setRoot?:(root:{include:()=>()=>void,get:()=>undefined,getAll:()=>never[]})=>()=>void,
 * restrict:(filter:{allow:string[]})=>()=>void},
 * llm:{resolveCallConfig:(model:Selection,signal?:AbortSignal)=>Promise<Selection>},
 * on: ((event:"agent/created",hook:(value:{agent:Agent,signal?:AbortSignal})=>Promise<void>)=>void) &
 * ((event:"agent/request",hook:(value:unknown,next:()=>Promise<Record<string,unknown>>)=>Promise<Record<string,unknown>>)=>void) &
 * ((event:"agent/request-error",hook:()=>undefined)=>void)}} PresetContext */

/** @param {PresetContext} ctx */
export function applyNpcPolicy(ctx) {
  ctx.effect(() => ctx.tools.restrict({ allow: [] }));
  // Scoped registrations can bypass the inherited-tool mask. Publish an
  // empty registry on hosts supporting scoped roots and deny execution
  // independently, including calls proposed without a declaration.
  ctx.tools.setRoot?.({
    include: () => () => {},
    get: () => undefined,
    getAll: () => [],
  });
  ctx.tools.guard(() => "NPC dialogue is text only");
  ctx.on("agent/request", async (_payload, next) => ({
    ...(await next()),
    maxTokens: npcOutputTokens,
  }));
  ctx.on("agent/request-error", () => undefined);
}

/** @param {PresetContext} ctx */
export function apply(ctx) {
  applyNpcPolicy(ctx);
  ctx.on("agent/created", async ({ agent, signal }) => {
    const selection = JSON.parse(
      await readFile(join(agent.session.header.cwd, "npc-model.json"), "utf8"),
    );
    const { provider, model } = selection;
    if (!provider || !model) throw Error("NPC model selection missing");
    const resolved = await ctx.llm.resolveCallConfig(
      { provider, model },
      signal,
    );
    if (resolved.provider !== provider || resolved.model !== model)
      throw Error("NPC model selection changed");
    agent.model.select({ provider, model });
  });
}
