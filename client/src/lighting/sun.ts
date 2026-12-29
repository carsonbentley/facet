// Where the light comes from: two angles. The page takes them from
// `solar.ts` for a date and a time of day, or uses the map maker's light
// from the north-west. Either way they feed the same uniform.

export interface Sun {
  /**
   * Compass bearing of the sun in radians, clockwise from north. For
   * `sunDirection` that is the terrain's north, world +Y.
   */
  azimuth: number;
  /** Angle of the sun above the horizon in radians. */
  elevation: number;
}

const DEGREES = Math.PI / 180;

/**
 * Light from the north-west, halfway up the sky. Map makers shade relief
 * this way because the eye reads light from the upper left as raised ground.
 * The real sun is never in the north-west sky here; this is a drawing
 * convention, not a time of day.
 */
export function createDefaultSun(): Sun {
  return { azimuth: 315 * DEGREES, elevation: 45 * DEGREES };
}

/** The unit vector from the ground toward the sun, in world space (X east, Y north, Z up). */
export function sunDirection(sun: Sun): [number, number, number] {
  const flat = Math.cos(sun.elevation);
  return [flat * Math.sin(sun.azimuth), flat * Math.cos(sun.azimuth), Math.sin(sun.elevation)];
}

/** Half the sun's width as seen from the ground: 16 arc minutes. */
const SUN_HALF_WIDTH = (16 / 60) * DEGREES;

/**
 * How much of its light the sun gives, from 0 to 1: the share of its width
 * that is above a level horizon. 1 by day, 0 by night, and in between for
 * the few minutes the sun takes to cross the horizon, so the light comes
 * and goes without a jump. `elevation` is where the sun's middle is seen.
 */
export function sunLight(sun: Sun): number {
  const showing = (sun.elevation + SUN_HALF_WIDTH) / (2 * SUN_HALF_WIDTH);
  return Math.min(1, Math.max(0, showing));
}
