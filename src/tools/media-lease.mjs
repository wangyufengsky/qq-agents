// @ts-check
// Symbols stay inside the current process and never serialize into MCP or model input.
// Native image adapters recheck this lease before granting a delayed file read.
export const mediaLease = Symbol("mediaLease");
export const mediaOriginal = Symbol("mediaOriginal");
// Image provenance checks throw the precise safe reason on the result and each image part.
export const imageAccess = Symbol("imageAccess");

// Called only when an adapter proves submission of this exact image.
export const mediaSubmitted = Symbol("mediaSubmitted");

// Taints the rest of this inference, including any model-derived text.
export const privateTurnResult = Symbol("privateTurnResult");
