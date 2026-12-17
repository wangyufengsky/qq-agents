// @ts-check

/** @param {{type:string,dshMode?:string,preset?:string,functionalAgentOnly?:boolean}} backend */
export function supportsIndependentNpc(backend) {
  return (
    !backend.functionalAgentOnly &&
    (backend.type === "openai" ||
      (backend.type === "dsh" &&
        backend.dshMode !== "cli" &&
        backend.preset === "qq-unified"))
  );
}
