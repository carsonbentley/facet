// The slope layer: how steep the ground is, in the three bands avalanche
// terrain is read by. Most slab avalanches start on slopes of 30 to 45
// degrees, and most of those between 35 and 45. Ground under 30 degrees
// is left as it is.
//
// The slope comes from the normal the tile already carries (ADR 020), so
// the layer needs no files and follows the level of detail drawn at each
// pixel: the angle between the normal and straight up is the slope angle.

import type { Layer } from "./layer";

/** Where each band starts, in degrees from level. Also in test/shade.mjs. */
const BANDS = [30, 35, 45] as const;
/** The bands' colors in linear light: yellow, orange-red, purple. Also in test/shade.mjs. */
const COLORS = [
  [0.9, 0.72, 0.05],
  [0.85, 0.22, 0.03],
  [0.33, 0.05, 0.45],
] as const;
/** How much of the band's color covers the ground's own. The rest lets the ground's tint through. */
const COVER = 0.8;

function css(linear: readonly number[]): string {
  const encode = (value: number) =>
    Math.round(255 * (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055));
  return `rgb(${linear.map(encode).join(" ")})`;
}

export const slope: Layer = {
  id: "slope",
  title: "Slope angle",
  stage: "ground",
  legend: [
    { color: css(COLORS[0]), label: `${BANDS[0]}° to ${BANDS[1]}°` },
    { color: css(COLORS[1]), label: `${BANDS[1]}° to ${BANDS[2]}°` },
    { color: css(COLORS[2]), label: `${BANDS[2]}° and steeper` },
  ],
  values: () => [...BANDS, COVER],
  wgsl: /* wgsl */ `
fn layer_slope(surface: Surface, values: LayerValues) -> vec4f {
  let starts = values.values[0];
  let angle = degrees(atan2(length(surface.normal.xy), surface.normal.z));
  // A band begins over the width of one pixel, so its edge is a clean line.
  let pixel = max(fwidth(angle), 1e-4);
  let first = clamp((angle - starts.x) / pixel + 0.5, 0.0, 1.0);
  let second = clamp((angle - starts.y) / pixel + 0.5, 0.0, 1.0);
  let third = clamp((angle - starts.z) / pixel + 0.5, 0.0, 1.0);
  var color = vec3f(${COLORS[0].join(", ")});
  color = mix(color, vec3f(${COLORS[1].join(", ")}), second);
  color = mix(color, vec3f(${COLORS[2].join(", ")}), third);
  return vec4f(color, first * starts.w);
}
`,
};
