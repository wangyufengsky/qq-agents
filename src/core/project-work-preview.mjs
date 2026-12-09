import { randomBytes } from "node:crypto";
import { extname } from "node:path";
import { zipSync } from "fflate";
import { readFileText } from "../tools/file-text.mjs";
import { recallBoundary } from "./recall-boundary.mjs";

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
const headers = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

export class ProjectWorkPreview {
  constructor(runtime) {
    this.runtime = runtime;
    this.tickets = new Map();
  }

  pack({ agentId, projectId, workId }) {
    const r = this.runtime;
    const service = r.projectWork;
    const origin = service.consoleOrigin(agentId);
    service.project(origin, projectId);
    const run = service.store.get(agentId, workId);
    if (
      run?.projectId !== projectId ||
      run.originKey !== service.key(origin) ||
      run.deliveryState !== "registered" ||
      !service.resultAllowed(run) ||
      !r.agent(agentId).files.enabled
    )
      throw Error("FILE_NOT_FOUND");
    const boundary = recallBoundary(r, origin, { publicOnly: true });
    return (run.artifacts ?? []).filter(({ fileId, relativePath }) => {
      if (!safePath(relativePath)) return false;
      try {
        return (
          service.store
            .deliveries(agentId, fileId)
            .some(({ runId }) => runId === workId) &&
          boundary.allowed(r.files.metadata(agentId, fileId))
        );
      } catch {
        return false;
      }
    });
  }

  ticket(scope) {
    const r = this.runtime;
    const files = this.pack(scope).filter(({ relativePath }) =>
      previewable(relativePath),
    );
    const now = r.now();
    for (const [key, ticket] of this.tickets)
      if (ticket.expiresAt <= now) this.tickets.delete(key);
    if (!files.length) return { files: [] };
    if (this.tickets.size >= 64)
      this.tickets.delete(this.tickets.keys().next().value);
    const key = randomBytes(24).toString("hex");
    this.tickets.set(key, { ...scope, expiresAt: now + previewTtl });
    return {
      files: files.map(({ relativePath, fileId }) => ({
        relativePath,
        fileId,
        url: projectPreviewPrefix + key + "/view/" + encodePath(relativePath),
        ...(/\.md$/i.test(relativePath) && {
          textUrl:
            projectPreviewPrefix + key + "/text/" + encodePath(relativePath),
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
    const asset = this.pack(scope).find(
      (file) => file.relativePath === relativePath,
    );
    if (!asset) throw Error("FILE_NOT_FOUND");
    if (kind === "text" && /\.md$/i.test(relativePath)) {
      const page = readFileText(
        this.runtime.files,
        scope.agentId,
        asset.fileId,
        {
          offset: Number(url.searchParams.get("offset") ?? 0),
          maxBytes: this.runtime.agent(scope.agentId).files.maxBytes,
          snapshotPath: asset.relativePath,
        },
      );
      res.writeHead(200, {
        ...headers,
        "content-type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(page));
      return;
    }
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
    const buffer = this.bytes(scope.agentId, asset.fileId);
    res.writeHead(200, {
      ...headers,
      "content-type": type,
      "access-control-allow-origin": "null",
      "content-security-policy": `${common}; sandbox${html(relativePath) ? " allow-scripts" : ""}; script-src ${allowed} 'unsafe-inline'; style-src ${allowed} 'unsafe-inline'; img-src ${allowed} data:; font-src ${allowed}; media-src ${allowed}; connect-src ${allowed}`,
    });
    res.end(buffer);
  }
}
