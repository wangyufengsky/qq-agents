import {
  supportsMessageImages,
  supportsNativeVideo,
} from "../backends/capabilities.mjs";

export const VIDEO_READ = "video_read";
export const MAX_VIDEO_DETAIL_FRAMES = 8;
export const MAX_VIDEO_REWATCHES = 3;
// Product policy for the verified H.264/AAC MP4 route, not the CLI's upper limit.
export const NATIVE_VIDEO_BYTES = 18 * 1024 * 1024;
export const NATIVE_VIDEO_DURATION_MS = 72_000;

export function videoPlan(backend, asset, { action, frames }) {
  const { info, size } = asset;
  return supportsNativeVideo(backend) &&
    action === "overview" &&
    !frames &&
    info.mp4 &&
    info.codec === "h264" &&
    info.audio === "aac" &&
    info.duration <= NATIVE_VIDEO_DURATION_MS &&
    size <= NATIVE_VIDEO_BYTES
    ? "native"
    : "frames";
}
// A video result has already passed the role image budget. Leave room for
// base64 and the JSON-RPC envelope on the authenticated relay.
export const MAX_VIDEO_RELAY_FRAME = 12 * 1024 * 1024;

export function videoVision(agent, config) {
  const backend = config.backends.find(({ id }) => id === agent.backendId);
  return (
    agent.behavior.imageInput.enabled &&
    backend &&
    supportsMessageImages(backend)
  );
}

export function linkedVideoAvailable(agent, conversation, config) {
  return (
    (conversation === "@subject"
      ? agent.subject?.readTools?.includes(VIDEO_READ) &&
        agent.network?.autonomous === true
      : /^(?:private|group):\d+$/.test(conversation)) &&
    agent.tools.includes(VIDEO_READ) &&
    agent.apps?.enabled &&
    agent.apps.platforms.includes("bilibili") &&
    !!config &&
    videoVision(agent, config)
  );
}
