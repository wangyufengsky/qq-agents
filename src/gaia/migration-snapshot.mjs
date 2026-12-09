// @ts-check
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { openNoFollowAsync } from "../core/no-follow.mjs";
import { assertDurableWorldResources } from "./migration-resource-links.mjs";
import { acquireProcessLock } from "../core/process-lifecycle.mjs";
import { backupDatabase } from "../memory/backup.mjs";
import { readState, writeState } from "../updates/installation.mjs";
import {
  createGaiaCheckpoint,
  verifyGaiaCheckpoint,
  withSourceWriteLocks,
} from "./checkpoint.mjs";
import {
  inspectWorldSource,
  inspectWorldFiles,
  worldSourcePaths,
} from "./migration-inventory.mjs";

const invalid = () => Error("BACKUP_INTEGRITY_FAILED");
const marker = "cut.json";

const originRecord = z.strictObject({
  format: z.literal(1),
  installationId: z.uuid(),
  worldId: z.uuid(),
});

/** @param {string} root @param {unknown} worldId */
function installationOrigin(root, worldId) {
  const file = path.join(root, "unification-origin.json");
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    writeState(
      file,
      originRecord.parse({
        format: 1,
        installationId: randomUUID(),
        worldId: worldId ?? randomUUID(),
      }),
    );
  }
  const origin = originRecord.parse(readState(file));
  if (worldId && worldId !== origin.worldId) throw invalid();
  return origin;
}

/** @param {string} source @param {string} child */
function contains(source, child) {
  const part = path.relative(source, child);
  return (
    part === "" ||
    (!path.isAbsolute(part) &&
      part !== ".." &&
      !part.startsWith(".." + path.sep))
  );
}

/** @typedef {{name:string,bytes:number,sha256:string,executable?:true,link?:string}} Entry */

/** @param {string} source @param {string} name */
function projectFiles(source, name) {
  const relative =
    /^(?:resources\/)?project-work\/[^/]+\/[^/]+\/files\/(.+)$/.exec(name)?.[1];
  return (
    relative && path.resolve(source, ...relative.split("/").map(() => ".."))
  );
}

/** @param {string} source @param {string} name @param {string|null} destination @param {Entry[]} entries */
async function visit(source, name, destination, entries) {
  const stat = await fs.promises.lstat(source);
  const project = projectFiles(source, name);
  if (stat.isSymbolicLink() && project) {
    const link = await fs.promises.readlink(source);
    if (
      !link ||
      path.isAbsolute(link) ||
      /[\\:]/.test(link) ||
      !contains(project, path.resolve(path.dirname(source), link))
    )
      throw invalid();
    // Resolve ownership without opening the target. Both the logical and
    // effective target must stay under this workspace.
    const resolved = await fs.promises.realpath(source).catch(() => "");
    if (!resolved || !contains(await fs.promises.realpath(project), resolved))
      throw invalid();
    if (destination)
      await fs.promises.symlink(
        link,
        destination,
        (await fs.promises.lstat(resolved)).isDirectory() ? "dir" : "file",
      );
    entries.push({
      name,
      bytes: Buffer.byteLength(link),
      sha256: createHash("sha256").update(link).digest("hex"),
      link,
    });
    return;
  }
  if (stat.isDirectory()) {
    if (destination) await fs.promises.mkdir(destination, { mode: 0o700 });
    for (const child of (await fs.promises.readdir(source)).sort()) {
      await visit(
        path.join(source, child),
        name + "/" + child,
        destination && path.join(destination, child),
        entries,
      );
    }
    return;
  }
  if (!stat.isFile()) throw invalid();
  const executable = project && (stat.mode & 0o100) !== 0;
  const input = await openNoFollowAsync(source);
  let output;
  try {
    if (destination) output = await fs.promises.open(destination, "wx", 0o600);
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of input.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      bytes += chunk.length;
      if (output) await output.writeFile(chunk);
    }
    if (bytes !== stat.size) throw invalid();
    if (executable) await output?.chmod(0o700);
    await output?.sync();
    entries.push({
      name,
      bytes,
      sha256: hash.digest("hex"),
      ...(executable && { executable: true }),
    });
  } finally {
    try {
      await input.close();
    } finally {
      await output?.close();
    }
  }
}

/** @param {string} source @param {string} destination */
export async function copyProjectWorkTree(source, destination) {
  await visit(source, "project-work", destination, []);
}

/** @param {ReturnType<typeof worldSourcePaths>} files @param {string|null} dest */
export async function sourceResourceEntries(files, dest) {
  /** @type {Entry[]} */
  const items = [];
  await visit(
    files.config,
    "config.json",
    dest && path.join(dest, "config.json"),
    items,
  );
  // Content-addressed media can have both a room and an ordinary source. Keep the
  // entire private sidecar alongside its bytes, even when only one source is world-owned.
  for (const name of [
    "deployment.json",
    "media",
    "world-media",
    "files",
    "project-work",
    "voices",
  ]) {
    const source = path.join(files.root, name);
    if (fs.lstatSync(source, { throwIfNoEntry: false }))
      await visit(source, name, dest && path.join(dest, name), items);
  }
  return items;
}

/** @param {string} dir */
async function bundleEntries(dir) {
  /** @type {Entry[]} */
  const items = [];
  for (const name of (await fs.promises.readdir(dir)).sort()) {
    if (name !== marker) await visit(path.join(dir, name), name, null, items);
  }
  return items;
}

/** @param {string} file */
async function readJson(file) {
  const fd = await openNoFollowAsync(file);
  try {
    if (!(await fd.stat()).isFile()) throw invalid();
    return JSON.parse(await fd.readFile("utf8"));
  } finally {
    await fd.close();
  }
}

