import assert from "node:assert/strict";
import { ACP_INLINE_RESULT_BYTES } from "../../src/backends/capabilities.mjs";
import { finalizeMcpOutput } from "../../src/backends/tool-output.mjs";

// Exercise the transport budget, receipt and final wire, not just the handler's return value.
export async function inlineGaia(
  runtime,
  ctx,
  args,
  tool = "gaia_observe",
  beforeDelivery,
) {
  const value = await runtime.callModelTool(ctx, tool, args, {
    deferInput: true,
  });
  await beforeDelivery?.();
  const { wire, receipt } = await finalizeMcpOutput(
    {
      finalizeToolOutput: (v, options) =>
        runtime.finalizeToolOutput(ctx, v, options),
    },
    value,
    undefined,
    ACP_INLINE_RESULT_BYTES,
  );
  assert.ok(Buffer.byteLength(JSON.stringify(wire)) <= ACP_INLINE_RESULT_BYTES);
  assert.ok(!wire.isError, wire.content[0].text);
  const text = wire.content[0].text;
  if (receipt) assert.ok(runtime.commitToolOutput(ctx, receipt, text));
  return JSON.parse(text);
}
