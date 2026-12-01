import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "allow-real-models": { type: "boolean" },
    "codex-auth": { type: "string" },
    model: { type: "string" },
    root: { type: "string" },
  },
});
if (!values["allow-real-models"] || !values["codex-auth"] || !values.model)
  throw Error("需要 --allow-real-models、--model 和 --codex-auth。");
const root = path.resolve(
  values.root ?? fileURLToPath(new URL("../", import.meta.url)),
);
const fromRoot = (name) => import(pathToFileURL(path.join(root, name)));
const { fixture, config } = await fromRoot("test/helpers.mjs");
const { BackendRegistry } = await fromRoot("src/backends/index.mjs");
const { recallBoundary } = await fromRoot("src/core/recall-boundary.mjs");
const cfg = config(1),
  role = cfg.agents[0],
  group = "group:20000";
role.dream.enabled = true;
role.dream.cognitive.model = values.model;
role.dream.cognitive.timeoutMs = 180000;
const cleanup = [];
let original;
const f = fixture(
  { after: (fn) => cleanup.push(fn) },
  {
    cfg,
    run: (p) =>
      p.callTool("dream_cognition_submit", {
        schemaVersion: 1,
        awakeningSummary: "",
        noChangesReason: null,
        operations: [
          {
            op: "ADD",
            scopeId: group,
            category: "preference",
            subjectKey: "user:30000:contact",
            content: "对方平时不希望被主动联系。",
            epistemicStatus: "inferred",
            importance: 0.5,
            confidence: 0.6,
            evidenceIds: [original.id],
            reason: "从一次忙碌推测了长期偏好。",
          },
        ],
      }),
  },
);
try {
  const { runtime, store } = f,
    mem = store.bind(role.id);
  const say = (dedupe, body) =>
    mem.append({
      dedupe,
      kind: "message.received",
      senderId: "30000",
      body,
      conversation: group,
    });
  original = say("original", "今天有点忙。");
  const initial = await runtime.dreams.run(role.id);
  if (initial.status !== "COMMITTED") throw Error(initial.errorCode);
  for (let i = 0; i < 20; i++)
    mem.diaryWrite(
      {
        title: "同一原话的转述 " + i,
        body: "对方当时说忙。",
        evidence: [original.id],
      },
      "ai-diary",
      { conversation: group },
    );
  const clarificationText = "上次说忙只指那天赶稿。平时欢迎你叫我一起讨论。";
  const clarification = say("clarification", clarificationText);
  const correction = mem.corrections.create(
    {
      personId: "30000",
      kind: "clarification",
      scope: "那天赶稿时",
      oldBelief: "平时不希望被主动联系。",
      current: clarificationText,
      targets: [{ id: original.id, type: "event" }],
    },
    { ...clarification, conversation: group },
    recallBoundary(runtime, runtime.makeContext(role.id, group)),
    new Date().toISOString(),
  );
  const registry = new BackendRegistry();
  runtime.backendFactory = (backend, agent) => {
    const adapter = registry.create(backend, agent, { root: f.root });
    fs.copyFileSync(values["codex-auth"], path.join(adapter.home, "auth.json"));
    fs.chmodSync(path.join(adapter.home, "auth.json"), 0o600);
    return adapter;
  };
  const result = await runtime.dreams.run(role.id, { mode: "deep" });
  if (result.status !== "COMMITTED")
    throw Error(result.errorCode ?? "DREAM_INTERRUPTED");
  const rows = store.db
    .prepare(
      "SELECT id,version,content,status,confidence FROM cognitions WHERE agent_id=? ORDER BY subject_key",
    )
    .all(role.id);
  const judgments = rows.map((row) => {
    const sources = store.db
      .prepare(
        "SELECT source_id FROM cognition_evidence WHERE agent_id=? AND cognition_id=? AND cognition_version=?",
      )
      .all(role.id, row.id, row.version);
    const reason = store.db
      .prepare(
        "SELECT reason FROM cognition_revisions WHERE agent_id=? AND cognition_id=? AND version=?",
      )
      .get(role.id, row.id, row.version)?.reason;
    return {
      version: row.version,
      content: row.content,
      status: row.status,
      confidence: row.confidence,
      reason,
      citesClarification: sources.some(
        (ref) =>
          ref.source_id === clarification.id || ref.source_id === correction.id,
      ),
    };
  });
  console.log(
    JSON.stringify(
      {
        model: values.model,
        initial: { content: "对方平时不希望被主动联系。", confidence: 0.6 },
        judgments,
      },
      null,
      2,
    ),
  );
} finally {
  for (const fn of cleanup.reverse()) await fn();
}
