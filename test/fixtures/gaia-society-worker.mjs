import { parentPort, workerData } from "node:worker_threads";
import { withImmediateTransaction } from "../../src/core/sqlite-transaction.mjs";
import { useGardenProperty } from "../../src/gaia/property-items.mjs";
import { WorldKernel } from "../../src/gaia/kernel.mjs";
import { societyAct } from "../../src/gaia/society.mjs";

const { file, agent, command, consume, gate } = workerData;
const world = new WorldKernel(file, { clock: () => 100 });
try {
  parentPort.postMessage({ ready: true });
  Atomics.wait(new Int32Array(gate), 0, 0, 20_000);
  try {
    const result = consume
      ? withImmediateTransaction(world.db, () =>
          useGardenProperty(world.db, consume),
        )
      : societyAct(world, agent, command);
    parentPort.postMessage({ result });
  } catch (error) {
    if (!consume || error.message !== "GARDEN_ITEM_UNAVAILABLE") throw error;
    parentPort.postMessage({ result: { reason: error.message } });
  }
} finally {
  world.close();
}
