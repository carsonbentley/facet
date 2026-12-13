// Small helpers for reading a rendered frame: pixel lookup, coverage, and a
// PNG writer so a failing test leaves a picture to look at.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { crc32, deflateSync } from "node:zlib";

/** The renderer's clear color as 8-bit RGB. */
export const BACKGROUND = [11, 15, 20];

/** RGBA of the pixel that contains the point (x, y), in pixels from the top left. */
export function pixelAt(frame, x, y) {
  const column = Math.min(frame.width - 1, Math.max(0, Math.floor(x)));
  const row = Math.min(frame.height - 1, Math.max(0, Math.floor(y)));
  const offset = (row * frame.width + column) * 4;
  return Array.from(frame.rgba.subarray(offset, offset + 4));
}

function isBackground(frame, offset) {
  return (
    frame.rgba[offset] === BACKGROUND[0] &&
    frame.rgba[offset + 1] === BACKGROUND[1] &&
    frame.rgba[offset + 2] === BACKGROUND[2]
  );
}

/**
 * The part of the frame that is not background: its share of all pixels and
 * the average position of those pixels (pixel centers, from the top left).
 */
export function coverage(frame) {
  let count = 0;
  let sumX = 0;
  let sumY = 0;
  for (let row = 0; row < frame.height; row++) {
    for (let column = 0; column < frame.width; column++) {
      if (isBackground(frame, (row * frame.width + column) * 4)) continue;
      count++;
      sumX += column + 0.5;
      sumY += row + 0.5;
    }
  }
  return {
    fraction: count / (frame.width * frame.height),
    centroid: count > 0 ? [sumX / count, sumY / count] : null,
  };
}

/**
 * Where a world point lands in the frame, in pixels from the top left.
 * The matrix is column-major, exactly as it was sent to the shader.
 */
export function project(frame, [x, y, z]) {
  const m = frame.viewProjection;
  const clipX = m[0] * x + m[4] * y + m[8] * z + m[12];
  const clipY = m[1] * x + m[5] * y + m[9] * z + m[13];
  const clipW = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [(clipX / clipW / 2 + 0.5) * frame.width, (0.5 - clipY / clipW / 2) * frame.height];
}

/** Area of a triangle given three points in pixels. */
export function triangleArea([a, b, c]) {
  return Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1])) / 2;
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

/** Saves the frame as an 8-bit RGBA PNG. */
export function writePng(frame, path) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(frame.width, 0);
  header.writeUInt32BE(frame.height, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits per channel, RGBA, no interlace

  const rowBytes = frame.width * 4;
  const raw = Buffer.alloc((rowBytes + 1) * frame.height); // each row starts with filter 0
  for (let row = 0; row < frame.height; row++) {
    frame.rgba.copy(raw, row * (rowBytes + 1) + 1, row * rowBytes, (row + 1) * rowBytes);
  }

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", header),
      pngChunk("IDAT", deflateSync(raw)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}
