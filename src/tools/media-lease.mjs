// @ts-check
// Symbols stay inside the current process and never serialize into MCP or model input.
// Native adapters recheck this lease before granting a delayed media read.
export const mediaLease = Symbol("mediaLease");
export const mediaOriginal = Symbol("mediaOriginal");
export const videoOriginal = Symbol("videoOriginal");
// Media provenance checks throw the precise safe reason on the result or part.
export const mediaAccess = Symbol("mediaAccess");

// Called when an adapter proves submission of the exact media result.
export const mediaSubmitted = Symbol("mediaSubmitted");

// Taints the rest of this inference, including any model-derived text.
export const privateTurnResult = Symbol("privateTurnResult");
