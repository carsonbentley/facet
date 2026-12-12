// Orbit camera: looks at a target point from a distance, a compass bearing and
// a height angle. World space is X east, Y north, Z up, in meters.

import { mat4, vec3, type Mat4 } from "wgpu-matrix";

export interface OrbitCamera {
  /** The point the camera looks at, in world meters. */
  target: [number, number, number];
  /** Meters from the target to the camera. */
  distance: number;
  /** Compass bearing from the target to the camera, in radians clockwise from north. */
  azimuth: number;
  /** Angle of the camera above the horizon, in radians. */
  elevation: number;
  /** Vertical field of view, in radians. */
  fovY: number;
}

const DEGREES = Math.PI / 180;

export const MIN_DISTANCE = 50;
export const MAX_DISTANCE = 100_000;
// Stops short of straight down, where "up" stops being defined for lookAt,
// and short of the horizon, where the view would go under the ground.
export const MIN_ELEVATION = 2 * DEGREES;
export const MAX_ELEVATION = 89 * DEGREES;

const UP = vec3.create(0, 0, 1);

export function createOrbitCamera(): OrbitCamera {
  return {
    target: [0, 0, 150],
    distance: 2600,
    azimuth: 200 * DEGREES,
    elevation: 30 * DEGREES,
    fovY: 45 * DEGREES,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Turns the camera around the target. Angles are in radians. */
export function orbit(camera: OrbitCamera, deltaAzimuth: number, deltaElevation: number): void {
  const turn = 2 * Math.PI;
  camera.azimuth = (((camera.azimuth + deltaAzimuth) % turn) + turn) % turn;
  camera.elevation = clamp(camera.elevation + deltaElevation, MIN_ELEVATION, MAX_ELEVATION);
}

/** Moves the camera toward (factor below 1) or away from (above 1) the target. */
export function zoom(camera: OrbitCamera, factor: number): void {
  camera.distance = clamp(camera.distance * factor, MIN_DISTANCE, MAX_DISTANCE);
}

/** The camera's position in world meters. */
export function cameraPosition(camera: OrbitCamera): [number, number, number] {
  const horizontal = camera.distance * Math.cos(camera.elevation);
  return [
    camera.target[0] + horizontal * Math.sin(camera.azimuth),
    camera.target[1] + horizontal * Math.cos(camera.azimuth),
    camera.target[2] + camera.distance * Math.sin(camera.elevation),
  ];
}

/**
 * World space to clip space, for a surface with the given width / height.
 * Depth runs 0 at the near plane to 1 at the far plane, as WebGPU expects.
 */
export function viewProjection(camera: OrbitCamera, aspect: number, out?: Mat4): Mat4 {
  // The planes follow the distance so both a close look and a whole-range
  // view keep usable depth precision.
  const near = camera.distance * 0.01;
  const far = camera.distance * 100;
  const projection = mat4.perspective(camera.fovY, aspect, near, far);
  const view = mat4.lookAt(cameraPosition(camera), camera.target, UP);
  return mat4.multiply(projection, view, out);
}
