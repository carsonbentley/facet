// Tests cast shadows (ADR 015): the reader of horizon files, the lookup in
// the shader, which map each tile reads, and the shadows of real ground at
// Alta on a December day. Everything goes through the app's own code in
// headless Chrome. The horizon files under test/fixtures/horizons are the
// first bake's, for the tiles of the Alta test area. Run with `npm test`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  callProbe,
  loadTerrain,
  openHarness,
  pyramidInfo,
  pyramidTile,
  renderPyramid,
  renderShadowed,
} from "./browser.mjs";
import { compareShading, correlation } from "./checks.mjs";
import {
  flatSkylines,
  mapOf,
  readHorizonFile,
  skylineToward,
  sunShowing,
  SUN_WIDTH,
} from "./horizon.mjs";
import { pixelAt, writePng } from "./image.mjs";
import { morphed, shadedSlopeAt } from "./morph.mjs";
import { castRay, heightAt } from "./raycast.mjs";
import { toUtm12 } from "./utm.mjs";

const NAME = "alta-dev";
const PYRAMID_DIR = new URL(`../public/tiles/${NAME}/`, import.meta.url);
const HORIZON_DIR = new URL("./fixtures/horizons/wasatch-2-1/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", PYRAMID_DIR), "utf8"));
const RANGE_MANIFEST = JSON.parse(
  readFileSync(
    new URL("../../pipeline/pyramid/results/wasatch-1/manifest.json", import.meta.url),
    "utf8",
  ),
);
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;
const DEGREES = Math.PI / 180;
const WIDTH = 384;
const HEIGHT = 256;
/** The app's FLOOR_BELOW (src/terrain/stream.ts). */
const FLOOR = manifest.minHeight - 0.1 * (manifest.maxHeight - manifest.minHeight);
/** What a horizon map of 129 places a side takes on the GPU: 23 directions in 6 layers of 4 bytes. */
const MAP_BYTES = 129 * 129 * 4 * 6;
/** A published file before compression: a 20-byte header and a byte for each of 23 directions at each place. */
const FILE_BYTES = 20 + 129 * 129 * 23;

let harness;
/** The test hills, as the app draws them. */
let hills;
/** What the app worked out from the test area's manifest. */
let info;
/** Horizon files as the tests' own reader reads them from disk, by "level/column/row". */
const maps = new Map();
/** Tiles as the app decoded them, by "level/column/row". */
const decoded = new Map();

before(async () => {
  harness = await openHarness();
  hills = await loadTerrain(harness.page);
  info = await pyramidInfo(harness.page, NAME);
});

after(async () => {
  await harness?.close();
});

function mapFromDisk(key) {
  if (!maps.has(key)) {
    maps.set(key, readHorizonFile(gunzipSync(readFileSync(new URL(`${key}.bin`, HORIZON_DIR)))));
  }
  return maps.get(key);
}

async function appTile(key) {
  if (!decoded.has(key)) decoded.set(key, await pyramidTile(harness.page, NAME, key));
  return decoded.get(key);
}

const fromBase64 = (text) => [...Buffer.from(text, "base64")];

// The file.

/** A horizon file's header. */
function header(places, directions, { letters = "FHZ1", seventh = 0 } = {}) {
  const bytes = Buffer.alloc(20);
  bytes.write(letters, 0, "ascii");
  bytes.writeUInt16LE(places, 4);
  bytes.writeUInt8(directions, 6);
  bytes.writeUInt8(seventh, 7);
  bytes.writeFloatLE(56.25, 8);
  bytes.writeFloatLE(11.25, 12);
  bytes.writeFloatLE(75 / 255, 16);
  return [...bytes];
}

test("a horizon file worked by hand from the text of the format reads back as it was meant", async () => {
  // Two places a side and two directions. The skylines, in stored units:
  //   first direction    10  12      second direction   11  12
  //                     250   3                          2 255
  // Each as its difference from the place to its west, nothing west of a row:
  //                      10   2                         11   1
  //                     250   9 (3 - 250 wraps)          2 253
  // The second direction as its difference from the first: 1, -1, 8 (2 - 250
  // wraps) and -12 (253 - 9 is 244, which is -12 in a byte).
  // Folded so that 0, -1, 1, -2 are 0, 1, 2, 3: 250 is -6 in a byte.
  const packed = [20, 4, 11, 18, 2, 1, 16, 23];
  const read = await callProbe(harness.page, "skylinesOf", [...header(2, 2), ...packed]);
  assert.equal(typeof read, "object", String(read));
  assert.deepEqual(fromBase64(read.stored), [10, 12, 250, 3, 11, 12, 2, 255]);
  assert.deepEqual(
    [read.places, read.directions, read.firstBearing, read.bearingStep],
    [2, 2, 56.25, 11.25],
  );
  assert.ok(Math.abs(read.angleStep * 255 - 75) < 1e-4);
  // As a texture holds them: four directions to a texel, one layer here.
  assert.deepEqual(
    fromBase64(read.texels),
    [10, 11, 0, 0, 12, 12, 0, 0, 250, 2, 0, 0, 3, 255, 0, 0],
  );
  // The tests' own reader agrees.
  assert.deepEqual(
    flatSkylines(readHorizonFile(Uint8Array.from([...header(2, 2), ...packed]))),
    [10, 12, 250, 3, 11, 12, 2, 255],
  );
  // Two directions are not what the shader is written for, and the renderer says so.
  assert.equal(read.unreadable, "2 directions");
});

