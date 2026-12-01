import { writeFileSync } from "node:fs";
import { WorldKernel } from "../../src/gaia/kernel.mjs";

const [, , file, wall, type, requestId, version, rawMoist, mode] = process.argv;
const world = new WorldKernel(file, { clock: () => Number(wall) });

if (mode === "before-commit") {
  world.db.function("block_before_commit", () => {
    // A file marker is synchronous, unlike sending IPC while this thread waits.
    writeFileSync(file + ".before-commit", "entered");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    throw Error("GAIA_TEST_KILL_NOT_DELIVERED");
  });
  world.db.exec(
    "CREATE TEMP TRIGGER stop_before_commit BEFORE INSERT ON receipts BEGIN SELECT block_before_commit(); END;",
  );
}

process.send({ ready: true });
process.once("message", () => {
  try {
    const receipt = world.command("admin", {
      type,
      requestId,
      ...(type === "set-moisture"
        ? {
            target: "plant",
            expectedVersion: Number(version),
            moist: rawMoist === "true",
          }
        : {}),
    });
    if (mode === "lose-receipt") {
      // A successful write whose caller disappears before receiving its receipt.
      process.exit(72);
    }
    process.send({ receipt });
  } catch (error) {
    process.send({ error: error.message });
  } finally {
    world.close();
    process.disconnect();
  }
});
