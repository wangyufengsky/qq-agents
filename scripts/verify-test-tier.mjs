import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const sensitivePaths = [
  /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|\.npmrc|\.gitattributes|Dockerfile(?:\.napcat)?|\.github\/workflows\/verify\.yml)$/,
  /^src\/(?:backends|memory|multimodal|transport|updates)\//,
  /^src\/(?:main|server)\.mjs$/,
  /^src\/core\/(?:config(?:-impact|-updates)?|default-config|functional-agents|runtime(?:-status)?|lifecycle|context-handoff|chat-context|chat-recall|session-(?:records|transcripts))\.mjs$/,
  /^src\/core\/(?:backend-connections|connection-recovery|auto-resume|readiness|process-lifecycle|child-env|windows-process)\.mjs$/,
  /^src\/core\/(?:conversations|policy|scheduler|turn-runner|functional-contracts|delivery(?:-recovery)?|message-timing(?:-analysis|-runtime)?)\.mjs$/,
  /^src\/core\/(?:message-images|media-record|voice-transcription|sqlite-(?:transaction|fingerprint))\.mjs$/,
  /^desktop\/home\//,
  /^src\/home\/(?:browser-[^/]+|scene-(?:media|view)|astral-(?:photo|gazette|pet-assets))\.(?:mjs|cs)$/,
  /^src\/home\/desktop-(?:attachments|browser(?:-[^/]+)?|capture-protocol|dependencies|dependency-installer|full-desktop|host|launcher|native|screen)\.mjs$/,
  /^src\/home\/(?:garden-(?:catalog|console|craft|events|facilities|items|service|state-port)|store)\.mjs$/,
  /^src\/gaia\/(?:property-[^/]+|ecology-(?:garden-commands|garden-runtime|garden-state|rule-tables|storage)|habitat-garden|society-(?:items|state)|storage|migration-[^/]+)\.mjs$/,
  /^src\/tools\/(?:external-media|garden|image-read|media-lease|public-screenshot|saved-media|screenshots|voice)\.mjs$/,
  /^(?:examples\/config\.example\.json|public\/(?:agent-form\.js|garden-art\/(?:art|gifts)\.js))$/,
  /^public\/(?:home-preview\/(?:scene|catalog|templates)|home-space\/astral-(?:pixel-scene|scene))\.mjs$/,
  /^scripts\/(?:ci-linux-media-tools\.sh|(?:verify-test-tier|windows-test-shards|message-timing|scheduling-benchmark)\.mjs|fixtures\/(?:windows-test-weights\.json|message-timing-benchmark\.mjs)|lib\/test-tier\.mjs)$/,
  /^test\/(?:session-config-retention[^/]*|garden-items|self-review|message-timing-benchmark|astral-island-photo|home-browser-process|verify-ci)\.test\.mjs$/,
  /^test\/(?:fixtures\/(?:session-config-retention|home-scene-fallback)|home-(?:scene-cold|(?:scene|browser-cleanup)-windows-preflight)\.browser)\.mjs$/,
];

function selectTier() {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") return "full";
  try {
    const { pull_request: pr } = JSON.parse(
      readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"),
    );
    if (pr?.draft !== false || !pr.base?.sha || !pr.head?.sha) return "full";
    const git = (...args) =>
      execFileSync("git", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    // Compare the two immutable trees the runner validates. A checkout that
    // doesn't match the event can't safely opt into the smaller matrix.
    const [commit, base, head, extra] = git(
      "show",
      "-s",
      "--format=%H %P",
      "HEAD",
    )
      .trim()
      .split(" ");
    if (
      commit !== process.env.GITHUB_SHA ||
      base !== pr.base.sha ||
      head !== pr.head.sha ||
      extra
    )
      return "full";
    // Git lists the entire tree delta without API pagination. Disabling
    // rename detection includes both the deleted old path and the new one.
    const changed = git(
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      base,
      commit,
      "--",
    );
    if (!changed.endsWith("\0")) return "full";
    const files = changed.slice(0, -1).split("\0");
    return files.some((file) =>
      sensitivePaths.some((pattern) => pattern.test(file)),
    )
      ? "full"
      : "cross-platform";
  } catch {
    return "full";
  }
}

console.log(`tier=${selectTier()}`);