test("a file that is cut short, of another kind or not as the shader expects is refused", async () => {
  const refused = (bytes) => callProbe(harness.page, "skylinesOf", bytes);
  assert.match(await refused([...header(2, 2), 1, 2, 3, 4, 5, 6, 7]), /cannot be 27 bytes long/);
  assert.match(await refused(header(2, 2).slice(0, 12)), /does not start with FHZ1/);
  assert.match(
    await refused([...header(2, 2, { letters: "FHT1" }), 1, 2, 3, 4, 5, 6, 7, 8]),
    /FHZ1/,
  );
  assert.match(
    await refused([...header(2, 2, { seventh: 1 }), 1, 2, 3, 4, 5, 6, 7, 8]),
    /byte 7 is not zero/,
  );

  const ours = { places: 3, directions: 23, firstBearing: 56.25, bearingStep: 11.25 };
  const mapError = (skylines) => callProbe(harness.page, "horizonMapError", skylines);
  assert.equal(await mapError({ ...ours, angleStep: 75 / 255 }), null);
  assert.match(await mapError({ ...ours, directions: 12, angleStep: 75 / 255 }), /12 directions/);
  assert.match(await mapError({ ...ours, firstBearing: 45, angleStep: 75 / 255 }), /bearing of 45/);
  assert.match(await mapError({ ...ours, bearingStep: 10, angleStep: 75 / 255 }), /10 degrees/);
  assert.match(await mapError({ ...ours, angleStep: 90 / 255 }), /to a stored unit/);
});

test("the app reads a published horizon file as the tests' own reader does", async () => {
  for (const key of ["2/13/45", "3/6/22", "8/0/0"]) {
    const read = await callProbe(harness.page, "fixtureSkylines", key);
    const ours = mapFromDisk(key);
    assert.equal(read.fileBytes, FILE_BYTES);
    assert.deepEqual(
      [read.places, read.directions, read.firstBearing, read.bearingStep],
      [129, 23, 56.25, 11.25],
    );
    assert.equal(read.unreadable, null);
    assert.equal(read.gpuBytes, MAP_BYTES);
    const stored = Buffer.from(read.stored, "base64");
    const expected = Buffer.from(flatSkylines(ours));
    assert.equal(stored.length, 129 * 129 * 23);
    assert.ok(stored.equals(expected), `${key}: the two readers differ`);
    // Real skylines, not a field of zeros: well above level somewhere, level somewhere.
    assert.ok(stored.some((value) => value > 60) && stored.includes(0), key);
    // Direction 9 of the place in the fourth row, third column, is byte 1 of layer 2 there.
    const texels = Buffer.from(read.texels, "base64");
    const place = 3 * 129 + 2;
    assert.equal(texels[2 * 129 * 129 * 4 + place * 4 + 1], ours.skylines[9][3][2]);
    // Reading a map is done on the page's thread when it lands, so it has to be quick.
    if (process.env.RENDER_TEST_VERBOSE) console.log(key, "read in", read.readMs, "ms");
    assert.ok(read.readMs < 30, `${key}: reading took ${read.readMs} ms`);
  }
});

test("a coarse tile's map holds every second place of the maps under it", () => {
  const coarse = mapFromDisk("3/6/22");
  // The level 2 tiles 12/44 and 13/45 are its north-west and south-east quarters.
  for (const [key, east, south] of [
    ["2/12/44", 0, 0],
    ["2/13/45", 64, 64],
  ]) {
    const fine = mapFromDisk(key);
    for (const direction of [0, 11, 22]) {
      for (const [row, column] of [
        [0, 0],
        [10, 64],
        [128, 128],
        [76, 2],
      ]) {
        assert.equal(
          coarse.skylines[direction][south + row / 2][east + column / 2],
          fine.skylines[direction][row][column],
          `${key} direction ${direction} place ${row}, ${column}`,
        );
      }
    }
  }
  // Two tiles side by side share the places on their common edge.
  const west = mapFromDisk("2/12/45");
  const east = mapFromDisk("2/13/45");
  for (let row = 0; row < 129; row += 16) {
    assert.equal(west.skylines[7][row][128], east.skylines[7][row][0]);
  }
});

// Which map a tile reads.

test("a tile reads its own map from 4 m samples up, and a part of the 4 m tile's below that", async () => {
  const parts = await callProbe(
    harness.page,
    "mapParts",
    [
      { level: 3, column: 6, row: 22 },
      { level: 2, column: 13, row: 45 },
      { level: 1, column: 25, row: 89 },
      { level: 0, column: 50, row: 179 },
      { level: 0, column: 55, row: 183 },
    ],
    2,
  );
  assert.deepEqual(parts, [
    { map: "3/6/22", part: [0, 0, 1] },
    { map: "2/13/45", part: [0, 0, 1] },
    { map: "2/12/44", part: [0.5, 0.5, 0.5] },
    { map: "2/12/44", part: [0.5, 0.75, 0.25] },
    { map: "2/13/45", part: [0.75, 0.75, 0.25] },
  ]);
  // The tests' own arithmetic says the same.
  assert.deepEqual(mapOf({ level: 0, column: 55, row: 183 }), {
    key: "2/13/45",
    east: 0.75,
    south: 0.75,
    scale: 0.25,
  });
});

