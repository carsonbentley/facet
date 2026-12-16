// Orbit camera: looks at a target point from a distance, a compass bearing and
// a height angle. Orbiting and zooming move the camera around the target.
// Panning moves the target across the ground and the camera with it.
// World space is X east, Y north, Z up, in meters.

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
    target: [0, 0, 200],
    distance: 3200,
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

/**
 * The steepest a drag is taken to foreshorten the ground. Looking across
 * the ground at a low angle, a pixel of drag toward the horizon covers a
 * long way. Past this limit the pan would outrun the pointer's intent.
 */
const MIN_PAN_SINE = 0.3;

/**
 * Slides the target over the ground by a drag of (dx, dy) pixels, so the
 * ground follows the pointer: dragging right brings ground from the left
 * into view, dragging down brings ground from beyond the target closer.
 * `viewHeight` is the height of the view in the same pixels.
 */
export function pan(camera: OrbitCamera, dx: number, dy: number, viewHeight: number): void {
  // How many meters one pixel covers, across the view, at the target.
  const metersPerPixel = (2 * camera.distance * Math.tan(camera.fovY / 2)) / viewHeight;
  // Level unit vectors: `forward` from the camera toward the target, and
  // `right` toward the right edge of the view.
  const forward = [-Math.sin(camera.azimuth), -Math.cos(camera.azimuth)] as const;
  const right = [forward[1], -forward[0]] as const;
  // Level ground is seen at a slant, so a pixel up the screen is more ground
  // than a pixel across it.
  const along = (dy * metersPerPixel) / Math.max(Math.sin(camera.elevation), MIN_PAN_SINE);
  const across = -dx * metersPerPixel;
  camera.target[0] += right[0] * across + forward[0] * along;
  camera.target[1] += right[1] * across + forward[1] * along;
}

/** A square of ground: its north-west corner and the length of its side, in world meters. */
export interface Bounds {
  west: number;
  north: number;
  side: number;
}

/** Ground height in meters at a world position, or undefined where none is known. */
export type GroundHeight = (x: number, y: number) => number | undefined;

/** How far above the ground the camera is kept, in meters. */
export const CAMERA_CLEARANCE = 10;

/**
 * Keeps the camera on the terrain after it has moved: the target stays
 * inside `bounds` and sits on the ground, and the camera itself is lifted
 * until it is clear of the ground under it. Where the ground is not known
 * yet, heights are left as they are.
 */
export function settleOnGround(camera: OrbitCamera, bounds: Bounds, ground: GroundHeight): void {
  camera.target[0] = clamp(camera.target[0], bounds.west, bounds.west + bounds.side);
  camera.target[1] = clamp(camera.target[1], bounds.north - bounds.side, bounds.north);
  camera.target[2] = ground(camera.target[0], camera.target[1]) ?? camera.target[2];

  // A ridge between the camera and its target would put the camera inside
  // the mountain. Raising the angle swings it up and over.
  const step = 1 * DEGREES;
  for (;;) {
    const [x, y, z] = cameraPosition(camera);
    const below = ground(x, y);
    if (below === undefined || z >= below + CAMERA_CLEARANCE) return;
    if (camera.elevation >= MAX_ELEVATION) return;
    camera.elevation = Math.min(camera.elevation + step, MAX_ELEVATION);
  }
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
 * Depth is reversed and has no far plane: 1 at the near plane, falling
 * toward 0 with distance. See DEPTH_FORMAT in gpu/targets.ts for why.
 */
export function viewProjection(camera: OrbitCamera, aspect: number, out?: Mat4): Mat4 {
  // The near plane follows the distance, so a close look does not clip the
  // ground and a far look does not waste precision in front of the camera.
  const near = camera.distance * 0.01;
  const projection = mat4.perspectiveReverseZ(camera.fovY, aspect, near);
  const view = mat4.lookAt(cameraPosition(camera), camera.target, UP);
  return mat4.multiply(projection, view, out);
}
