import {
  supportsMessageImages,
  supportsNativeVideo,
} from "../backends/capabilities.mjs";
import { roleBackendConfig } from "../core/functional-agents.mjs";
import { mediaLimits } from "./limits.mjs";

export const VIDEO_READ = "video_read";
export const MAX_VIDEO_DETAIL_FRAMES = 8;
export const MAX_VIDEO_REWATCHES = 3;

export function videoPlan(backend, asset, { action, frames }) {
  const { info, size } = asset;
  // Keep DASH video and its separate audio track on the same sampling path.
  const separateAudio = asset.source?.fetchAudio && !info.audio;
  return supportsNativeVideo(backend) &&
    action === "overview" &&
    !frames &&
    info.mp4 &&
    !separateAudio &&
    size <= mediaLimits.nativeVideoBytes &&
    info.duration <= mediaLimits.nativeVideoMs
    ? "native"
    : "frames";
}
// A video result has already passed the role image budget. Leave room for
// base64 and the JSON-RPC envelope on the authenticated relay.
export const MAX_VIDEO_RELAY_FRAME = 12 * 1024 * 1024;

export function videoBackend(agent, config) {
  const backend = config?.backends.find(({ id }) => id === agent.backendId);
  return backend && roleBackendConfig(agent, backend);
}

export function videoVision(agent, config) {
  const backend = videoBackend(agent, config);
  return Boolean(
    backend && (supportsNativeVideo(backend) || supportsMessageImages(backend)),
  );
}

export function linkedVideoAvailable(agent, conversation, config) {
  return (
    (conversation === "@subject"
      ? agent.subject?.readTools?.includes(VIDEO_READ) &&
        agent.network?.autonomous === true &&
        agent.apps?.enabled &&
        agent.apps.platforms.includes("bilibili")
      : /^(?:private|group):\d+$/.test(conversation)) &&
    agent.tools.includes(VIDEO_READ) &&
    videoVision(agent, config)
  );
}