test("horizon files are only read for the terrain they were walked over", async () => {
  const bake = {
    format: "facet-horizons/1",
    version: "alta-1",
    terrain: { version: manifest.version, tilesSha256: manifest.tilesSha256 },
    firstLevel: 2,
    tilePath: "{level}/{column}/{row}.bin",
    encoding: "FHZ1",
  };
  const ids = [
    { level: 2, column: 13, row: 45 },
    { level: 8, column: 0, row: 0 },
    // Finer than the first level with files, and a tile the terrain does not have.
    { level: 1, column: 25, row: 89 },
    { level: 2, column: 99, row: 45 },
  ];
  const source = await callProbe(harness.page, "horizonSource", bake, manifest, ids);
  assert.deepEqual(source, {
    firstLevel: 2,
    topLevel: 8,
    has: [true, true, false, false],
    urls: [
      "horizons/2/13/45.bin",
      "horizons/8/0/0.bin",
      "horizons/1/25/89.bin",
      "horizons/2/99/45.bin",
    ],
  });
  const other = { ...bake, terrain: { version: "wasatch-2", tilesSha256: "99df" } };
  assert.match(
    await callProbe(harness.page, "horizonSource", other, manifest, ids),
    /are of terrain wasatch-2, not of alta-dev/,
  );
  assert.match(
    await callProbe(harness.page, "horizonSource", { ...bake, encoding: "FHZ2" }, manifest, ids),
    /Unknown horizon format/,
  );
});

// The lookup in the shader, on the test hills with a made-up map.

/** A made-up map of 9 places a side: the skyline rises to the east and the south, and from one direction to the next. */
const MADE_UP_PLACES = 9;
function madeUpMap(skyline = (direction, row, column) => 10 * column + 6 * row + 3 * direction) {
  const skylines = [];
  for (let direction = 0; direction < 23; direction++) {
    const rows = [];
    for (let row = 0; row < MADE_UP_PLACES; row++) {
      const values = [];
      for (let column = 0; column < MADE_UP_PLACES; column++) {
        values.push(Math.min(255, Math.max(0, Math.round(skyline(direction, row, column)))));
      }
      rows.push(values);
    }
    skylines.push(rows);
  }
  return {
    places: MADE_UP_PLACES,
    directions: 23,
    firstBearing: 56.25,
    bearingStep: 11.25,
    angleStep: 75 / 255,
    skylines,
  };
}

/**
 * Draws the test hills from above with a made-up map and compares every
 * checked pixel with the shading model, lit by as much of the sun as the
 * tests' own lookup says shows there. Returns the comparison, with how
 * many compared pixels were in shade and how many in the sun.
 */
