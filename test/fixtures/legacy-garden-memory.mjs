import { MemoryStore } from "../../src/memory/store.mjs";
import { initializeGardenTables } from "../../src/home/garden-schema.mjs";

/** Frozen pre-cutover fixture for lossless migration and rule compatibility. */
export class LegacyGardenMemory extends MemoryStore {
  constructor(file) {
    super(file);
    this.transaction(() => initializeGardenTables(this.db));
  }
}
