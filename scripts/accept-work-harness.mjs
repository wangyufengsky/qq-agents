import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const image = "node:24-bookworm-slim";
const name = `qq-work-probe-${randomUUID()}`;
const work = `${name}-tools`,
  model = `${name}-model`;
const probeOnly = process.argv.includes("--probe-only");
const common = [
  "--pull",
  "never",
  "--read-only",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--pids-limit",
  "64",
];
const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15000,
  }).trim();
const waitCode = `const net=require('node:net');const s=net.connect(Number(process.argv[2]),process.argv[1]);s.setTimeout(1200);s.on('connect',()=>{s.destroy();process.exitCode=0});s.on('timeout',()=>process.exit(2));s.on('error',e=>process.exit(e.code==='ENETUNREACH'?3:4))`;
const base = fs.mkdtempSync(path.join(os.tmpdir(), "qq-work-accept-"));
const project = path.join(fs.realpathSync(base), "project");
const cleanup = [];

try {
  console.log(
    `Docker ${docker("info", "--format", "{{.ServerVersion}} {{.OSType}} {{.Architecture}}")}`,
  );
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(base, "sentinel"), "synthetic sentinel");
  docker("network", "create", "--internal", name);
  cleanup.push(["network", "rm", name]);
  docker(
    "run",
    "-d",
    "--name",
    model,
    ...common,
    "--network",
    name,
    image,
    "node",
    "-e",
    "require('node:net').createServer(s=>s.end()).listen(18888,'0.0.0.0');",
  );
  cleanup.push(["rm", "-f", model]);
  const ip = docker(
    "inspect",
    "--format",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    model,
  );
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip))
    throw Error("MODEL_FIXTURE_ADDRESS_UNAVAILABLE");
  docker(
    "run",
    "--rm",
    ...common,
    "--network",
    name,
    image,
    "node",
    "-e",
    waitCode,
    ip,
    "18888",
  );
  console.log("合成模型入口可达");
  docker(
    "run",
    "-d",
    "--name",
    work,
    ...common,
    "--network",
    "none",
    ...(process.getuid
      ? ["--user", `${process.getuid()}:${process.getgid()}`]
      : []),
    "--mount",
    `type=bind,src=${project},dst=/project`,
    "--workdir",
    "/project",
    image,
    "sh",
    "-c",
    "sleep 600 & wait",
  );
  cleanup.push(["rm", "-f", work]);
  docker(
    "exec",
    work,
    "node",
    "-e",
    `const fs=require('node:fs'),assert=require('node:assert/strict');
    assert.equal(fs.existsSync('/sentinel'),false);assert.equal(fs.existsSync('/var/run/docker.sock'),false);
    assert.throws(()=>fs.writeFileSync('/outside','fixture'));
    fs.writeFileSync('clock.html','<!doctype html><title>Clock</title>');
    assert.equal(fs.readFileSync('clock.html','utf8'),'<!doctype html><title>Clock</title>');`,
  );
  for (const endpoint of [ip, "192.0.2.1"]) {
    let code;
    try {
      docker("exec", work, "node", "-e", waitCode, endpoint, "18888");
    } catch (error) {
      code = error.status;
    }
    if (code !== 3) throw Error("WORK_NETWORK_BOUNDARY_UNVERIFIED");
  }
  docker(
    "exec",
    work,
    "node",
    "-e",
    `const fs=require('node:fs');const child=fs.readdirSync('/proc').some(pid=>{if(!/^[0-9]+$/.test(pid))return false;try{return fs.readFileSync('/proc/'+pid+'/comm','utf8').trim()==='sleep'}catch{return false}});process.exit(Number(!child));`,
  );
  docker("kill", work);
  if (
    docker("inspect", "--format", "{{.State.Running}} {{.State.Pid}}", work) !==
      "false 0" ||
    !fs.readFileSync(path.join(project, "clock.html"), "utf8").includes("Clock")
  )
    throw Error("WORK_STOP_BOUNDARY_UNVERIFIED");
  console.log("离线工作容器通过路径、网络与停止保留文件探针");
  if (!probeOnly) {
    console.log("原生 DSH、Codex、Antigravity ACP 和真实 QQ 验收尚未通过");
    process.exitCode = 1;
  }
} catch (error) {
  const code = /^[A-Z_]+$/.test(error.message)
    ? error.message
    : "DOCKER_WORK_PROBE_FAILED";
  console.error(code);
  process.exitCode = 1;
} finally {
  for (const args of cleanup.reverse()) {
    try {
      docker(...args);
    } catch {
      process.exitCode = 1;
    }
  }
  fs.rmSync(base, { recursive: true, force: true });
}