async function drawHills(
  name,
  map,
  sun,
  { part = [0, 0, 1], modelPart = part, model = true, edgeSlack = 0.02, ...shot } = {},
) {
  const terrain = hills;
  const frame = await renderShadowed(harness.page, { elevation: 89 * DEGREES }, WIDTH, HEIGHT, {
    sun,
    places: map.places,
    stored: flatSkylines(map),
    part,
    ...shot,
  });
  writePng(frame, `${OUTPUT_DIR}shadows-${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  const side = (terrain.size - 1) * terrain.spacing;
  const showingAt = ([x, y]) =>
    sunShowing(
      map,
      modelPart[0] + ((x - terrain.west) / side) * modelPart[2],
      modelPart[1] + ((terrain.north - y) / side) * modelPart[2],
      sun,
    );
  const compared = compareShading(frame, [terrain], terrain, undefined, {}, (_, center, found) => {
    if (!model) return frame.sunLight;
    const showing = found.map((hit) => showingAt(hit.point));
    // A pixel the edge of a shadow crosses is between the two.
    if (Math.max(...showing) - Math.min(...showing) > edgeSlack) return null;
    return Math.min(frame.sunLight, showingAt(center));
  });
  const shaded = compared.errors.filter((error) => error.sunLight === 0).length;
  const sunny = compared.errors.filter((error) => error.sunLight === 1).length;
  return { frame, ...compared, shaded, sunny };
}

function assertFitsModel(name, { errors }, least = 80) {
  assert.ok(errors.length >= least, `${name}: only ${errors.length} pixels were compared`);
  for (const { column, row, drawn, expected, off } of errors) {
    assert.ok(
      off <= 8,
      `${name}: pixel (${column}, ${row}) drawn ${drawn}, the model says ${expected}`,
    );
  }
}

test("ground whose skyline stands above the sun is drawn in the sky's light alone", async () => {
  const map = madeUpMap();
  // Between the sixth and the seventh direction, 24 degrees up: 82 stored
  // units, which the made-up skyline passes on a slanting line across the hills.
  const sun = { azimuth: 120 * DEGREES, elevation: 24 * DEGREES };
  const cast = await drawHills("made-up", map, sun);
  assertFitsModel("cast", cast);
  if (process.env.RENDER_TEST_VERBOSE) console.log("made-up", cast.shaded, cast.sunny);
  assert.ok(cast.shaded >= 25 && cast.sunny >= 25, `${cast.shaded} shaded, ${cast.sunny} sunny`);
  assert.equal(cast.frame.mapBytes, MADE_UP_PLACES * MADE_UP_PLACES * 4 * 6);

  // The same frame does not fit the model with no shadows, or with the map turned round.
  const worst = (compared) => Math.max(...compared.errors.map((error) => error.off));
  const unshaded = await drawHills("made-up", map, sun, { model: false });
  assert.ok(worst(unshaded) > 60, "the frame fits the model with no shadows");

  // With shadows not cast, or with no map given, every pixel is lit as before.
  for (const without of [{ cast: false }, { mapped: false }]) {
    const plain = await drawHills("made-up-plain", map, sun, { model: false, ...without });
    assertFitsModel(JSON.stringify(without), plain);
    assert.ok(plain.shaded === 0);
  }
});

test("the skyline is read toward the sun's bearing, between the two directions beside it", async () => {
  // A skyline that is 20 degrees in one direction and level in all the others.
  const toward = (lit) => madeUpMap((direction) => (direction === lit ? 68 : 0));
  const sun = (bearing) => ({ azimuth: bearing * DEGREES, elevation: 8 * DEGREES });
  // Direction 9 is at bearing 157.5. At that bearing the whole tile is in
  // shade, and a direction and a half away none of it is.
  for (const [bearing, shaded] of [
    [157.5, true],
    [140.625, false],
    [174.375, false],
    // Halfway to the next direction the skyline is 10 degrees: still above the sun.
    [163.125, true],
    // Four fifths of the way it is 4 degrees: under it.
    [166.5, false],
  ]) {
    const drawn = await drawHills(`bearing-${bearing}`, toward(9), sun(bearing));
    assertFitsModel(`bearing ${bearing}`, drawn);
    assert.ok(
      shaded ? drawn.sunny === 0 && drawn.shaded > 80 : drawn.shaded === 0 && drawn.sunny > 80,
      `bearing ${bearing}: ${drawn.shaded} shaded, ${drawn.sunny} sunny`,
    );
  }
  // Every direction is found in its own byte of its own layer.
  for (const direction of [0, 3, 4, 7, 13, 22]) {
    const bearing = 56.25 + 11.25 * direction;
    const own = await drawHills(`direction-${direction}`, toward(direction), sun(bearing));
    assert.ok(own.sunny === 0 && own.shaded > 80, `direction ${direction} is not in shade`);
    const beside = direction === 22 ? 21 : direction + 1;
    const other = await drawHills(`direction-${direction}`, toward(beside), sun(bearing));
    assert.ok(other.shaded === 0 && other.sunny > 80, `direction ${direction} reads ${beside}`);
  }
  // A sun past the last stored bearing reads the last direction, and one before the first the first.
  const past = await drawHills("past-last", toward(22), sun(310));
  assert.ok(past.sunny === 0 && past.shaded > 80);
  const early = await drawHills("before-first", toward(0), sun(50));
  assert.ok(early.sunny === 0 && early.shaded > 80);
});

test("a tile that reads part of a map reads the right part", async () => {
  const map = madeUpMap();
  const sun = { azimuth: 120 * DEGREES, elevation: 23 * DEGREES };
  // The south-east quarter of the quarter to its north-west, as a tile of
  // 1 m samples has it: where the made-up skyline passes the sun.
  const part = [0.25, 0.5, 0.25];
  const drawn = await drawHills("part", map, sun, { part });
  assertFitsModel("part", drawn);
  if (process.env.RENDER_TEST_VERBOSE) console.log("part", drawn.shaded, drawn.sunny);
  assert.ok(drawn.shaded >= 15 && drawn.sunny >= 15, `${drawn.shaded}, ${drawn.sunny}`);
  // Read as the whole map, or as another quarter of that quarter, the same frame would be far off.
  for (const modelPart of [
    [0, 0, 1],
    [0, 0.5, 0.25],
    [0.25, 0.25, 0.25],
    [0.25, 0.5, 0.5],
  ]) {
    const wrong = await drawHills("part", map, sun, { part, modelPart });
    const worst = Math.max(...wrong.errors.map((error) => error.off));
    assert.ok(worst > 45, `the frame fits part ${modelPart} as well`);
  }
});

test("a shadow's edge is as wide as the sun, and a level skyline changes nothing", async () => {
  // The skyline rises by one stored unit, 0.29 degrees, for each place to
  // the east: 2.35 degrees over the tile. The sun's half degree is then
  // about a fifth of the tile wide.
  const map = madeUpMap((direction, row, column) => 30 + column);
  const sun = { azimuth: 180 * DEGREES, elevation: ((34 * 75) / 255) * DEGREES };
  // No pixel is left out for being on the edge: the edge is what is looked at.
  const drawn = await drawHills("soft-edge", map, sun, { edgeSlack: 1 });
  assertFitsModel("soft edge", drawn);
  const partly = drawn.errors.filter(({ sunLight }) => sunLight > 0.2 && sunLight < 0.8);
  assert.ok(partly.length >= 8, `only ${partly.length} pixels are on the shadow's edge`);
  // Between full sun and full shade the light is the share of the sun that shows.
  const edge = sunShowing(map, 0.5, 0.5, sun);
  assert.ok(Math.abs(edge - 0.5) < 0.02, `the middle of the tile has ${edge} of the sun`);
  const widthInPlaces = SUN_WIDTH / (75 / 255);
  assert.ok(Math.abs(sunShowing(map, 0.5 - widthInPlaces / 16, 0.5, sun) - 1) < 0.02);
  assert.ok(sunShowing(map, 0.5 + widthInPlaces / 16, 0.5, sun) < 0.02);
  if (process.env.RENDER_TEST_VERBOSE)
    console.log("edge", drawn.shaded, partly.length, drawn.sunny);
  assert.ok(drawn.shaded > 15 && drawn.sunny > 15);

  // Over a level skyline the frame is the frame with no shadows cast, at
  // any height of the sun: also while the sun is crossing the horizon.
  const level = madeUpMap(() => 0);
  for (const elevation of [30, 0.1, -0.2, -3]) {
    const low = { azimuth: 240 * DEGREES, elevation: elevation * DEGREES };
    const cast = await drawHills(`level-${elevation}`, level, low, { model: false });
    const plain = await drawHills(`level-${elevation}-plain`, level, low, {
      model: false,
      cast: false,
    });
    assert.ok(cast.frame.rgba.equals(plain.frame.rgba), `the frames differ at ${elevation}`);
  }
});

