const MiB = 1024 * 1024;

export const videoFormats = new Map([
  ["mp4", "video/mp4"],
  ["mov", "video/quicktime"],
  ["webm", "video/webm"],
  ["mkv", "video/x-matroska"],
]);

export const mediaLimits = Object.freeze({
  imageBytes: 8 * MiB,
  animationBytes: 20 * MiB,
  imagePixels: 16_000_000,
  animationPixels: 150_000_000,
  animationFrames: 1000,
  animationDurationMs: 120_000,
  videoBytes: 256 * MiB,
  nativeVideoBytes: 50 * MiB,
  antigravityTurnBytes: 128 * MiB,
  nativeVideoMs: 5 * 60_000,
  videoDurationMs: 72 * 60_000,
  videoPixels: 9_000_000,
  videoCacheMs: 20 * 60_000,
  videoCacheBytes: 768 * MiB,
  videoCacheEntries: 12,
  videoSegmentMs: 60_000,
});

export const imagePreviewLimits = Object.freeze({
  frames: 12,
  overviewFrames: 10,
  resultBytes: 8 * MiB,
  animationEdge: 512,
  inputTimeoutMs: 18_000,
  inputFrameTokens: 1024,
  inputImages: 8,
  desktopCaptureBytes: 4 * MiB,
});
