import { randomUUID } from "node:crypto";
import { z } from "zod";
import { imageMime } from "../multimodal/image-format.mjs";
import { MAX_DESKTOP_CAPTURE_BYTES as MAX_BYTES } from "./desktop-capture-protocol.mjs";
import { mediaLease, mediaSubmitted } from "../tools/media-lease.mjs";
import { DESKTOP_SCREEN_VIEW } from "../tools/names.mjs";
import {
  DesktopLocalGrant,
  localRevokeSchema,
} from "./desktop-local-grant.mjs";

const CAPTURE_MS = 8_000;
const maxEncoded = Math.ceil(MAX_BYTES / 3) * 4;
export const MAX_DESKTOP_SCREEN_BODY = maxEncoded + 512;
const uuid = z.string().uuid();
const resultSchema = localRevokeSchema
  .extend({
    client: uuid,
    requestId: uuid,
    data: z.string().min(4).max(maxEncoded).optional(),
    status: z
      .enum(["duplicate", "minimized", "blocked", "unavailable", "permission"])
      .optional(),
  })
  .strict()
  .refine(({ data, status }) => !(data && status));

export class DesktopScreen extends DesktopLocalGrant {
  grants = new Map();

  constructor(host) {
    super(host, DESKTOP_SCREEN_VIEW, "DESKTOP_SCREEN_UNAVAILABLE");
  }

  grantFor(agentId) {
    return this.grants.get(agentId);
  }

  find(grantId) {
    return [...this.grants.values()].find((grant) => grant.grantId === grantId);
  }

  state() {
    for (const grant of this.grants.values())
      if (!this.current(grant)) {
        this.lease.expired(grant);
        this.clearGrant(grant);
      }
    return {
      eligible: this.eligible().map(({ id }) => id),
      grantedAgentId: this.grants.keys().next().value ?? null,
      grants: [...this.grants.values()].map(
        ({ agentId, grantId, expiresAt }) => ({
          agentId,
          grantId,
          ...(expiresAt && { expiresAt }),
        }),
      ),
    };
  }

  clearGrant(grant) {
    this.lease.clear(grant);
    this.grants.delete(grant.agentId);
    this.cancel(grant);
  }

  change(revoking, value) {
    const { live } = this.host;
    if (value.roomEpoch !== live.room.epoch) throw Error(this.unavailable);
    if (revoking) {
      const grant = this.find(value.grantId);
      if (grant) this.clearGrant(grant);
      return;
    }
    const existing = this.find(value.grantId);
    if (existing && existing.agentId !== value.agentId)
      throw Error(this.unavailable);
    const old = this.grantFor(value.agentId);
    if (old?.grantId === value.grantId && this.current(old)) return;
    const grant = { ...value, visit: live.visits.get(value.agentId) };
    this.lease.attach(grant, () => {
      if (this.grants.get(grant.agentId) === grant) {
        this.lease.expired(grant);
        this.clearGrant(grant);
        this.host.notify();
      }
    });
    if (old) this.clearGrant(old);
    this.grants.set(value.agentId, grant);
  }

  clear() {
    for (const grant of this.grants.values()) this.lease.clear(grant);
    this.grants.clear();
    this.pending?.reject(Error("DESKTOP_SCREEN_UNAVAILABLE"));
    this.pending = null;
  }

  cancel(grant) {
    if (this.pending?.grant === grant)
      this.pending.reject(Error("DESKTOP_SCREEN_UNAVAILABLE"));
  }

  request() {
    const pending = this.pending;
    if (pending?.current() && !pending.received) return pending.request;
  }

  claim(input) {
    const parsed = resultSchema.safeParse(input);
    if (!parsed.success || parsed.data.data || parsed.data.status)
      throw Error("DESKTOP_SCREEN_INVALID");
    const pending = this.lookup(parsed.data);
    if (pending.request.mode !== "observation" || pending.claimed)
      throw Error("DESKTOP_SCREEN_UNAVAILABLE");
    pending.claimed = true;
    return { accepted: true };
  }

  lookup({ client, roomEpoch, grantId, requestId }) {
    const pending = this.pending;
    if (
      !pending ||
      pending.received ||
      !pending.current() ||
      this.host.client.id !== client ||
      pending.request.roomEpoch !== roomEpoch ||
      pending.request.grantId !== grantId ||
      pending.request.requestId !== requestId
    )
      throw Error("DESKTOP_SCREEN_UNAVAILABLE");
    return pending;
  }

