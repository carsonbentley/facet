// Where the light comes from. For now the sun is placed by hand. From M7 its
// position comes from the date and time, and feeds the same uniform.

export interface Sun {
  /** Compass bearing of the sun in radians, clockwise from north. */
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
