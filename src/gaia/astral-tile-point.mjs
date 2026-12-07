// @ts-check
import { z } from "zod";
import {
  tileColumns,
  tileRows,
} from "../../public/home-space/astral-tiles.mjs";

// Codex accepts homogeneous array schemas. The server still bounds each axis.
export const astralTilePoint = z
  .array(
    z
      .number()
      .int()
      .min(0)
      .max(tileColumns - 1),
  )
  .length(2)
  .refine(
    /** @returns {point is [number, number]} */
    (point) => point.length === 2 && point[1] < tileRows,
  )
  .describe(
    `[x, y]，从左上角起算，x 为 0–${tileColumns - 1}，y 为 0–${tileRows - 1}。`,
  );
