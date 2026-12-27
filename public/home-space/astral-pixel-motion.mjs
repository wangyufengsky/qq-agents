import { pixelPath, tileSize } from "./astral-tiles.mjs";

export function tileCenter([x, y]) {
  return [x * tileSize + tileSize / 2, y * tileSize + tileSize / 2];
}

export function visualPath(walkable, previous, goal, now, instant) {
  if (
    instant ||
    !previous ||
    (previous.goal?.[0] === goal[0] && previous.goal?.[1] === goal[1])
  )
    return instant ? undefined : previous?.motion;
  const cell = [
    Math.floor(previous.x / tileSize),
    Math.floor(previous.y / tileSize),
  ];
  const points = pixelPath(walkable, cell, goal);
  if (!points || points.length < 2) return undefined;
  return {
    points: [[previous.x, previous.y], ...points.slice(1).map(tileCenter)],
    startedAt: now,
    duration: Math.min(1600, Math.max(220, (points.length - 1) * 222)),
  };
}

// World and dialogue polls can repeat the same segment, even after arrival.
// A newer world position may advance the walk, but a stale one must never rewind it.
export function visualWalk(trip, previous, logicalMs, now) {
  const key = JSON.stringify([trip.start, trip.end, trip.path]);
  const startedAt = now - (logicalMs - trip.start);
  if (previous?.key === key && previous.startedAt <= startedAt) return previous;
  return {
    key,
    points: trip.path.map(tileCenter),
    startedAt,
    duration: trip.end - trip.start,
  };
}

export function visualFrame({ points, startedAt, duration }, now) {
  const elapsed = Math.max(0, now - startedAt);
  if (elapsed >= duration) return { at: points.at(-1), remaining: 0 };
  const progress = (elapsed / duration) * (points.length - 1);
  const segment = Math.floor(progress);
  const weight = progress - segment;
  const before = points[segment];
  const after = points[segment + 1];
  return {
    at: before.map((value, i) =>
      Math.round(value + (after[i] - value) * weight),
    ),
    hop: Math.floor(Math.sin(weight * Math.PI) * 1.5),
    remaining: points.length - 1 - segment,
  };
}

// A gesture offsets the drawing only. The path, hit target and world tile stay put.
export function greetingOffset({ gesture, at, toward }, now) {
  const t = Math.max(0, now - at) / 800;
  if (t >= 1) return;
  const lean = Math.sin(Math.PI * t);
  if (gesture === "hop") {
    const phase = (t * 2) % 1;
    return [
      Math.round(2 * toward * lean),
      -Math.round(4 * phase * (1 - phase) * (t < 0.5 ? 4 : 3)),
    ];
  }
  return gesture === "lean"
    ? [Math.round(3 * toward * lean), Math.round(lean)]
    : [0, Math.round(2 * lean)];
}

export function bubbleDelay(remaining) {
  return remaining > 0 && remaining <= 2 ? 550 : 0;
}
