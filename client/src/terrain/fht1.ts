// Reads one terrain tile in the FHT1 format of ADR 010: a 16-byte header,
// then 16-bit heights that were predicted from three neighbors, sign-folded
// and split into a low-byte plane and a high-byte plane.

const HEADER_BYTES = 16;
const MAGIC = [0x46, 0x48, 0x54, 0x31]; // "FHT1"
const GZIP_MAGIC = [0x1f, 0x8b];
/** The stored value that means "no data here". The same as heightmap.ts's NO_DATA. */
const NO_DATA = 0xffff;

export interface DecodedTile {
  /** Samples along each side. */
  size: number;
  /** The height of a stored 0, in meters. */
  base: number;
  /** Meters per stored unit: the tile's height resolution. */
  step: number;
  /**
   * Heights as whole steps above the base, row by row from the north-west
   * corner, as the file holds them. 65,535 where there is no data.
   */
  stored: Uint16Array;
  /** Lowest and highest height in the tile, in meters. */
  minHeight: number;
  maxHeight: number;
  /** How many samples have no data. */
  missing: number;
}

function startsWith(bytes: Uint8Array, magic: number[]): boolean {
  return magic.every((byte, i) => bytes[i] === byte);
}

/**
 * Removes the compression a tile was stored with, if the host has not.
 *
 * A host that sends `Content-Encoding` (brotli on the storage host) hands
 * the page plain tile bytes. A host that cannot (GitHub Pages) serves the
 * gzip file as it is. The first bytes say which happened.
 */
export async function unwrapTile(data: ArrayBuffer): Promise<Uint8Array> {
  const bytes = new Uint8Array(data);
  if (!startsWith(bytes, GZIP_MAGIC)) return bytes;
  const unpacked = new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(unpacked).arrayBuffer());
}

/** Samples as a file holds them, unpacked. */
export interface UnpackedSamples {
  /** Row by row from the north-west corner. 65,535 where there is no data. */
  stored: Uint16Array;
  /** The least and greatest sample that has data: 65,535 and 0 if none has. */
  least: number;
  most: number;
  /** How many samples have no data. */
  missing: number;
}

/**
 * Undoes the packing a terrain tile and a conditions grid share (ADR 010,
 * ADR 028): `low` and `high` are the two byte planes of the folded
 * residuals of `columns` by `rows` samples.
 */
export function unpackSamples(
  low: Uint8Array,
  high: Uint8Array,
  columns: number,
  rows: number,
): UnpackedSamples {
  const values = new Uint16Array(columns * rows);
  // The stored values of the row above. The predictor was
  // value - west - north + northwest, so adding back the running sum of this
  // row's residuals and the finished value above restores each one.
  const above = new Uint16Array(columns);
  let least = NO_DATA;
  let most = 0;
  let missing = 0;
  for (let row = 0, i = 0; row < rows; row++) {
    let alongRow = 0;
    for (let column = 0; column < columns; column++, i++) {
      const folded = (low[i] as number) | ((high[i] as number) << 8);
      // Undo the sign fold: even values were positive, odd ones negative.
      const residual = (folded >>> 1) ^ -(folded & 1);
      alongRow = (alongRow + residual) & 0xffff;
      const stored = (alongRow + (above[column] as number)) & 0xffff;
      above[column] = stored;
      values[i] = stored;
      if (stored === NO_DATA) {
        missing++;
        continue;
      }
      if (stored < least) least = stored;
      if (stored > most) most = stored;
    }
  }
  return { stored: values, least, most, missing };
}

/** Decodes a tile's bytes, after any compression has been removed. */
export function decodeTile(bytes: Uint8Array): DecodedTile {
  if (bytes.byteLength < HEADER_BYTES || !startsWith(bytes, MAGIC)) {
    throw new Error("Not a terrain tile: the file does not start with FHT1");
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, HEADER_BYTES);
  const base = header.getFloat32(4, true);
  const step = header.getFloat32(8, true);
  const size = header.getUint16(12, true);
  const count = size * size;
  if (bytes.byteLength !== HEADER_BYTES + 2 * count) {
    throw new Error(`A ${size} by ${size} tile cannot be ${bytes.byteLength} bytes long`);
  }

  const { stored, least, most, missing } = unpackSamples(
    bytes.subarray(HEADER_BYTES, HEADER_BYTES + count),
    bytes.subarray(HEADER_BYTES + count),
    size,
    size,
  );
  // Rounded to 32 bits, which is what the GPU works the heights out in.
  const none = missing === count;
  const minHeight = none ? Infinity : Math.fround(base + least * step);
  const maxHeight = none ? -Infinity : Math.fround(base + most * step);
  return { size, base, step, stored, minHeight, maxHeight, missing };
}

/**
 * Fetches one tile's file and decodes it. Runs on the page and in the
 * decode worker alike. Aborting `signal` stops the download.
 */
export async function fetchTile(url: string, signal?: AbortSignal): Promise<DecodedTile> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return decodeTile(await unwrapTile(await response.arrayBuffer()));
}
