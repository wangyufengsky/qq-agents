import { ACP_INLINE_RESULT_BYTES } from "../backends/capabilities.mjs";
import { contextCognitions } from "../dream/influence.mjs";
import { noteChecklistRead } from "../core/subject-checklist.mjs";
import { trackSocial, socialSources } from "../core/social-protection.mjs";
import {
  hasPeerQzoneRecord,
  PEER_QZONE_NOTICE,
} from "../core/peer-qzone-protection.mjs";
import { withInteraction } from "../core/closeness.mjs";
import { recallMessage } from "../core/message-recall.mjs";
import { deliveryPage } from "../core/chat-context.mjs";
import { humanInput } from "../core/input-progress.mjs";
import { semanticInputVersion } from "../memory/input-state.mjs";
import { qqVideoSource } from "../multimodal/qq-video-source.mjs";
import { rememberSources } from "../core/context-handoff.mjs";
import {
  assertReadCheckpoint,
  inlineChatInputChars,
  presentationVersion,
  processInput,
  usesInlineChatInput,
} from "../core/input-review.mjs";
import { sendDraftTool } from "./qq-drafts.mjs";
import { githubMarker, privateGithubSources } from "../github/policy.mjs";
import { isDesktopToolContext } from "./desktop-policy.mjs";
import { allowed } from "../core/config.mjs";
import { readEventImage, viewImage, assertImageSource } from "./image-read.mjs";
import { mediaAccess, mediaSubmitted } from "./media-lease.mjs";
import { synthesize } from "./speech.mjs";
import { externalArguments, externalResult } from "./external-media.mjs";
import { taintMedia } from "./legacy.mjs";
import { SocialReader } from "../../vendor/social-reader/reader.mjs";
import { safeFetch } from "../../vendor/social-reader/safe-fetch.js";
import { WEB_FETCH_DOWNLOAD_CHARS, webPage } from "./web-text.mjs";
import { recallBoundary, recallPage } from "../core/recall-boundary.mjs";
import {
  markPersonCardShown,
  personCardSeenKey,
} from "../core/person-cards.mjs";
function track(ctx, items) {
  for (const row of items) {
    trackSocial(ctx, row);
    for (const item of [
      ...(row.scene?.messages || []),
      ...(row.scene?.quoted || []),
    ]) {
      trackSocial(ctx, item);
    }
    for (const item of [
      row,
      ...(row.scene?.messages || []),
      ...(row.scene?.quoted || []),
    ])
      for (const repo of item.protectedRepositories || [])
        ctx.privateRead.add(githubMarker(repo));
    if (row.id) ctx.privateRead.add(row.id);
    for (const m of [
      ...(row.scene?.messages || []),
      ...(row.scene?.quoted || []),
    ])
      if (m.id) ctx.privateRead.add(m.id);
    if (row.protectedOperations)
      ctx.privateRead.add(
        (row.type === "diary" ? "operations:diary:" : "operations:event:") +
          row.id,
      );
    if (
      [
        "agent-judged-recollection",
        "agent-judged-diary",
        "private-recollection-do-not-disclose",
      ].includes(row.disclosure)
    ) {
      ctx.privateRead.add(row.id);
      for (const m of [
        ...(row.scene?.messages || []),
        ...(row.scene?.quoted || []),
      ])
        ctx.privateRead.add(m.id);
    }
  }
  ctx.persistTaint?.();
}

const pageRecallOptions = { redactWithdrawn: true };

function stageMemoryRead(
  runtime,
  ctx,
  result,
  records,
  commit,
  options = pageRecallOptions,
) {
  const sources = ctx.projectWorkReadIds
    ? records
        .flatMap((record) => {
          const scene = record.scene;
          return [
            ...(record.conversation === ctx.conversation ? [record] : []),
            ...(scene?.source?.agentId === ctx.agentId &&
            scene.source.conversation === ctx.conversation &&
            scene.source.connectionId ===
              runtime.agent(ctx.agentId).connectionId
              ? [...(scene.messages || []), ...(scene.quoted || [])]
              : []),
          ];
        })
        .filter((record) => record.body && record.type !== "message.recalled")
        .flatMap(({ id, sourceEventId, voiceTranscript }) => [
          id,
          sourceEventId,
          voiceTranscript?.id,
        ])
    : [];
  runtime.stageToolInput(
    ctx,
    result,
    sources.length
      ? () => {
          if (commit?.() === false) return false;
          runtime.projectWork.recordReadSources(ctx, sources);
        }
      : commit,
    records,
    options,
  );
  return result;
}

