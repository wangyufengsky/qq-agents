// @ts-check
import { workspaceAllows } from "./policy.mjs";
import { decodeWorkspaceText, normalizeRelPath, pageText } from "./service.mjs";

/** @typedef {import("./policy.mjs").SharedWorkspaceConfig} Workspace */
/** @typedef {{id:string,name:string,aliases?:string[]}} Role */
/** @typedef {{body:string,path:string,line:number}} InlineComment */

/** An invitation needs a subject inbox route, even if the recipient is currently asleep.
 * @param {Workspace} ws @param {Role[]} agents @param {string|null} sender
 */
export function reviewers(ws, agents, sender) {
  if (!ws.git.allowPeerReview || !ws.git.allowPushAndPr) return [];
  return agents.filter(
    (a) => a.id !== sender && workspaceAllows(ws, a.id, "@subject"),
  );
}

/** Keep the local @name visible without pinging an unrelated GitHub user with the same id.
 * @param {Role[]} roles @param {{body?:string,reviewers?:string[],comments?:InlineComment[]}} input
 */
export function invitations(roles, input) {
  /** @type {Map<string,Role|null>} */
  const names = new Map();
  for (const role of roles)
    for (const name of [role.id, role.name, ...(role.aliases ?? [])]) {
      const key = name.trim().toLowerCase();
      if (key)
        names.set(key, names.has(key) && names.get(key) !== role ? null : role);
    }
  /** @type {Set<string>} */
  const invited = new Set();
  // A co-reviewer needs the specific line that prompted their invitation.
  /** @type {Map<string,InlineComment>} */
  const lines = new Map();
  /** @param {string} text @param {InlineComment} [comment] */
  const render = (text, comment) =>
    text.replace(/(?<![a-z0-9_.+-])[@＠]([\p{L}\p{N}_-]+)/giu, (raw, name) => {
      const key = name.toLowerCase();
      // Chinese prose often has no space between a name and the next word.
      const match = names.has(key)
        ? key
        : [...names.keys()]
            .filter(
              (n) =>
                key.startsWith(n) &&
                /\p{Script=Han}/u.test(key[n.length] ?? ""),
            )
            .sort((a, b) => b.length - a.length)[0];
      const role = names.get(match);
      if (!role) return raw;
      invited.add(role.id);
      if (comment && !lines.has(role.id)) lines.set(role.id, comment);
      return `\`@${role.name}\`${name.slice(match.length)}`;
    });
  let body = render(input.body ?? "");
  const comments = input.comments?.map((c) => ({
    ...c,
    body: render(c.body, c),
  }));
  const append = [];
  for (const raw of input.reviewers ?? []) {
    const name = raw
      .trim()
      .replace(/^[@＠]/u, "")
      .toLowerCase();
    const role = roles.find((a) => a.id === name) ?? names.get(name);
    if (!role) throw Error("WORKSPACE_GIT_REVIEWER_UNKNOWN");
    if (!invited.has(role.id)) append.push(`\`@${role.name}\``);
    invited.add(role.id);
  }
  if (append.length)
    body = [body, "邀请审阅 " + append.join(" ")].filter(Boolean).join("\n\n");
  return { body, comments, invited: [...invited], lines };
}

/** @param {any} file */
function visible(file) {
  try {
    normalizeRelPath(file.filename);
    if (file.previous_filename) normalizeRelPath(file.previous_filename);
    return true;
  } catch {
    return false;
  }
}

/** Read only a file identified by this PR's changed-file list, without touching the shared checkout.
 * @param {(endpoint:string)=>Promise<any>} get @param {any} pr @param {Workspace} ws
 * @param {{path?:string,view?:"patch"|"text",offset?:number}} input
 */
export async function pullFiles(
  get,
  pr,
  ws,
  { path, view = "patch", offset = 0 },
) {
  const base = {
    workspaceId: ws.id,
    kind: "pr_files",
    pullNumber: pr.number,
    headSha: pr.head.sha,
  };
  if (path) normalizeRelPath(path);
  for (let page = path ? 1 : offset + 1; ; page++) {
    const rows = await get(
      `pulls/${pr.number}/files?per_page=100&page=${page}`,
    );
    if (!Array.isArray(rows)) throw Error("WORKSPACE_GIT_PR_FAILED");
    const files = rows.filter(visible);
    if (!path)
      return {
        ...base,
        items: files.map((f) => ({
          path: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          hasPatch: typeof f.patch === "string",
        })),
        nextOffset: rows.length === 100 ? page : null,
      };
    const file = files.find((f) => f.filename === path);
    if (!file) {
      if (rows.length < 100) throw Error("WORKSPACE_FILE_NOT_FOUND");
      continue;
    }
    let text = file.patch;
    if (view === "text") {
      if (file.status === "removed" || !/^[a-f0-9]{40}$/i.test(file.sha))
        throw Error("WORKSPACE_FILE_NOT_FOUND");
      const blob = await get(`git/blobs/${file.sha}`);
      if (blob?.encoding !== "base64" || typeof blob.content !== "string")
        throw Error("WORKSPACE_NOT_TEXT");
      const buffer = Buffer.from(blob.content, "base64");
      if (buffer.length > ws.maxFileBytes) throw Error("WORKSPACE_TOO_LARGE");
      text = decodeWorkspaceText(path, buffer).text;
    }
    if (typeof text !== "string")
      return { ...base, path, view, unavailable: true, nextOffset: null };
    const pageData = pageText(path, text, { offset });
    return {
      ...base,
      path,
      view,
      ...pageData,
      ...(view === "text" && {
        firstLine: text.slice(0, pageData.offset).split("\n").length,
      }),
    };
  }
}
