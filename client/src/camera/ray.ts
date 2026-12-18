// A ray from the camera through a point of the view, and where it meets
// the ground: how a click on the picture becomes a place on the map.

import { mat4, vec3 } from "wgpu-matrix";
import { cameraPosition, viewProjection, type GroundHeight, type OrbitCamera } from "./orbit";

export interface Ray {
  /** Where the ray starts, in world meters. */
  origin: [number, number, number];
  /** Unit vector along it. */
  direction: [number, number, number];
}

/**
 * The ray from the camera through a point of its view. `x` and `y` are
 * shares of the view's width and height from its top left corner, and
 * `aspect` is the view's width over its height.
 */
export function rayThrough(camera: OrbitCamera, aspect: number, x: number, y: number): Ray {
  const inverse = mat4.inverse(viewProjection(camera, aspect));
  // Any depth between the near plane and infinity is a point on the ray.
  const through = vec3.transformMat4([x * 2 - 1, 1 - y * 2, 0.5], inverse);
  const origin = cameraPosition(camera);
  const direction = vec3.normalize(vec3.subtract(through, origin));
  return { origin, direction: [direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0] };
}

/** The point `distance` meters along a ray. */
function along({ origin, direction }: Ray, distance: number): [number, number, number] {
  return [
    origin[0] + direction[0] * distance,
    origin[1] + direction[1] * distance,
    origin[2] + direction[2] * distance,
  ];
}

/**
 * The first place a ray goes into the ground, or `undefined` if it does
 * not within `reach` meters. `ground` is the height of the ground where it
 * is known. Where it is not, the ray passes.
 *
 * The ray is walked in steps that grow with the distance, a hundredth of
 * it and no less than a meter, and the crossing is then closed in on. A
 * ridge thinner than a step can be stepped over.
 */
export function groundUnder(
  ray: Ray,
  ground: GroundHeight,
  reach: number,
): [number, number, number] | undefined {
  let before = 0;
  for (let distance = 1; distance <= reach; distance += Math.max(1, distance * 0.01)) {
    const [x, y, z] = along(ray, distance);
    const height = ground(x, y);
    if (height !== undefined && z <= height) {
      let above = before;
      let below = distance;
      for (let step = 0; step < 24; step++) {
        const middle = (above + below) / 2;
        const [mx, my, mz] = along(ray, middle);
        const under = ground(mx, my);
        if (under !== undefined && mz <= under) below = middle;
        else above = middle;
      }
      return along(ray, below);
    }
    before = distance;
  }
  return undefined;
}
