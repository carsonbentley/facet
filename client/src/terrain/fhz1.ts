// Reads one horizon file in the FHZ1 format of ADR 015: a 20-byte header,
// then one byte for each direction at each place of a square grid on a
// terrain tile, saying how high the skyline stands there. Written from the
// table of bytes in docs/architecture/pipelines/horizons.md and not from
// the pipeline's code, so the two cannot share a mistake unnoticed.

import { unwrapTile } from "./fht1";

const HEADER_BYTES = 20;
const MAGIC = [0x46, 0x48, 0x5a, 0x31]; // "FHZ1"

/** The skylines around the places of one terrain tile. */
export interface Skylines {
  /** Places along each side. The first and the last are on the tile's edges. */
  places: number;
  /** How many directions each place has a skyline for. */
  directions: number;
  /** The first direction, in degrees clockwise from grid north. */
  firstBearing: number;
  /** Degrees from one direction to the next. */
  bearingStep: number;
  /** Degrees of skyline above level for each stored unit. */
  angleStep: number;
  /**
   * The skylines in stored units, a direction at a time. Inside a
   * direction, row by row from the north-west place. 0 is a level skyline
   * or one below level, 255 the most a byte holds.
   */
  stored: Uint8Array;
}

/**
 * What the terrain shader takes a horizon map to be (`sun_showing` in
 * terrain.wgsl): the directions and the step of a byte are written into it
 * as constants. They are ADR 015's, and the first bake's.
 */
export const HORIZON_DIRECTIONS = 23;
export const HORIZON_FIRST_BEARING = 56.25;
export const HORIZON_BEARING_STEP = 11.25;
/** Degrees of skyline a stored 255 stands for. */
export const HORIZON_DEGREES = 75;

/** Decodes a horizon file's bytes, after any compression has been removed. */
export function decodeSkylines(bytes: Uint8Array): Skylines {
  if (bytes.byteLength < HEADER_BYTES || !MAGIC.every((byte, at) => bytes[at] === byte)) {
    throw new Error("Not a horizon file: the file does not start with FHZ1");
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, HEADER_BYTES);
  const places = header.getUint16(4, true);
  const directions = header.getUint8(6);
  if (header.getUint8(7) !== 0) throw new Error("Not a horizon file: byte 7 is not zero");
  const count = places * places;
  if (bytes.byteLength !== HEADER_BYTES + directions * count) {
    throw new Error(
      `${directions} directions at ${places} by ${places} places cannot be ${bytes.byteLength} bytes long`,
    );
  }

  const stored = new Uint8Array(directions * count);
  // What each place differs by from the place to its west, in the direction
  // before. The file holds how that has changed in this direction.
  const fromWest = new Uint8Array(count);
  let next = HEADER_BYTES;
  let out = 0;
  for (let direction = 0; direction < directions; direction++) {
    for (let row = 0, place = 0; row < places; row++) {
      // West of a row's first place counts as zero.
      let skyline = 0;
      for (let column = 0; column < places; column++, place++) {
        const folded = bytes[next++] as number;
        // Undo the sign fold: even values were positive, odd ones negative.
        const residual = (folded >>> 1) ^ -(folded & 1);
        const step = ((fromWest[place] as number) + residual) & 0xff;
        fromWest[place] = step;
        skyline = (skyline + step) & 0xff;
        stored[out++] = skyline;
      }
    }
  }
  return {
    places,
    directions,
    firstBearing: header.getFloat32(8, true),
    bearingStep: header.getFloat32(12, true),
    angleStep: header.getFloat32(16, true),
    stored,
  };
}

/** Why the terrain shader cannot read these skylines, or nothing if it can. */
export function unreadable(skylines: Skylines): string | undefined {
  const { directions, firstBearing, bearingStep, angleStep } = skylines;
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-4;
  if (directions !== HORIZON_DIRECTIONS) return `${directions} directions`;
  if (!near(firstBearing, HORIZON_FIRST_BEARING)) return `a first bearing of ${firstBearing}`;
  if (!near(bearingStep, HORIZON_BEARING_STEP)) return `${bearingStep} degrees between directions`;
  if (!near(angleStep * 255, HORIZON_DEGREES)) return `${angleStep} degrees to a stored unit`;
  return undefined;
}

/** Directions a layer of a horizon texture holds: the four bytes of a texel. */
export const DIRECTIONS_A_LAYER = 4;

/** Layers of the texture that holds so many directions. */
export function horizonLayers(directions: number): number {
  return Math.ceil(directions / DIRECTIONS_A_LAYER);
}

/** Bytes a horizon map of `places` a side takes on the GPU. 399,384 for a published one. */
export function horizonBytes(places: number, directions = HORIZON_DIRECTIONS): number {
  return places * places * DIRECTIONS_A_LAYER * horizonLayers(directions);
}

/**
 * The skylines as a texture holds them: layers of four bytes a place, so
 * that direction d is byte d % 4 of layer d / 4 (rounded down). Bytes past
 * the last direction are 0.
 */
export function horizonTexels(skylines: Skylines): Uint8Array<ArrayBuffer> {
  const { places, directions, stored } = skylines;
  const count = places * places;
  const texels = new Uint8Array(horizonBytes(places, directions));
  for (let direction = 0; direction < directions; direction++) {
    const from = direction * count;
    const layer = Math.floor(direction / DIRECTIONS_A_LAYER) * count * DIRECTIONS_A_LAYER;
    const to = layer + (direction % DIRECTIONS_A_LAYER);
    for (let place = 0; place < count; place++) {
      texels[to + place * DIRECTIONS_A_LAYER] = stored[from + place] as number;
    }
  }
  return texels;
}

/**
 * How one horizon file is fetched and decoded. Aborting `signal` gives it
 * up: the promise then rejects.
 */
export type SkylineLoader = (url: string, signal?: AbortSignal) => Promise<Skylines>;

/**
 * Fetches and decodes one horizon file. The storage host removes the
 * file's compression on the way (`Content-Encoding: br`). A host that
 * cannot serves a gzip file as it is, as with terrain tiles, and the first
 * bytes say which happened.
 */
export const fetchSkylines: SkylineLoader = async (url, signal) => {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return decodeSkylines(await unwrapTile(await response.arrayBuffer()));
};
