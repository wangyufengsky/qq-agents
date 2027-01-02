// @ts-check
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { cancelShare, shareList } from "../apps/sharing.mjs";
import { appService } from "../apps/tools.mjs";
import { configSchema, validateConfig } from "../core/config.mjs";
import { defaultAgentCapabilities } from "../core/default-config.mjs";
import { gatewayPreview } from "../core/gateway-migration.mjs";
import { disabledMessageTimingSnapshot } from "../core/message-timing.mjs";
import { fileProjects } from "../core/project-files.mjs";
import { readiness } from "../core/readiness.mjs";
import { WORLD } from "../core/world-scope.mjs";
import { saveGithubCredential } from "../github/credentials.mjs";
import {
  DESKTOP_PUBLIC_CADENCES,
  DESKTOP_PUBLIC_FIELDS,
} from "../home/desktop-home-policy.mjs";
import { readConversationState } from "../memory/conversation-state.mjs";
import { streamExport, withExport } from "../memory/export.mjs";
import { readFileText } from "../tools/file-text.mjs";
import { TOOL_NAMES } from "../tools/index.mjs";
import { body, packageVersion } from "./http-helpers.mjs";

const fileRecoveryRequest = z
  .object({
    agentId: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    fileId: z.string().regex(/^[a-f0-9]{64}$/),
    action: z.enum(["repair", "remove"]),
    name: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine((value) => value.action !== "repair" || !!value.name);

/** @param {any} srv @param {any} reqCtx */
export async function handleAdminRoutes(srv, reqCtx) {
  const {
    runtime,
    allowLive,
    githubSecretFile,
    exportOptions,
    exportTickets,
    expireTickets,
  } = srv;
  const { req, res, url, send, readBody, downloadAgentId } = reqCtx;

  if (req.method === "POST" && url.pathname === "/api/maintenance") {
    const data = await body(req, 512);
    if (Object.keys(data).length) throw Error("INVALID_REQUEST");
    return send(runtime.maintenance.begin());
  }
  if (req.method === "POST" && url.pathname === "/api/export/ticket") {
    const data = await readBody(512);
    const agent = runtime.agent(data.agentId);
    expireTickets();
    if (exportTickets.size >= 8) throw Error("EXPORT_TICKET_BUDGET");
    const ticket = randomUUID();
    exportTickets.set(ticket, {
      agentId: agent.id,
      expiresAt: runtime.now() + 60000,
    });
    return send({ ticket });
  }
  if (req.method === "POST" && url.pathname === "/api/github/credential") {
    const data = await readBody(4096);
    const agent = runtime.agent(data.agentId);
    if (agent.github.auth !== "token")
      throw Error("GITHUB_TOKEN_AUTH_REQUIRED");
    return send(
      saveGithubCredential(githubSecretFile, agent.github.tokenEnv, data.token),
    );
  }
  if (url.pathname.startsWith("/api/updates")) {
    if (!runtime.updates) throw Error("UPDATE_UNAVAILABLE");
    const snapshot = () => ({
      ...runtime.updates.snapshot(),
      upgrade: runtime.upgradeManager?.snapshot() || {
        managed: false,
        phase: "idle",
      },
    });
    if (req.method === "GET" && url.pathname === "/api/updates")
      return send(snapshot());
    if (req.method === "POST" && url.pathname === "/api/updates/install") {
      const data = z
        .object({ tag: z.string().max(80) })
        .strict()
        .parse(await readBody(1024));
      if (!runtime.upgradeManager) throw Error("UPDATE_MANAGED_START_REQUIRED");
      const available = runtime.updates.snapshot();
      if (
        data.tag !== available.latest?.tag ||
        available.comparison !== "available"
      )
        throw Error("UPDATE_RELEASE_CHANGED");
      return send(await runtime.upgradeManager.install(data.tag), 202);
    }
    if (req.method === "POST" && url.pathname === "/api/updates/check") {
      await readBody(1024);
      await runtime.updates.check();
      return send(snapshot());
    }
    if (req.method === "PUT" && url.pathname === "/api/updates/settings") {
      runtime.updates.configure(await readBody(1024));
      return send(snapshot());
    }
  }
  if (
    req.method === "GET" &&
    url.pathname === "/api/diagnostics/message-timing"
  )
    return send(
      runtime.messageTiming?.snapshot() ?? disabledMessageTimingSnapshot(),
    );
  if (req.method === "GET" && url.pathname === "/api/status") {
    const status = runtime.status();
    return send({
      ...status,
      qzoneApprovals: runtime.qzoneApprovals.list(),
      version: packageVersion,
      updateNotice: runtime.updates
        ? {
            notify: runtime.updates.snapshot().notify,
            tag: runtime.updates.latest?.tag || null,
          }
        : null,
      allowLive,
      readiness: readiness(runtime.config, status, { allowLive }),
    });
  }
  if (req.method === "PUT" && url.pathname === "/api/permissions/apps") {
    const data = await readBody();
    return send(
      await runtime.changeAppPermissions(
        data.agentId,
        data.apps,
        data.revision,
      ),
    );
  }
  if (req.method === "GET" && url.pathname === "/api/apps") {
    const agentId = url.searchParams.get("agentId");
    runtime.agent(agentId);
    return send({
      intents: shareList(appService(runtime), agentId),
      progress: appService(runtime).progress(agentId),
      readsLastDay: appService(runtime).readsLastDay(agentId),
      capabilities: appService(runtime).capabilities(agentId),
      history: appService(runtime).history(
        agentId,
        Math.max(
          0,
          Math.min(100000, Number(url.searchParams.get("offset")) || 0),
        ),
      ),
    });
  }
  if (req.method === "POST" && url.pathname === "/api/apps/cancel") {
    const data = await readBody();
    runtime.agent(data.agentId);
    return send(
      await cancelShare(
        appService(runtime),
        data.agentId,
        data.id,
        data.revision,
      ),
    );
  }
  if (req.method === "POST" && url.pathname === "/api/apps/probe") {
    const data = await readBody();
    runtime.agent(data.agentId);
    return send(await appService(runtime).probe(data.platform, data.agentId));
  }
  if (req.method === "PUT" && url.pathname === "/api/permissions/files") {
    const data = await readBody();
    return send(
      await runtime.changeFilePermissions(
        data.agentId,
        data.files,
        data.revision,
      ),
    );
  }
  if (req.method === "GET" && url.pathname === "/api/files") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    const listing = runtime.files.list(a.id, {
      offset: Math.max(0, Number(url.searchParams.get("offset")) || 0),
      limit: 30,
      query: (url.searchParams.get("query") || "").slice(0, 100),
    });
    return send(listing);
  }
  if (req.method === "POST" && url.pathname === "/api/files/recovery") {
    const data = fileRecoveryRequest.parse(await readBody()),
      a = runtime.agent(data.agentId);
    return send(
      await runtime.files.acquire(a.id, () => {
        const result =
          data.action === "repair"
            ? runtime.files.repair(a.id, data.fileId, data.name, a.files)
            : runtime.files.removeDamaged(a.id, data.fileId);
        return result;
      }),
    );
  }
  if (req.method === "POST" && url.pathname === "/api/files/import") {
    const data = await readBody(70 * 1024 * 1024),
      a = runtime.agent(data.agentId);
    if (
      typeof data.base64 !== "string" ||
      data.base64.length > Math.ceil(a.files.maxBytes / 3) * 4 ||
      data.base64.length % 4 ||
      /[^A-Za-z0-9+/=]/.test(data.base64) ||
      (data.base64.includes("=") && !/^[^=]*={1,2}$/.test(data.base64))
    )
      throw Error("INVALID_FILE_BYTES");
    return send(
      await runtime.files.acquire(a.id, () =>
        runtime.files.put(
          a.id,
          Buffer.from(data.base64, "base64"),
          data.name,
          a.files,
          { kind: "administrator-upload" },
        ),
      ),
    );
  }
  if (req.method === "GET" && url.pathname === "/api/files/read") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    const fileId = url.searchParams.get("fileId");
    return send({
      ...readFileText(runtime.files, a.id, fileId, {
        offset: Number(url.searchParams.get("offset") || 0),
        maxChars: Number(url.searchParams.get("maxChars") || 8000),
        query: url.searchParams.get("query") || "",
      }),
      projects: fileProjects(runtime.memory.bind(a.id), fileId),
    });
  }
  if (req.method === "GET" && url.pathname === "/api/files/download") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    const { meta, buffer } = runtime.files.read(
      a.id,
      url.searchParams.get("fileId"),
      50 * 1024 * 1024,
    );
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-disposition":
        "attachment; filename*=UTF-8''" + encodeURIComponent(meta.name),
    });
    res.end(buffer);
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/schedules") {
    const id = url.searchParams.get("agentId");
    runtime.agent(id);
    return send({
      ...runtime.scheduler.state(id),
      tasks: runtime.scheduler.list(id),
    });
  }
  if (req.method === "POST" && url.pathname === "/api/schedules") {
    const data = await readBody(),
      id = data.agentId;
    runtime.agent(id);
    if (data.action === "preview")
      return send({ next: runtime.scheduler.preview(id, data.task) });
    if (data.action === "create")
      return send(runtime.scheduler.create(id, data.task));
    if (data.action === "update")
      return send(runtime.scheduler.update(id, data.id, data.task));
    if (data.action === "delete")
      return send(runtime.scheduler.remove(id, data.id));
    if (data.action === "run") {
      if (!allowLive) throw Error("ISOLATED_MODE");
      return send(runtime.scheduler.runNow(id, data.id, data.requestId));
    }
    throw Error("INVALID_ACTION");
  }
  // Groups and people this role has met, for the console's pickers.
  if (req.method === "GET" && url.pathname === "/api/known-targets") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    return send(runtime.memory.bind(a.id).knownTargets());
  }
  if (req.method === "GET" && url.pathname === "/api/conversations") {
    const id = url.searchParams.get("agentId");
    runtime.agent(id);
    const mem = runtime.memory.bind(id);
    return send(
      mem.db
        .prepare(
          "SELECT conversation,value FROM runtime WHERE agent_id=? AND (conversation='@world' OR conversation LIKE 'group:%' OR conversation LIKE 'private:%') ORDER BY conversation",
        )
        .all(id)
        .map((/** @type {any} */ r) => ({
          conversation: r.conversation,
          ...readConversationState(JSON.parse(r.value)),
        })),
    );
  }
  if (req.method === "GET" && url.pathname === "/api/voices") {
    const id = url.searchParams.get("agentId");
    runtime.agent(id);
    return send(
      runtime.voices.list(id, {
        query: url.searchParams.get("query") || "",
        offset: Math.max(0, Number(url.searchParams.get("offset")) || 0),
        limit: 30,
      }),
    );
  }
  if (req.method === "POST" && url.pathname === "/api/voices/import") {
    const data = await readBody(29 * 1024 * 1024),
      a = runtime.agent(data.agentId);
    if (
      typeof data.base64 !== "string" ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(data.base64)
    )
      throw Error("INVALID_AUDIO");
    return send(
      await runtime.voices.put(
        a.id,
        Buffer.from(data.base64, "base64"),
        a.voice,
        { title: String(data.title || "导入语音") },
      ),
    );
  }
  if (req.method === "GET" && url.pathname === "/api/voices/play") {
    const id = url.searchParams.get("agentId");
    runtime.agent(id);
    const audio = runtime.voices.read(id, url.searchParams.get("id"));
    res.writeHead(200, {
      "content-type": audio.mimeType,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(Buffer.from(audio.data, "base64"));
    return true;
  }
  if (req.method === "GET" && url.pathname === "/api/operations")
    return send(runtime.operations.snapshot());
  if (req.method === "POST" && url.pathname === "/api/operations") {
    const data = await readBody();
    if (data.action === "revoke") {
      runtime.operations.revoke(data.agentId);
      return send({ level: "L0" });
    }
    if (data.action === "confirm") {
      if (!allowLive) throw Error("ISOLATED_MODE");
      return send(
        await runtime.operations.confirm(
          data.agentId,
          data.conversation,
          data.id,
          data.code,
          data.otp,
        ),
      );
    }
    throw Error("INVALID_ACTION");
  }
  if (req.method === "GET" && url.pathname === "/api/config")
    return send({
      config: runtime.config,
      revision: runtime.configStore.revision,
      migrationWarnings: runtime.configStore.migrationWarnings || [],
      tools: TOOL_NAMES,
      agentDefaults: defaultAgentCapabilities(),
      ...(runtime.desktopVisits.desktopUnified === true && {
        desktopUnified: true,
      }),
      desktopPublicFields: DESKTOP_PUBLIC_FIELDS,
      desktopPublicCadences: DESKTOP_PUBLIC_CADENCES,
    });
  if (req.method === "PUT" && url.pathname === "/api/config") {
    const data = await readBody();
    if (data.config?.mode === "live" && !allowLive)
      throw Error("RESTART_WITH_LIVE_FLAG_REQUIRED");
    // Older console forms can omit CLI settings when editing an existing backend.
    if (Array.isArray(data.config?.backends)) {
      for (const backend of data.config.backends) {
        if (backend?.type !== "antigravity") continue;
        const previous = runtime.config.backends.find(
          (/** @type {any} */ item) =>
            item.id === backend.id && item.type === "antigravity",
        );
        if (!previous) continue;
        if (backend.cliProtocol === undefined)
          backend.cliProtocol = previous.cliProtocol;
        if (backend.cliReuse === undefined)
          backend.cliReuse = previous.cliReuse;
      }
    }
    const result = await runtime.changeConfig(data.config, data.revision);
    return send({
      ...result,
      ok: true,
      revision: runtime.configStore.revision,
    });
  }
  if (req.method === "POST" && url.pathname === "/api/mode") {
    const data = await readBody(512);
    if (!["isolated", "live"].includes(data.mode)) throw Error("INVALID_MODE");
    if (data.mode === "live" && !allowLive)
      throw Error("RESTART_WITH_LIVE_FLAG_REQUIRED");
    if (data.mode === "isolated") runtime.autoResume.cancel();
    await runtime.setMode(data.mode, data.revision);
    return send({
      ok: true,
      mode: runtime.config.mode,
      revision: runtime.configStore.revision,
    });
  }
  if (req.method === "POST" && url.pathname === "/api/pause") {
    const data = await readBody();
    if (typeof data.paused !== "boolean") throw Error("INVALID_PAUSE");
    // A global pause or resume from the console ends automatic resume.
    if ((data.agentId || "all") === "all") runtime.autoResume.cancel();
    return send(await runtime.pause(data.agentId || "all", data.paused));
  }
  if (req.method === "POST" && url.pathname === "/api/connection") {
    const data = await readBody();
    if (data.action === "preview") {
      if (data.revision !== runtime.configStore.revision)
        throw Error("CONFIG_CONFLICT");
      return send(
        gatewayPreview(
          runtime.memory.db,
          runtime.config,
          validateConfig(data.config),
        ),
      );
    }
    if (data.action === "observe") {
      if (!allowLive || runtime.config.mode !== "live")
        throw Error("ISOLATED_MODE");
      return send(
        await runtime.trackWork(
          runtime.gatewayRoutes.observe(runtime.connection(data.id)),
        ),
      );
    }
    if (["check", "reconnect"].includes(data.action)) {
      if (!allowLive || runtime.config.mode !== "live")
        throw Error("ISOLATED_MODE");
      return send(
        await runtime.trackWork(
          runtime.connectionRecovery.login.run(data.id, data.action),
        ),
      );
    }
    if (!["connect", "disconnect"].includes(data.action))
      throw Error("INVALID_ACTION");
    if (data.action === "connect") {
      if (!allowLive) throw Error("ISOLATED_MODE");
      if (data.background === true) {
        runtime.connectionRecovery.start(data.id);
        return send({ accepted: true });
      }
      return send(await runtime.startConnection(data.id));
    }
    await runtime.stopConnection(data.id);
    return send({ ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/process") {
    if (!allowLive || runtime.config.mode !== "live")
      throw Error("ISOLATED_MODE");
    const data = await readBody();
    if (!runtime.lifecycle) throw Error("LIFECYCLE_UNAVAILABLE");
    const c = runtime.connection(data.id);
    if (data.action === "start") {
      if (!c.enabled) throw Error("CONNECTION_DISABLED");
      await runtime.lifecycle.start(c);
    } else if (data.action === "stop") {
      await runtime.stopConnection(c.id);
      await runtime.lifecycle.stop(c.id);
    } else throw Error("INVALID_ACTION");
    return send({ ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/models") {
    if (!allowLive || runtime.config.mode !== "live")
      throw Error("ISOLATED_MODE");
    const data = await readBody();
    if (data.acp !== undefined || (data.backendId && !data.agentId)) {
      const input = z
        .strictObject({
          backendId: z.string().min(1).optional(),
          acp: z
            .strictObject({
              type: z.enum(["opencode2", "claude"]),
              model: z.string().trim().max(200),
              provider: z.enum(["", "deepseek"]),
            })
            .optional(),
        })
        .safeParse(data);
      if (!input.success) throw Error("INVALID_REQUEST");
      const { backendId, acp } = input.data;
      const saved = backendId
        ? runtime.backendConnections.config(backendId)
        : undefined;
      let config = saved;
      if (acp) {
        // Catalog reads may preview a model, never an executable, environment
        // or MCP server from a draft. Use only the saved or built-in command.
        const parsed = configSchema.shape.backends.element.safeParse({
          id: backendId ?? "acp-preview",
          label: "ACP",
          ...acp,
          command: saved?.type === acp.type ? saved.command : undefined,
        });
        if (!parsed.success) throw Error("BACKEND_MODEL_UNAVAILABLE");
        config = parsed.data;
      }
      if (!config || !["opencode2", "claude"].includes(config.type))
        throw Error("BACKEND_NO_AGENTS");
      const probe = runtime.backendConnections.npcAdapter(config);
      try {
        return send({ models: await probe.models() });
      } finally {
        await probe.close();
      }
    }
    const a = runtime.agent(data.agentId),
      b = runtime.config.backends.find(
        (/** @type {any} */ b) => b.id === a.backendId,
      );
    const existing = runtime.backends.get(a.id),
      backend = existing || runtime.backendFactory(b, a);
    try {
      return send({ models: await backend.models() });
    } finally {
      if (!existing) await backend.close();
    }
  }
  if (req.method === "POST" && url.pathname === "/api/backend") {
    if (!allowLive || runtime.config.mode !== "live")
      throw Error("ISOLATED_MODE");
    return send(await runtime.backendConnections.handle(await readBody()));
  }
  if (url.pathname === "/api/protected-work") {
    if (req.method === "GET")
      return send({
        tasks: runtime.protectedWork.list(url.searchParams.get("agentId")),
      });
    if (req.method === "POST") {
      const data = await readBody();
      if (data.action === "run" && !allowLive) throw Error("ISOLATED_MODE");
      return send(
        data.action
          ? await runtime.protectedWork.act(data)
          : runtime.protectedWork.create(data),
      );
    }
  }
  if (req.method === "POST" && url.pathname === "/api/qzone/approval") {
    const data = await readBody();
    if (data.action === "approve" && !allowLive) throw Error("ISOLATED_MODE");
    return send(await runtime.qzoneApprovals.act(data));
  }
  if (req.method === "POST" && url.pathname === "/api/disclosure") {
    const data = await readBody();
    return send(runtime.grant(data));
  }
  if (req.method === "POST" && url.pathname === "/api/session/reset") {
    const data = await readBody();
    await runtime.resetSession(data.agentId, data.conversation);
    return send({ ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/session/recover") {
    const data = await readBody();
    return send(
      await runtime.recoverProtectedConversation(
        data.agentId,
        data.conversation,
      ),
    );
  }
  if (req.method === "POST" && url.pathname === "/api/conversation/state") {
    const data = await readBody();
    runtime.agent(data.agentId);
    if (
      !(data.conversation === WORLD
        ? runtime.worldResidents.enabled(data.agentId)
        : /^(group|private):\d+$/.test(data.conversation)) ||
      typeof data.paused !== "boolean"
    )
      throw Error("INVALID_CONVERSATION_STATE");
    if (data.conversation === WORLD) {
      const presence = runtime.worldResidents.presence(data.agentId);
      if (!presence) throw Error("GAIA_AVATAR_UNBOUND");
      runtime.worldResidents.prepareIdentity(data.agentId, presence);
    }
    const mem = runtime.memory.bind(data.agentId);
    // Persist first: the stopping turn then cannot send, and state written
    // while it finishes is not overwritten by a stale copy.
    mem.setState(data.conversation, {
      ...mem.state(data.conversation),
      paused: data.paused,
      pauseReason: undefined,
      silenceUntil: 0,
    });
    if (data.paused)
      await runtime.cancelConversation(data.agentId, data.conversation);
    return send({ ok: true, paused: data.paused });
  }
  if (req.method === "GET" && url.pathname === "/api/memory") {
    const agentId = url.searchParams.get("agentId");
    runtime.agent(agentId);
    /** @type {Record<string, any>} */
    const q = Object.fromEntries(url.searchParams);
    delete q.agentId;
    if (q.cursor) q.cursor = JSON.parse(q.cursor);
    for (const key of [
      "limit",
      "offset",
      "diaryOffset",
      "maxChars",
      "contextBefore",
      "contextAfter",
      "contextSeconds",
    ])
      if (q[key] !== undefined) q[key] = Number(q[key]);
    const m = runtime.memory.bind(agentId),
      result = m.search(q);
    // The call each speaker's person card gives, for the speakers on this
    // page that have one; the console names them by it and opens the card.
    const speakers = [
      ...new Set(
        result.items.flatMap((/** @type {any} */ r) => [
          r.senderId,
          ...[...(r.scene?.messages || []), ...(r.scene?.quoted || [])].map(
            (/** @type {any} */ x) => x.senderId,
          ),
        ]),
      ),
    ].filter(Boolean);
    const people = speakers.length
      ? Object.fromEntries(
          m.db
            .prepare(
              "SELECT person_id AS id, json_extract(value,'$.call') AS call FROM person_notes WHERE agent_id=? AND person_id IN (SELECT value FROM json_each(?))",
            )
            .all(agentId, JSON.stringify(speakers))
            .map((/** @type {any} */ r) => [r.id, { call: r.call || "" }]),
        )
      : {};
    return send({ ...result, people });
  }
  if (req.method === "GET" && url.pathname === "/api/memory/conversation") {
    const agentId = url.searchParams.get("agentId");
    runtime.agent(agentId);
    /** @type {Record<string, any>} */
    const q = {};
    for (const key of ["conversation", "connectionId", "aroundId"])
      if (url.searchParams.has(key)) q[key] = url.searchParams.get(key);
    if (url.searchParams.has("aroundCursor"))
      q.aroundCursor = JSON.parse(String(url.searchParams.get("aroundCursor")));
    for (const key of [
      "beforeSeq",
      "afterSeq",
      "limit",
      "maxChars",
      "contextSeconds",
    ])
      if (url.searchParams.has(key)) q[key] = Number(url.searchParams.get(key));
    return send(runtime.memory.bind(agentId).conversation(q));
  }
  if (req.method === "GET" && url.pathname === "/api/memory/related") {
    const agentId = url.searchParams.get("agentId");
    runtime.agent(agentId);
    return send(
      runtime.memory.bind(agentId).related({
        id: url.searchParams.get("id"),
        afterSeq: Number(url.searchParams.get("afterSeq") || 0),
      }),
    );
  }
  if (
    req.method === "GET" &&
    ["/api/memory/read", "/api/memory/view"].includes(url.pathname)
  ) {
    const agentId = url.searchParams.get("agentId");
    runtime.agent(agentId);
    const memory = runtime.memory.bind(agentId),
      method = url.pathname.endsWith("/view") ? "view" : "read";
    return send(
      memory[method]({
        id: url.searchParams.get("id"),
        offset: Number(url.searchParams.get("offset") || 0),
        ...(url.searchParams.has("revision")
          ? { revision: Number(url.searchParams.get("revision")) }
          : {}),
      }),
    );
  }
  if (
    downloadAgentId ||
    (req.method === "GET" && url.pathname === "/api/export")
  ) {
    const agentId = downloadAgentId || url.searchParams.get("agentId");
    runtime.agent(agentId);
    const controller = new AbortController();
    const disconnect = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once("close", disconnect);
    try {
      await withExport(
        runtime.memory,
        agentId,
        async (
          /** @type {{ path: string, bytes: number, signal: AbortSignal }} */ {
            path: file,
            bytes,
            signal,
          },
        ) => {
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-disposition": `attachment; filename="${agentId}-export.json"`,
            "content-length": bytes,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          await streamExport(file, res, signal);
        },
        { ...exportOptions, signal: controller.signal },
      );
    } finally {
      res.off("close", disconnect);
    }
    return true;
  }
  return false;
}
