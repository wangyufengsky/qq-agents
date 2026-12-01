// @ts-check
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { WorldKernel } from "./kernel.mjs";

/** @typedef {import("zod").infer<typeof import("../core/config.mjs").configSchema>} Config */

export class GaiaHost {
  /** @type {WorldKernel | undefined} */
  #world;
  #bound = new Set();

  /** @param {{config: Pick<Config, "gaia" | "agents">, configStore: {file:string}, now:()=>number, closed:boolean, diagnostics: import("../core/diagnostics.mjs").Diagnostics}} runtime */
  constructor(runtime) {
    this.runtime = runtime;
  }

  #roles() {
    const { gaia, agents } = this.runtime.config;
    return gaia?.enabled
      ? agents
          .filter(({ id }) => gaia.avatarRoles.includes(id))
          .map(({ id }) => id)
      : [];
  }

  #open() {
    if (this.#world) return this.#world;
    const directory = join(dirname(this.runtime.configStore.file), "gaia");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const world = new WorldKernel(join(directory, "gaia.sqlite"), {
      create: true,
      clock: () => this.runtime.now(),
    });
    try {
      world.initialize();
    } catch (error) {
      world.close();
      throw error;
    }
    this.#world = world;
    return world;
  }

  /** @param {WorldKernel} world @param {string} agentId */
  #bind(world, agentId) {
    if (this.#bound.has(agentId)) return;
    world.bindAvatar(agentId);
    this.#bound.add(agentId);
  }

  tick() {
    const roles = this.#roles();
    if (!roles.length) return this.close();
    const world = this.#open();
    for (const id of roles) this.#bind(world, id);
    world.advance();
  }

  /** @param {string} agentId */
  worldFor(agentId) {
    if (this.runtime.closed || !this.#roles().includes(agentId))
      throw Error("TOOL_DISABLED");
    try {
      const world = this.#open();
      this.#bind(world, agentId);
      return world;
    } catch (cause) {
      this.runtime.diagnostics.report(cause, { component: "gaia" });
      throw Error("GAIA_HOST_UNAVAILABLE", { cause });
    }
  }

  /** @param {string} agentId */
  boundWorld(agentId) {
    if (
      this.runtime.closed ||
      !this.#bound.has(agentId) ||
      !this.#roles().includes(agentId)
    )
      return undefined;
    return this.#world;
  }

  close() {
    this.#world?.close();
    this.#world = undefined;
    this.#bound.clear();
  }
}
