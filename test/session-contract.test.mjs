import test from "node:test";
import assert from "node:assert/strict";
import { config, fixture } from "./helpers.mjs";
import { CodexBackend } from "../src/backends/codex.mjs";
import { DESKTOP_SCREEN_VIEW } from "../src/tools/names.mjs";
import { toolSpecs } from "../src/tools/specs.mjs";
import {
  acceptsSession,
  configuredBackendSession,
  sessionSignature,
  sessionContract,
  legacySessionSignature,
  toolSchema,
} from "../src/backends/session-contract.mjs";
const catalogue = () => [
  {
    name: "probe",
    description: "Old prose",
    inputSchema: {
      type: "object",
      properties: {
        description: { type: "string", description: "Field prose" },
        count: { type: "integer", minimum: 1 },
      },
      required: ["description", "count"],
      additionalProperties: false,
    },
  },
];
const backend = () => ({ config: config(1).backends[0] });
function reference(b, tools) {
  return {
    backend: b.config.type,
    id: "synthetic-session",
    signature: sessionSignature(b, tools),
  };
}
test("tool annotations and required-field ordering do not change the session contract", () => {
  const b = backend(),
    old = catalogue(),
    next = structuredClone(old);
  next[0].description = "New prose";
  next[0].inputSchema.properties.description.description = "Updated prose";
  next[0].inputSchema.title = "Documentation";
  next[0].inputSchema.required.reverse();
  assert.equal(sessionSignature(b, next), sessionSignature(b, old));
  assert.deepEqual(toolSchema(next[0].inputSchema).properties.description, {
    type: "string",
  });
});
test("compatible optional additions require the authenticated previous contract", () => {
  const b = backend(),
    old = catalogue(),
    next = structuredClone(old),
    session = reference(b, old),
    previous = sessionContract(b, old);
  next[0].inputSchema.properties.optional = { type: "string" };
  assert.equal(acceptsSession(b, session, next), false);
  assert.equal(acceptsSession(b, session, next, previous), true);
  const forged = structuredClone(previous);
  forged.tools[0].inputSchema.required = [];
  assert.equal(acceptsSession(b, session, next, forged), false);
  assert.equal(
    acceptsSession(b, { ...session, signature: "unknown" }, next, previous),
    false,
  );
});
for (const [name, change] of [
  [
    "new required argument",
    (t) => {
      t[0].inputSchema.properties.new = { type: "string" };
      t[0].inputSchema.required.push("new");
    },
  ],
  ["removed argument", (t) => delete t[0].inputSchema.properties.count],
  ["changed type", (t) => (t[0].inputSchema.properties.count.type = "string")],
  [
    "narrowed constraint",
    (t) => (t[0].inputSchema.properties.count.minimum = 2),
  ],
  ["removed tool", (t) => t.pop()],
  [
    "added tool",
    (t) => t.push({ name: "privileged", inputSchema: { type: "object" } }),
  ],
  [
    "additional properties permission",
    (t) => (t[0].inputSchema.additionalProperties = true),
  ],
])
  test(`${name} requires a new session`, () => {
    const b = backend(),
      old = catalogue(),
      next = structuredClone(old);
    change(next);
    assert.equal(
      acceptsSession(b, reference(b, old), next, sessionContract(b, old)),
      false,
    );
  });
for (const version of [2, 3])
  test(`legacy v${version} migrates only when its original full contract matches`, () => {
    const b = backend(),
      tools = catalogue(),
      session = {
        backend: b.config.type,
        id: "legacy",
        signature: legacySessionSignature(b, tools, version),
      };
    assert.equal(acceptsSession(b, session, tools), true);
    const next = structuredClone(tools);
    next[0].description = "Unknown historic change";
    assert.equal(acceptsSession(b, session, next), false);
    b.config.model = "another-model";
    assert.equal(acceptsSession(b, session, tools), false);
  });
for (const type of ["dsh", "codex", "openai", "antigravity"])
  test(`${type} excludes display and per-request settings but retains identity and authority`, () => {
    const b = backend();
    b.config.type = type;
    const tools = catalogue(),
      session = reference(b, tools);
    Object.assign(b.config, {
      label: "Renamed",
      effort: "high",
      contextWindow: 123456,
      maxToolRounds: 12,
      requestTimeoutMs: 50000,
      sendEffort: true,
    });
    b.config.recovery.autoReconnect = !b.config.recovery.autoReconnect;
    assert.equal(acceptsSession(b, session, tools), true);
    b.config.model = "different-model";
    assert.equal(acceptsSession(b, session, tools), false);
  });

