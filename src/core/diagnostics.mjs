import { createHash, randomUUID } from "node:crypto";
import { ZodError } from "zod";
import { knownErrorCodes } from "./error-codes.mjs";

const ioCodes = new Set([
  "ENOSPC",
  "EACCES",
  "EPERM",
  "EROFS",
  "EIO",
  "ENOENT",
  "EMFILE",
  "ENFILE",
  "EBUSY",
]);
const conflicts = new Set([
  "CONFIG_CONFLICT",
  "REVISION_CONFLICT",
  "HOME_REVISION_CONFLICT",
  "STORY_REQUEST_CONFLICT",
  "STORY_REVISION_CONFLICT",
  "STORY_PUBLISHED",
  "SELF_VERSION_CONFLICT",
  "SELF_VERSION_CONFLICT_REPROPOSE",
  "IDEMPOTENCY_CONFLICT",
  "OPERATIONS_FILE_CHANGED",
  "BACKEND_OPERATION_IN_PROGRESS",
  "CONNECTION_IN_PROGRESS",
  "CONNECTION_ALREADY_STARTED",
  "SESSION_BUSY",
  "FILE_REPAIR_NOT_NEEDED",
  "DATA_DIRECTORY_LOCKED",
  "DELIVERY_ALREADY_SETTLED",
  "WORKSPACE_REVISION_CONFLICT",
  "WORKSPACE_REQUEST_CONFLICT",
  "WORKSPACE_FILE_EXISTS",
  "WORKSPACE_BUSY",
  "WORKSPACE_GIT_PR_EXISTS",
]);
const components = new Set([
  "gaia",
  "games",
  "desktop-home",
  "http",
  "runtime",
  "scheduler",
  "operations",
  "transport",
  "shutdown",
  "startup",
  "config",
]);
const fieldSegment = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function classifyError(error) {
  let code =
    error instanceof ZodError
      ? "INVALID_REQUEST"
      : knownErrorCodes.has(error?.message)
        ? error.message
        : "INTERNAL_ERROR";
  if (ioCodes.has(error?.code)) code = "SYSTEM_IO_ERROR";
  if (error?.code === "ERR_SQLITE_ERROR") code = "DATABASE_UNAVAILABLE";
  let status = 400;
  if (
    code === "INTERNAL_ERROR" ||
    /(?:_FAILED|_ERROR|_BROKEN|_CORRUPT|_INTEGRITY_FAILED)$/.test(code)
  )
    status = 500;
  if (
    /(?:_UNAVAILABLE|_UNREACHABLE|_NOT_CONNECTED|_OFFLINE|_DISCONNECTED|_TIMEOUT)$/.test(
      code,
    ) ||
    code === "RUNTIME_CLOSING"
  )
    status = 503;
  if (conflicts.has(code)) status = 409;
  if (code === "STORY_NOT_FOUND") status = 404;
  if (code === "WORKSPACE_NOT_FOUND" || code === "WORKSPACE_FILE_NOT_FOUND")
    status = 404;
  if (code === "BODY_TOO_LARGE") status = 413;
  if (
    /(?:_RATE_LIMIT|_RATE_LIMITED|_BUDGET|_BUDGET_EXHAUSTED|_TRANSFER_BUSY|_DOWNLOAD_BUSY)$/.test(
      code,
    )
  )
    status = 429;
  if (code === "INVALID_CAPABILITY") status = 401;
  else if (code.startsWith("INVALID_")) status = 400;
  if (/(?:_DENIED|_NOT_ALLOWED|_PRIVATE_ONLY|_OPERATIONS_ONLY)$/.test(code))
    status = 403;
  // A handler may also throw a plain INVALID_REQUEST, which has no issues.
  const fields = error instanceof ZodError ? validationFields(error) : [];
  return {
    code,
    status,
    retryable: status === 503 || status === 429,
    ...(fields.length ? { fields } : {}),
  };
}

// Field paths name where validation failed, never what was submitted: index
// and identifier-shaped segments are kept, anything else is masked.
function validationFields(error) {
  const segment = (p) =>
    Number.isSafeInteger(p) || (typeof p === "string" && fieldSegment.test(p))
      ? String(p)
      : "*";
  const paths = error.issues.flatMap((issue) => {
    const base = (issue.path || []).slice(0, 8).map(segment);
    return issue.code === "unrecognized_keys" && Array.isArray(issue.keys)
      ? issue.keys.slice(0, 4).map((key) => [...base, segment(key)].join("."))
      : [base.join(".")];
  });
  return [...new Set(paths.filter(Boolean))].slice(0, 8);
}

function safeCause(error) {
  for (let i = 0; error && i < 3; i++, error = error.cause) {
    if (
      i > 0 &&
      [
        "IMAGE_DOWNLOAD_HTTP_ERROR",
        "IMAGE_DOWNLOAD_FAILED",
        "IMAGE_URL_UNAVAILABLE",
      ].includes(error.message)
    )
      return error.message;
    if (ioCodes.has(error.code)) return error.code;
    if (error.code === "ERR_SQLITE_ERROR") return "SQLITE";
    if (error.code === "ERR_WORKER_OUT_OF_MEMORY") return "WORKER_HEAP_LIMIT";
    if (error instanceof ZodError) return "VALIDATION";
    if (error instanceof SyntaxError) return "JSON_SYNTAX";
  }
  return undefined;
}

export class Diagnostics {
  constructor({
    write = (line) => process.stderr.write(line),
    clock = Date.now,
  } = {}) {
    this.write = write;
    this.clock = clock;
    this.recent = [];
    this.windowAt = 0;
    this.writes = 0;
  }
  report(
    error,
    {
      component = "runtime",
      requestId,
      agentId,
      conversation,
      durationMs,
    } = {},
  ) {
    const info = classifyError(error);
    const at = this.clock();
    const entry = {
      at: new Date(at).toISOString(),
      component: components.has(component) ? component : "runtime",
      code: info.code,
      status: info.status,
      requestId: uuid.test(requestId || "") ? requestId : randomUUID(),
      ...(agentId
        ? {
            scope: createHash("sha256")
              .update(String(agentId) + "|" + String(conversation || ""))
              .digest("hex")
              .slice(0, 16),
          }
        : {}),
      ...(Number.isFinite(durationMs)
        ? { durationMs: Math.max(0, Math.round(durationMs)) }
        : {}),
      ...(safeCause(error) ? { cause: safeCause(error) } : {}),
      count: 1,
    };
    const key = entry.component + "|" + entry.code + "|" + (entry.scope || "");
    const existing = this.recent.find((x) => x.key === key);
    const log = !existing || at - existing.loggedAt >= 5000;
    if (existing) {
      entry.count = existing.entry.count + 1;
      existing.entry = entry;
      this.recent.splice(this.recent.indexOf(existing), 1);
      this.recent.push(existing);
    } else {
      this.recent.push({ key, entry, loggedAt: at });
      if (this.recent.length > 50) this.recent.shift();
    }
    if (at - this.windowAt >= 60000) {
      this.windowAt = at;
      this.writes = 0;
    }
    if (log && this.writes < 100) {
      this.writes++;
      if (existing) existing.loggedAt = at;
      // A failing diagnostic sink must not mask the original operation or recurse.
      try {
        this.write(JSON.stringify(entry) + "\n");
      } catch {
        // Intentionally ignored; see the comment above.
      }
    }
    return { ...info, requestId: entry.requestId };
  }
  snapshot() {
    return this.recent.map((x) => ({ ...x.entry })).reverse();
  }
}
