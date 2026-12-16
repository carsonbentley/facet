// Picks a starting camera for a square of ground, so any terrain opens framed.

import { createOrbitCamera, type OrbitCamera } from "../camera/orbit";
import type { Heightmap } from "./heightmap";

const DEGREES = Math.PI / 180;

/**
 * A camera aimed at the middle of the heightmap from far enough back to see
 * all of it. It starts north-north-east of the target looking back south,
 * which faces the north slopes, where the skiing is.
 */
export function defaultViewOf(
  heightmap: Pick<Heightmap, "size" | "spacing" | "west" | "north" | "minHeight" | "maxHeight">,
): OrbitCamera {
  const side = (heightmap.size - 1) * heightmap.spacing;
  return {
    ...createOrbitCamera(),
    target: [
      heightmap.west + side / 2,
      heightmap.north - side / 2,
      (heightmap.minHeight + heightmap.maxHeight) / 2,
    ],
    distance: side * 1.5,
    azimuth: 20 * DEGREES,
    elevation: 28 * DEGREES,
  };
}
