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

/** A 4x4 column-major matrix times the point (x, y, z, 1), divided by w. */
function transformPoint(m, [x, y, z]) {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [
    (m[0] * x + m[4] * y + m[8] * z + m[12]) / w,
    (m[1] * x + m[5] * y + m[9] * z + m[13]) / w,
    (m[2] * x + m[6] * y + m[10] * z + m[14]) / w,
  ];
}

/**
 * Where a world point lands in the frame: x and y in pixels from the top
 * left, and the depth-buffer value it should have. The matrix is the one
 * that was sent to the shader.
 */
export function project(frame, point) {
  const [x, y, depth] = transformPoint(frame.viewProjection, point);
  return [(x / 2 + 0.5) * frame.width, (0.5 - y / 2) * frame.height, depth];
}

/** The direction, from the camera, of the ray through a point in the frame (in pixels). */
export function rayThrough(frame, x, y) {
  const ndc = [(x / frame.width) * 2 - 1, 1 - (y / frame.height) * 2, 0.5];
  const point = transformPoint(frame.inverseViewProjection, ndc);
  const direction = [point[0] - frame.eye[0], point[1] - frame.eye[1], point[2] - frame.eye[2]];
  const length = Math.hypot(...direction);
  return direction.map((value) => value / length);
}

/** The depth-buffer value of the pixel at a column and row. */
export function depthAt(frame, column, row) {
  return frame.depth[row * frame.width + column];
}

/**
 * The world point drawn at the center of a pixel, from the depth buffer,
 * or null where the pixel shows sky.
 */
export function groundAt(frame, column, row) {
  const depth = depthAt(frame, column, row);
  if (depth === 0) return null;
  const ndc = [((column + 0.5) / frame.width) * 2 - 1, 1 - ((row + 0.5) / frame.height) * 2, depth];
  return transformPoint(frame.inverseViewProjection, ndc);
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