/** @param {string} dir @param {Entry[]} files */
async function verifyMedia(dir, files) {
  const entries = new Map(files.map((entry) => [entry.name, entry]));
  for (const entry of files) {
    const match =
      /^resources\/(?:media|world-media)\/[a-z][a-z0-9_-]{0,63}\/([a-f0-9]{64})\.(bin|json)$/.exec(
        entry.name,
      );
    if (!match) continue;
    const base = entry.name.slice(0, entry.name.lastIndexOf("."));
    const binary = entries.get(base + ".bin");
    if (!binary || binary.sha256 !== match[1] || !entries.has(base + ".json"))
      throw invalid();
    if (match[2] === "json") {
      const meta = await readJson(path.join(dir, entry.name));
      if (meta.id !== match[1] || meta.bytes !== binary.bytes) throw invalid();
    }
  }
}

/** @param {string} dir */
export async function verifyWorldCut(dir) {
  const record = await readJson(path.join(dir, marker));
  if (
    record.format !== 1 ||
    !["legacy", "paired"].includes(record.source) ||
    !isDeepStrictEqual(record.files, await bundleEntries(dir))
  )
    throw invalid();
  const required = [
    "resources/config.json",
    "database/memory.sqlite",
    "origin.json",
    "inventory.json",
  ];
  if (record.source === "paired")
    required.push("database/gaia.sqlite", "database/checkpoint.json");
  const names = new Set(
    record.files.map((/** @type {Entry} */ entry) => entry.name),
  );
  if (required.some((entry) => !names.has(entry))) throw invalid();
  const database = path.join(dir, "database");
  if (record.source === "paired") await verifyGaiaCheckpoint(database);
  else if (
    !isDeepStrictEqual(await fs.promises.readdir(database), ["memory.sqlite"])
  )
    throw invalid();
  const inventory = inspectWorldFiles({
    root: dir,
    memory: path.join(database, "memory.sqlite"),
    world: path.join(database, "gaia.sqlite"),
    config: path.join(dir, "resources", "config.json"),
  });
  if (
    inventory.source !== record.source ||
    !isDeepStrictEqual(
      inventory,
      await readJson(path.join(dir, "inventory.json")),
    )
  )
    throw invalid();
  const origin = originRecord.parse(
    await readJson(path.join(dir, "origin.json")),
  );
  if (inventory.clock && inventory.clock.id !== origin.worldId) throw invalid();
  await verifyMedia(dir, record.files);
  const memory = new DatabaseSync(path.join(database, "memory.sqlite"), {
    readOnly: true,
  });
  try {
    assertDurableWorldResources(memory, dir, record.files);
  } finally {
    memory.close();
  }
  return {
    format: 1,
    source: record.source,
    installationId: origin.installationId,
    worldId: origin.worldId,
    files: names.size,
    cutId: createHash("sha256")
      .update(JSON.stringify([record.source, record.files]))
      .digest("hex"),
  };
}

/** @param {{data:string,config?:string,destination:string}} options */
export async function snapshotWorldSource({ data, config, destination }) {
  const files = worldSourcePaths(data, config);
  const parent = await fs.promises.realpath(
    path.dirname(path.resolve(destination)),
  );
  const dest = path.join(parent, path.basename(path.resolve(destination)));
  const root = await fs.promises.realpath(files.root);
  const configDir = await fs.promises.realpath(path.dirname(files.config));
  if (contains(root, dest) || contains(path.join(configDir, "gaia"), dest))
    throw Error("BACKUP_SAME_PATH");
  const lock = acquireProcessLock(root, { recover: true });
  try {
    // mkdir is exclusive. A crash leaves an unverified bundle, never a published cut.
    await fs.promises.mkdir(dest, { mode: 0o700 });
    const dbDir = path.join(dest, "database");
    const resDir = path.join(dest, "resources");
    await fs.promises.mkdir(resDir, { mode: 0o700 });
    const paired = fs.lstatSync(files.world, { throwIfNoEntry: false });
    const source = paired ? "paired" : "legacy";
    const capture = async () => {
      const inventory = inspectWorldSource(data, config);
      if (inventory.source !== source) throw invalid();
      const copied = await sourceResourceEntries(files, resDir);
      if (
        !isDeepStrictEqual(copied, await sourceResourceEntries(files, null)) ||
        copied[0]?.sha256 !== inventory.configSha256
      )
        throw invalid();
      const origin = installationOrigin(root, inventory.clock?.id);
      writeState(path.join(dest, "origin.json"), origin);
      writeState(path.join(dest, "inventory.json"), inventory);
    };
    if (paired) {
      await createGaiaCheckpoint({
        world: files.world,
        memory: files.memory,
        destination: dbDir,
        captureCut: capture,
      });
    } else {
      await fs.promises.mkdir(dbDir, { mode: 0o700 });
      await withSourceWriteLocks([files.memory], async () => {
        await backupDatabase(files.memory, path.join(dbDir, "memory.sqlite"));
        const copied = new DatabaseSync(path.join(dbDir, "memory.sqlite"));
        try {
          copied.exec("PRAGMA journal_mode=DELETE");
        } finally {
          copied.close();
        }
        await capture();
        if (fs.lstatSync(files.world, { throwIfNoEntry: false }))
          throw invalid();
      });
    }
    writeState(path.join(dest, marker), {
      format: 1,
      source,
      files: await bundleEntries(dest),
    });
    return await verifyWorldCut(dest);
  } finally {
    lock.release();
  }
}
