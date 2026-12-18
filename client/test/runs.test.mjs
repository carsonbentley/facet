// Runs test: the runs layer, which draws ski runs and lifts into a picture
// for each tile (ADR 013). The lines here are made up for the test and lie
// on the real Alta test tiles: a straight run, a lift across it, and an
// open slope. They are given in map coordinates, as the resort pipeline's
// file gives them, and checked in the page's world, where frames are. Frames are drawn in headless Chrome and each checked pixel
// is turned back into its place on the ground.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import {
  callProbe,
  loadTerrain,
  openHarness,
  pyramidInfo,
  renderPyramid,
  renderTiles,
} from "./browser.mjs";
import { colorDistance } from "./checks.mjs";
import { groundAt, pixelAt, project, writePng } from "./image.mjs";
import { heightAt } from "./raycast.mjs";

const WIDTH = 512;
const HEIGHT = 384;
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;
const PYRAMID = "alta-dev";
/** A 1 m tile of the test pyramid: 512 m of ground at Alta. */
const TILE = "0/49/184";
/** Pixels along a side of a tile's picture of the runs. Also in src/layers/runs.ts. */
const PICTURE = 512;

// The layer's colors. Also in src/layers/runs.ts.
const EASY = [46, 160, 67];
const INTERMEDIATE = [31, 111, 235];
const LIFT = [207, 34, 46];
/** The color round a picked run. */
const PICKED = [255, 214, 10];
/** How much of an open slope's color covers the ground, as a canvas keeps it in 8 bits. */
const AREA_COVER = Math.round(0.3 * 255) / 255;

let harness;
let tile;
let lines;
let place;

before(async () => {
  harness = await openHarness();
  tile = await loadTerrain(harness.page, `${PYRAMID}/${TILE}`);
  const { west, north } = tile;
  place = {
    // The run goes straight south, far past the tile at both ends.
    runEast: west + 200,
    // The lift crosses it, west to east.
    liftNorth: north - 300,
    // The open slope is a square.
    area: { west: west + 300, east: west + 400, north: north - 80, south: north - 180 },
  };
  const { area } = place;
  lines = {
    format: "facet-resorts/1",
    credit: "made up for the test",
    resorts: [
      {
        name: "Test Hill",
        runs: [
          {
            osm: 1,
            name: "Straight Down",
            difficulty: "easy",
            area: false,
            // As the resort pipeline measures a run. The numbers are made up.
            stats: {
              length: 1800,
              top: 3100,
              bottom: 2700,
              fall: 400,
              pitch: 12.5,
              slope: 23.6,
              steepest: 37.4,
              aspect: "N",
            },
            line: [
              [place.runEast, north + 700],
              [place.runEast, north - 1100],
            ],
          },
          {
            osm: 2,
            name: "The Square",
            difficulty: "intermediate",
            area: true,
            line: [
              [area.west, area.north],
              [area.east, area.north],
              [area.east, area.south],
              [area.west, area.south],
              [area.west, area.north],
            ],
          },
        ],
        lifts: [
          {
            osm: 3,
            name: "Across",
            kind: "chair_lift",
            stats: { length: 470, top: 2950, bottom: 2890, rise: 60 },
            line: [
              [west + 20, place.liftNorth],
              [west + 490, place.liftNorth],
            ],
          },
        ],
      },
    ],
    outside: { runs: [], lifts: [] },
  };
  // The places above are in the page's world, where the tile is. The file
  // has them on the map: the world is measured from the pyramid's middle.
  const { worldOrigin } = await pyramidInfo(harness.page, PYRAMID);
  for (const { runs, lifts } of lines.resorts) {
    for (const { line } of [...runs, ...lifts]) {
      for (const point of line) {
        point[0] += worldOrigin.easting;
        point[1] += worldOrigin.northing;
      }
    }
  }
  assert.ok(worldOrigin.northing > 4_000_000, "the pyramid's world starts on the map's own zero");
});

after(async () => {
  await harness?.close();
});

/** From high in the south, over the middle of the tile, close enough that a pixel is under a meter. */
function overTile() {
  const middle = Math.floor(tile.size / 2);
  const height = tile.heights[middle * tile.size + middle];
  return {
    target: [tile.west + 256, tile.north - 256, height],
    distance: 800,
    azimuth: Math.PI,
    elevation: (70 * Math.PI) / 180,
  };
}