// Memory pages include structured scene and cursor metadata. Keep as much
// readable content as fits the serialized ACP result, including JSON escapes.
function memoryPage(runtime, ctx, requested, render) {
  if (!usesInlineChatInput(runtime, ctx)) return render(requested);
  let chars = Math.min(requested ?? 6000, 6000);
  for (;;) {
    const page = render(chars);
    const wire = { content: [{ type: "text", text: JSON.stringify(page) }] };
    if (Buffer.byteLength(JSON.stringify(wire)) <= ACP_INLINE_RESULT_BYTES)
      return page;
    if (chars === 512) throw Error("TOOL_OUTPUT_INCOMPLETE");
    chars = Math.max(512, chars - 1000);
  }
}

async function handle_memory_search(runtime, ctx, args, name) {
  const mem = runtime.memory.bind(ctx.agentId);

  const functional = ctx.runtimeKind === "functional-agent";
  const worldLookup = functional && args.conversation === "@gaia";
  const query = functional
    ? {
        ...args,
        conversation: worldLookup ? "@gaia" : ctx.conversation,
        connectionId: worldLookup
          ? undefined
          : runtime.agent(ctx.agentId).connectionId,
        conversationType: undefined,
        ...(worldLookup && { kind: "gaia.experience" }),
        type: "event",
        offset: 0,
        cursor: ctx.evidenceBeforeSeq
          ? {
              beforeSeq: ctx.evidenceBeforeSeq,
              eventOffset: 0,
              diaryOffset: 0,
              eventsDone: false,
              diariesDone: true,
            }
          : undefined,
        contextBefore: 0,
        contextAfter: 0,
      }
    : args;
  if (functional) {
    const { project } = recallBoundary(runtime, ctx);
    const { items } = mem.search(query, ctx.conversation, {
      projectEvent: project,
    });
    track(ctx, items);
    // Pagination can also describe matches outside this projection.
    return { items };
  }
  const r = memoryPage(runtime, ctx, query.maxChars, (maxChars) => {
    const page = recallPage(
      runtime,
      ctx,
      mem.search({ ...query, maxChars }, ctx.conversation),
      pageRecallOptions,
    );
    if (page.continueWith)
      page.continueWith.arguments.maxChars = query.maxChars;
    return page;
  });
  track(ctx, [...r.items, ...r.diaries]);
  return ctx.projectWorkReadIds ? stageMemoryRead(runtime, ctx, r, r.items) : r;
}
async function handle_memory_related(runtime, ctx, args, name) {
  const mem = runtime.memory.bind(ctx.agentId);

  const boundary = recallBoundary(runtime, ctx, pageRecallOptions);
  boundary.assert(mem.readRecord({ id: args.id }, ctx.conversation));
  const functional = ctx.runtimeKind === "functional-agent";
  const read = (maxChars) => {
    const page = mem.related(
      functional ? { ...args, afterSeq: 0 } : { ...args, maxChars },
      ctx.conversation,
    );
    page.items = page.items.flatMap((x) => {
      const record = boundary.project(x.record);
      if (!record) return [];
      const links = x.links?.filter((link) =>
        boundary.allowed({ id: link.toId }),
      );
      return [
        functional ? { record, links: links || [] } : { ...x, record, links },
      ];
    });
    if (
      !functional &&
      hasPeerQzoneRecord(
        runtime,
        ctx,
        page.items.map(({ record }) => record),
      )
    )
      page.notice = [page.notice, PEER_QZONE_NOTICE].filter(Boolean).join(" ");
    return page;
  };
  const r = functional
    ? read(args.maxChars)
    : memoryPage(runtime, ctx, args.maxChars, read);
  const records = r.items.map(({ record }) => record);
  track(ctx, records);
  if (functional) return { anchorId: r.anchorId, items: r.items };
  return ctx.projectWorkReadIds ? stageMemoryRead(runtime, ctx, r, records) : r;
}
async function handle_memory_read(runtime, ctx, args, name) {
  const mem = runtime.memory.bind(ctx.agentId);

  const row = mem.readRecord(args, ctx.conversation);
  const boundary = recallBoundary(runtime, ctx);
  const functional = ctx.runtimeKind === "functional-agent";
  const item = functional ? boundary.project(row) : row;
  if (!item) throw Error("RECALL_SOURCE_NOT_ALLOWED");
  if (!functional) boundary.assert(item);
  let version;
  const r = mem.read(
    { ...args, maxChars: inlineChatInputChars(runtime, ctx, args.maxChars) },
    ctx.conversation,
    {
      item,
      captureVersion: (value) => {
        version = value;
      },
    },
  );
  if (hasPeerQzoneRecord(runtime, ctx, [item, r]))
    r.notice = [r.notice, PEER_QZONE_NOTICE].filter(Boolean).join(" ");
  track(ctx, [r]);
  // A delegated read is evidence for the child only, never a QQ input receipt.
  if (functional) return r;
  const stage = (result, commit) =>
    stageMemoryRead(runtime, ctx, result, [item], commit, {
      redactWithdrawn: false,
    });
  const pages = (ctx.inputPages ??= new Map());
  const old = pages.get(r.id);
  const continues =
    r.offset === 0 || (old?.offset === r.offset && old.version === version);
  if (!continues) {
    if (old && old.version !== version) {
      pages.delete(r.id);
      return stage({
        ...r,
        presentationRestart: { tool: "memory_read", id: r.id, offset: 0 },
      });
    }
    return stage(r);
  }
  if (r.nextOffset === null) {
    if (
      item.conversation === ctx.conversation &&
      Number.isSafeInteger(item.seq)
    ) {
      const staged = runtime.contexts.stageSeen(ctx, [item]);
      const inputRefs = [...staged.proofs].map(([id, version]) => ({
        id,
        version,
      }));
      const result = {
        ...r,
        ...staged.checkpoint,
        ...(inputRefs.length ? { inputRefs } : {}),
      };
      return stage(result, () => {
        pages.delete(r.id);
        runtime.contexts.commitSeen(ctx, staged);
      });
    }
    if (ctx.subjectChecklist?.activityIds.has(item.id))
      return stage(r, () => {
        pages.delete(r.id);
        noteChecklistRead(runtime, ctx, [item]);
      });
  } else {
    const inputVersion =
      item.conversation === ctx.conversation &&
      /^(group|private):/.test(ctx.conversation)
        ? presentationVersion(runtime, ctx, r.id)
        : undefined;
    return stage(r, () => {
      const delivered = pages.get(r.id);
      if (delivered?.version === version && delivered.offset > r.offset) return;
      pages.delete(r.id);
      if (pages.size === 10) pages.delete(pages.keys().next().value);
      pages.set(r.id, { version, inputVersion, offset: r.nextOffset });
    });
  }
  return stage(r);
}
async function handle_conversation_read(runtime, ctx, args, name) {
  const mem = runtime.memory.bind(ctx.agentId);

  if (args.aroundId)
    recallBoundary(runtime, ctx).assert(
      mem.readRecord({ id: args.aroundId }, ctx.conversation),
    );
  const r = recallPage(
    runtime,
    ctx,
    mem.conversation(
      {
        conversation: ctx.conversation,
        ...args,
        maxChars: inlineChatInputChars(runtime, ctx, args.maxChars),
      },
      ctx.conversation,
    ),
    pageRecallOptions,
  );
  track(ctx, r.items);
  if (!r.markReadEligible) {
    if (r.items.some((item) => item.conversation === ctx.conversation))
      rememberSources(mem, ctx.conversation, r.items);
    // A focused timeline can expose video provenance without advancing the
    // continuous read watermark or granting any authority to reply.
    const videos = new Map();
    if (ctx.allowedTools?.includes("video_read")) {
      for (const item of r.items) {
        if (item.bodyTruncated || item.summaryOmitted) continue;
        const row = humanInput(runtime, ctx, item.id);
        if (row && row.seq === item.seq && qqVideoSource(row))
          videos.set(row.id, semanticInputVersion(row));
      }
    }
    const checklist = r.items.some(({ id }) =>
      ctx.subjectChecklist?.activityIds.has(id),
    );
    stageMemoryRead(
      runtime,
      ctx,
      r,
      r.items,
      checklist || videos.size
        ? () => {
            if (checklist) noteChecklistRead(runtime, ctx, r.items);
            for (const [id, version] of videos)
              (ctx.videoPresented ??= new Map()).set(id, version);
          }
        : undefined,
    );
    return r;
  }
  const staged = runtime.contexts.stageSeen(ctx, r.items);
  const result = { ...r, ...staged.checkpoint };
  return stageMemoryRead(runtime, ctx, result, r.items, () => {
    runtime.contexts.commitSeen(ctx, staged);
    ctx.conversationPageThroughSeq = Math.max(
      ctx.conversationPageThroughSeq || 0,
      r.items.at(-1)?.seq || 0,
    );
  });
}
async function handle_diary_write(runtime, ctx, args, name) {
  const mem = runtime.memory.bind(ctx.agentId);
  if (isDesktopToolContext(ctx)) {
    runtime.assertSafeOutput(ctx, JSON.stringify(args));
    if (name === "diary_revise")
      recallBoundary(runtime, ctx).assert(
        mem.readRecord({ id: args.id }, ctx.conversation),
      );
  }

  const protectedOperations = [...ctx.privateRead].some((id) =>
    /^(operations|operations-result):/.test(id),
  );
  return name === "diary_write"
    ? mem.diaryWrite(
        args,
        "ai-diary",
        {
          conversation: ctx.conversation,
          connectionId: runtime.agent(ctx.agentId).connectionId,
        },
        protectedOperations,
        privateGithubSources(ctx, runtime),
        [],
        socialSources(runtime, ctx),
        contextCognitions(ctx),
      )
    : mem.diaryRevise(
        args,
        protectedOperations,
        privateGithubSources(ctx, runtime),
        [],
        socialSources(runtime, ctx),
        contextCognitions(ctx),
      );
}
async function handle_qq_send(runtime, ctx, args, name) {
  const result = await sendDraftTool(runtime, ctx, "qq_send", args);
  if (result.status !== "sent") return result;
  const mem = runtime.memory.bind(ctx.agentId);
  if (!args.atUserId) return result;
  try {
    // Someone addressed before they spoke here has not had their card shown.
    // It comes once with the receipt, so the rest of the turn can use it.
    const saved = mem.identity.personCard(args.atUserId),
      card = saved
        ? withInteraction(
            mem,
            saved,
            runtime.now(),
            runtime.connection(runtime.agent(ctx.agentId).connectionId)
              .accountId,
          )
        : null;
    if (
      !card ||
      // The same seen key as person-cards.mjs: this card, at this revision.
      mem.state(ctx.conversation).personCardsShown?.[card.personId] ===
        personCardSeenKey(card)
    )
      return result;
    markPersonCardShown(mem, ctx.conversation, card);
    return {
      ...result,
      personCard: {
        personId: card.personId,
        call: card.call,
        impression: card.body,
        interaction: card.interaction,
        ...(card.adminCloseness ? { adminCloseness: card.adminCloseness } : {}),
        ...(card.recalledEvidence?.length
          ? { recalledEvidence: card.recalledEvidence }
          : {}),
        revision: card.revision,
      },
    };
  } catch (error) {
    runtime.diagnostics.report(
      Error("DELIVERY_CONFIRMED_AUDIT_FAILED", { cause: error }),
      {
        component: "runtime",
        agentId: ctx.agentId,
        conversation: ctx.conversation,
      },
    );
    return result;
  }
}
async function handle_generated_image_list(runtime, ctx, args, name) {
  const recovery = await runtime.generatedImages.recover(ctx, args);
  return { ...runtime.generatedImages.list(ctx, args), ...recovery };
}
async function handle_qq_mark_read(runtime, ctx, args, name) {
  assertReadCheckpoint(runtime, ctx, args.throughSeq);
  return processInput(runtime, ctx, args.throughSeq, args.noReply);
}
async function handle_qq_set_silence(runtime, ctx, args, name) {
  const mem = runtime.memory.bind(ctx.agentId);

  const state = mem.state(ctx.conversation);
  state.silenceUntil = runtime.now() + args.minutes * 60000;
  mem.setState(ctx.conversation, state);
  if (args.minutes > 0) ctx.selfSilenced = true;
  return { silenceUntil: state.silenceUntil };
}
async function handle_qq_image_read(runtime, ctx, args, name) {
  const mem = runtime.memory.bind(ctx.agentId);

  const row = mem.db
    .prepare("SELECT * FROM events WHERE id=? AND agent_id=?")
    .get(args.id, ctx.agentId);
  if (!row) throw Error("RECORD_NOT_FOUND");
  const event = mem.transportEvent(row, ctx.conversation);
  if (isDesktopToolContext(ctx)) {
    const agent = runtime.agent(ctx.agentId);
    if (
      event.connectionId !== agent.connectionId ||
      !allowed(agent, event.conversation, runtime.config)
    )
      throw Error("FILE_SOURCE_DENIED");
  }
  recallBoundary(runtime, ctx).assert(event);
  track(ctx, [event]);
  let asset;
  const media = await readEventImage(runtime, ctx, event, {
    ...args,
    onAsset: (image) => {
      asset = image;
    },
  });
  const result = await viewImage(runtime, ctx, media.id, {
    animation: args.animation,
    asset,
    original: args.detail === "original",
    eventId: event.id,
    onAuthorized: (meta) => taintMedia(ctx, meta),
  });
  if (
    ctx.projectWorkReadIds &&
    event.conversation === ctx.conversation &&
    event.connectionId === runtime.agent(ctx.agentId).connectionId
  )
    result[mediaSubmitted] = () => {
      try {
        result[mediaAccess]();
      } catch {
        return false;
      }
      runtime.projectWork.recordReadSources(ctx, [event.id]);
      return true;
    };
  return result;
}
async function handle_sticker_list(runtime, ctx, args, name) {
  const rows = recallBoundary(runtime, ctx).rows(
    runtime.media.list(ctx.agentId, args.query || ""),
  );
  rows.forEach((m) => taintMedia(ctx, m));
  return rows;
}
async function handle_sticker_collect(runtime, ctx, args, name) {
  const meta = runtime.media.metadata(ctx.agentId, args.mediaId);
  assertImageSource(runtime, ctx, meta);
  taintMedia(ctx, meta);
  if (socialSources(runtime, ctx).length)
    throw Error("RESTRICTED_CONTEXT_MIND_WRITE_BLOCKED");
  return runtime.media.collect(ctx.agentId, args.mediaId, args);
}
async function handle_sticker_read(runtime, ctx, args, name) {
  return viewImage(runtime, ctx, args.mediaId, {
    animation: args.animation,
    original: args.detail === "original",
    onAuthorized: (meta) => taintMedia(ctx, meta),
  });
}
async function handle_voice_synthesize(runtime, ctx, args, name) {
  return synthesize(runtime, ctx, args);
}
async function handle_external_tools(runtime, ctx, args, name) {
  const backend = runtime.backends.get(ctx.agentId);
  if (!backend?.external) throw Error("EXTERNAL_TOOLS_UNAVAILABLE");
  const result = await backend.external.list(args.serverId, args.offset);
  return {
    ...result,
    callFormat: {
      name: "external_tool",
      arguments: {
        serverId: "<server id>",
        tool: "<tool name>",
        arguments: {},
      },
    },
    ...(ctx.conversation === "@subject"
      ? {
          subjectReadAllowlist: runtime.agent(ctx.agentId).subject
            .externalReads,
        }
      : {}),
  };
}
async function handle_social_status(runtime, ctx, args, name) {
  runtime.social ??= new SocialReader();
  return runtime.social.status();
}
async function handle_web_fetch(runtime, ctx, args, name) {
  // dispatchTool has validated the selector schema before authorization.
  if (
    name === "external_tool" &&
    ctx.conversation === "@subject" &&
    !runtime
      .agent(ctx.agentId)
      .subject.externalReads.some(
        (x) => x.serverId === args.serverId && x.tool === args.tool,
      )
  )
    throw Error("SUBJECT_EXTERNAL_TOOL_NOT_READ_ALLOWED");
  const request =
    name === "web_fetch"
      ? { tool: name, args: { url: args.url } }
      : {
          tool: name,
          args: Object.fromEntries(
            Object.entries(args).filter(([k]) => k !== "requestEventId"),
          ),
        };
  const outbound =
    name === "external_tool" ? externalArguments(runtime, ctx, args) : null;
  runtime.authorizeExternal(ctx, request, {
    requestEventId: args.requestEventId,
  });
  if (name === "web_fetch") {
    // The download limit is separate from the page window, so offset pages
    // through the same extracted text. offset/mode stay local and never enter
    // the authorization request above.
    const page = await (runtime.fetchPublicPage || safeFetch)(
      args.url,
      WEB_FETCH_DOWNLOAD_CHARS,
      {
        authorize: (url) =>
          runtime.authorizeExternal(
            ctx,
            { tool: name, args: { url } },
            // Redirect targets come from this authorized fetch, never from model parameters.
            { fixed: true },
          ),
      },
    );
    return webPage(page, {
      offset: args.offset,
      maxChars: args.maxChars,
      mode: args.mode,
    });
  }
  runtime.social ??= new SocialReader();
  if (name === "social_search") return runtime.social.perform("search", args);
  if (name === "social_read") return runtime.social.perform("read", args);
  if (name === "social_comments")
    return runtime.social.perform("comments", args);
  const backend = runtime.backends.get(ctx.agentId);
  if (!backend?.external) throw Error("EXTERNAL_TOOLS_UNAVAILABLE");
  const result = await backend.external.call(
    args.serverId,
    args.tool,
    outbound,
  );
  runtime.assertActive(ctx);
  return externalResult(runtime, ctx, args, result);
}
export const coreHandlers = {
  memory_search: handle_memory_search,
  memory_related: handle_memory_related,
  memory_read: handle_memory_read,
  conversation_read: handle_conversation_read,
  diary_write: handle_diary_write,
  diary_revise: handle_diary_write,
  qq_send: handle_qq_send,
  qq_recall: recallMessage,
  qq_delivery_status: async (runtime, ctx, { verifyRequestId, ...page }) => {
    const verification = await runtime.deliveryRecovery.verify(
      ctx,
      verifyRequestId,
    );
    return {
      ...deliveryPage(runtime.memory.bind(ctx.agentId), ctx.conversation, page),
      ...(verification ? { verification } : {}),
    };
  },
  generated_image_list: handle_generated_image_list,
  qq_mark_read: handle_qq_mark_read,
  qq_set_silence: handle_qq_set_silence,
  qq_image_read: handle_qq_image_read,
  sticker_list: handle_sticker_list,
  sticker_collect: handle_sticker_collect,
  sticker_read: handle_sticker_read,
  voice_synthesize: handle_voice_synthesize,
  external_tools: handle_external_tools,
  social_status: handle_social_status,
  web_fetch: handle_web_fetch,
  social_search: handle_web_fetch,
  social_read: handle_web_fetch,
  social_comments: handle_web_fetch,
  external_tool: handle_web_fetch,
};
