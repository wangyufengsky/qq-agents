// @ts-check
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { selectedWorldPaths } from "../src/gaia/generation.mjs";
import { bindRoleApp } from "../src/workspace/github-app.mjs";

try {
  const { values: v } = parseArgs({
    options: {
      data: { type: "string" },
      agent: { type: "string" },
      repo: { type: "string" },
      "app-id": { type: "string" },
      key: { type: "string" },
    },
  });
  if (
    !v.data ||
    !v.agent ||
    !v.repo ||
    !v.key ||
    !Number.isSafeInteger(Number(v["app-id"]))
  )
    throw Error("INVALID_REQUEST");
  const root = path.resolve(v.data);
  const config = JSON.parse(
    fs.readFileSync(selectedWorldPaths(root).config, "utf8"),
  );
  if (!config.agents.some((/** @type {{id:string}} */ a) => a.id === v.agent))
    throw Error("AGENT_NOT_FOUND");
  console.log(
    JSON.stringify(
      await bindRoleApp(root, v.agent, v.repo, {
        appId: Number(v["app-id"]),
        privateKey: fs.readFileSync(v.key, "utf8"),
      }),
    ),
  );
} catch {
  console.error(
    "绑定失败。请检查 --data、--agent、--app-id、--key 和 --repo，并确认 App 已安装到此仓库且有内容和拉取请求读写权限。",
  );
  process.exitCode = 1;
}
