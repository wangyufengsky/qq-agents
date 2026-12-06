const MiB = 1024 * 1024;

export const mediaLimits = Object.freeze({
  imageBytes: 8 * MiB,
  animationBytes: 20 * MiB,
  imagePixels: 16_000_000,
  animationPixels: 150_000_000,
  animationFrames: 1000,
  animationDurationMs: 120_000,
});

export const imagePreviewLimits = Object.freeze({
  frames: 12,
  resultBytes: 8 * MiB,
  animationEdge: 512,
  inputTimeoutMs: 18_000,
  inputFrameTokens: 1024,
  inputImages: 8,
  desktopCaptureBytes: 4 * MiB,
  acpInlineBytes: 256 * 1024,
  acpInlineEdge: 1024,
});
