// The aspect layer: which way a slope faces, in the eight compass
// sectors. Aspect decides how much sun a slope gets and which side of a
// ridge the wind loads, so it is read together with the slope layer.
// Ground flatter than FLAT faces nowhere in particular and is left as it is.
//
// The direction is the horizontal part of the normal the tile already
// carries (ADR 020), measured from grid north. Grid north is 0.4 degrees
// off true north here (ADR 009), which is far inside a 45 degree sector,
// so it is left uncorrected.

import type { Layer } from "./layer";

/** Ground under this many degrees from level is not colored. Also in test/shade.mjs. */
const FLAT = 5;
/**
 * The sectors' colors in linear light, from north clockwise: cold colors
 * for the shaded side, warm ones for the sunny side. Also in test/shade.mjs.
 */
const SECTORS = [
  ["N", [0.05, 0.15, 0.6]],
  ["NE", [0.05, 0.4, 0.55]],
  ["E", [0.1, 0.5, 0.2]],
  ["SE", [0.55, 0.6, 0.05]],
  ["S", [0.85, 0.55, 0.03]],
  ["SW", [0.8, 0.2, 0.03]],
  ["W", [0.6, 0.05, 0.3]],
  ["NW", [0.3, 0.08, 0.6]],
] as const;
/** How much of a sector's color covers the ground's own. */
const COVER = 0.7;

function css(linear: readonly number[]): string {
  const encode = (value: number) =>
    Math.round(255 * (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055));
  return `rgb(${linear.map(encode).join(" ")})`;
}

export const aspect: Layer = {
  id: "aspect",
  title: "Aspect",
  stage: "ground",
  legend: SECTORS.map(([name, color]) => ({ color: css(color), label: `Faces ${name}` })),
  values: () => [FLAT, COVER],
  wgsl: /* wgsl */ `
fn layer_aspect(surface: Surface, values: LayerValues) -> vec4f {
  var sectors = array<vec3f, ${SECTORS.length}>(
${SECTORS.map(([, color]) => `    vec3f(${color.join(", ")}),`).join("\n")}
  );
  let normal = surface.normal;
  let steepness = degrees(atan2(length(normal.xy), normal.z));
  if (steepness < values.values[0].x) {
    return vec4f(0.0);
  }
  // Degrees clockwise from north, 0 to 360. The normal leans the way the slope faces.
  let bearing = degrees(atan2(normal.x, normal.y)) + 360.0;
  let sector = u32(round(bearing / 45.0)) % ${SECTORS.length}u;
  return vec4f(sectors[sector], values.values[0].y);
}
`,
};
