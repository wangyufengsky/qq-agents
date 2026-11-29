import test from "node:test";
import assert from "node:assert/strict";
import { config, fixture, context } from "./helpers.mjs";
import { ConfigStore } from "../src/core/config.mjs";
import { scopedCatalog } from "../src/tools/catalog.mjs";
import { privateGithubSources } from "../src/github/policy.mjs";
import { freezeEvidence } from "../src/memory/evidence.mjs";
import { FileStore } from "../src/tools/files.mjs";
import path from "node:path";

const repo = "fixture/framework",
  other = "fixture/other",
  owner = "30000";
const tools = [
  "github_capabilities",
  "github_search",
  "github_read",
  "web_fetch",
];
const json = (data, status = 200, headers) =>
  new Response(JSON.stringify(data), { status, headers });
function setup(t) {
  const cfg = config(2);
  for (const a of cfg.agents) {
    a.tools.push(...tools);
    a.ownerIds = [owner];
    a.network.autonomous = true;
    a.github = {
      enabled: true,
      tokenEnv: "QQ_GITHUB_TEST_TOKEN",
      privateRepositories: [repo],
    };
  }
  process.env.QQ_GITHUB_TEST_TOKEN = "fixture-read-token";
  t.after(() => {
    delete process.env.QQ_GITHUB_TEST_TOKEN;
  });
  const f = fixture(t, { cfg }),
    calls = [];
  f.runtime.githubFetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ url: u, ...init });
    if (u.pathname === `/repos/${repo}`)
      return init.headers.Authorization
        ? json({ full_name: repo, private: true })
        : json({}, 404);
    if (u.pathname === `/repos/${other}`)
      return json({ full_name: other, private: true });
    if (u.pathname === "/repos/public/demo")
      return json({ full_name: "public/demo", private: false });
    if (u.pathname === `/repos/${repo}/contents/README.md`)
      return json({
        type: "file",
        sha: "abc",
        size: 6000,
        encoding: "base64",
        content: Buffer.from("framework-private-text ".repeat(300)).toString(
          "base64",
        ),
      });
    if (u.pathname === `/repos/${repo}/contents/`)
      return json([
        { name: "README.md", path: "README.md", type: "file", size: 6000 },
      ]);
    if (u.pathname === "/search/repositories")
      return json({
        incomplete_results: false,
        items: [
          {
            full_name: "public/demo",
            description: "public repository",
            private: false,
          },
          { full_name: other, description: "must not leak", private: true },
        ],
      });
    if (u.pathname === "/search/code")
      return json({
        incomplete_results: true,
        items: [
          { repository: { full_name: repo }, path: "README.md", sha: "abc" },
        ],
      });
    throw Error("UNEXPECTED_FIXTURE_REQUEST");
  };
  return {
    ...f,
    calls,
    ctx: context(f.runtime, "agent-0", `private:${owner}`),
  };
}
function work(f) {
  const task = f.runtime.protectedWork.create({
    agentId: "agent-0",
    instruction: "read fixture repository",
    repositories: [repo],
  });
  f.ctx = context(f.runtime, "agent-0", "@work:" + task.id);
  return f;
}
test("GitHub is opt-in, persists per agent, and exposes only read tools", async (t) => {
  assert.equal(config(1).agents[0].github.enabled, false);
  const f = setup(t);
  assert.deepEqual(
    new ConfigStore(f.configStore.file).value.agents[0].github
      .privateRepositories,
    [repo],
  );
  const catalog = scopedCatalog(f.runtime, f.ctx, { names: tools.slice(0, 3) });
  assert.deepEqual(
    catalog.tools.map((x) => x.name),
    tools.slice(0, 3),
  );
  const caps = await f.runtime.callTool(f.ctx, "github_capabilities");
  assert.equal(caps.readOnly, true);
  assert.deepEqual(caps.privateRepositories, []);
  f.runtime.agent("agent-1").github.enabled = false;
  await assert.rejects(
    f.runtime.callTool(context(f.runtime, "agent-1"), "github_search", {
      query: "code",
    }),
    /TOOL_DISABLED/,
  );
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_push", {}),
    /TOOL_DISABLED/,
  );
  assert.equal(f.calls.length, 0);
});
test("public search excludes private results and never grants arbitrary endpoints", async (t) => {
  const f = setup(t);
  const r = await f.runtime.callTool(f.ctx, "github_search", {
    query: "assistant",
  });
  assert.deepEqual(
    r.items.map((x) => x.repository),
    ["public/demo"],
  );
  assert.ok(!JSON.stringify(r).includes("must not leak"));
  assert.equal(f.calls[0].url.searchParams.get("q"), "assistant is:public");
  assert.ok(
    f.calls.every(
      (x) =>
        x.method === "GET" &&
        x.redirect === "error" &&
        x.url.origin === "https://api.github.com",
    ),
  );
  assert.ok(
    f.calls.every(
      (x) => x.headers.Authorization === "Bearer fixture-read-token",
    ),
  );
  const before = f.calls.length;
  for (const query of [
    "repo:fixture/other",
    "a OR is:private",
    "a user:fixture",
  ])
    await assert.rejects(f.runtime.callTool(f.ctx, "github_search", { query }));
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_search", {
      query: "x",
      url: "https://example.org",
    }),
  );
  assert.equal(f.calls.length, before);
});
test("private files are bounded, allowlisted, owner-scoped, and protected across continuation", async (t) => {
  const f = setup(t);
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", { repository: other }),
    /REPOSITORY_DENIED/,
  );
  assert.equal(
    f.calls.at(-1).headers.Authorization,
    "Bearer fixture-read-token",
  );
  await assert.rejects(
    f.runtime.callTool(context(f.runtime), "github_read", { repository: repo }),
    /PROTECTED_WORK_REQUIRED/,
  );
  assert.equal(
    f.calls.at(-1).headers.Authorization,
    "Bearer fixture-read-token",
  );
  work(f);
  const r = await f.runtime.callTool(f.ctx, "github_read", {
    repository: repo,
    path: "README.md",
    maxChars: 512,
  });
  assert.equal(r.text.length, 512);
  assert.equal(r.nextOffset, 512);
  assert.equal(r.private, true);
  assert.deepEqual(privateGithubSources(f.ctx, f.runtime), [repo]);
  const resumed = context(f.runtime, "agent-0", f.ctx.conversation);
  const next = await f.runtime.callTool(resumed, "github_read", {
    repository: repo,
    path: "README.md",
    offset: r.nextOffset,
    maxChars: 512,
  });
  assert.equal(next.nextOffset, 1024);
  assert.ok(!JSON.stringify(next).includes(process.env.QQ_GITHUB_TEST_TOKEN));
  assert.throws(
    () => f.runtime.assertDisclosure(resumed),
    /PROTECTED_WORK_OUTBOUND_DENIED/,
  );
  assert.throws(
    () =>
      f.runtime.authorizeExternal(
        resumed,
        { tool: "web_fetch", args: { url: "https://example.org" } },
        { fixed: true },
      ),
    /EXTERNAL_CALL_BLOCKED|PROTECTED_WORK_OUTBOUND_DENIED|PROTECTED_WORK_PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.runtime.callTool(resumed, "github_search", {
      query: "framework-private-text",
    }),
    /EXTERNAL_CALL_BLOCKED|PROTECTED_WORK_OUTBOUND_DENIED|PROTECTED_WORK_PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.runtime.callTool(resumed, "self_propose", {
      body: "private code",
      reason: "reason",
      evidence: [r.sourceRecordId],
      mode: "append",
      scope: "interest",
      expectedVersion: 1,
    }),
    /TOOL_DISABLED/,
  );
});
test("private read results, diaries, revisions and remembered owner replies retain the boundary", async (t) => {
  const f = setup(t);
  work(f);
  const r = await f.runtime.callTool(f.ctx, "github_read", {
    repository: repo,
    path: "README.md",
  });
  const diary = f.store
    .bind("agent-0")
    .diaryWrite(
      { title: "framework", body: "legacy private framework notes" },
      "ai-diary",
      {},
      false,
      [repo],
    );
  const group = context(f.runtime);
  await assert.rejects(
    f.runtime.callTool(group, "memory_read", { id: diary.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.doesNotThrow(() => f.runtime.assertDisclosure(group));
  const fresh = context(f.runtime, "agent-0", "group:20001");
  const recalledPage = await f.runtime.callTool(fresh, "memory_search", {
    query: "framework",
    maxChars: 512,
  });
  assert.equal(recalledPage.diaries.length, 0);
  assert.doesNotThrow(() => f.runtime.assertDisclosure(fresh));
  const memory = f.store.bind("agent-0");
  memory.diaryRevise({
    id: diary.id,
    expectedRevision: 1,
    title: "revised",
    body: "notes",
  });
  assert.deepEqual(memory.read({ id: diary.id }).protectedRepositories, [repo]);
  const legacy = context(f.runtime, "agent-0", "group:20001");
  legacy.privateRead = new Set([r.sourceRecordId]);
  assert.throws(() => f.runtime.assertDisclosure(legacy), /DISCLOSURE_GRANT/);
  const fakeReply = memory.append({
    dedupe: "private-reply",
    conversation: `private:${owner}`,
    kind: "message.sent",
    direction: "out",
    status: "confirmed",
    body: "framework summary",
    payload: { protectedRepositories: [repo] },
  });
  const recalled = context(f.runtime, "agent-0", "group:20001");
  await assert.rejects(
    f.runtime.callTool(recalled, "memory_read", { id: fakeReply.id }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert(!recalled.privateRead.has(fakeReply.id));
  // Already-read legacy contexts still retain the original outbound restriction.
  recalled.privateRead.add(fakeReply.id);
  assert.throws(
    () =>
      f.runtime.authorizeExternal(recalled, {
        tool: "web_fetch",
        args: { url: "https://example.org" },
      }),
    /EXTERNAL_CALL_BLOCKED|PROTECTED_WORK_OUTBOUND_DENIED|PROTECTED_WORK_PERMISSION_DENIED/,
  );
  assert.throws(
    () => freezeEvidence(memory, [r.sourceRecordId]),
    /RESTRICTED_EVIDENCE/,
  );
});
test("paths, errors, response size, budgets and permission revocation fail closed", async (t) => {
  const f = work(setup(t));
  for (const path of ["../secret", "/etc/passwd", "a/../b", "a\\b"])
    await assert.rejects(
      f.runtime.callTool(f.ctx, "github_read", { repository: repo, path }),
      /PATH_INVALID/,
    );
  assert.equal(f.calls.length, 0);
  f.runtime.githubFetch = async () =>
    json({ message: "fixture-read-token must not appear" }, 429);
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", { repository: repo }),
    (e) => e.message === "GITHUB_RATE_LIMITED",
  );
  f.runtime.githubFetch = async () =>
    new Response("x".repeat(2 * 1024 * 1024 + 1));
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", { repository: repo }),
    /RESPONSE_TOO_LARGE/,
  );
  f.ctx.githubRequests = 15;
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", { repository: repo }),
    /BUDGET_EXHAUSTED/,
  );
  f.ctx.githubRequests = 0;
  f.runtime.githubFetch = async () => {
    f.runtime.agent("agent-0").github = {
      ...f.runtime.agent("agent-0").github,
      enabled: false,
    };
    return json({ full_name: repo, private: true });
  };
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", { repository: repo }),
    /RESPONSE_INVALID|CONFIGURATION_CHANGED/,
  );
});

test("private GitHub records cannot escape through saved files or download URLs", async (t) => {
  const f = setup(t),
    a = f.runtime.agent("agent-0");
  a.files.enabled = a.files.create = a.files.download = a.files.send = true;
  a.tools.push("file_create", "file_download", "qq_send_file");
  f.runtime.files = new FileStore(path.join(f.root, "files"));
  work(f);
  const read = await f.runtime.callTool(f.ctx, "github_read", {
    repository: repo,
    path: "README.md",
  });
  const restored = context(f.runtime, "agent-0", `private:${owner}`);
  restored.privateRead = new Set([read.sourceRecordId]);
  const file = await f.runtime.callTool(restored, "file_create", {
    name: "framework.txt",
    text: "private framework notes",
  });
  assert.deepEqual(
    f.runtime.files.metadata(a.id, file.fileId).protectedRepositories,
    [repo],
  );
  await assert.rejects(
    f.runtime.callTool(restored, "file_download", {
      url: "https://example.org/private-framework-notes",
    }),
    /EXTERNAL_CALL_BLOCKED|PROTECTED_WORK_OUTBOUND_DENIED|PROTECTED_WORK_PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.runtime.callTool(context(f.runtime), "qq_send_file", {
      requestId: "blocked-file",
      fileId: file.fileId,
    }),
    /RECALL_SOURCE_NOT_ALLOWED/,
  );
  assert.equal(f.runtime.transports.get("qq-0").sent.length, 0);
});

test("public reads authenticate, share concurrent snapshots and paginate without more HTTP requests", async (t) => {
  const f = publicSetup(t);
  const args = { repository: "public/demo", path: "README.md", maxChars: 512 };
  const [first, duplicate] = await Promise.all([
    f.runtime.callTool(f.ctx, "github_read", args),
    f.runtime.callTool(f.ctx, "github_read", args),
  ]);
  assert.equal(first.text, duplicate.text);
  assert.equal(first.nextOffset, 512);
  assert.equal(f.publicCalls.length, 3);
  assert.ok(
    f.publicCalls.every((c) => c.authorization === "Bearer fixture-read-token"),
  );
  const next = await f.runtime.callTool(f.ctx, "github_read", {
    ...args,
    offset: 512,
  });
  assert.equal(next.text, f.publicText.slice(512, 1024));
  assert.equal(next.nextOffset, 1024);
  assert.equal(f.publicCalls.length, 3);
  assert.equal(f.store.bind("agent-0").state("@github").count, 3);
  const directory = await f.runtime.callTool(f.ctx, "github_read", {
    repository: "public/demo",
  });
  assert.equal(directory.items.length, 50);
  const tail = await f.runtime.callTool(f.ctx, "github_read", {
    repository: "public/demo",
    offset: directory.nextOffset,
  });
  assert.equal(tail.items.length, 5);
  assert.equal(f.publicCalls.length, 6);
  assert.equal(f.store.bind("agent-0").state("@github").count, 6);
});

function publicSetup(t) {
  const f = setup(t);
  f.publicCalls = [];
  f.publicText = "public snapshot text ".repeat(100);
  f.visibility = "public";
  f.runtime.githubFetch = async (url, init) => {
    const u = new URL(url);
    f.publicCalls.push({
      pathname: u.pathname,
      ref: u.searchParams.get("ref"),
      authorization: init.headers.Authorization,
    });
    if (!init.headers.Authorization)
      return json({}, 403, { "x-ratelimit-remaining": "0" });
    if (u.pathname === "/repos/public/demo")
      return json({
        id: 7,
        full_name: "public/demo",
        private: f.visibility === "private",
        visibility: f.visibility,
      });
    if (u.pathname === "/repos/public/demo/contents/")
      return json(
        Array.from({ length: 55 }, (_, i) => ({
          name: `file${i}`,
          path: `file${i}`,
          type: "file",
          size: 1,
        })),
      );
    return json({
      type: "file",
      sha: "public-sha",
      size: Buffer.byteLength(f.publicText),
      encoding: "base64",
      content: Buffer.from(f.publicText).toString("base64"),
    });
  };
  return f;
}

test("public snapshots are scoped to turn, role, ref, policy and credential", async (t) => {
  const f = publicSetup(t),
    args = { repository: "public/demo", path: "README.md" };
  await f.runtime.callTool(f.ctx, "github_read", args);
  await f.runtime.callTool(f.ctx, "github_read", { ...args, ref: "release" });
  assert.equal(f.publicCalls.length, 6);
  await f.runtime.callTool(
    context(f.runtime, "agent-0", f.ctx.conversation),
    "github_read",
    args,
  );
  await f.runtime.callTool(context(f.runtime, "agent-1"), "github_read", args);
  assert.equal(f.publicCalls.length, 12);
  process.env.QQ_GITHUB_TEST_TOKEN = "rotated-fixture-read-token";
  await f.runtime.callTool(f.ctx, "github_read", args);
  assert.equal(f.publicCalls.length, 15);
  assert.equal(
    f.publicCalls.at(-1).authorization,
    "Bearer rotated-fixture-read-token",
  );
  f.runtime.agent("agent-0").github.maxRequestsPerDay = 151;
  await f.runtime.callTool(f.ctx, "github_read", args);
  assert.equal(f.publicCalls.length, 18);
});

test("cached public snapshots never authorize fresh reads after a repository becomes private", async (t) => {
  const f = publicSetup(t),
    args = { repository: "public/demo", path: "README.md", maxChars: 512 };
  await f.runtime.callTool(f.ctx, "github_read", args);
  const original = f.publicText;
  f.visibility = "private";
  f.publicText = "new private content";
  const next = await f.runtime.callTool(f.ctx, "github_read", {
    ...args,
    offset: 512,
  });
  assert.equal(next.text, original.slice(512, 1024));
  assert.equal(f.publicCalls.length, 3);
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", { ...args, path: "secret.md" }),
    /REPOSITORY_DENIED/,
  );
  await assert.rejects(
    f.runtime.callTool(
      context(f.runtime, "agent-0", f.ctx.conversation),
      "github_read",
      args,
    ),
    /REPOSITORY_DENIED/,
  );
  assert.equal(f.publicCalls.length, 5);
});

