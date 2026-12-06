import { imagePreviewLimits } from "../multimodal/limits.mjs";

export const MAX_DESKTOP_CAPTURE_DISPLAYS = 24;
export const MAX_DESKTOP_CAPTURE_BYTES = imagePreviewLimits.desktopCaptureBytes;
export const MAX_DESKTOP_CAPTURE_ENCODED =
  Math.ceil(MAX_DESKTOP_CAPTURE_BYTES / 3) * 4;
export const MAX_DESKTOP_CAPTURE_WIRE_BYTES =
  MAX_DESKTOP_CAPTURE_ENCODED + 64 * 1024;

// Only in-process adapters need to distinguish full desktop capture from legacy window reads.
export const desktopCaptureBatch = Symbol("desktopCaptureBatch");
