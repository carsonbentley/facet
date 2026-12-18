// Picture test: a layer with a picture of its own for each tile, the part
// of the layer contract (ADR 012) that runs, snow and wind are built on.
// Draws a real tile in headless Chrome with a test layer that shows its
// picture as it is, and checks each pixel against where the picture says
// its ground lies.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { callProbe, loadTerrain, openHarness } from "./browser.mjs";
import { castRayAt, colorDistance } from "./checks.mjs";
import { pixelAt, rayThrough, writePng } from "./image.mjs";

const WIDTH = 384;
const HEIGHT = 256;
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;
/** The real tile the render test draws: 512 m of ground at Alta. */
const TILE_NAME = "alta-dev/0/49/184";
/** Pixels of a picture's side. Each texel is 8 m of the tile's ground. */
const SIZE = 64;

// The picture: its west half red, its south-east quarter half-clear blue,
// and of its north-east quarter the west half clear and the east half gray.
const RED = { x: 0, y: 0, width: 0.5, height: 1, color: "rgb(255 0 0)" };
const BLUE = { x: 0.5, y: 0.5, width: 0.5, height: 0.5, color: "rgb(0 0 255 / 0.5)" };
const GRAY = { x: 0.75, y: 0, width: 0.25, height: 0.5, color: "rgb(128 128 128)" };
const PICTURE = [RED, BLUE, GRAY];
/** What a canvas keeps of the blue's cover, in its 8 bits. */
const BLUE_COVER = 128 / 255;

/** From high in the south, so all four quarters of the tile are in view. */
const CAMERA = { azimuth: Math.PI, elevation: (65 * Math.PI) / 180 };

let harness;
let tile;

before(async () => {
  harness = await openHarness();
  tile = await loadTerrain(harness.page, TILE_NAME);
});

after(async () => {
  await harness?.close();
});

async function draw(name, rects, options = {}) {
  const frame = await callProbe(harness.page, "renderPainted", TILE_NAME, WIDTH, HEIGHT, rects, {
    size: SIZE,
    camera: CAMERA,
    ...options,
  });
  const decoded = { ...frame, rgba: Buffer.from(frame.rgba, "base64") };
  writePng(decoded, `${OUTPUT_DIR}${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  assert.deepEqual(frame.shaderErrors, [], "the shader did not compile");
  return decoded;
}

const toLinear = (value) => {
  const encoded = value / 255;
  return encoded <= 0.04045 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
};
const toSrgb8 = (linear) =>
  Math.round(255 * (linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055));

/**
 * Every 8th pixel that shows ground well inside one part of the picture:
 * where it is on the tile as shares east and south of the north-west
 * corner, and its color in both frames.
 */
function pixelsByPlace(frame, plain) {
  const reach = (tile.size - 1) * tile.spacing;
  // Half a texel of blending either side of a border, and a pixel's width.
  const margin = 1.5 / SIZE;
  const found = [];
  for (let row = 4; row < HEIGHT; row += 8) {
    for (let column = 4; column < WIDTH; column += 8) {
      const hit = castRayAt([tile], frame.eye, rayThrough(frame, column + 0.5, row + 0.5));
      if (!hit) continue;
      const east = (hit.point[0] - tile.west) / reach;
      const south = (tile.north - hit.point[1]) / reach;
      const clear = (value) =>
        [0, 0.5, 0.75, 1].every((border) => Math.abs(value - border) > margin);
      if (!clear(east) || !clear(south)) continue;
      found.push({
        column,
        row,
        east,
        south,
        drawn: pixelAt(frame, column, row).slice(0, 3),
        ground: pixelAt(plain, column, row).slice(0, 3),
      });
    }
  }
  return found;
}

test("a tile's picture lies on its ground where the picture says, as strongly as it covers", async () => {
  const plain = await draw("picture-none", null);
  const frame = await draw("picture-stamp", PICTURE);
  assert.equal(frame.painted, 1, "the picture was not made once");

  const counts = { red: 0, blue: 0, gray: 0, clear: 0 };
  for (const { column, row, east, south, drawn, ground } of pixelsByPlace(frame, plain)) {
    let expected = ground;
    let part = "clear";
    if (east < 0.5) {
      expected = [255, 0, 0];
      part = "red";
    } else if (south > 0.5) {
      const blue = [0, 0, 1];
      expected = ground.map((value, channel) =>
        toSrgb8(toLinear(value) + (blue[channel] - toLinear(value)) * BLUE_COVER),
      );
      part = "blue";
    } else if (east > 0.75) {
      // A color that is neither black nor full: the picture's numbers are
      // sRGB, and so is the frame, so it comes out as it went in.
      expected = [128, 128, 128];
      part = "gray";
    }
    counts[part] += 1;
    assert.ok(
      colorDistance(drawn, expected) <= 3,
      `pixel (${column}, ${row}) in the ${part} part: drawn ${drawn}, expected ${expected}`,
    );
  }
  for (const [part, count] of Object.entries(counts)) {
    assert.ok(count >= 20, `only ${count} pixels of the ${part} part were compared`);
  }
});

test("the layer's strength thins its picture", async () => {
  const plain = await draw("picture-none", null);
  const frame = await draw("picture-stamp-half", [RED], { strength: 0.5 });
  let compared = 0;
  for (const { column, row, east, drawn, ground } of pixelsByPlace(frame, plain)) {
    if (east > 0.5) continue;
    const red = [1, 0, 0];
    const expected = ground.map((value, channel) =>
      toSrgb8(toLinear(value) + (red[channel] - toLinear(value)) * 0.5),
    );
    compared += 1;
    assert.ok(
      colorDistance(drawn, expected) <= 3,
      `pixel (${column}, ${row}): drawn ${drawn}, expected ${expected}`,
    );
  }
  assert.ok(compared >= 40, `only ${compared} pixels were compared`);
});

test("a tile with no picture is drawn as if the layer were off", async () => {
  const plain = await draw("picture-none", null);
  const off = await draw("picture-off", PICTURE, { strength: 0 });
  assert.equal(plain.painted, 0);
  assert.ok(plain.rgba.equals(off.rgba), "the two frames differ");
  assert.equal(
    plain.gpuBytes,
    plain.bareBytes,
    "a tile with no picture holds more than a bare tile",
  );
});

test("a picture is counted in the tile's memory, freed with the tile and made again", async () => {
  const frame = await draw("picture-again", PICTURE, { again: true });
  assert.equal(frame.gpuBytes, frame.bareBytes + SIZE * SIZE * 4);
  assert.equal(frame.freed, 0, "releasing the tile left something on the GPU");
  assert.equal(frame.painted, 2, "the picture was not made again after the tile was released");
  const once = await draw("picture-stamp", PICTURE);
  assert.ok(frame.rgba.equals(once.rgba), "the tile looks different the second time");
});
