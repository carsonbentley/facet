// Picks a starting camera for a square of ground, so any terrain opens framed.

import { createOrbitCamera, type OrbitCamera } from "../camera/orbit";
import type { Heightmap } from "./heightmap";
import type { Pyramid } from "./pyramid";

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

/**
 * Where the page opens on the whole range: the head of Little Cottonwood
 * Canyon, with Alta and Snowbird in view. Map coordinates (UTM 12N) and
 * how far back the camera stands, in meters.
 */
export const OPENING_PLACE = { easting: 445_000, northing: 4_493_000, distance: 9_000 };

/**
 * The camera a pyramid opens with. A small pyramid is framed whole. The
 * whole range is not: seen whole it is a strip 123 km long drawn from its
 * coarsest tiles, which shows nothing a skier would know. It opens on one
 * canyon instead, close enough to see the runs.
 */
export function openingViewOf(pyramid: Pyramid): OrbitCamera {
  const { west, east, south, north } = pyramid.bounds;
  const x = OPENING_PLACE.easting - pyramid.worldOrigin.easting;
  const y = OPENING_PLACE.northing - pyramid.worldOrigin.northing;
  const inside = x > west && x < east && y > south && y < north;
  const roomy = Math.min(east - west, north - south) > 3 * OPENING_PLACE.distance;
  const whole = defaultViewOf(pyramid.extent);
  if (!inside || !roomy) return whole;
  return { ...whole, target: [x, y, whole.target[2]], distance: OPENING_PLACE.distance };
}