test("public content is withheld if visibility or repository identity changes during the read", async (t) => {
  for (const changed of [
    { private: true, visibility: "private" },
    { private: false, visibility: "internal" },
    { id: 8 },
  ]) {
    const f = publicSetup(t),
      fetch = f.runtime.githubFetch;
    let read = false;
    f.runtime.githubFetch = async (url, init) => {
      const response = await fetch(url, init);
      if (new URL(url).pathname.includes("/contents/")) read = true;
      else if (read) return json({ ...(await response.json()), ...changed });
      return response;
    };
    await assert.rejects(
      f.runtime.callTool(f.ctx, "github_read", {
        repository: "public/demo",
        path: "README.md",
      }),
      /REPOSITORY_DENIED/,
    );
    assert.equal(
      f.store.db
        .prepare("SELECT count(*) AS n FROM events WHERE kind='github.read'")
        .get().n,
      0,
    );
  }
});

test("failed public reads are not cached and cached reads still enforce pause and private scope", async (t) => {
  const f = publicSetup(t),
    fetch = f.runtime.githubFetch;
  const args = { repository: "public/demo", path: "README.md" };
  f.runtime.githubFetch = async () => json({}, 429);
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", args),
    /GITHUB_RATE_LIMITED/,
  );
  f.runtime.githubFetch = fetch;
  await f.runtime.callTool(f.ctx, "github_read", args);
  f.runtime.agent("agent-0").github.privateRepositories.push("public/demo");
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", args),
    /PROTECTED_WORK_REQUIRED/,
  );
  f.runtime.agent("agent-0").github.privateRepositories.pop();
  f.ctx.controller.abort();
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", args),
    /PAUSED_OR_EXPIRED/,
  );
  assert.equal(f.publicCalls.length, 3);
});

