// @ts-check

import { astralPatternSpecs } from "./astral-blueprint.mjs";

export const astralWallPlane = {
  "wall-left": { direction: -1, span: 149, rise: 73 },
  "wall-right": { direction: 1, span: 148, rise: 73 },
};

/**
 * @param {(typeof astralWallPlane)[keyof typeof astralWallPlane]} plane
 * @param {[number, number]} at
 * @returns {[number, number]}
 */
export function projectAstralWall(plane, [t, h]) {
  return [plane.direction * plane.span * t, -75 + plane.rise * t - h];
}

/** @param {number[][]} coordinates */
const points = (coordinates) =>
  coordinates.map(([x, y]) => `${x},${y}`).join(" ");

/** @typedef {keyof typeof astralPatternSpecs} PatternRef */
/** @typedef {Record<string, string | number | undefined>} SvgAttributes */

/**
 * @param {(tag: string, attributes?: SvgAttributes) => SVGElement} element
 * @param {(color: string) => SvgAttributes} paint
 * @param {PatternRef} ref
 * @param {Partial<(typeof astralPatternSpecs)[PatternRef]> | undefined} params
 * @param {boolean} centered
 * @param {boolean} onFloorPlane
 */
export function renderAstralPattern(
  element,
  paint,
  ref,
  params,
  centered,
  onFloorPlane,
) {
  const {
    width: w,
    height: h,
    count,
    color,
    accent,
  } = {
    ...astralPatternSpecs[ref],
    ...params,
  };
  const primary = paint(color);
  const secondary = paint(accent);
  const group = element("g", {
    transform: centered ? `translate(${-w / 2} ${-h / 2})` : undefined,
  });
  /** @type {(x: number, y: number, width: number, height: number, paint: SvgAttributes) => SVGElement} */
  const rect = (x, y, width, height, paint) =>
    element("rect", { x, y, width, height, ...paint });
  /** @type {(d: string, paint: SvgAttributes, attributes?: SvgAttributes) => SVGElement} */
  const path = (d, paint, attributes) =>
    element("path", { d, ...paint, ...attributes });
  /** @type {(d: string, paint: SvgAttributes, weight?: number) => SVGElement} */
  const curve = (d, paint, weight = 1) =>
    path(
      d,
      { fill: "none" },
      {
        stroke: paint.fill,
        "stroke-width": weight,
        "stroke-linecap": "round",
      },
    );
  const step = w / count;

  switch (ref) {
    case "wallpaper-stripes":
      group.append(rect(0, 0, w, h, primary));
      for (let i = 0; i < count; i++)
        group.append(rect((i + 0.34) * step, 0, step * 0.39, h, secondary));
      break;
    case "wallpaper-dots":
    case "wall-stars": {
      group.append(rect(0, 0, w, h, primary));
      const columns = Math.min(count, Math.ceil(Math.sqrt((count * w) / h)));
      const rows = Math.ceil(count / columns);
      const radius = Math.min(w / columns, h / rows) * 0.1;
      for (let i = 0; i < count; i++) {
        const x = (((i % columns) + 0.5) * w) / columns;
        const y = ((Math.floor(i / columns) + 0.5) * h) / rows;
        if (ref === "wallpaper-dots")
          group.append(
            element("circle", { cx: x, cy: y, r: radius, ...secondary }),
          );
        else {
          const tips = Array.from({ length: 10 }, (_, tip) => {
            const angle = (tip * Math.PI) / 5 - Math.PI / 2;
            const length = tip % 2 ? 0.4 * radius : radius;
            return [x + Math.cos(angle) * length, y + Math.sin(angle) * length];
          });
          group.append(
            element("polygon", { points: points(tips), ...secondary }),
          );
        }
      }
      break;
    }
    case "wainscot":
      group.append(
        rect(0, 0, w, h, primary),
        rect(0, 0, w, h * 0.13, secondary),
      );
      for (let i = 1; i < count; i++)
        group.append(
          curve(`M ${i * step} ${h * 0.2} V ${h * 0.92}`, secondary, 0.55),
        );
      break;
    case "bunting": {
      /** @param {number} t */
      const bottom = (t) => 2 * (1 - t) * t * h * 0.76;
      group.append(
        curve(`M 0 0 Q ${w / 2} ${h * 0.76} ${w} 0`, secondary, 0.9),
      );
      for (let i = 0; i < count; i++) {
        const x = (i + 0.5) * step;
        const y = bottom(x / w);
        group.append(
          element("polygon", {
            points: points([
              [x - step * 0.34, y],
              [x + step * 0.34, y],
              [x, y + h * 0.55],
            ]),
            ...(i % 2 ? secondary : primary),
          }),
        );
      }
      break;
    }
    case "window-light":
      group.append(
        path(
          onFloorPlane
            ? `M 0 0 H ${w} V ${h} H 0 Z`
            : `M ${w * 0.27} 0 H ${w * 0.73} L ${w} ${h} H 0 Z`,
          primary,
        ),
        path(
          onFloorPlane
            ? `M ${w * 0.46} 0 H ${w * 0.54} V ${h} H ${w * 0.46} Z`
            : `M ${w * 0.48} 0 H ${w * 0.56} L ${w * 0.75} ${h} H ${w * 0.32} Z`,
          secondary,
          { opacity: 0.22 },
        ),
      );
      break;
    case "floor-caustics":
      for (let i = 0; i < count; i++) {
        const y = ((i + 0.5) * h) / count;
        const x = (i % 3) * w * 0.08;
        const shimmer = curve(
          `M ${x} ${y} Q ${w / 4 + x} ${y - h * 0.14} ${w / 2 + x} ${y} T ${w - x} ${y}`,
          i % 2 ? secondary : primary,
          0.75,
        );
        shimmer.setAttribute("opacity", "0.55");
        group.append(shimmer);
      }
      break;
    case "rope-molding":
      group.append(curve(`M 0 ${h / 2} H ${w}`, primary, h * 0.56));
      for (let i = 0; i < count; i++)
        group.append(
          curve(
            `M ${i * step} ${h * 0.28} q ${step * 0.23} ${h * 0.1} ${step * 0.55} ${h * 0.44}`,
            secondary,
            h * 0.12,
          ),
        );
      break;
  }
  return group;
}