async function drawTile(name, options) {
  const frame = await renderTiles(harness.page, PYRAMID, [TILE], overTile(), WIDTH, HEIGHT, {
    morph: false,
    ...options,
  });
  writePng(frame, `${OUTPUT_DIR}${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  return frame;
}

const toLinear = (value) => {
  const encoded = value / 255;
  return encoded <= 0.04045 ? encoded / 12.92 : ((encoded + 0.055) / 1.055) ** 2.4;
};
const toSrgb8 = (linear) =>
  Math.round(255 * (linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055));

/** Every pixel of a frame that shows ground, with where that ground is. */
function* groundPixels(frame) {
  for (let row = 0; row < frame.height; row++) {
    for (let column = 0; column < frame.width; column++) {
      const point = groundAt(frame, column, row);
      if (point) yield { column, row, east: point[0], north: point[1] };
    }
  }
}

test("a run, a lift and an open slope are drawn where their lines lie", async () => {
  const plain = await drawTile("runs-tile-plain", {});
  const frame = await drawTile("runs-tile", { layers: { runs: 1 }, runs: lines });
  assert.deepEqual(frame.pictureBytes, [PICTURE * PICTURE * 4]);

  const { area } = place;
  const counts = { run: 0, lift: 0, slope: 0, bare: 0 };
  for (const { column, row, east, north } of groundPixels(frame)) {
    const drawn = pixelAt(frame, column, row).slice(0, 3);
    const ground = pixelAt(plain, column, row).slice(0, 3);
    const fromRun = Math.abs(east - place.runEast);
    const fromLift = Math.abs(north - place.liftNorth);
    const onLift = east > tile.west + 25 && east < tile.west + 485;
    // How far inside the open slope's outline, in meters. Negative outside.
    const inside = Math.min(
      east - area.west,
      area.east - east,
      area.north - north,
      north - area.south,
    );
    const where = `pixel (${column}, ${row}) at ${east.toFixed(1)} E, ${north.toFixed(1)} N`;
    if (fromRun < 0.5 && fromLift > 6) {
      // The middle of the run's line, 3 m across at this level.
      counts.run += 1;
      assert.ok(colorDistance(drawn, EASY) <= 24, `${where}, on the run: drawn ${drawn}`);
    } else if (fromLift < 0.3 && onLift && fromRun > 6) {
      counts.lift += 1;
      assert.ok(colorDistance(drawn, LIFT) <= 30, `${where}, on the lift: drawn ${drawn}`);
    } else if (inside > 5 && fromLift > 6) {
      counts.slope += 1;
      const expected = ground.map((value, channel) =>
        toSrgb8(toLinear(value) + (toLinear(INTERMEDIATE[channel]) - toLinear(value)) * AREA_COVER),
      );
      assert.ok(
        colorDistance(drawn, expected) <= 4,
        `${where}, in the open slope: drawn ${drawn}, expected ${expected}`,
      );
    } else if (fromRun > 6 && fromLift > 6 && inside < -6) {
      counts.bare += 1;
      assert.deepEqual(drawn, ground, `${where}, away from every line`);
    }
  }
  if (process.env.RENDER_TEST_VERBOSE) console.log(counts);
  assert.ok(counts.run >= 150, `only ${counts.run} pixels on the run were compared`);
  assert.ok(counts.lift >= 100, `only ${counts.lift} pixels on the lift were compared`);
  assert.ok(counts.slope >= 2000, `only ${counts.slope} pixels in the open slope were compared`);
  assert.ok(counts.bare >= 20000, `only ${counts.bare} pixels of bare ground were compared`);
});

test("a tile no run or lift comes near has no picture and is drawn as it was", async () => {
  const far = structuredClone(lines);
  for (const { runs, lifts } of far.resorts) {
    for (const { line } of [...runs, ...lifts]) for (const point of line) point[0] += 5000;
  }
  const plain = await drawTile("runs-tile-plain", {});
  const frame = await drawTile("runs-tile-far", { layers: { runs: 1 }, runs: far });
  assert.deepEqual(frame.pictureBytes, [0]);
  assert.ok(frame.rgba.equals(plain.rgba), "the two frames differ");
});

/** The pixel of a frame that shows the ground at a place on the map. */
function pixelOf(frame, east, north) {
  const [x, y] = project(frame, [east, north, heightAt(tile, east, north)]);
  return [x, y];
}

test("a click picks the run or lift under it, and bare ground and sky pick nothing", async () => {
  const frame = await drawTile("runs-tile", { layers: { runs: 1 }, runs: lines });
  const { area } = place;
  const onRun = pixelOf(frame, place.runEast, tile.north - 120);
  const onLift = pixelOf(frame, tile.west + 350, place.liftNorth);
  const inSlope = pixelOf(frame, (area.west + area.east) / 2, (area.north + area.south) / 2);
  const clicks = {
    onRun,
    // 6 pixels off the line is still a hit, and 14 is a miss.
    nearRun: [onRun[0] + 6, onRun[1]],
    offRun: [onRun[0] + 14, onRun[1]],
    onLift,
    inSlope,
    onSlopeEdge: pixelOf(frame, area.east, (area.north + area.south) / 2),
    bare: pixelOf(frame, tile.west + 60, tile.north - 60),
    sky: [5, 5],
  };
  const picked = await callProbe(
    harness.page,
    "pickOnTile",
    PYRAMID,
    TILE,
    lines,
    overTile(),
    WIDTH,
    HEIGHT,
    Object.values(clicks),
  );
  const byName = Object.fromEntries(
    Object.keys(clicks).map((name, index) => [name, picked[index]]),
  );
  assert.deepEqual(byName, {
    onRun: {
      osm: 1,
      says: "Straight Down. Easy run, Test Hill, 1.8 km, falls 400 m, ground 24° and 37° at its steepest, faces N",
    },
    nearRun: {
      osm: 1,
      says: "Straight Down. Easy run, Test Hill, 1.8 km, falls 400 m, ground 24° and 37° at its steepest, faces N",
    },
    offRun: null,
    onLift: { osm: 3, says: "Across. Chair lift, Test Hill, 470 m, rises 60 m to 2950 m" },
    inSlope: { osm: 2, says: "The Square. Intermediate open slope, Test Hill, 400 m" },
    onSlopeEdge: { osm: 2, says: "The Square. Intermediate open slope, Test Hill, 400 m" },
    bare: null,
    sky: null,
  });
});

test("a picked run has a bright color round it, and nothing else changes", async () => {
  const before = await drawTile("runs-tile", { layers: { runs: 1 }, runs: lines });
  const frame = await drawTile("runs-tile-picked", { layers: { runs: 1 }, runs: lines, picked: 1 });
  const counts = { round: 0, line: 0, same: 0 };
  for (const { column, row, east, north } of groundPixels(frame)) {
    const drawn = pixelAt(frame, column, row).slice(0, 3);
    const was = pixelAt(before, column, row).slice(0, 3);
    const fromRun = Math.abs(east - place.runEast);
    const fromLift = Math.abs(north - place.liftNorth);
    const where = `pixel (${column}, ${row}) at ${east.toFixed(1)} E, ${north.toFixed(1)} N`;
    if (fromLift < 8) continue;
    if (fromRun > 2.9 && fromRun < 3.5) {
      // Beside the 3 m line, in the middle of the 3 m of color either side of it.
      counts.round += 1;
      assert.ok(colorDistance(drawn, PICKED) <= 24, `${where}, beside the run: drawn ${drawn}`);
    } else if (fromRun < 0.5) {
      counts.line += 1;
      assert.ok(colorDistance(drawn, EASY) <= 24, `${where}, on the run: drawn ${drawn}`);
    } else if (fromRun > 8) {
      counts.same += 1;
      assert.deepEqual(drawn, was, `${where}, away from the run`);
    }
  }
  if (process.env.RENDER_TEST_VERBOSE) console.log(counts);
  assert.ok(counts.round >= 100, `only ${counts.round} pixels beside the run were compared`);
  assert.ok(counts.line >= 150, `only ${counts.line} pixels on the run were compared`);
  assert.ok(counts.same >= 50000, `only ${counts.same} pixels away from it were compared`);
});

/** Low over the run from the south: fine tiles near the camera and coarser ones up the valley. */
const valley = () => ({ ...overTile(), distance: 900, elevation: (22 * Math.PI) / 180 });

async function drawValley(name, options) {
  const frame = await renderPyramid(harness.page, PYRAMID, valley(), WIDTH, HEIGHT, {
    layers: { runs: 1 },
    ...options,
  });
  writePng(frame, `${OUTPUT_DIR}${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  assert.deepEqual(frame.failures, []);
  return frame;
}

test("the stream gives every tile its picture, and the run is one line across tiles of every level", async () => {
  const plain = await drawValley("runs-valley-plain", { session: "runs-none" });
  const frame = await drawValley("runs-valley", { session: "runs-first", runs: lines });
  const levels = new Set(frame.drawn.map((key) => key.split("/")[0]));
  assert.ok(levels.size >= 2, `the view drew tiles of only ${levels.size} level`);

  // Rows of the frame in which the run shows, and how far from its line
  // the ground of each green pixel is.
  const rows = new Set();
  let changed = 0;
  for (const { column, row, east, north } of groundPixels(frame)) {
    const drawn = pixelAt(frame, column, row).slice(0, 3);
    const ground = pixelAt(plain, column, row).slice(0, 3);
    if (colorDistance(drawn, ground) > 0) changed += 1;
    if (colorDistance(drawn, EASY) > 40) continue;
    const along = north < tile.north + 690 && north > tile.north - 1090;
    assert.ok(
      Math.abs(east - place.runEast) < 40 && along,
      `pixel (${column}, ${row}) is the run's green at ${east.toFixed(0)} E, ${north.toFixed(0)} N`,
    );
    rows.add(row);
  }
  assert.ok(changed > 0, "the frame is the one with no runs");
  // The run is 1,800 m long and crosses most of the view from top to bottom.
  const [top, bottom] = [Math.min(...rows), Math.max(...rows)];
  if (process.env.RENDER_TEST_VERBOSE) console.log({ top, bottom, rows: rows.size, changed });
  assert.ok(bottom - top >= 60, `the run shows over only ${bottom - top} rows`);
  assert.ok(
    rows.size >= 0.9 * (bottom - top + 1),
    `the run is broken: ${rows.size} rows of ${bottom - top + 1}`,
  );
});

test("lines that arrive after the tiles are drawn the same as lines that were there first", async () => {
  const first = await drawValley("runs-valley", { session: "runs-first", runs: lines });
  const late = await drawValley("runs-valley-late", {
    session: "runs-late",
    runs: lines,
    runsLate: true,
  });
  assert.deepEqual(late.drawn, first.drawn);
  assert.ok(late.rgba.equals(first.rgba), "the two frames differ");
});