test("authenticated issue and PR search splits qualifiers and merges complete bounded pages", async (t) => {
  const f = publicSetup(t),
    fetch = f.runtime.githubFetch,
    searches = [];
  f.runtime.githubFetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname !== "/search/issues") return fetch(url, init);
    assert.equal(init.headers.Authorization, "Bearer fixture-read-token");
    const q = u.searchParams.get("q");
    if (!/ is:(issue|pull-request)$/.test(q)) return json({}, 422);
    assert.ok(q.startsWith("example repo:public/demo "));
    assert.equal(u.searchParams.get("page"), "1");
    assert.equal(u.searchParams.get("sort"), "created");
    const pull = q.endsWith("is:pull-request");
    const numbers = pull ? [4, 2] : [5, 3, 1];
    const count = Number(u.searchParams.get("per_page"));
    searches.push({ pull, count });
    return json({
      incomplete_results: pull,
      items: numbers.slice(0, count).map((number) => ({
        repository_url: "https://api.github.com/repos/public/demo",
        number,
        title: String(number),
        created_at: `2026-01-0${number}T00:00:00Z`,
        ...(pull ? { pull_request: {} } : {}),
      })),
    });
  };
  const args = {
    kind: "issues",
    query: "example",
    repository: "public/demo",
    limit: 2,
  };
  const first = await f.runtime.callTool(f.ctx, "github_search", args);
  const second = await f.runtime.callTool(f.ctx, "github_search", {
    ...args,
    page: 2,
  });
  const third = await f.runtime.callTool(f.ctx, "github_search", {
    ...args,
    page: 3,
  });
  assert.deepEqual(
    [...first.items, ...second.items, ...third.items].map((x) => x.number),
    [5, 4, 3, 2, 1],
  );
  assert.equal(first.items[1].url, "https://github.com/public/demo/pull/4");
  assert.equal(first.incomplete, true);
  assert.equal(first.nextPage, 2);
  assert.equal(third.nextPage, null);
  assert.deepEqual(
    searches.map((x) => x.count),
    [2, 2, 4, 4, 6, 6],
  );
});

