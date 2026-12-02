import { defaultGardenSettings } from "../src/home/garden-rules.mjs";

export function fixedWeather(kind = "cloud") {
  const settings = defaultGardenSettings();
  settings.weather.fallback = kind;
  for (const entry of Object.values(settings.weather.entries)) entry.weight = 0;
  return settings.weather;
}

export function keepNeutralWeather(garden) {
  const initialize = garden.initialize.bind(garden);
  garden.initialize = (now, settings = defaultGardenSettings()) =>
    initialize(now, {
      ...settings,
      events: { ...settings.events, rate: 0 },
      weather: fixedWeather(),
    });
}

export async function withGardenSubject(runtime, agentId, read) {
  const ctx = runtime.makeContext(agentId, "@subject");
  const key = agentId + "|@subject";
  ctx.turnId = "fixture-garden-observation";
  runtime.running.set(key, ctx);
  try {
    return await read(ctx);
  } finally {
    runtime.running.delete(key);
    runtime.abortContext(ctx, "finished");
  }
}
