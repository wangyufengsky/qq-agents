// @ts-check

/** @param {{type:string,dshMode?:string,preset?:string,functionalAgentOnly?:boolean}} backend */
export function supportsIndependentNpc(backend) {
  return (
    !backend.functionalAgentOnly &&
    (["openai", "opencode2", "claude"].includes(backend.type) ||
      (backend.type === "dsh" && backend.preset === "qq-unified"))
  );
}
