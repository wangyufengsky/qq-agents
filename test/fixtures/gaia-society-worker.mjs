import { parentPort, workerData } from "node:worker_threads";
import { WorldKernel } from "../../src/gaia/kernel.mjs";
import { societyAct } from "../../src/gaia/society.mjs";

const { file, agent, command, gate } = workerData;
const world = new WorldKernel(file, { clock: () => 100 });
try {
  parentPort.postMessage({ ready: true });
  Atomics.wait(new Int32Array(gate), 0, 0, 20_000);
  parentPort.postMessage({ result: societyAct(world, agent, command) });
} finally {
  world.close();
}
