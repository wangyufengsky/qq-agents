import {
  gatewayPreview,
  prepareGatewayChange,
} from "../src/core/gateway-migration.mjs";
import { DREAM_SCHEMA_VERSION } from "../src/dream/schema.mjs";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  checkWorldStartup,
  selectedWorldPaths,
} from "../src/gaia/generation.mjs";
import { validatePersistedConfig } from "../src/core/config.mjs";
import { acquireProcessLock } from "../src/core/process-lifecycle.mjs";
import {
  initializeRouteEvidence,
  baselineRequired,
  confirmInputBaseline,
  INPUT_EVENT_KINDS,
  INPUT_SCHEMA_VERSION,
  INPUT_VERSION_ALGORITHM,
  inputBelongsToScope,
  semanticInputVersion,
} from "../src/memory/input-state.mjs";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: "string" },
    manifest: { type: "string" },
    "target-config": { type: "string" },
    milky: { type: "string" },
    confirm: { type: "string" },
  },
});
const [action] = positionals;
if (
  positionals.length !== 1 ||
  !["preview", "apply"].includes(action) ||
  !values.data ||
  !values.manifest ||
  values.milky === "" ||
  values["target-config"] === "" ||
  (values.milky && values["target-config"]) ||
  (action === "apply" ? !values.confirm : values.confirm)
)
  throw Error(
    "Usage: input-state-preflight.mjs preview|apply --data DATA --manifest JSON [--milky ROUTE_JSON | --target-config TARGET_JSON] [--confirm APPROVAL_JSON (offline apply only)]",
  );

const root = fs.realpathSync(values.data);
const readJSON = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const lock = action === "apply" ? acquireProcessLock(root) : null;

