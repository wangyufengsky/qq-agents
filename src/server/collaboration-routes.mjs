// @ts-check
import { z } from "zod";
import {
  ADMIN_AUTHOR,
  Board,
  BOARD_LIMITS,
  BOARD_REACTIONS,
  BOARD_SORTS,
  boardDay,
} from "../core/board.mjs";
import { projectFiles } from "../core/project-files.mjs";
import { participateInProject } from "../core/project-participation.mjs";
import {
  compareConsoleProjects,
  listConsoleCreativeIntentions,
  listConsoleProjects,
} from "../core/projects-console.mjs";
import { reconcileBoardWithdrawals } from "../dream/board-history.mjs";
import { saveGithubCredential } from "../github/credentials.mjs";
import { boardPhotoSource, readBoardPhoto } from "../home/board-photo.mjs";
import { projectReadSchema, readProjects } from "../tools/activities.mjs";
import { boardAuthors } from "../tools/board.mjs";
import { WorkspaceConflictError } from "../workspace/service.mjs";

/** @param {any} srv @param {any} reqCtx */
export async function handleCollaborationRoutes(srv, reqCtx) {
  const { runtime, githubSecretFile, projectPreview } = srv;
  const { req, res, url, send, readBody, requestId } = reqCtx;

  if (url.pathname.startsWith("/api/board")) {
    // The administrator reads every entry, removed ones included, and
    // writes without the agents' daily quota. Writing works while the
    // board is off so it can be prepared before agents see it.
    const board = new Board(runtime.gaia.layoutDatabase(), () =>
        reconcileBoardWithdrawals(runtime.memory.db),
      ),
      policy = runtime.config.board,
      show = boardAuthors(runtime.config, ADMIN_AUTHOR),
      page = (/** @type {string} */ key, /** @type {number} */ max) =>
        z.coerce
          .number()
          .int()
          .min(0)
          .max(max)
          .parse(url.searchParams.get(key) ?? 0);
    // Filters name an author kept on old posts even after the agent left
    // the config, so they are not checked against current agents.
    /** @param {string} key */
    const person = (key) => {
      const value = url.searchParams.get(key);
      if (!value) return undefined;
      if (value === "admin") return ADMIN_AUTHOR;
      const [, agentId] =
        /^agent:([A-Za-z0-9_.-]{1,64})$/.exec(value) ||
        (() => {
          throw Error("BOARD_ENTRY_INVALID");
        })();
      return { kind: /** @type {const} */ ("agent"), id: agentId };
    };
    // The administrator only @s agents, and only ones that exist now.
    /** @param {string[]} [ids] */
    const mentioned = (ids = []) =>
      ids.map((agentId) => {
        if (
          !runtime.config.agents.some(
            (/** @type {any} */ a) => a.id === agentId,
          )
        )
          throw Error("BOARD_MEMBER_UNKNOWN");
        return { kind: /** @type {const} */ ("agent"), id: agentId };
      });
    const mentionIds = z.array(z.string().min(1).max(64)).max(5).optional();
    if (req.method === "GET" && url.pathname === "/api/board") {
      const day = boardDay(runtime.now(), policy.timezone);
      const posts = board.posts({
        offset: page("offset", 1e6),
        limit: BOARD_LIMITS.page,
        includeRemoved: url.searchParams.get("removed") === "1",
        author: person("author"),
        mention: person("mention"),
        query: z
          .string()
          .max(BOARD_LIMITS.query)
          .parse(url.searchParams.get("q") ?? ""),
        tag: z
          .string()
          .max(8)
          .parse(url.searchParams.get("tag") ?? ""),
        sort: z
          .enum(BOARD_SORTS)
          .parse(url.searchParams.get("sort") || "activity"),
      });
      const atAdmin = board.mentioning(ADMIN_AUTHOR, { limit: 1 });
      return send({
        policy,
        day,
        members: runtime.config.agents.map((/** @type {any} */ a) => ({
          agentId: a.id,
          name: a.name,
        })),
        usage: runtime.config.agents.map((/** @type {any} */ a) => ({
          agentId: a.id,
          name: a.name,
          ...board.usage({ kind: "agent", id: a.id }, day),
          reactions: board.reactionsUsed({ kind: "agent", id: a.id }, day),
        })),
        adminMentions: {
          total: atAdmin.total,
          latestSeq: atAdmin.latestSeq,
        },
        ...posts,
        items: posts.items.map(show),
      });
    }
    if (req.method === "GET" && url.pathname === "/api/board/photo") {
      try {
        return send(
          readBoardPhoto(runtime, z.uuid().parse(url.searchParams.get("id"))),
        );
      } catch (error) {
        // A withdrawn print must not invalidate the viewer's home session.
        if (error instanceof Error && error.message === "HOME_SOURCE_DENIED")
          return send({ error: "HOME_SOURCE_DENIED" }, 404);
        throw error;
      }
    }
    if (req.method === "GET" && url.pathname === "/api/board/post") {
      const thread = board.thread(
        z.string().uuid().parse(url.searchParams.get("id")),
        {
          offset: page("offset", 1e6),
          limit: 100,
          includeRemoved: true,
        },
      );
      return send({
        ...thread,
        members: runtime.config.agents.map((/** @type {any} */ a) => ({
          agentId: a.id,
          name: a.name,
        })),
        post: show(thread.post),
        comments: thread.comments.map(show),
      });
    }
    if (req.method === "POST" && url.pathname === "/api/board/post") {
      const data = z
        .object({
          title: z.string().min(1).max(BOARD_LIMITS.title),
          body: z.string().min(1).max(BOARD_LIMITS.post),
          tag: z.string().min(1).max(8).optional(),
          mentions: mentionIds,
          requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
        })
        .strict()
        .parse(await readBody(32 * 1024));
      if (data.tag && !policy.tags.includes(data.tag))
        throw Error("BOARD_TAG_UNKNOWN");
      return send(
        show(
          board.write({
            author: ADMIN_AUTHOR,
            ...data,
            mentions: mentioned(data.mentions),
            now: runtime.now(),
            timeZone: policy.timezone,
          }),
        ),
      );
    }
    if (req.method === "POST" && url.pathname === "/api/board/comment") {
      const data = z
        .object({
          postId: z.string().uuid(),
          stamp: z.boolean().optional(),
          body: z.string().min(1).max(BOARD_LIMITS.comment).optional(),
          replyTo: z.string().uuid().optional(),
          mentions: mentionIds,
          requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
        })
        .strict()
        .parse(await readBody(32 * 1024));
      if (data.stamp) boardPhotoSource(runtime, data.postId);
      const stamp = data.stamp ? "管理员印" : undefined;
      return send(
        show(
          board.write({
            author: ADMIN_AUTHOR,
            ...data,
            stamp,
            body: /** @type {string} */ (data.body ?? stamp),
            mentions: mentioned(data.mentions),
            now: runtime.now(),
            timeZone: policy.timezone,
          }),
        ),
      );
    }
    if (req.method === "POST" && url.pathname === "/api/board/react") {
      const data = z
        .object({
          id: z.string().uuid(),
          emoji: z.enum(BOARD_REACTIONS),
          on: z.boolean(),
        })
        .strict()
        .parse(await readBody(1024));
      return send(
        show(
          board.react({
            actor: ADMIN_AUTHOR,
            ...data,
            now: runtime.now(),
            timeZone: policy.timezone,
          }),
        ),
      );
    }
    if (req.method === "POST" && url.pathname === "/api/board/pin") {
      const data = z
        .object({ id: z.string().uuid(), pinned: z.boolean() })
        .strict()
        .parse(await readBody(1024));
      return send(show(board.pin(data.id, data.pinned, runtime.now())));
    }
    if (req.method === "POST" && url.pathname === "/api/board/remove") {
      const data = z
        .object({ id: z.string().uuid() })
        .strict()
        .parse(await readBody(1024));
      return send(show(board.remove(data.id, runtime.now())));
    }
  }
  if (url.pathname.startsWith("/api/workspaces")) {
    const wsActor = {
      type: "administrator",
      id: null,
      name: "管理员",
      conversation: "@console",
    };
    const wsIdSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
    const wsPathSchema = z.string().max(500);
    /** @param {string} key @param {number} def @param {number} min @param {number} max */
    const wsIntParam = (key, def, min, max) =>
      z.coerce
        .number()
        .int()
        .min(min)
        .max(max)
        .parse(url.searchParams.get(key) ?? def);
    /** @param {unknown} error */
    const sendConflict = (error) => {
      if (error instanceof WorkspaceConflictError) {
        send(
          {
            error: "WORKSPACE_REVISION_CONFLICT",
            latestEtag: error.latestEtag,
            lastActor: error.lastActor,
            requestId,
            retryable: false,
          },
          409,
        );
        return true;
      }
      return false;
    };
    if (req.method === "GET" && url.pathname === "/api/workspaces") {
      return send(runtime.workspaces.listWorkspaces(wsActor));
    }
    if (req.method === "GET" && url.pathname === "/api/workspaces/tree") {
      const id = wsIdSchema.parse(url.searchParams.get("id") || "");
      const rel = wsPathSchema.parse(url.searchParams.get("path") || "");
      return send(
        await runtime.workspaces.listDir(wsActor, id, rel, {
          offset: wsIntParam("offset", 0, 0, 1e6),
          limit: wsIntParam("limit", 100, 1, 200),
        }),
      );
    }
    if (req.method === "GET" && url.pathname === "/api/workspaces/read") {
      const id = wsIdSchema.parse(url.searchParams.get("id") || "");
      const rel = wsPathSchema.parse(url.searchParams.get("path") || "");
      const queryParam = url.searchParams.get("query");
      return send(
        await runtime.workspaces.readFile(wsActor, id, rel, {
          offset: wsIntParam("offset", 0, 0, 1e8),
          maxChars: wsIntParam("maxChars", 8000, 512, 16000),
          ...(queryParam !== null && queryParam !== ""
            ? { query: z.string().min(1).max(200).parse(queryParam) }
            : {}),
        }),
      );
    }
    if (req.method === "POST" && url.pathname === "/api/workspaces/write") {
      const etagSchema = z.string().regex(/^[a-f0-9]{64}$/);
      const summarySchema = z.string().trim().min(1).max(200).optional();
      const reqIdSchema = z.string().min(1).max(200).optional();
      const parsedBody = z
        .discriminatedUnion("action", [
          z.strictObject({
            workspaceId: wsIdSchema,
            action: z.literal("create"),
            path: wsPathSchema.min(1),
            text: z.string().max(500000),
            summary: summarySchema,
            requestId: reqIdSchema,
          }),
          z.strictObject({
            workspaceId: wsIdSchema,
            action: z.literal("edit"),
            path: wsPathSchema.min(1),
            baseEtag: etagSchema,
            text: z.string().max(500000),
            summary: summarySchema,
            requestId: reqIdSchema,
          }),
          z.strictObject({
            workspaceId: wsIdSchema,
            action: z.literal("patch"),
            path: wsPathSchema.min(1),
            baseEtag: etagSchema,
            oldText: z.string().min(1).max(100000),
            newText: z.string().max(100000),
            summary: summarySchema,
            requestId: reqIdSchema,
          }),
          z.strictObject({
            workspaceId: wsIdSchema,
            action: z.literal("mkdir"),
            path: wsPathSchema.min(1),
            summary: summarySchema,
            requestId: reqIdSchema,
          }),
          z.strictObject({
            workspaceId: wsIdSchema,
            action: z.literal("rename"),
            path: wsPathSchema.min(1),
            toPath: wsPathSchema.min(1),
            baseEtag: etagSchema.optional(),
            summary: summarySchema,
            requestId: reqIdSchema,
          }),
        ])
        .parse(await readBody(2 * 1024 * 1024));
      const { workspaceId: id, ...input } = parsedBody;
      try {
        return send(await runtime.workspaces.write(wsActor, id, input));
      } catch (error) {
        if (sendConflict(error)) return true;
        throw error;
      }
    }
    if (req.method === "POST" && url.pathname === "/api/workspaces/delete") {
      const parsedBody = z
        .strictObject({
          workspaceId: wsIdSchema,
          path: wsPathSchema.min(1),
          baseEtag: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
          summary: z.string().trim().min(1).max(200).optional(),
          requestId: z.string().min(1).max(200).optional(),
        })
        .parse(await readBody(4096));
      const { workspaceId: id, ...input } = parsedBody;
      try {
        return send(await runtime.workspaces.deleteFile(wsActor, id, input));
      } catch (error) {
        if (sendConflict(error)) return true;
        throw error;
      }
    }
    if (req.method === "GET" && url.pathname === "/api/workspaces/history") {
      const id = wsIdSchema.parse(url.searchParams.get("id") || "");
      const relParam = url.searchParams.get("path");
      const includeDiffParam = url.searchParams.get("includeDiff");
      return send(
        runtime.workspaces.history(wsActor, id, {
          ...(relParam ? { path: wsPathSchema.parse(relParam) } : {}),
          offset: wsIntParam("offset", 0, 0, 1e6),
          limit: wsIntParam("limit", 20, 1, 100),
          includeDiff: includeDiffParam !== "0",
        }),
      );
    }
    if (req.method === "GET" && url.pathname === "/api/workspaces/git") {
      const id = wsIdSchema.parse(url.searchParams.get("id") || "");
      const kind = z
        .enum([
          "status",
          "diff",
          "log",
          "show",
          "branches",
          "pr_list",
          "pr_view",
        ])
        .parse(url.searchParams.get("kind") || "status");
      const refParam = url.searchParams.get("ref");
      const stateParam = url.searchParams.get("state");
      const prNumParam = url.searchParams.get("pullNumber");
      return send(
        await runtime.workspaces.git.read(wsActor, id, {
          kind,
          ...(refParam ? { ref: refParam } : {}),
          staged: url.searchParams.get("staged") === "1",
          againstBase: url.searchParams.get("againstBase") === "1",
          ...(stateParam
            ? {
                state: z.enum(["open", "closed", "all"]).parse(stateParam),
              }
            : {}),
          ...(prNumParam
            ? {
                pullNumber: z.coerce.number().int().min(1).parse(prNumParam),
              }
            : {}),
          offset: wsIntParam("offset", 0, 0, 1e6),
          limit: wsIntParam("limit", 20, 1, 50),
        }),
      );
    }
    if (
      req.method === "POST" &&
      url.pathname === "/api/workspaces/git/credential"
    ) {
      const data = z
        .strictObject({
          workspaceId: wsIdSchema,
          token: z.string().min(1).max(400),
        })
        .parse(await readBody(4096));
      const ws = runtime.workspaces.resolveWorkspace(wsActor, data.workspaceId);
      if (!ws.git?.enabled) throw Error("WORKSPACE_GIT_DISABLED");
      if (ws.git.auth !== "token") throw Error("GITHUB_TOKEN_AUTH_REQUIRED");
      return send(
        saveGithubCredential(githubSecretFile, ws.git.tokenEnv, data.token),
      );
    }
  }
  if (req.method === "GET" && url.pathname === "/api/projects/compare") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    const query = Object.fromEntries(url.searchParams);
    delete query.agentId;
    return send(compareConsoleProjects(runtime, a.id, query));
  }
  if (
    req.method === "GET" &&
    url.pathname === "/api/projects/creative-intentions"
  ) {
    const a = runtime.agent(url.searchParams.get("agentId"));
    return send(
      listConsoleCreativeIntentions(
        runtime.memory.bind(a.id),
        url.searchParams.get("offset") ?? undefined,
      ),
    );
  }
  if (req.method === "GET" && url.pathname === "/api/projects") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    const query = Object.fromEntries(url.searchParams);
    delete query.agentId;
    return send(listConsoleProjects(runtime.memory.bind(a.id), query));
  }
  if (url.pathname === "/api/project/work/preview" && req.method === "POST") {
    const scope = z
      .strictObject({
        agentId: z.string(),
        projectId: z.uuid(),
        workId: z.uuid(),
      })
      .parse(await readBody(4096));
    return send(projectPreview.ticket(scope));
  }
  if (url.pathname === "/api/project/work/markdown" && req.method === "GET") {
    const { relativePath, ...scope } = z
      .strictObject({
        agentId: z.string(),
        projectId: z.uuid(),
        workId: z.uuid(),
        relativePath: z.string().max(240),
      })
      .parse(Object.fromEntries(url.searchParams));
    return send(projectPreview.markdown(scope, relativePath));
  }
  if (url.pathname === "/api/project/work/zip" && req.method === "GET") {
    const scope = z
      .strictObject({
        agentId: z.string(),
        projectId: z.uuid(),
        workId: z.uuid(),
      })
      .parse(Object.fromEntries(url.searchParams));
    const archive = projectPreview.zip(scope);
    res.writeHead(200, {
      "content-type": "application/zip",
      "content-disposition": 'attachment; filename="project-work.zip"',
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(archive);
    return true;
  }
  if (url.pathname === "/api/project/work" && req.method === "GET") {
    const agentId = url.searchParams.get("agentId");
    const origin = runtime.projectWork.consoleOrigin(agentId);
    return send(
      runtime.projectWork.view(
        origin,
        z.uuid().parse(url.searchParams.get("projectId")),
      ),
    );
  }
  if (url.pathname === "/api/project/work" && req.method === "POST") {
    const { agentId, action, ...input } = await readBody();
    const service = runtime.projectWork;
    const origin = service.consoleOrigin(agentId);
    if (action === "submit") return send(service.submit(origin, input));
    if (action === "stop") {
      const { projectId, workId } = z
        .strictObject({ projectId: z.uuid(), workId: z.uuid() })
        .parse(input);
      return send(await service.stop(origin, projectId, workId));
    }
    throw Error("INVALID_ACTION");
  }
  if (req.method === "POST" && url.pathname === "/api/project/participate") {
    const data = await readBody(256 * 1024);
    const agent = runtime.agent(data.agentId);
    const { agentId: _agentId, ...input } = data;
    return send(participateInProject(runtime, agent.id, input));
  }
  if (req.method === "GET" && url.pathname === "/api/project/files") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    return send(projectFiles(runtime, a.id, url.searchParams.get("id")));
  }
  if (req.method === "GET" && url.pathname === "/api/project") {
    const a = runtime.agent(url.searchParams.get("agentId"));
    /** @type {Record<string, any>} */
    const args = { id: url.searchParams.get("id") };
    for (const key of ["revision", "offset", "maxChars", "historyOffset"])
      if (url.searchParams.has(key))
        args[key] = Number(url.searchParams.get(key));
    return send(
      readProjects(
        runtime,
        { agentId: a.id, conversation: "@subject" },
        projectReadSchema.parse(args),
      ),
    );
  }
  return false;
}
