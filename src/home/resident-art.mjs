import { roleBackendConfig } from "../core/functional-agents.mjs";
import { roles as art } from "./desktop-room-state.mjs";

export const defaultArt = {
  dsh: "fish",
  codex: "dragon",
  antigravity: "cat",
  openai: "dragon",
};

export function residentArt(agent, backend) {
  const { model, provider } = roleBackendConfig(agent, backend);
  const family = [model, provider]
    .map((value) =>
      /(?:^|[/:._-])(deepseek|gemini|codex|gpt)(?=$|[/:._-])/i
        .exec(value)?.[1]
        ?.toLowerCase(),
    )
    .find(Boolean);
  const id =
    { deepseek: "fish", gemini: "cat", codex: "dragon", gpt: "dragon" }[
      family
    ] ?? defaultArt[backend.type];
  return art.find((style) => style.id === id);
}
