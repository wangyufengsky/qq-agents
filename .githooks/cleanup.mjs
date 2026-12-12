// @ts-check
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const GiB = 1024 ** 3;

/** @param {number} bytes */
export function pressure(bytes) {
  if (bytes < 20 * GiB) return "优先清理";
  if (bytes < 30 * GiB) return "空间提醒";
  return "正常";
}

/** @param {string[]} args */
function git(...args) {
  return execFileSync("git", ["--no-optional-locks", ...args], {
    encoding: "utf8",
    stdio: "pipe",
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function worktrees() {
  return git("worktree", "list", "--porcelain", "-z")
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const [first, ...fields] = record.split("\0");
      const dir = first.slice("worktree ".length);
      const head = fields.find((x) => x.startsWith("HEAD "))?.slice(5);
      const branch = fields
        .find((x) => x.startsWith("branch refs/heads/"))
        ?.slice(18);
      return {
        dir: path.normalize(dir),
        head,
        branch,
        protected: fields.some((x) => /^(locked|prunable|bare)( |$)/.test(x)),
      };
    });
}

/** @param {ReturnType<typeof worktrees>[number]} tree */
function reason(tree) {
  if (tree.protected || !tree.branch || tree.branch === "main" || !tree.head)
    return "锁定、失效或非任务分支";
  if (!fs.existsSync(tree.dir) || fs.lstatSync(tree.dir).isSymbolicLink())
    return "目录异常";
  const merged = spawnSync(
    "git",
    ["merge-base", "--is-ancestor", tree.head, "refs/remotes/origin/main"],
    { stdio: "ignore", timeout: 10000 },
  );
  if (merged.status !== 0) return "未合并或无法确认";
  const entries = git(
    "-C",
    tree.dir,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=normal",
    "--ignored",
    "--ignore-submodules=none",
  ).split("\0");
  if (
    entries.some((x) => x && x !== "!! node_modules/" && x !== "!! .DS_Store")
  )
    return "有修改、未跟踪或忽略文件";
  return null;
}

function processScan() {
  // A missing utility or an incomplete scan cannot establish that a tree is idle.
  const result = spawnSync("lsof", ["-nP", "-Fn0"], {
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (
    result.status !== 0 ||
    result.stderr ||
    !result.stdout.includes("\0n/") ||
    !result.stdout.includes("\0n" + process.cwd() + "\0")
  )
    return null;
  const names = result.stdout
    .split("\0")
    .filter((field) => field.startsWith("n/"));
  return (/** @type {string} */ dir) => {
    const root = "n" + fs.realpathSync(dir);
    return names.some((s) => s === root || s.startsWith(root + path.sep));
  };
}

/** @param {string} target */
function removeWorktree(target) {
  const [main, ...trees] = worktrees();
  const tree = trees.find((t) => t.dir === target);
  if (
    !tree ||
    !path.isAbsolute(target) ||
    target.startsWith(main.dir + path.sep) ||
    main.branch !== "main" ||
    fs.realpathSync(main.dir) !== process.cwd()
  )
    throw Error("请在主工作区按清单指定附加工作树的绝对路径");
  if (git("rev-parse", "HEAD") !== git("rev-parse", "refs/remotes/origin/main"))
    throw Error("请先同步 main");
  if (
    process.env.GIT_DIR ||
    process.env.GIT_WORK_TREE ||
    process.env.GIT_INDEX_FILE
  )
    throw Error("请在普通终端执行移除");
  const common = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  if (git("-C", target, ...common) !== git(...common))
    throw Error("工作树归属不一致");
  const protectedPaths = deployment(main.dir, true);
  const actual = fs.realpathSync(target);
  if (
    [...protectedPaths].some(
      (deployed) =>
        actual === deployed ||
        actual.startsWith(deployed + path.sep) ||
        deployed.startsWith(actual + path.sep),
    )
  )
    throw Error("工作树与部署目录重叠");
  const busy = processScan();
  if (!busy) throw Error("无法确认进程占用");
  if (busy(tree.dir)) throw Error("工作树仍在使用");
  const problem = reason(tree);
  if (problem) throw Error(problem);
  if (git("-C", target, "rev-parse", "HEAD").trim() !== tree.head)
    throw Error("工作树提交已变化");
  git("worktree", "remove", "--", tree.dir);
  console.log("已移除工作树，保留分支");
}

/** @param {string} root @param {string} child */
function directories(root, child) {
  const folder = path.join(root, child);
  if (!fs.existsSync(folder)) return [];
  if (fs.lstatSync(folder).isSymbolicLink()) throw Error("跳过链接目录");
  return fs
    .readdirSync(folder, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(folder, d.name));
}

/** @param {string} main @param {boolean} summary */
function deployment(main, summary) {
  const legacy = path.join(main, ".runtime");
  const config = spawnSync(
    "git",
    ["config", "--local", "--get", "qqagents.deploymentRoot"],
    { encoding: "utf8" },
  );
  const root = config.stdout?.trim();
  if (
    config.status !== 1 &&
    (!root || !path.isAbsolute(root) || config.status !== 0)
  )
    throw Error("部署根目录配置无效");
  const roots = new Set([legacy]);
  const protectedPaths = new Set();
  const references = new Set();
  let incomplete = false;
  /** @param {string} file */
  function record(file) {
    return JSON.parse(fs.readFileSync(file, "utf8"), (_key, value) => {
      if (!summary && typeof value === "string") {
        for (const part of value.split(/[\\/]/)) references.add(part);
      }
      return value;
    });
  }
  if (root) {
    const file = path.join(root, "data", "deployment.json");
    if (
      fs.lstatSync(root).isSymbolicLink() ||
      fs.lstatSync(path.dirname(file)).isSymbolicLink() ||
      !fs.lstatSync(file).isFile()
    )
      throw Error("部署记录不是普通文件");
    const info = record(file);
    for (const key of [
      "codeRoot",
      "rollbackRoot",
      "backupRoot",
      "previousCodeRoot",
    ]) {
      if (key !== "codeRoot" && info[key] == null) {
        if (key !== "previousCodeRoot") incomplete = true;
        continue;
      }
      if (!path.isAbsolute(info[key]) || !fs.statSync(info[key]).isDirectory())
        throw Error("部署记录不完整");
      protectedPaths.add(fs.realpathSync(info[key]));
    }
    if (incomplete)
      console.log("回滚和备份信息不完整，保留未识别的发布和备份目录");
    const snapshot =
      info.backupRoot && path.join(info.backupRoot, "deployment.json");
    if (!summary && snapshot && fs.existsSync(snapshot)) {
      if (!fs.lstatSync(snapshot).isFile()) throw Error("备份记录不是普通文件");
      record(snapshot);
    }
    roots.add(path.resolve(root));
  }
  const busy = !summary && root && !incomplete ? processScan() : null;
  /** @param {string} dir */
  function disposition(dir) {
    if (protectedPaths.has(fs.realpathSync(dir))) return "保留";
    if (incomplete) return "信息未知，保留";
    if (busy?.(dir)) return "进程占用";
    if (references.has(path.basename(dir))) return "记录引用";
    return busy ? "待复核" : "待复核（占用未知）";
  }
  for (const base of roots) {
    if (!fs.existsSync(base)) continue;
    if (fs.lstatSync(base).isSymbolicLink()) throw Error("部署根目录为链接");
    const releases = directories(base, "releases");
    const backups = directories(base, "backups");
    const label = base === legacy ? "仓库" : "部署";
    console.log(
      label + "：发布目录 " + releases.length + "，备份 " + backups.length,
    );
    if (!summary && root) {
      for (const dir of [...releases, ...backups]) {
        console.log(disposition(dir), JSON.stringify(dir));
      }
    }
  }
  if (!root && !summary)
    console.log("未配置 qqagents.deploymentRoot，仅统计仓库目录");
  if (root) protectedPaths.add(fs.realpathSync(root));
  return protectedPaths;
}

/** @param {string[]} args */
export function run(args) {
  const { values } = parseArgs({
    args,
    options: {
      summary: { type: "boolean" },
      "remove-worktree": { type: "string" },
    },
  });
  const target = values["remove-worktree"];
  if (target !== undefined) {
    if (values.summary) throw Error("摘要模式只读");
    return removeWorktree(target);
  }
  const [main, ...trees] = worktrees();
  const { bavail, bsize } = fs.statfsSync(main.dir);
  const free = bavail * bsize;
  console.log(
    "开发盘剩余 " +
      (free / GiB).toFixed(1) +
      " GiB（" +
      pressure(free) +
      "），附加工作树 " +
      trees.length,
  );
  if (!values.summary) {
    for (const tree of trees) {
      console.log(
        reason(tree) ?? "已合并，需复核占用",
        JSON.stringify(tree.dir),
      );
    }
  }
  deployment(main.dir, !!values.summary);
  if (values.summary)
    console.log("收尾检查：node .githooks/cleanup.mjs（只读）");
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(
      "清理检查中止：",
      error instanceof Error &&
        error.constructor === Error &&
        !("code" in error)
        ? error.message
        : "请检查 Git、部署记录和目录权限",
    );
    process.exitCode = 1;
  }
}
