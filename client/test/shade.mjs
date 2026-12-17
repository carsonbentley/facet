// The shading model, worked out on the CPU: what color a patch of ground
// should be drawn, given its height, its slope and where the sun is. The
// render test compares this with the pixels the shader produced. The numbers
// are the ones documented in docs/architecture/overview.md, so a change to
// the look has to be made in three places on purpose.

const LOW_COLOR = [0.42, 0.52, 0.62];
const HIGH_COLOR = [0.94, 0.96, 0.98];
const SUN_LIGHT = 0.8;
const SKY_LIGHT = 0.2;
export const CONTOUR_INTERVAL = 50;
/** A wall that closes the ground's edge, in linear light. WALL_COLOR in terrain.wgsl. */
const WALL_LINEAR = [0.11, 0.14, 0.17];

/** Linear light (0 to 1) to an 8-bit sRGB value. */
function toSrgb8(linear) {
  const encoded = linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, encoded)) * 255);
}

/** The 8-bit color of a wall that closes the ground's edge: the same all over. */
export const WALL_COLOR = WALL_LINEAR.map(toSrgb8);

/**
 * The 8-bit color of ground at `height` whose surface rises by `gradient`
 * (meters per meter toward east and toward north), away from contour lines.
 */
export function shade(terrain, height, gradient, sunDirection, layers = {}) {
  const span = Math.max(terrain.maxHeight - terrain.minHeight, 1);
  const t = Math.min(1, Math.max(0, (height - terrain.minHeight) / span));
  let ground = LOW_COLOR.map((low, channel) => low + (HIGH_COLOR[channel] - low) * t);
  // A layer that colors the ground is laid over it before the light, as
  // strongly as it is switched on (ADR 012).
  const strength = layers.elevation ?? 0;
  if (strength > 0) {
    const laid = elevationColor(height);
    ground = ground.map((value, channel) => value + (laid[channel] - value) * strength);
  }

  const length = Math.hypot(gradient[0], gradient[1], 1);
  const normal = [-gradient[0] / length, -gradient[1] / length, 1 / length];
  const facing =
    normal[0] * sunDirection[0] + normal[1] * sunDirection[1] + normal[2] * sunDirection[2];
  const light = SUN_LIGHT * Math.max(facing, 0) + SKY_LIGHT * (0.5 + 0.5 * normal[2]);

  return ground.map((value) => toSrgb8(value * light));
}

/** Where the elevation layer's colors start and end, in meters. Also in src/layers/elevation.ts. */
const ELEVATION_LOW = 1200;
const ELEVATION_HIGH = 3600;
/** Its colors from the low end to the high, evenly spaced, in linear light. */
const ELEVATION_STOPS = [
  [0.13, 0.24, 0.1],
  [0.45, 0.42, 0.18],
  [0.4, 0.24, 0.13],
  [0.45, 0.43, 0.42],
  [0.95, 0.95, 0.95],
];

/** The elevation layer's color for ground at `height`, in linear light. */
export function elevationColor(height) {
  const last = ELEVATION_STOPS.length - 1;
  const share = (height - ELEVATION_LOW) / (ELEVATION_HIGH - ELEVATION_LOW);
  const along = Math.min(1, Math.max(0, share)) * last;
  const below = Math.min(Math.floor(along), last - 1);
  return ELEVATION_STOPS[below].map(
    (low, channel) => low + (ELEVATION_STOPS[below + 1][channel] - low) * (along - below),
  );
}
