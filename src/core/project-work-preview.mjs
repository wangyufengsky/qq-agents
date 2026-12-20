import { randomBytes } from "node:crypto";
import { extname } from "node:path";
import { zipSync } from "fflate";

export const projectPreviewPrefix = "/project-work-preview/";
const previewTtl = 20 * 60_000;
const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const html = (name) => /\.html?$/i.test(name);
const previewable = (name) =>
  html(name) || /\.(md|png|jpe?g|gif|webp|avif|svg|ico)$/i.test(name);
const encodePath = (name) => name.split("/").map(encodeURIComponent).join("/");
const safePath = (name) =>
  typeof name === "string" &&
  !name.includes("\\") &&
  ![...name].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  }) &&
  name.split("/").every((part) => part && part !== "." && part !== "..");
// Use the existing artifact visibility check without loading file contents. Entry is separate so
// a resident can leave every other delivery out of the public preview.
export function webSelection(service, run) {
  if (!run.artifacts.some((a) => html(a.relativePath))) return;
  const paths = service
    .result(run)
    .artifacts.map((a) => a.relativePath)
    .filter(
      (path) =>
        safePath(path) &&
        path.length <= 1024 &&
        Object.hasOwn(contentTypes, extname(path).toLowerCase()),
    );
  const entry =
    paths.find((path) => /(^|\/)index\.html?$/i.test(path)) ?? paths.find(html);
  if (entry) return { entry, paths: paths.filter((path) => path !== entry) };
}
const headers = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function registeredArtifacts(service, origin, projectId, workId) {
  const { agentId } = origin;
  service.project(origin, projectId);
  const run = service.store.get(agentId, workId);
  if (run?.projectId !== projectId || run.deliveryState !== "registered")
    throw Error("FILE_NOT_FOUND");
  return service
    .result(run)
    .artifacts.filter(({ relativePath }) => safePath(relativePath));
}

export function remixInput(db, { id, version }) {
  const published = db
    .prepare(
      `
    SELECT id,version,name,author_name AS authorName
    FROM web_versions WHERE id=? AND version=? AND active=1 AND json_extract(settings,'$.allowRemix')=1`,
    )
    .get(id, version);
  if (!published) throw Error("GAIA_TARGET_UNAVAILABLE");
  const files = db
    .prepare(
      "SELECT path,data FROM web_files WHERE id=? AND version=? ORDER BY path",
    )
    .all(id, version);
  if (!files.length || files.some((f) => !safePath(f.path)))
    throw Error("GAIA_TARGET_UNAVAILABLE");
  return { source: published, files };
}

export function selectedWebAssets(runtime, ctx, selection) {
  if (!ctx || !ctx.allowedTools?.includes("project_work")) return;
  const agent = runtime.agent(ctx.agentId);
  if (
    !runtime.toolsForContext(agent, ctx).includes("project_work") ||
    !agent.files.enabled
  )
    return;
  const service = runtime.projectWork;
  const origin =
    ctx.conversation === "@subject"
      ? service.subjectOrigin(ctx)
      : service.worldOrigin(ctx);
  const { projectId, workId, entry, files } = selection;
  if (!html(entry) || new Set(files).size !== files.length) return;
  const registered = registeredArtifacts(service, origin, projectId, workId);
  const assets = [];
  for (const path of files) {
    const file = registered.find((f) => f.relativePath === path);
    const type = contentTypes[extname(path).toLowerCase()];
    if (!file || !type) return;
    const { buffer: data } = runtime.files.read(
      agent.id,
      file.fileId,
      agent.files.maxBytes,
    );
    runtime.assertSafeOutput(ctx, path);
    if (type.includes("charset") || type === "image/svg+xml")
      runtime.assertSafeOutput(ctx, data.toString("utf8"));
    assets.push({ path, data });
  }
  const { derivedFrom } = service.store.get(agent.id, workId);
  return { assets, derivedFrom };
}

export class ProjectWorkPreview {
  constructor(runtime) {
    this.runtime = runtime;
    this.tickets = new Map();
  }

  pack({ agentId, projectId, workId }) {
    const service = this.runtime.projectWork;
    return registeredArtifacts(
      service,
      service.consoleOrigin(agentId),
      projectId,
      workId,
    );
  }

  markdown(scope, relativePath) {
    const asset = this.pack(scope).find(
      (file) => file.relativePath === relativePath,
    );
    if (!asset || !/\.md$/i.test(relativePath)) throw Error("FILE_NOT_FOUND");
    const bytes = this.bytes(scope.agentId, asset.fileId);
    try {
      return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
      throw Error("FILE_NOT_TEXT");
    }
  }