function hashJSON(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function loadConfig(file) {
  let config;
  try {
    config = validatePersistedConfig(readJSON(file));
  } catch {
    throw Error("INPUT_BASELINE_CONFIG_INVALID");
  }
  return config;
}
// Only the target endpoint is supplied. Identities, recovery settings and
// permissions come from the selected world, never from an installation form.
function milkyTarget(config, file) {
  try {
    const { connectionId, ...endpoint } = z
      .strictObject({
        connectionId: z.string(),
        httpUrl: z.string(),
        tokenEnv: z.string(),
        allowPrivateNetwork: z.boolean().optional(),
      })
      .parse(readJSON(file));
    const target = structuredClone(config);
    const connection = target.connections.find((c) => c.id === connectionId);
    if (
      !connection ||
      connection.gateway === "milky" ||
      target.connections.some((c) => c.tokenEnv === endpoint.tokenEnv)
    )
      throw Error("QQ_GATEWAY_CHANGE_INVALID");
    for (const key of [
      "wsUrl",
      "webUrl",
      "process",
      "container",
      "allowPrivateNetwork",
    ])
      delete connection[key];
    Object.assign(connection, endpoint, {
      gateway: "milky",
      deployment: "external",
      messageIdNamespace: "milky",
    });
    return validatePersistedConfig(target);
  } catch {
    // Do not echo private file contents or schema input in diagnostics.
    throw Error("INPUT_BASELINE_CONFIG_INVALID");
  }
}

function configuredScopes(config) {
  return new Map(
    config.agents
      .filter((a) => a.connectionId)
      .map(({ id, connectionId }) => {
        const c = config.connections.find((item) => item.id === connectionId);
        return [
          id,
          [id, connectionId, c.accountId, c.messageIdNamespace || "onebot"],
        ];
      }),
  );
}

function scopeFor(scopes, row) {
  const identity = scopes.get(row.agent_id);
  if (!identity) return null;
  const [agent, connection, account, namespace] = identity;
  return [agent, connection, account, row.conversation, namespace];
}

function legacyRows(db) {
  return db
    .prepare("SELECT * FROM input_legacy_scopes ORDER BY agent_id,conversation")
    .all();
}

function needsConfirmation(db, legacy, parts) {
  return !parts || baselineRequired(db, JSON.stringify(parts), legacy);
}

function inspectHistory(db, legacy, parts, choice = 0) {
  const key = JSON.stringify(parts);
  const [agent, connection, , conversation] = parts;
  const hash = createHash("sha256");
  let historicalInputs = 0,
    legacyGaps = 0,
    explicitUnresolved = 0,
    lastInputSeq = 0;
  let choiceInScope = choice === 0;
  for (const row of db
    .prepare(
      `
    SELECT e.*, max(coalesce(p.summary_only,0),coalesce(v.legacy_gap,0)) AS gap,
      l.version AS legacy_version,v.original,v.processed,v.legacy_processed,v.no_reply_turn,v.reviewed_deliveries
    FROM events e LEFT JOIN message_progress p USING(agent_id,conversation,seq)
    LEFT JOIN input_legacy_refs l ON l.id=e.id
    LEFT JOIN input_versions v ON v.scope=? AND v.id=e.id AND v.current=1
    WHERE e.agent_id=? AND e.connection_id=? AND e.conversation=? AND e.seq<=?
      AND e.kind IN ${INPUT_EVENT_KINDS} ORDER BY e.seq
  `,
    )
    .iterate(key, agent, connection, conversation, legacy.historical_through)) {
    if (!inputBelongsToScope(row, parts, db)) continue;
    historicalInputs++;
    lastInputSeq = row.seq;
    if (row.seq === choice) choiceInScope = true;
    const version = semanticInputVersion(row);
    if (row.gap) legacyGaps++;
    if (row.gap || row.original === 0 || row.legacy_version !== version)
      explicitUnresolved++;
    hash.update(
      JSON.stringify([
        row.id,
        row.seq,
        version,
        row.legacy_version,
        row.gap,
        row.original,
        row.processed,
        row.legacy_processed,
        row.no_reply_turn,
        row.reviewed_deliveries,
      ]) + "\n",
    );
  }
  return {
    historicalInputs,
    legacyGaps,
    explicitUnresolved,
    lastInputSeq,
    choiceInScope,
    fingerprint: hashJSON([parts, legacy, hash.digest("hex")]),
  };
}

function counts(db, parts) {
  const args = parts.slice(0, 4);
  const openDrafts = db
    .prepare(
      `
    SELECT count(*) AS n FROM qq_drafts g WHERE
      g.agent_id=? AND g.connection_id=? AND g.account_id=? AND g.conversation=?
      AND EXISTS(SELECT 1 FROM qq_draft_items i
        LEFT JOIN deliveries d ON d.agent_id=i.agent_id AND d.request_id=i.delivery_request_id
        WHERE i.draft_id=g.id AND (
          (i.delivery_request_id IS NOT NULL AND (d.status IS NULL OR d.status IN ('pending','unknown'))) OR
          (i.delivery_request_id IS NULL AND i.abandoned=0 AND g.imported=0 AND g.expires_at>?)
        ))
  `,
    )
    .get(...args, Date.now()).n;
  const unknownDeliveries = db
    .prepare(
      `
    SELECT count(*) AS n FROM deliveries d JOIN events e
      ON e.agent_id=d.agent_id AND e.dedupe='send:'||d.request_id||':pending'
    WHERE e.agent_id=? AND e.connection_id=? AND e.sender_id=? AND e.conversation=?
      AND d.conversation=e.conversation AND d.status='unknown'
  `,
    )
    .get(...args).n;
  return { openDrafts, unknownDeliveries };
}

function preview(db, scopes, generation) {
  const rows = legacyRows(db).map((legacy) => {
    const scope = scopeFor(scopes, legacy);
    const required = needsConfirmation(db, legacy, scope);
    const base = {
      agentId: legacy.agent_id,
      conversation: legacy.conversation,
      scope,
      source: legacy.source,
      candidateClosedThrough: required ? null : legacy.closed_through,
      historicalThrough: legacy.historical_through,
      needsConfirmation: required,
    };
    if (!scope) return { ...base, reason: "scope_unbound" };
    const { choiceInScope: _, ...history } = inspectHistory(db, legacy, scope);
    return { ...base, ...history, ...counts(db, scope) };
  });
  const body = {
    version: 1,
    schema: INPUT_SCHEMA_VERSION,
    algorithm: INPUT_VERSION_ALGORITHM,
    ...(generation && { generation }),
    scopes: rows,
  };
  return { ...body, digest: hashJSON(body) };
}

function apply(db, scopes, manifest, approval, generation) {
  const { digest, ...body } = manifest;
  if (
    manifest.version !== 1 ||
    manifest.schema !== INPUT_SCHEMA_VERSION ||
    manifest.algorithm !== INPUT_VERSION_ALGORITHM ||
    !Array.isArray(manifest.scopes) ||
    !isDeepStrictEqual(manifest.generation, generation) ||
    digest !== hashJSON(body) ||
    approval.manifestDigest !== digest ||
    !Array.isArray(approval.choices) ||
    (approval.allowPartial !== undefined &&
      typeof approval.allowPartial !== "boolean")
  )
    throw Error("INPUT_BASELINE_MANIFEST_INVALID");

  const listed = new Map(
    manifest.scopes
      .filter((row) => row.scope)
      .map((row) => [JSON.stringify(row.scope), row]),
  );
  const current = new Map();
  let unbound = 0;
  for (const row of legacyRows(db)) {
    const scope = scopeFor(scopes, row);
    if (scope) current.set(JSON.stringify(scope), row);
    else unbound++;
  }

  const selected = new Set();
  for (const choice of approval.choices) {
    const key = JSON.stringify(choice.scope);
    const old = listed.get(key);
    const row = current.get(key);
    if (
      selected.has(key) ||
      !old?.needsConfirmation ||
      !row ||
      !needsConfirmation(db, row, choice.scope) ||
      !Number.isSafeInteger(choice.closedThrough) ||
      choice.closedThrough < 0 ||
      typeof choice.reason !== "string" ||
      !choice.reason.trim()
    )
      throw Error("INPUT_BASELINE_CHOICE_INVALID");
    if (row.historical_through < old.historicalThrough)
      throw Error("INPUT_BASELINE_STALE");
    const history = inspectHistory(
      db,
      { ...row, historical_through: old.historicalThrough },
      choice.scope,
      choice.closedThrough,
    );
    if (history.fingerprint !== old.fingerprint)
      throw Error("INPUT_BASELINE_STALE");
    if (!history.choiceInScope) throw Error("INPUT_BASELINE_CHOICE_INVALID");
    selected.add(key);
  }
  const outstanding =
    unbound +
    [...current].filter(
      ([key, row]) =>
        !selected.has(key) && needsConfirmation(db, row, JSON.parse(key)),
    ).length;
  if (outstanding && approval.allowPartial !== true)
    throw Error("INPUT_BASELINE_SELECTION_REQUIRED");
  for (const choice of approval.choices) {
    const row = current.get(JSON.stringify(choice.scope));
    confirmInputBaseline(db, JSON.stringify(choice.scope), {
      historicalThrough: row.historical_through,
      closedThrough: choice.closedThrough,
      manifestDigest: digest,
    });
  }
  return { applied: selected.size, outstanding, manifestDigest: digest };
}

function activeSelection() {
  const selected = selectedWorldPaths(root);
  if (selected.current) checkWorldStartup(selected);
  return selected;
}

function generationOf(selected) {
  const current = selected.current;
  if (!current) return undefined;
  const { cutId, installationId, worldId } = current;
  return { cutId, installationId, worldId };
}

let db;
try {
  // The apply path owns the control-root lock before resolving the selector.
  const selected = activeSelection();
  const generation = generationOf(selected);
  const database = path.join(selected.data, "memory.sqlite");
  if (!fs.lstatSync(database, { throwIfNoEntry: false })?.isFile())
    throw Error("INPUT_BASELINE_DATABASE_REQUIRED");
  const config = loadConfig(selected.config);
  const scopes = configuredScopes(config);
  const target = values.milky
    ? milkyTarget(config, values.milky)
    : values["target-config"]
      ? loadConfig(values["target-config"])
      : null;
  db = new DatabaseSync(database, { readOnly: action === "preview" });
  const schema = db.prepare("PRAGMA user_version").get().user_version;
  if (![INPUT_SCHEMA_VERSION, 9, 10, DREAM_SCHEMA_VERSION].includes(schema))
    throw Error("INPUT_BASELINE_UPGRADED_COPY_REQUIRED");
  db.exec(
    action === "preview"
      ? "BEGIN"
      : "PRAGMA busy_timeout=5000; BEGIN IMMEDIATE",
  );
  const switchPlan =
    target &&
    gatewayPreview(db, config, target, generation, { reviewGaps: true });
  // The read-only preview also works on the schema immediately preceding
  // this adapter. Install the evidence column only under the offline lock.
  if (action === "apply") initializeRouteEvidence(db);
  const result = switchPlan
    ? action === "preview"
      ? switchPlan
      : prepareGatewayChange(
          db,
          switchPlan,
          readJSON(values.manifest),
          readJSON(values.confirm),
        )
    : action === "preview"
      ? preview(db, scopes, generation)
      : apply(
          db,
          scopes,
          readJSON(values.manifest),
          readJSON(values.confirm),
          generation,
        );
  db.exec("COMMIT");
  if (action === "preview") {
    // Preview remains safe online. Refuse to publish a manifest across an
    // installation selector change, and bind apply to the previewed generation.
    if (!isDeepStrictEqual(generationOf(activeSelection()), generation))
      throw Error("INPUT_BASELINE_STALE");
    fs.writeFileSync(values.manifest, JSON.stringify(result, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  }
  console.log(
    JSON.stringify(
      action === "preview"
        ? {
            scopes: result.scopes.length,
            needsConfirmation: result.scopes.filter(
              (row) => row.needsConfirmation,
            ).length,
            manifestDigest: result.digest,
          }
        : result,
    ),
  );
} finally {
  db?.close();
  lock?.release();
}