test("scoped public search rechecks visibility after receiving authenticated results", async (t) => {
  const f = publicSetup(t),
    fetch = f.runtime.githubFetch;
  f.runtime.githubFetch = async (url, init) => {
    if (new URL(url).pathname.startsWith("/search/")) {
      f.visibility = "private";
      return json({
        items: [
          { full_name: "public/demo", description: "private search body" },
        ],
      });
    }
    return fetch(url, init);
  };
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_search", {
      query: "example",
      repository: "public/demo",
    }),
    /REPOSITORY_DENIED/,
  );
  assert.equal(
    f.store.db
      .prepare("SELECT count(*) AS n FROM events WHERE kind='github.read'")
      .get().n,
    0,
  );
});

test("public allowlisted content changing visibility stays withheld even inside protected work", async (t) => {
  const f = work(setup(t));
  let changed = false;
  f.runtime.githubFetch = async (url, init) => {
    assert.equal(init.headers.Authorization, "Bearer fixture-read-token");
    if (new URL(url).pathname === `/repos/${repo}`)
      return json({ id: 9, full_name: repo, private: changed });
    changed = true;
    return json({
      type: "file",
      size: 12,
      encoding: "base64",
      content: Buffer.from("private-code").toString("base64"),
    });
  };
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", {
      repository: repo,
      path: "README.md",
    }),
    /REPOSITORY_DENIED/,
  );
  assert.equal(
    f.store.db
      .prepare("SELECT count(*) AS n FROM events WHERE kind='github.read'")
      .get().n,
    0,
  );
});

test("isolated GitHub reads still reject capabilities embedded in paths before network I/O", async (t) => {
  const f = setup(t);
  await assert.rejects(
    f.runtime.callTool(f.ctx, "github_read", {
      repository: repo,
      path: encodeURIComponent(f.ctx.token),
    }),
    /CAPABILITY_EXFILTRATION_BLOCKED/,
  );
  assert.equal(f.calls.length, 0);
});