  issue(scope) {
    const now = this.runtime.now();
    for (const [key, ticket] of this.tickets)
      if (ticket.expiresAt <= now) this.tickets.delete(key);
    if (this.tickets.size >= 64)
      this.tickets.delete(this.tickets.keys().next().value);
    const key = randomBytes(24).toString("hex");
    this.tickets.set(key, { ...scope, expiresAt: now + previewTtl });
    return key;
  }

  publicTicket({ target, version }) {
    const db = this.runtime.gaia.layoutDatabase();
    if (typeof target !== "string" || !Number.isSafeInteger(version))
      throw Error("INVALID_REQUEST");
    const site = db
      .prepare(
        "SELECT entry,world.id AS worldId FROM web_versions w,world WHERE w.id=? AND w.version=? AND w.active=1",
      )
      .get(target, version);
    if (!site) throw Error("FILE_NOT_FOUND");
    const key = this.issue({ siteId: target, version, worldId: site.worldId });
    return {
      url: projectPreviewPrefix + key + "/asset/" + encodePath(site.entry),
    };
  }

  ticket(scope) {
    const files = this.pack(scope).filter(({ relativePath }) =>
      previewable(relativePath),
    );
    const key = files.some(({ relativePath }) => !/\.md$/i.test(relativePath))
      ? this.issue(scope)
      : undefined;
    return {
      files: files.map(({ relativePath, fileId }) => ({
        relativePath,
        fileId,
        ...(/\.md$/i.test(relativePath)
          ? { markdown: true }
          : {
              url:
                projectPreviewPrefix +
                key +
                "/view/" +
                encodePath(relativePath),
            }),
      })),
    };
  }

  bytes(agentId, fileId) {
    const r = this.runtime;
    return r.files.read(agentId, fileId, r.agent(agentId).files.maxBytes)
      .buffer;
  }

  zip(scope) {
    const files = this.pack(scope);
    if (!files.length) throw Error("FILE_NOT_FOUND");
    return zipSync(
      Object.fromEntries(
        files.map(({ relativePath, fileId }) => [
          relativePath,
          this.bytes(scope.agentId, fileId),
        ]),
      ),
      { level: 0 },
    );
  }

  serve(res, url) {
    const parts = url.pathname.slice(projectPreviewPrefix.length).split("/");
    const [key, kind, ...segments] = parts;
    const scope = this.tickets.get(key);
    if (!scope || scope.expiresAt <= this.runtime.now())
      throw Error("FILE_NOT_FOUND");
    let relativePath;
    try {
      relativePath = segments.map(decodeURIComponent).join("/");
    } catch {
      throw Error("FILE_NOT_FOUND");
    }
    let asset;
    if (scope.siteId) {
      if (kind !== "asset") throw Error("FILE_NOT_FOUND");
      // Every resource must still belong to this exact active snapshot, even for a previously issued URL.
      asset = this.runtime.gaia
        .layoutDatabase()
        .prepare(
          `SELECT f.data FROM web_files f JOIN web_versions v USING(id,version)
        WHERE v.id=? AND v.version=? AND v.active=1 AND f.path=? AND (SELECT id FROM world)=?`,
        )
        .get(scope.siteId, scope.version, relativePath, scope.worldId);
    } else {
      asset = this.pack(scope).find(
        (file) => file.relativePath === relativePath,
      );
    }
    if (!asset) throw Error("FILE_NOT_FOUND");
    const base = projectPreviewPrefix + key + "/asset/";
    const allowed = url.origin + base;
    const source = base + encodePath(relativePath);
    const common = `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${url.origin}`;
    if (kind === "view" && previewable(relativePath)) {
      res.writeHead(200, {
        ...headers,
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `${common}; style-src 'unsafe-inline'; frame-src ${allowed}`,
      });
      res.end(
        `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>作品预览</title><style>html,body,iframe{height:100%;width:100%;margin:0;border:0}body{overflow:hidden}</style><iframe src="${source}" sandbox="${html(relativePath) ? "allow-scripts" : ""}" title="作品"></iframe></html>`,
      );
      return;
    }
    const type = contentTypes[extname(relativePath).toLowerCase()];
    if (kind !== "asset" || !type) throw Error("FILE_NOT_FOUND");
    const buffer = scope.siteId
      ? asset.data
      : this.bytes(scope.agentId, asset.fileId);
    res.writeHead(200, {
      ...headers,
      "content-type": type,
      "access-control-allow-origin": "null",
      "content-security-policy": `${common}; sandbox${html(relativePath) ? " allow-scripts" : ""}; script-src ${allowed} 'unsafe-inline'; style-src ${allowed} 'unsafe-inline'; img-src ${allowed} data:; font-src ${allowed}; media-src ${allowed}; connect-src ${allowed}`,
    });
    res.end(buffer);
  }
}
