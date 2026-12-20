import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { waitForTerminalObservation } from "./antigravity-fixture-terminal.mjs";

const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
const mode = process.env.AGY_FIXTURE_MODE || "success";
if (args.includes("conversations") && args.includes("list")) {
  if (mode === "private-unsupported") process.exitCode = 2;
  else console.log("No saved conversations found.");
} else if (args.includes("models")) {
  if (mode === "probe-wait") setInterval(() => {}, 1000);
  else console.log("fixture-model\tFixture model");
} else {
  const endpoint = process.env.QQ_AGY_ENDPOINT;
  const token = process.env.QQ_AGY_TOKEN;
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  const call = async (name, extra = {}) =>
    fetch(endpoint + "/call", {
      method: "POST",
      headers: { ...headers, ...extra },
      body: JSON.stringify({ name, arguments: { value: "synthetic" } }),
    });
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  JSON.parse(input);
  const acp =
    path.basename(args[0]) === "antigravity-acp.mjs"
      ? JSON.parse(args[1])
      : null;
  const id =
    (acp
      ? acp.session
      : args.includes("--conversation")
        ? flag("--conversation")
        : null) || randomUUID();
  const native = path.join(
    acp?.profile ?? flag("--gemini_dir"),
    "cli",
    "conversations",
  );
  fs.mkdirSync(native, { recursive: true });
  fs.writeFileSync(path.join(native, id + ".db"), "synthetic native session");
  if (["private-exit-before-init", "private-wait-before-init"].includes(mode)) {
    fs.writeFileSync(path.join(native, id + ".db-wal"), input);
    fs.writeFileSync(path.join(native, "private-write-ready"), "");
    if (mode === "private-exit-before-init") process.exit(17);
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  const event = (value) => process.stdout.write(JSON.stringify(value) + "\n");
  event({ event: "init", conversation_id: id, init: { agent: "qq-agents" } });
  const result = {
    event: "result",
    result: {
      status: "SUCCESS",
      conversation_id: id,
      response: "Assistant text is never a delivery.",
    },
  };
  const responseStep = (step_index = 1) =>
    event({
      event: "step_update",
      step_update: {
        conversation_id: id,
        step_index,
        step_type: "agent_response",
        state: "DONE",
        usage: { input_tokens: 10, output_tokens: 2, cache_read_tokens: 1 },
      },
    });
  if (mode === "success-exit") {
    responseStep();
    event(result);
    process.exitCode = 7;
  } else if (mode === "usage" || mode === "invalid-usage") {
    const step = (step_index, usage, extra = {}) =>
      event({
        event: "step_update",
        step_update: {
          conversation_id: id,
          step_index,
          step_type: "agent_response",
          state: "DONE",
          usage,
          ...extra,
        },
      });
    step(1, { input_tokens: 22000, output_tokens: 500, cache_read_tokens: 0 });
    step(3, {
      input_tokens: 1000,
      output_tokens: 100,
      cache_read_tokens: 22000,
    });
    step(2, { input_tokens: 99000, output_tokens: 500, cache_read_tokens: 0 });
    step(
      4,
      { input_tokens: 50, output_tokens: 5 },
      { step_type: "checkpoint" },
    );
    step(
      5,
      { input_tokens: 1, output_tokens: 1 },
      { conversation_id: randomUUID() },
    );
    if (mode === "invalid-usage")
      step(6, { input_tokens: -1, output_tokens: 3 });
    result.result.usage = {
      input_tokens: 900000,
      output_tokens: 5000,
      total_tokens: 905000,
    };
    event(result);
    step(7, { input_tokens: 999999, output_tokens: 1 });
  } else if (mode === "catalogue-refresh") {
    const client = new Client({ name: "synthetic-cli", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(
          new URL("../src/backends/antigravity-mcp.mjs", import.meta.url),
        ),
      ],
      env: process.env,
      stderr: "pipe",
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const name =
        tools.find(({ name }) => name === "probe_new")?.name || "probe";
      const args = acp?.session
        ? { name: "qq_tool_call", arguments: { name, argumentsJson: "{}" } }
        : { name, arguments: {} };
      const reply = await client.callTool(args);
      if (reply.isError) throw Error("TOOL_FAILED");
      if (acp?.session) {
        const denied = await client.callTool({
          name: "qq_tool_call",
          arguments: { name: "not_authorized", argumentsJson: "{}" },
        });
        if (
          !denied.isError ||
          JSON.parse(denied.content[0].text).code !== "TOOL_DISABLED"
        )
          throw Error("UNAUTHORIZED_FALLBACK_ALLOWED");
      }
      fs.writeFileSync(
        path.join(process.cwd(), "catalogue-result.json"),
        JSON.stringify({ tools, reply }),
      );
    } finally {
      await client.close();
    }
    responseStep();
    event(result);
  } else if (mode === "media") {
    const client = new Client({ name: "synthetic-cli", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        fileURLToPath(
          new URL("../src/backends/antigravity-mcp.mjs", import.meta.url),
        ),
      ],
      env: process.env,
      stderr: "pipe",
    });
    try {
      await client.connect(transport);
      const mediaResult = await client.callTool({
        name: "probe",
        arguments: {},
      });
      const images = (
        await (await fetch(endpoint + "/catalog", { headers })).json()
      ).images;
      const nativeImageApprovals = await Promise.all(
        images.map(async (image) => {
          const approvals = [];
          for (const toolCall of [
            { name: "read_file", args: { Path: image.path } },
            { name: "view_file", args: { AbsolutePath: image.path } },
          ]) {
            const hook = spawn(
              process.execPath,
              [
                fileURLToPath(
                  new URL(
                    "../src/backends/antigravity-guard.mjs",
                    import.meta.url,
                  ),
                ),
              ],
              { env: process.env },
            );
            let output = "";
            hook.stdout.on("data", (data) => {
              output += data;
            });
            const done = once(hook, "close");
            hook.stdin.end(JSON.stringify({ toolCall }));
            const [code] = await done;
            if (code !== 0) throw Error("SYNTHETIC_IMAGE_HOOK_FAILED");
            approvals.push(JSON.parse(output).decision);
          }
          return approvals;
        }),
      );
      fs.writeFileSync(
        path.join(process.cwd(), "media-result.json"),
        JSON.stringify({
          ...mediaResult,
          nativeImageApprovals,
          observedImages: images.map((image, index) =>
            nativeImageApprovals[index].every(
              (decision) => decision === "auto_approve",
            )
              ? fs.readFileSync(image.path).toString("base64")
              : null,
          ),
        }),
      );
    } finally {
      await client.close();
    }
    responseStep();
    event(result);
  } else if (mode === "inline-source-output") {
    const { name, arguments: toolArgs } = JSON.parse(
      process.env.AGY_FIXTURE_TOOL,
    );
    const response = await fetch(endpoint + "/call", {
      method: "POST",
      headers,
      body: JSON.stringify({ name, arguments: toolArgs }),
    });
    if (!response.ok) throw Error("TOOL_FAILED");
    await response.json();
    responseStep();
    event(result);
  } else if (mode === "gaia-schema") {
    const slim = await (
      await fetch(endpoint + "/catalog", {
        headers: { ...headers, "x-qq-catalogue": "names" },
      })
    ).json();
    if (
      !slim.tools.some((t) => t.name === "gaia_act") ||
      !slim.tools.every((t) => Object.keys(t).length === 1)
    )
      throw Error("FIXTURE_HOOK_CATALOG_MISMATCH");
    for (const args of [
      {
        action: "astral.post",
        operation: "read",
        requestId: "PRIVATE_ARGUMENT",
      },
      { kind: "PRIVATE_ARGUMENT" },
    ]) {
      const response = await fetch(endpoint + "/call", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "gaia_act", arguments: args }),
      });
      const raw = (await response.json()).content[0].text;
      const err = JSON.parse(raw);
      if (
        err.code !== "INVALID_TOOL_ARGUMENTS" ||
        Buffer.byteLength(raw) > 8192 ||
        raw.includes("PRIVATE_ARGUMENT") ||
        (args.action
          ? err.tool?.inputSchema?.oneOf?.length !== 4
          : !err.tool?.actions?.includes("move"))
      )
        throw Error("FIXTURE_GAIA_SCHEMA_MISMATCH");
    }
    responseStep();
    event(result);
  } else if (mode === "schema-error") {
    const response = await call("probe");
    const error = JSON.parse((await response.json()).content[0].text);
    if (
      error.code !== "INVALID_TOOL_ARGUMENTS" ||
      error.tool?.name !== "probe" ||
      !error.tool?.inputSchema?.properties?.requestId ||
      JSON.stringify(error).includes("PRIVATE_ARGUMENT")
    )
      throw Error("TOOL_SCHEMA_RECOVERY_MISSING");
    responseStep();
    event(result);
  } else if (mode === "malformed") process.stdout.write("not JSON\n");
  else if (mode === "no-response") event(result);
  else if (mode === "wrong-result") {
    responseStep();
    result.result.conversation_id = randomUUID();
    event(result);
  } else if (mode === "duplicate-result") {
    responseStep();
    event(result);
    event(result);
  } else if (mode === "quota") {
    process.stderr.write("RESOURCE_EXHAUSTED fixture-private-provider-detail");
    event({
      ...result,
      result: {
        ...result.result,
        status: "ERROR",
        error: "429 fixture-private-provider-detail",
      },
    });
    process.exitCode = 3;
  } else if (mode === "orphan") {
    const descendant = spawn(
      process.execPath,
      [
        "-e",
        "process.on('SIGINT', () => {}); process.send('ready'); setInterval(() => {}, 1000);",
      ],
      {
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      },
    );
    await once(descendant, "message");
    descendant.disconnect();
    process.once("SIGINT", () => process.exit(0));
    await call("probe").catch(() => {});
  } else if (mode === "cancel") {
    process.once("SIGINT", async () => {
      const stale = await call("probe").catch(() => null);
      if (stale && stale.status !== 410) process.exitCode = 10;
      event(result);
      process.exit(process.exitCode || 0);
    });
    await call("probe").catch(() => {});
  } else {
    const catalogue = await fetch(endpoint + "/catalog", { headers });
    const tools = await catalogue.json();
    const expectedNames = acp ? "probe,qq_tool_call" : "probe";
    if (tools.tools.map(({ name }) => name).join(",") !== expectedNames)
      throw Error("CATALOGUE_MISMATCH");
    if ((await call("unknown")).status !== 403)
      throw Error("UNKNOWN_TOOL_ALLOWED");
    if (
      (await call("probe", { authorization: "Bearer invalid" })).status !== 403
    )
      throw Error("INVALID_TOKEN_ALLOWED");
    if (
      (await call("probe", { origin: "https://example.invalid" })).status !==
      403
    )
      throw Error("ORIGIN_ALLOWED");
    if (!(await call("probe")).ok) throw Error("TOOL_FAILED");
    responseStep();
    event(result);
    await waitForTerminalObservation(endpoint, headers);
    if ((await call("probe")).status !== 410)
      throw Error("COMPLETED_TURN_ALLOWED");
  }
}
