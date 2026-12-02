import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { DatabaseSync, StatementSync } from "node:sqlite";

const root = process.env.GAIA_U7_TRACE_ROOT;
if (!root) throw Error("GAIA_U7_TRACE_ROOT_REQUIRED");
const archived = process.env.GAIA_U7_TRACE_ARCHIVE;
const report = process.env.GAIA_U7_TRACE_REPORT;
const access = { sql: 0, filesystem: 0, oldTables: 0, oldPaths: 0 };
const tables = new Set();
const sourceRoots = new Set([root, fs.realpathSync(root)]);
const archiveRoots = archived
  ? new Set([archived, fs.realpathSync(archived)])
  : new Set();
const retiredName =
  /^(?:home_|garden_|board_|story_|habitat_visit_authorizations$|habitat_layout_(?:source|target)$|dream_board_sources$)/i;
const table =
  /\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:[\w"]+\.)?["'`[]?([a-z_]\w*)/gi;
const schema =
  /\b(?:sqlite_schema|sqlite_master|pragma_table_info|table_info)\b/i;
const schemaTable =
  /["'`]((?:home_|garden_|board_|story_|habitat_visit_authorizations|habitat_layout_(?:source|target)|dream_board_sources)[a-z0-9_]*)["'`]/gi;
const source =
  /^(?:memory\.sqlite(?:-(?:shm|wal))?|gaia|media|world-media|files|voices|config\.json)(?:[\\/]|$)/;
const queries = new WeakMap();
const attachedLiteral = /\bATTACH(?:\s+DATABASE)?\s+'((?:[^']|'')*)'/gi;
const isAttach = /^\s*ATTACH\b/i;

function oldPath(value) {
  if (value instanceof URL && value.protocol === "file:")
    value = fileURLToPath(value);
  if (Buffer.isBuffer(value)) value = value.toString();
  if (typeof value !== "string" || value === ":memory:") return false;
  if (value.startsWith("file:")) value = fileURLToPath(value);
  const absolute = path.resolve(value);
  return (
    [...archiveRoots].some(
      (dir) => absolute === dir || absolute.startsWith(dir + path.sep),
    ) ||
    [...sourceRoots].some((dir) => source.test(path.relative(dir, absolute)))
  );
}

function assessQuery(query) {
  if (typeof query !== "string") return;
  for (const [, name] of query.matchAll(table))
    if (retiredName.test(name)) return name;
  if (schema.test(query)) {
    for (const [, name] of query.matchAll(schemaTable))
      if (retiredName.test(name)) return name;
  }
}

for (const name of ["prepare", "exec"]) {
  const prior = DatabaseSync.prototype[name];
  DatabaseSync.prototype[name] = function (sql, ...args) {
    access.sql++;
    const retired = assessQuery(sql);
    if (retired) {
      tables.add(retired);
      access.oldTables++;
    }
    if (oldPath(this.location())) access.oldPaths++;
    for (const [, name] of String(sql).matchAll(attachedLiteral))
      if (oldPath(name.replaceAll("''", "'"))) access.oldPaths++;
    const result = prior.call(this, sql, ...args);
    if (name === "prepare") queries.set(result, sql);
    return result;
  };
}
for (const name of ["get", "all", "iterate", "run"]) {
  const prior = StatementSync.prototype[name];
  StatementSync.prototype[name] = function (...args) {
    const sql = queries.get(this) ?? "";
    if (schema.test(sql) || isAttach.test(sql)) {
      const params = args.flatMap((value) =>
        value && typeof value === "object" ? Object.values(value) : [value],
      );
      if (isAttach.test(sql) && params.some(oldPath)) access.oldPaths++;
      if (schema.test(sql)) {
        for (const value of params)
          if (typeof value === "string" && retiredName.test(value)) {
            tables.add(value);
            access.oldTables++;
          }
      }
    }
    return prior.apply(this, args);
  };
}

function filesystem(target, names) {
  for (const name of names) {
    const prior = target[name];
    const wrapped = function (file, ...args) {
      access.filesystem++;
      if (oldPath(file)) access.oldPaths++;
      if (/^(?:copyFile|rename|link)/.test(name) && oldPath(args[0]))
        access.oldPaths++;
      return prior.call(this, file, ...args);
    };
    if (prior.native)
      wrapped.native = function (file, ...args) {
        access.filesystem++;
        if (oldPath(file)) access.oldPaths++;
        return prior.native(file, ...args);
      };
    target[name] = wrapped;
  }
}
filesystem(fs, [
  "accessSync",
  "existsSync",
  "lstatSync",
  "statSync",
  "mkdirSync",
  "openSync",
  "readFileSync",
  "readdirSync",
  "realpathSync",
  "writeFileSync",
  "createReadStream",
  "createWriteStream",
  "unlinkSync",
  "rmSync",
  "opendirSync",
  "copyFileSync",
  "renameSync",
  "linkSync",
]);
filesystem(fs.promises, [
  "access",
  "lstat",
  "stat",
  "mkdir",
  "open",
  "readFile",
  "readdir",
  "realpath",
  "writeFile",
  "unlink",
  "rm",
  "opendir",
  "copyFile",
  "rename",
  "link",
]);
syncBuiltinESMExports();
process.once("exit", () =>
  fs.writeFileSync(
    report,
    JSON.stringify({ ...access, tables: [...tables].sort() }),
  ),
);
