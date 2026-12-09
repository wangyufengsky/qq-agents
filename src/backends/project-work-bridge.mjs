// @ts-check
import fs from "node:fs";
import { createConnection, createServer } from "node:net";
import { createInterface } from "node:readline";

const socket = "/tmp/qq-project-work.sock";
const toolName = "work_command";
const head = "mcp_qq-agents_" + toolName;
/** @param {unknown} value */
const json = (value) => JSON.stringify(value) + "\n";
/** @param {NodeJS.ReadableStream} input */
const lines = (input) => createInterface({ input });
const mode = process.argv[2];

/** @param {string} socketPath @param {unknown} request */
async function call(socketPath, request) {
  const stream = createConnection(socketPath);
  const abort = AbortSignal.timeout(66000);
  const stop = () => stream.destroy(Error("WORK_EXECUTION_REJECTED"));
  abort.addEventListener("abort", stop, { once: true });

  let body = "";
  stream.setEncoding("utf8");
  stream.once("connect", () => stream.write(json(request)));
  stream.on("data", (chunk) => {
    body += chunk;
    if (Buffer.byteLength(body) > 140000) stop();
  });
  const result = new Promise((resolve, reject) => {
    stream.once("end", () => {
      try {
        resolve(JSON.parse(body));
      } catch (error) {
        reject(error);
      }
    });
    stream.once("error", reject);
  });
  try {
    return await result;
  } finally {
    abort.removeEventListener("abort", stop);
    stream.destroy();
  }
}

if (mode === "dsh") {
  try {
    const sep = process.argv.indexOf("--", 4);
    if (sep < 0) throw Error();
    const result = await call(process.argv[3], {
      argv: process.argv.slice(sep + 1),
      cwd: process.cwd(),
    });
    const receipt = /** @type {{stdout:string,stderr:string,code:number}} */ (
      result
    );
    process.stdout.write(receipt.stdout);
    process.stderr.write(receipt.stderr);
    process.exitCode = receipt.code;
  } catch {
    process.stderr.write("WORK_EXECUTION_REJECTED\n");
    process.exitCode = 124;
  }
} else if (mode === "setup-acp") {
  const root = "/tmp/model";
  fs.mkdirSync(root + "/.agents/agents", { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    root + "/settings.json",
    json({
      toolPermission: "request-review",
      useG1Credits: false,
      permissions: {
        deny: ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)"],
        allow: ["mcp(qq-agents/work_command)"],
      },
    }),
  );
  fs.writeFileSync(
    root + "/.agents/agents/qq-agents.md",
    "---\nname: qq-agents\ndescription: Offline project work\nmainAgent: true\nsubagent: false\ntools:\n  - finish\nenable_mcp_tools: true\ncommandExecutionPolicy: off\n---\nUse only the project work_command tool.\n",
  );
  fs.writeFileSync(root + "/.agents/mcp_config.json", "{}\n");
  fs.writeFileSync(
    root + "/.agents/hooks.json",
    json({
      "qq-agents": {
        PreToolUse: [
          {
            matcher: "*",
            hooks: [
              {
                type: "command",
                command: "/usr/local/bin/node /native/bridge.mjs guard",
                timeout: 5,
              },
            ],
          },
        ],
      },
    }),
  );
  const config = "/state/profile/config";
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  const noPlugins = { plugins: { swarm: { enabled: false } } };
  for (const [name, value] of [
    ["config.json", noPlugins],
    ["mcp_config.json", {}],
  ]) {
    const file = config + "/" + name;
    if (!fs.existsSync(file))
      fs.writeFileSync(file, json(value), { flag: "wx", mode: 0o600 });
    if (
      !fs.lstatSync(file).isFile() ||
      JSON.stringify(JSON.parse(fs.readFileSync(file, "utf8"))) !==
        JSON.stringify(value)
    )
      throw Error("ANTIGRAVITY_PROFILE_UNSAFE");
  }
} else if (mode === "guard") {
  let allowed = false;
  try {
    const input = fs.readFileSync(0, "utf8");
    if (Buffer.byteLength(input) <= 1048576) {
      const { toolCall } = JSON.parse(input);
      allowed = [head, "finish"].includes(toolCall?.name);
    }
  } catch {
    /* A hook parsing failure cannot authorize a native tool. */
  }
  process.stdout.write(
    json({
      decision: allowed ? "auto_approve" : "deny",
      reason: "PROJECT_WORK_TOOL_POLICY",
    }),
  );
} else if (mode === "relay") {
  let sequence = 0;
  const pending = new Map();
  const server = createServer((client) => {
    const id = ++sequence;
    pending.set(id, client);
    client.on("error", () => client.destroy());
    client.once("close", () => pending.delete(id));
    lines(client).once("line", (line) => {
      try {
        const { command } = JSON.parse(line);
        if (typeof command !== "string" || command.length > 16000)
          throw Error();
        process.stdout.write(json({ id, command }));
      } catch {
        client.end("null");
      }
    });
  });
  const input = lines(process.stdin);
  input.on("line", (line) => {
    try {
      const { id, result } = JSON.parse(line);
      pending.get(id)?.end(json(result));
    } catch {
      /* The request expires if its owner went away. */
    }
  });
  input.once("close", () => {
    for (const client of pending.values()) client.destroy();
    server.close();
  });
  process.umask(0o077);
  server.listen(socket, () => process.stdout.write(json({ ready: true })));
} else if (mode === "acp") {
  const spec = JSON.parse(process.argv[3]);
  lines(process.stdin).on("line", async (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return;
    }
    if (!Object.hasOwn(request, "id")) return;
    const { id, method, params } = request;
    let result;
    if (method === "initialize")
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "qq-agents", version: "1" },
      };
    else if (method === "ping") result = {};
    else if (method === "tools/list") result = { tools: [spec] };
    else if (method === "tools/call") {
      try {
        if (
          params?.name !== toolName ||
          Object.keys(params.arguments).length !== 1 ||
          typeof params.arguments.command !== "string"
        )
          throw Error();
        const receipt = await call(socket, {
          command: params.arguments.command,
        });
        if (!receipt) throw Error();
        result = { content: [{ type: "text", text: JSON.stringify(receipt) }] };
      } catch {
        result = {
          isError: true,
          content: [{ type: "text", text: "PROJECT_WORK_COMMAND_FAILED" }],
        };
      }
    }
    process.stdout.write(
      json({
        jsonrpc: "2.0",
        id,
        ...(result
          ? { result }
          : { error: { code: -32601, message: "Unavailable" } }),
      }),
    );
  });
}