// Real ground.

/** Where the middle of the test area is on the map grid, and on the ground. */
const MIDDLE = [
  (manifest.built.west + manifest.built.east) / 2,
  (manifest.built.south + manifest.built.north) / 2,
];
/** 21 December 2026 in mountain time, as UTC. */
const MORNING = Date.UTC(2026, 11, 21, 16, 0);
const NOON = Date.UTC(2026, 11, 21, 19, 25);

async function sunOver(moment) {
  const [{ sun, place }] = await callProbe(harness.page, "sunsOnGrid", moment, [MIDDLE]);
  return { sun, place };
}

/** How much of the sun the tests' own lookup says shows at a point of a drawn tile. */
function showingOn(tile, [x, y], sun) {
  const [level, column, row] = tile.key.split("/").map(Number);
  const map = mapOf({ level, column, row });
  const side = (tile.size - 1) * tile.spacing;
  return sunShowing(
    mapFromDisk(map.key),
    map.east + ((x - tile.west) / side) * map.scale,
    map.south + ((tile.north - y) / side) * map.scale,
    sun,
  );
}

/** Draws the test area with shadows cast for a sun, and compares it with the model and the tests' own lookup. */
async function drawAlta(name, camera, sun, options = {}) {
  const frame = await renderPyramid(harness.page, NAME, camera, WIDTH, HEIGHT, {
    sun,
    shadows: true,
    session: "shadows",
    ...options,
  });
  writePng(frame, `${OUTPUT_DIR}shadows-${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  assert.deepEqual(frame.failures, []);
  assert.equal(frame.waiting, 0);
  const tiles = await Promise.all(frame.drawn.map(appTile));
  const heightmaps = tiles.map((tile, i) =>
    morphed(tile, frame.eye, frame.fullDetailDistance, frame.coarseness[i], FLOOR),
  );
  const colorRange = { minHeight: manifest.minHeight, maxHeight: manifest.maxHeight };
  const slope = (heightmap, point) =>
    shadedSlopeAt(
      heightmap.decoded,
      point,
      frame.eye,
      frame.fullDetailDistance,
      heightmap.coarseness,
    );
  const compare = (lightAt) => compareShading(frame, heightmaps, colorRange, slope, {}, lightAt);
  const compared = compare((heightmap, center, found) => {
    const showing = found.map((hit) => showingOn(hit.heightmap, hit.point, sun));
    if (Math.max(...showing) - Math.min(...showing) > 0.02) return null;
    return Math.min(frame.sunLight, showingOn(heightmap, center, sun));
  });
  return { frame, tiles, heightmaps, compare, ...compared };
}

/** The middle and the nineteenth of twenty of how far the compared pixels are off. */
function spread(errors) {
  const offs = errors.map((error) => error.off).sort((a, b) => a - b);
  return { median: offs[Math.floor(offs.length / 2)], most: offs[Math.floor(offs.length * 0.95)] };
}

/** Close enough to draw tiles finer than 4 m samples. */
const CLOSE = { distance: 900 };

test("no horizon file is asked for until shadows are cast, and then one for each map the view reads", async () => {
  const session = "shadows asked";
  const { sun } = await sunOver(MORNING);
  const plain = await renderPyramid(harness.page, NAME, CLOSE, WIDTH, HEIGHT, {
    sun,
    session,
  });
  assert.deepEqual(plain.horizonsFetched, []);
  assert.equal(plain.memory.horizonMaps, 0);
  assert.equal(plain.memory.horizonBytes, 0);

  const cast = await renderPyramid(harness.page, NAME, CLOSE, WIDTH, HEIGHT, {
    sun,
    session,
    shadows: true,
  });
  assert.deepEqual(cast.errors, []);
  assert.deepEqual(cast.drawn, plain.drawn);
  assert.equal(cast.shadowsWaiting, 0);
  // The view draws tiles finer than 4 m, which share the 4 m tile's map.
  assert.ok(cast.drawn.some((key) => Number(key.split("/")[0]) < 2));
  const wanted = new Set(
    cast.drawn.map((key) => {
      const [level, column, row] = key.split("/").map(Number);
      return mapOf({ level, column, row }).key;
    }),
  );
  assert.deepEqual([...cast.horizonsFetched].sort(), [...wanted].sort());
  assert.ok(wanted.size < cast.drawn.length, `${wanted.size} maps for ${cast.drawn.length} tiles`);
  // The maps are counted with the tiles, against the same budget.
  assert.equal(cast.memory.horizonMaps, wanted.size);
  assert.equal(cast.memory.horizonBytes, wanted.size * MAP_BYTES);
  assert.equal(cast.memory.bytes, plain.memory.bytes + wanted.size * MAP_BYTES);
  assert.equal(cast.memory.inUseBytes, plain.memory.inUseBytes + wanted.size * MAP_BYTES);

  // The same view again asks for nothing more, and with shadows off again
  // the frame is the frame it was before.
  const again = await renderPyramid(harness.page, NAME, CLOSE, WIDTH, HEIGHT, {
    sun,
    session,
    shadows: true,
  });
  assert.deepEqual(again.horizonsFetched, cast.horizonsFetched);
  assert.ok(again.rgba.equals(cast.rgba));
  assert.ok(!cast.rgba.equals(plain.rgba), "the shadows changed nothing");
  const off = await renderPyramid(harness.page, NAME, CLOSE, WIDTH, HEIGHT, {
    sun,
    session,
  });
  assert.ok(off.rgba.equals(plain.rgba), "shadows were left on the ground");
  assert.deepEqual(off.horizonsFetched, cast.horizonsFetched);
});

test("on a December morning the ridge south of Little Cottonwood Canyon shades its floor, and by noon the shade is gone", async () => {
  const morning = await sunOver(MORNING);
  const noon = await sunOver(NOON);
  // Alta, by the app's own map of the grid: 40.6 north, 111.6 west.
  assert.ok(Math.abs(morning.place.latitude - 40.604) < 0.005, `${morning.place.latitude}`);
  assert.ok(Math.abs(morning.place.longitude + 111.651) < 0.005, `${morning.place.longitude}`);
  // Nine in the morning: the sun low in the south-east. 12:25: as high as it gets, due south.
  assert.ok(Math.abs(morning.sun.elevation / DEGREES - 12) < 2, `${morning.sun.elevation}`);
  assert.ok(Math.abs(morning.sun.azimuth / DEGREES - 134) < 3, `${morning.sun.azimuth}`);
  assert.ok(Math.abs(noon.sun.elevation / DEGREES - 26) < 0.5);
  assert.ok(Math.abs(noon.sun.azimuth / DEGREES - 180.3) < 1);

  // From straight above, over the canyon's north side a little north-east
  // of the middle of the test area, where the morning's shadow line runs.
  const [x, y, z] = info.camera.target;
  const camera = { target: [x + 500, y + 900, z], distance: 1200, elevation: 89 * DEGREES };
  const at9 = await drawAlta("alta-morning", camera, morning.sun);
  const at12 = await drawAlta("alta-noon", camera, noon.sun);

  for (const [name, drawn] of [
    ["morning", at9],
    ["noon", at12],
  ]) {
    // Every compared pixel is the color the shading model gives, with the
    // sun's light taken away where the tests' own reading of the files
    // says the ground is in shade.
    assert.ok(drawn.errors.length >= 150, `${name}: only ${drawn.errors.length} pixels compared`);
    const { median, most } = spread(drawn.errors);
    const together = correlation(drawn.drawnBrightness, drawn.expectedBrightness);
    if (process.env.RENDER_TEST_VERBOSE) console.log(name, { median, most, together });
    assert.ok(median <= 1, `${name}: half the pixels are more than ${median} steps off`);
    assert.ok(most <= 3, `${name}: one pixel in twenty is more than ${most} steps off`);
    assert.ok(together >= 0.998, `${name}: brightness follows the model only ${together}`);
  }
  // The morning frame does not fit the model with no shadows cast.
  const unshaded = at9.compare();
  assert.ok(spread(unshaded.errors).most > 40, "the morning fits the model with no shadows");

  // Ground that faces the sun and is dark all the same can only be in the
  // shade of other ground. Most of what faces the morning sun is: the
  // canyon's north side, under the ridge across from it.
  const facing = (errors, sunDirection) =>
    errors.filter(({ gradient }) => {
      const length = Math.hypot(gradient[0], gradient[1], 1);
      const normal = [-gradient[0] / length, -gradient[1] / length, 1 / length];
      return normal.reduce((sum, part, axis) => sum + part * sunDirection[axis], 0) > 0.15;
    });
  const share = (errors) => errors.filter((error) => error.sunLight === 0).length / errors.length;
  const faces9 = facing(at9.errors, at9.frame.sunDirection);
  const faces12 = facing(at12.errors, at12.frame.sunDirection);
  assert.ok(faces9.length >= 60 && faces12.length >= 100, `${faces9.length}, ${faces12.length}`);
  if (process.env.RENDER_TEST_VERBOSE) {
    console.log("shaded share of sun-facing ground", share(faces9), share(faces12));
    console.log("shaded share of all ground", share(at9.errors), share(at12.errors));
  }
  assert.ok(share(faces9) > 0.4, `${share(faces9)} of sun-facing ground is shaded at 9`);
  assert.ok(share(faces12) < 0.2, `${share(faces12)} of sun-facing ground is shaded at noon`);
  assert.ok(share(at9.errors) > 0.55 && share(at12.errors) < 0.35);

  // The same pixels in the two frames: where the shade has gone by noon
  // and the ground faces the noon sun, the frame is much brighter.
  const noonAt = new Map(at12.errors.map((error) => [`${error.column},${error.row}`, error]));
  let lifted = 0;
  for (const early of at9.errors) {
    const late = noonAt.get(`${early.column},${early.row}`);
    if (!late || early.sunLight !== 0 || late.sunLight !== 1) continue;
    if (!faces12.includes(late)) continue;
    const brightness = (frame) =>
      pixelAt(frame, early.column, early.row)
        .slice(0, 3)
        .reduce((sum, value) => sum + value, 0);
    assert.ok(
      brightness(at12.frame) > brightness(at9.frame) + 60,
      `pixel (${early.column}, ${early.row}) is no brighter at noon`,
    );
    lifted++;
  }
  assert.ok(lifted >= 40, `only ${lifted} pixels came out of the shade`);
});

test("what the files call shade is shade by a ray cast through the ground itself", async () => {
  // A third opinion that shares nothing with the bake: from points on the
  // ground, a ray toward the sun over the test area's own 16 m tile. The
  // files know ground beyond the test area, which the ray does not, so the
  // check runs one way: where the ray is stopped, the files say shade.
  const ground = await appTile("4/3/11");
  const { sun } = await sunOver(MORNING);
  const flat = Math.cos(sun.elevation);
  const toward = [
    flat * Math.sin(sun.azimuth),
    flat * Math.cos(sun.azimuth),
    Math.sin(sun.elevation),
  ];
  const { built } = manifest;
  const origin = info.worldOrigin;
  let stopped = 0;
  let agreed = 0;
  let open = 0;
  let openAndLit = 0;
  for (let northing = built.south + 200; northing < built.north - 200; northing += 120) {
    for (let easting = built.west + 200; easting < built.east - 200; easting += 120) {
      const x = easting - origin.easting;
      const y = northing - origin.northing;
      const height = heightAt(ground, x, y);
      if (height === null) continue;
      // The level 2 tile that holds the point, and the point's place in it.
      const side = 512 * 4;
      const column = Math.floor((easting - manifest.origin.easting) / side);
      const row = Math.floor((manifest.origin.northing - northing) / side);
      const map = mapFromDisk(`2/${column}/${row}`);
      const east = (easting - manifest.origin.easting - column * side) / side;
      const south = (manifest.origin.northing - northing - row * side) / side;
      const skyline = skylineToward(map, east, south, sun.azimuth);
      const margin = sun.elevation / DEGREES - skyline;
      // Lifted off the ground so the ray does not start inside its own slope.
      const hit = castRay(ground, [x, y, height + 3], toward, 12_000);
      if (hit) {
        stopped++;
        // Within a degree of the skyline the two may fall either side of a shadow's edge.
        if (margin < 1) agreed++;
      } else {
        open++;
        if (margin > -1) openAndLit++;
      }
    }
  }
  if (process.env.RENDER_TEST_VERBOSE) console.log({ stopped, agreed, open, openAndLit });
  assert.ok(stopped >= 300, `only ${stopped} rays were stopped by the ground`);
  assert.ok(agreed / stopped >= 0.97, `the files call ${agreed} of ${stopped} stopped rays shade`);
  // And most of what the ray finds open is lit in the files too: the rest
  // is in the shade of ground south and east of the test area.
  assert.ok(open >= 100 && openAndLit / open > 0.5, `${openAndLit} of ${open}`);
});

test("shadows meet across tile edges and across levels of detail", async () => {
  const { sun } = await sunOver(MORNING);
  // Low over the ground: 1 m tiles in front, coarser ones behind, each
  // reading its own map or a part of one.
  const camera = { distance: 1500, elevation: 12 * DEGREES, azimuth: 300 * DEGREES };
  const drawn = await drawAlta("alta-low", camera, sun);
  const levels = new Set(drawn.frame.drawn.map((key) => Number(key.split("/")[0])));
  assert.ok(levels.size >= 3 && levels.has(0), `levels ${[...levels]}`);
  assert.ok(drawn.errors.length >= 100, `only ${drawn.errors.length} pixels compared`);
  const { median, most } = spread(drawn.errors);
  if (process.env.RENDER_TEST_VERBOSE) console.log("low", { median, most });
  assert.ok(median <= 1 && most <= 4, `median ${median}, one in twenty ${most}`);
  const shaded = drawn.errors.filter((error) => error.sunLight === 0).length;
  const sunny = drawn.errors.filter((error) => error.sunLight === 1).length;
  assert.ok(shaded >= 30 && sunny >= 10, `${shaded} shaded, ${sunny} sunny`);
});

test("the light panel says which light it is on, and the sun is taken where the camera looks", async () => {
  const now = Date.UTC(2026, 11, 29, 19, 0);
  const { opened, after } = await callProbe(harness.page, "workLightPanel", now, [
    { real: true, date: "2026-12-21", minutes: 9 * 60 },
    { real: false },
  ]);
  assert.equal(opened.told.real, false);
  assert.deepEqual(after[0].told, { real: true, moment: MORNING });
  assert.deepEqual(after[1].told, { real: false, moment: MORNING });

  // The app's own map from the grid to latitude and longitude, against the
  // full conversion the tests have: at Alta, the middle of the box and its corners.
  const points = [
    MIDDLE,
    [442_000, 4_526_500],
    [418_000, 4_465_000],
    [466_000, 4_465_000],
    [418_000, 4_588_000],
    [466_000, 4_588_000],
  ];
  const suns = await callProbe(harness.page, "sunsOnGrid", MORNING, points);
  let furthest = 0;
  for (const [index, { place }] of suns.entries()) {
    const { easting, northing } = toUtm12(place);
    furthest = Math.max(
      furthest,
      Math.hypot(easting - points[index][0], northing - points[index][1]),
    );
  }
  if (process.env.RENDER_TEST_VERBOSE) console.log("furthest place is off by", furthest, "m");
  assert.ok(furthest < 150, `a place is ${furthest} m from where the grid has it`);
  // The sun differs over the box by a few tenths of a degree: the reason it is taken per view.
  const heights = suns.map(({ sun }) => sun.elevation / DEGREES);
  const spreadOverBox = Math.max(...heights) - Math.min(...heights);
  assert.ok(spreadOverBox > 0.3 && spreadOverBox < 1.5, `${spreadOverBox} degrees over the box`);
});

// The budgets.

test("a flight over the whole range stays inside the memory budget with the horizon maps counted", async () => {
  const { laptop, phone } = await callProbe(harness.page, "budgets", []);
  const path = [];
  // Out over the range and back, low enough to draw 1 m tiles in front.
  for (let step = 0; step <= 12; step++) {
    const along = step <= 6 ? step : 12 - step;
    path.push({
      target: [-6000 + along * 2000, -40_000 + along * 9000, 2200],
      distance: 1200 + 400 * (step % 3),
      elevation: (10 + 6 * (step % 4)) * DEGREES,
      azimuth: (20 + 25 * step) * DEGREES,
    });
  }
  const fly = (budget, shadows) =>
    callProbe(harness.page, "fly", RANGE_MANIFEST, {
      width: 2880,
      height: 1800,
      budget,
      path,
      roundsPerStep: 0,
      shadows,
    });
  const plain = await fly(laptop, false);
  const cast = await fly(laptop, true);
  assert.deepEqual(cast.faults, []);
  assert.equal(cast.mapBytes, MAP_BYTES);
  assert.equal(plain.horizonsFetched, 0);
  assert.ok(cast.horizonsFetched > 0);
  let mostMaps = 0;
  let mostShare = 0;
  let mostRead = 0;
  for (const [index, step] of cast.steps.entries()) {
    assert.equal(step.waiting, 0);
    assert.ok(step.bytes <= laptop, `view ${index} holds ${step.bytes} bytes`);
    assert.equal(step.horizonBytes, step.horizonMaps * MAP_BYTES);
    // The same tiles are drawn with shadows as without.
    assert.equal(step.drawn, plain.steps[index].drawn);
    mostMaps = Math.max(mostMaps, step.horizonMaps);
    assert.ok(step.horizonMapsInUse <= step.drawn, `view ${index} reads more maps than tiles`);
    mostRead = Math.max(mostRead, step.horizonMapsInUse);
    mostShare = Math.max(mostShare, (step.horizonMapsInUse * MAP_BYTES) / step.inUseBytes);
  }
  if (process.env.RENDER_TEST_VERBOSE) {
    console.log("maps held", mostMaps, "read", mostRead, "share of a view's bytes", mostShare);
    console.log(
      cast.steps.map((step) => [step.drawn, step.horizonMapsInUse, step.horizonMaps, step.bytes]),
    );
    console.log("files asked for", cast.horizonsFetched);
  }
  // Fewer maps than tiles, and a small part of what a view holds.
  assert.ok(mostRead > 5, `${mostRead} maps read`);
  assert.ok(mostShare < 0.12, `maps are ${mostShare} of a view's bytes`);
  // The maps of the views behind are kept for a while, and counted.
  assert.ok(mostMaps > mostRead);

  // On a phone's budget the maps that no tile on screen reads go before any tile does.
  const small = await fly(phone, true);
  assert.deepEqual(small.faults, []);
  for (const [index, step] of small.steps.entries()) {
    assert.ok(
      step.bytes <= phone || step.inUseBytes > phone,
      `view ${index} holds ${step.bytes} bytes and uses ${step.inUseBytes}`,
    );
  }
});