  receive(input) {
    const parsed = resultSchema.safeParse(input);
    if (!parsed.success) throw Error("DESKTOP_SCREEN_INVALID");
    const { data, status } = parsed.data;
    const pending = this.lookup(parsed.data);
    const observe = pending.request.mode === "observation";
    if ((observe && !pending.claimed) || (!observe && status === "duplicate"))
      throw Error("DESKTOP_SCREEN_UNAVAILABLE");
    if (data) {
      const bytes = Buffer.from(data, "base64");
      try {
        if (
          bytes.length > pending.request.maxBytes ||
          bytes.toString("base64") !== data ||
          imageMime(bytes) !== "image/jpeg" ||
          bytes.at(-2) !== 0xff ||
          bytes.at(-1) !== 0xd9
        )
          throw Error("INVALID_IMAGE");
      } catch {
        throw Error("DESKTOP_SCREEN_INVALID");
      }
    }
    pending.received = true;
    if (!observe && status) {
      if (["unavailable", "permission"].includes(status)) {
        if (this.host.mode !== null) this.host.modeRevision++;
        this.clearGrant(pending.grant);
      }
      pending.reject(Error("DESKTOP_SCREEN_UNAVAILABLE"));
      return { accepted: true };
    }
    if (data) pending.resolve({ status: "frame", data });
    else if (status) pending.resolve({ status });
    else pending.reject(Error("DESKTOP_SCREEN_CAPTURE_FAILED"));
    return { accepted: true };
  }

  async view(ctx) {
    const { runtime } = this.host;
    const agent = runtime.assertActive(ctx);
    const { grant, current } = this.activeGrant(ctx, agent);
    if (ctx.desktopWindowTask) {
      if (ctx.desktopWindowTaskActionStarted)
        throw Error("DESKTOP_SCREEN_UNAVAILABLE");
      ctx.desktopWindowTaskActionStarted = true;
    }
    const { data, requestId } = await this.capture(ctx, agent, grant, current);
    if (!current()) throw Error("DESKTOP_SCREEN_UNAVAILABLE");
    // The native transcript can contain the pixels even if its receipt is lost.
    ctx.desktopScreenObserved = true;
    ctx.recordDesktopRestrictedGrant?.(DESKTOP_SCREEN_VIEW, grant, this);
    if (ctx.desktopWindowTask) ctx.desktopWindowTaskUsed = true;
    const result = {
      [mediaLease]: current,
      [mediaSubmitted]: () => {
        if (current()) ctx.onDesktopFrameSubmitted?.(requestId);
      },
      content: [
        {
          type: "text",
          text: "管理员为本轮选定的桌面画面。仅用于当前桌面对话。",
        },
        { type: "image", mimeType: "image/jpeg", data },
      ],
    };
    runtime.stageToolOutput(ctx, result, [{ value: result, current }]);
    ctx.onDesktopFramePrepared?.(requestId);
    return result;
  }

  async capture(ctx, agent, grant, current, mode) {
    const signal = ctx.controller.signal;
    while (this.pending) {
      signal.throwIfAborted();
      if (!current()) throw Error("DESKTOP_SCREEN_UNAVAILABLE");
      await this.pending.finished.promise;
    }
    if (ctx.desktopScreenObserved || !current())
      throw Error("DESKTOP_SCREEN_UNAVAILABLE");
    if (mode === "observation") {
      if (grant.attempts >= grant.limit)
        throw Error("DESKTOP_SCREEN_UNAVAILABLE");
      grant.attempts++;
    }
    const pending = {
      ...Promise.withResolvers(),
      current,
      grant,
      finished: Promise.withResolvers(),
      request: {
        roomEpoch: grant.roomEpoch,
        grantId: grant.grantId,
        requestId: randomUUID(),
        ...(mode && { mode }),
        ...(ctx.desktopWindowTask && {
          windowTaskId: ctx.desktopWindowTask.id,
        }),
        maxEdge: Math.min(1024, agent.behavior.imageInput.maxEdge),
        maxBytes: mode
          ? Math.min(MAX_BYTES, agent.behavior.imageInput.maxBytes)
          : MAX_BYTES,
      },
    };
    this.pending = pending;
    this.host.notify();
    const abort = () => pending.reject(Error("DESKTOP_SCREEN_UNAVAILABLE"));
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(
      () => pending.reject(Error("DESKTOP_SCREEN_CAPTURE_FAILED")),
      CAPTURE_MS,
    );
    try {
      const frame = await pending.promise;
      if (!current()) throw Error("DESKTOP_SCREEN_UNAVAILABLE");
      return { ...frame, requestId: pending.request.requestId };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (this.pending === pending) this.pending = null;
      this.host.notify();
      pending.finished.resolve();
    }
  }
}