test("retained adapters receive the next turn request settings without changing native identity", async (t) => {
  const cfg = config(1);
  cfg.backends[0].type = "openai";
  cfg.backends[0].baseUrl = "https://api.example.test/v1";
  const f = fixture(t, { cfg });
  f.runtime.backendFactory = (c) => ({ config: c });
  const a = f.runtime.agent("agent-0"),
    adapter = f.runtime.backendConnections.adapter(a),
    signature = sessionSignature(adapter, []);
  const next = structuredClone(f.runtime.config);
  Object.assign(next.backends[0], {
    requestTimeoutMs: 50000,
    maxToolRounds: 12,
    contextWindow: 100000,
    sendEffort: true,
    effort: "high",
  });
  await f.runtime.changeConfig(next, f.configStore.revision);
  assert.equal(
    f.runtime.backendConnections.adapter(f.runtime.agent("agent-0")),
    adapter,
  );
  assert.equal(adapter.config.requestTimeoutMs, 50000);
  assert.equal(adapter.config.maxToolRounds, 12);
  assert.equal(adapter.config.sendEffort, true);
  assert.equal(sessionSignature(adapter, []), signature);
});

test("compatibleSchema retains sessions across discriminated oneOf, anyOf, enum, and array-item additive extensions while rejecting unsafe widenings", () => {
  const b = backend();
  const unionCatalogue = () => [
    {
      name: "act",
      inputSchema: {
        type: "object",
        oneOf: [
          {
            type: "object",
            properties: {
              action: { const: "move", type: "string" },
              mode: { enum: ["quick", "walk"], type: "string" },
              tags: {
                type: "array",
                items: {
                  type: "object",
                  properties: { label: { type: "string" } },
                  required: ["label"],
                  additionalProperties: false,
                },
              },
            },
            required: ["action"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: {
              action: { const: "rest", type: "string" },
            },
            required: ["action"],
            additionalProperties: false,
          },
        ],
      },
    },
    {
      name: "body",
      inputSchema: {
        type: "object",
        anyOf: [
          {
            type: "object",
            properties: { type: { const: "stop", type: "string" } },
            required: ["type"],
            additionalProperties: false,
          },
        ],
      },
    },
  ];
  const old = unionCatalogue(),
    session = reference(b, old),
    previous = sessionContract(b, old);

  // 1. Additive optional field + enum expansion + nested array-item optional field + new disjoint oneOf action + new anyOf branch
  const compatible = structuredClone(old);
  compatible[0].inputSchema.oneOf[0].properties.note = { type: "string" };
  compatible[0].inputSchema.oneOf[0].properties.mode.enum.push("sprint");
  compatible[0].inputSchema.oneOf[0].properties.tags.items.properties.extra = {
    type: "string",
  };
  compatible[0].inputSchema.oneOf.push({
    type: "object",
    properties: {
      action: { const: "wave", type: "string" },
      recipient: { type: "string" },
    },
    required: ["action"],
    additionalProperties: false,
  });
  compatible[1].inputSchema.anyOf.push({
    type: "object",
    properties: {
      type: { const: "gesture", type: "string" },
      name: { type: "string" },
    },
    required: ["type"],
    additionalProperties: false,
  });
  assert.equal(acceptsSession(b, session, compatible, previous), true);

  // 2. Overlapping (non-disjoint) oneOf branch must reject
  const overlapping = structuredClone(old);
  overlapping[0].inputSchema.oneOf.push({
    type: "object",
    properties: { action: { const: "move", type: "string" } },
    required: ["action"],
    additionalProperties: false,
  });
  assert.equal(acceptsSession(b, session, overlapping, previous), false);

  // 3. New branch with open additionalProperties must reject
  const unclosedBranch = structuredClone(old);
  unclosedBranch[0].inputSchema.oneOf.push({
    type: "object",
    properties: { action: { const: "open", type: "string" } },
    required: ["action"],
  });
  assert.equal(acceptsSession(b, session, unclosedBranch, previous), false);

  // 4. New optional nested object with open additionalProperties must reject
  const unclosedNested = structuredClone(old);
  unclosedNested[0].inputSchema.oneOf[0].properties.meta = {
    type: "object",
    properties: { k: { type: "string" } },
  };
  assert.equal(acceptsSession(b, session, unclosedNested, previous), false);

  // 5. Removing an enum choice or loosening enum to arbitrary string must reject
  const shrunkEnum = structuredClone(old);
  shrunkEnum[0].inputSchema.oneOf[0].properties.mode.enum = ["quick"];
  assert.equal(acceptsSession(b, session, shrunkEnum, previous), false);

  const droppedEnum = structuredClone(old);
  delete droppedEnum[0].inputSchema.oneOf[0].properties.mode.enum;
  assert.equal(acceptsSession(b, session, droppedEnum, previous), false);

  // 6. Removing a oneOf branch or adding a required field inside a branch must reject
  const droppedBranch = structuredClone(old);
  droppedBranch[0].inputSchema.oneOf.pop();
  assert.equal(acceptsSession(b, session, droppedBranch, previous), false);

  const addedRequiredInBranch = structuredClone(old);
  addedRequiredInBranch[0].inputSchema.oneOf[1].properties.reason = {
    type: "string",
  };
  addedRequiredInBranch[0].inputSchema.oneOf[1].required.push("reason");
  assert.equal(
    acceptsSession(b, session, addedRequiredInBranch, previous),
    false,
  );
});

test("CodexBackend acceptsSession keeps prose updates but hands off structural additions so dynamicTools reinstall", () => {
  const adapter = Object.create(CodexBackend.prototype);
  adapter.config = config(1).backends[0];

  for (const withScreen of [false, true]) {
    const oldTools = [
      ...catalogue(),
      ...(withScreen
        ? [
            {
              name: DESKTOP_SCREEN_VIEW,
              inputSchema: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
            },
          ]
        : []),
    ];
    const session = {
      backend: "codex",
      id: "codex-thread",
      signature: adapter.sessionSignature(oldTools),
    };
    const previous = sessionContract(adapter, oldTools);
    const proseUpdated = structuredClone(oldTools);
    proseUpdated[0].description = "Updated description only";
    assert.equal(adapter.acceptsSession(session, proseUpdated, previous), true);

    const schemaExtended = structuredClone(oldTools);
    schemaExtended[0].inputSchema.properties.optionalHint = { type: "string" };
    assert.equal(
      adapter.acceptsSession(session, schemaExtended, previous),
      false,
    );
  }
});

test("startup upgradeInstructions respects Codex structural handoff while upgrading dynamic-catalogue backends in place", (t) => {
  const cfg = config(4);
  cfg.backends = [
    { ...cfg.backends[0], id: "codex-b", type: "codex" },
    {
      id: "oc2-b",
      type: "opencode2",
      label: "OpenCode 2",
      model: "opencode-go/demo",
    },
    {
      id: "agy-b",
      type: "antigravity",
      label: "Antigravity",
      cliProtocol: "acp",
      model: "gemini-demo",
    },
    {
      id: "dsh-b",
      type: "dsh",
      label: "DSH CLI",
      dshMode: "cli",
      provider: "deepseek",
      model: "dsh-demo",
    },
  ];
  cfg.agents[0].backendId = "codex-b";
  cfg.agents[1].backendId = "oc2-b";
  cfg.agents[2].backendId = "agy-b";
  cfg.agents[3].backendId = "dsh-b";
  const f = fixture(t, { cfg });

  const scope = "group:20000";
  for (const agent of f.runtime.config.agents) {
    const mem = f.store.bind(agent.id);
    const self = mem.identity.initialize(agent, f.runtime.now());
    const currentSpecs = toolSpecs(f.runtime.toolsFor(agent, scope));
    // Simulate a pre-restart persisted session whose qq_mark_read lacked noReply
    // and whose qq_draft oneOf lacked one action branch.
    const oldSpecs = structuredClone(currentSpecs);
    const markRead = oldSpecs.find((s) => s.name === "qq_mark_read");
    delete markRead.inputSchema.properties.noReply;
    const draftSpec = oldSpecs.find((s) => s.name === "qq_draft");
    if (draftSpec?.inputSchema.oneOf?.length > 1)
      draftSpec.inputSchema.oneOf.pop();

    const backendCfg = f.runtime.config.backends.find(
      (b) => b.id === agent.backendId,
    );
    const oldTarget = configuredBackendSession(backendCfg, oldSpecs);
    const { instructionsHash } = f.runtime.contexts.instructionContract(
      agent,
      scope,
      self,
      oldSpecs.map((s) => s.name),
    );
    mem.setState(scope, {
      loadedSelfVersion: self.version,
      loadedInstructionsHash: instructionsHash,
      session: {
        id: `session-${agent.id}`,
        backend: backendCfg.type,
        signature: oldTarget.signature,
      },
      backendContract: sessionContract(oldTarget.backend, oldSpecs),
    });

    f.runtime.contexts.upgradeInstructions(agent, self);

    const after = mem.state(scope);
    const currentTarget = configuredBackendSession(backendCfg, currentSpecs);
    if (backendCfg.type === "codex") {
      assert.equal(
        after.session.signature,
        oldTarget.signature,
        "Codex startup migration must preserve old signature so next turn hands off",
      );
    } else {
      assert.equal(
        after.session.signature,
        currentTarget.signature,
        "Dynamic-catalogue backend upgrades signature in place across restart",
      );
      assert.deepEqual(
        after.backendContract,
        sessionContract(currentTarget.backend, currentSpecs),
      );
    }
  }
});
