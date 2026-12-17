// The elevation layer: the ground colored by its height above sea level,
// the same color for the same height anywhere in the range. It needs no
// files, only the height the terrain shader already has, which makes it
// the first test of the layer contract (ADR 012).

import type { Layer } from "./layer";

/** The heights, in meters, of the layer's first and last color. The valley floors to the highest summit. */
const LOW = 1200;
const HIGH = 3600;

/**
 * The colors from LOW to HIGH, evenly spaced, in linear light: valley
 * green, dry grass, rock brown, high gray, snow. Also in test/shade.mjs.
 */
const STOPS = [
  [0.13, 0.24, 0.1],
  [0.45, 0.42, 0.18],
  [0.4, 0.24, 0.13],
  [0.45, 0.43, 0.42],
  [0.95, 0.95, 0.95],
] as const;

function css(linear: readonly number[]): string {
  const encode = (value: number) =>
    Math.round(255 * (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055));
  return `rgb(${linear.map(encode).join(" ")})`;
}

export const elevation: Layer = {
  id: "elevation",
  title: "Elevation",
  stage: "ground",
  legend: STOPS.map((stop, index) => ({
    color: css(stop),
    label: `${(LOW + ((HIGH - LOW) * index) / (STOPS.length - 1)).toLocaleString("en-US")} m`,
  })),
  values: () => [LOW, HIGH],
  wgsl: /* wgsl */ `
fn layer_elevation(surface: Surface, values: LayerValues) -> vec4f {
  var stops = array<vec3f, ${STOPS.length}>(
${STOPS.map((stop) => `    vec3f(${stop.join(", ")}),`).join("\n")}
  );
  let low = values.values[0].x;
  let high = values.values[0].y;
  let along = clamp((surface.world.z - low) / (high - low), 0.0, 1.0) * ${STOPS.length - 1}.0;
  let below = min(u32(along), ${STOPS.length - 2}u);
  return vec4f(mix(stops[below], stops[below + 1u], along - f32(below)), 1.0);
}
`,
};
