import { TEXT_FILE } from "../tools/file-text.mjs";
import { recallBoundary } from "./recall-boundary.mjs";

function shareableDraft(runtime, ctx, meta) {
  return (
    !meta.protectionUnknown &&
    !meta.sources.some((source) => source.conversation?.startsWith("@work:")) &&
    recallBoundary(runtime, ctx, { publicOnly: true }).allowed(meta)
  );
}

export function assertPersonalDraft(runtime, ctx, fileId) {
  if (!runtime.files) throw Error("FILE_LIBRARY_UNAVAILABLE");
  const meta = runtime.files.metadata(ctx.agentId, fileId);
  if (!TEXT_FILE.test(meta.name)) throw Error("FILE_NOT_TEXT");
  if (!shareableDraft(runtime, ctx, meta))
    throw Error("RECALL_SOURCE_NOT_ALLOWED");
}

export function currentPersonalDraft(runtime, agentId, project, ctx) {
  if (
    project.activity ||
    !project.draftFileId ||
    !runtime.files ||
    (ctx &&
      !(
        ctx.allowedTools ??
        runtime.toolsFor(runtime.agent(agentId), ctx.conversation)
      ).includes("file_read"))
  )
    return null;
  const meta = runtime.files.latestRevision(agentId, project.draftFileId);
  return meta &&
    TEXT_FILE.test(meta.name) &&
    shareableDraft(runtime, ctx ?? { agentId, conversation: "@subject" }, meta)
    ? { fileId: meta.fileId, name: meta.name, version: meta.version }
    : null;
}

export function fileProjects(memory, fileId) {
  return memory.identity
    .projects()
    .filter((p) => p.files.includes(fileId))
    .map(({ id, title, activity, status }) => ({
      id,
      title,
      shared: !!activity,
      status,
    }));
}

export function projectFiles(runtime, agentId, id) {
  const project = runtime.memory.bind(agentId).identity.project(id);
  if (!project) throw Error("RECORD_NOT_FOUND");
  const files = project.files.map((fileId) => {
    try {
      const m = runtime.files.metadata(agentId, fileId);
      if (!m) throw Error("FILE_NOT_FOUND");
      if (
        runtime.projectWork &&
        !runtime.projectWork.fileAllowed(
          { agentId, conversation: "@project-console" },
          m,
        )
      )
        throw Error("FILE_NOT_FOUND");
      return {
        fileId,
        name: m.name,
        bytes: m.bytes,
        createdAt: m.createdAt,
        readable: TEXT_FILE.test(m.name),
      };
    } catch {
      return {
        fileId,
        name: "文件暂不可用",
        readable: false,
        unavailable: true,
      };
    }
  });
  return {
    project,
    files,
    currentDraft: currentPersonalDraft(runtime, agentId, project),
  };
}
