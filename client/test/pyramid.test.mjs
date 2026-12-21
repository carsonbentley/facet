// Tests the tile pyramid in the client: the manifest, the tile decoder, the
// choice of level of detail, streaming, and many tiles drawn in one frame.
// Everything goes through the app's own code in headless Chrome, with real
// fetches of the tiles under public/tiles. Run with `npm test`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  callProbe,
  openHarness,
  pyramidError,
  pyramidInfo,
  pyramidTile,
  renderPyramid,
  renderTiles,
} from "./browser.mjs";
import {
  assertDepthMatchesRayCast,
  castRayAt,
  compareShading,
  correlation,
  depthErrors,
  MAX_SPREAD,
} from "./checks.mjs";
import { decodeTile } from "./fht1.mjs";
import { heightAt } from "./raycast.mjs";
import { depthAt, project, rayThrough, writePng } from "./image.mjs";
import { easedCoarseness, morphed, shadedSlopeAt } from "./morph.mjs";
import { gridAt, WALL_COLOR } from "./shade.mjs";

const NAME = "alta-dev";
/** The whole range's manifest. Its 30,308 tiles are not kept in the repo, so flights over it use made-up ground. */
const RANGE_MANIFEST = JSON.parse(
  readFileSync(
    new URL("../../pipeline/pyramid/results/wasatch-1/manifest.json", import.meta.url),
    "utf8",
  ),
);
const PYRAMID_DIR = new URL(`../public/tiles/${NAME}/`, import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", PYRAMID_DIR), "utf8"));
const CELLS = manifest.tileSamples - 1;
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;
const WIDTH = 384;
const HEIGHT = 256;
const DEGREES = Math.PI / 180;
/** The app's MAX_CELL_PIXELS (src/terrain/select.ts): the widest a drawn cell may be on screen. */
const MAX_CELL_PIXELS = 2;
/** The app's FLOOR_BELOW (src/terrain/stream.ts): how far below the lowest ground the floor is, as a share of the height range. */
const FLOOR_BELOW = 0.1;
/** The height the walls that close the ground's edge go down to. */
const FLOOR = manifest.minHeight - FLOOR_BELOW * (manifest.maxHeight - manifest.minHeight);

let harness;
let info;
/** Tiles as the app decoded them, by "level/column/row". */
const decoded = new Map();

before(async () => {
  harness = await openHarness();
  info = await pyramidInfo(harness.page, NAME);
});

after(async () => {
  await harness?.close();
});

/** A tile's file decoded by the test's own decoder, straight from disk. */
function decodeFromDisk(key) {
  return decodeTile(gunzipSync(readFileSync(new URL(`${key}.bin`, PYRAMID_DIR))));
}

/** The app's heightmap for a tile, fetched once. */
async function appTile(key) {
  if (!decoded.has(key)) decoded.set(key, await pyramidTile(harness.page, NAME, key));
  return decoded.get(key);
}

/**
 * Draws a frame of the pyramid, saves it as a PNG, and returns it with the
 * ground it should show: the tiles it drew, each morphed on the CPU for the
 * frame's camera. `tiles` are the same tiles as they were decoded.
 */
async function draw(name, camera, options, [width, height] = [WIDTH, HEIGHT]) {
  const frame = await renderPyramid(harness.page, NAME, camera, width, height, options);
  writePng(frame, `${OUTPUT_DIR}pyramid-${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  const tiles = await Promise.all(frame.drawn.map(appTile));
  // A sample with no data stands on the floor, or at the lowest ground color if there are no walls.
  const floor = options?.walls === false ? manifest.minHeight : FLOOR;
  const heightmaps = tiles.map((tile, i) =>
    morphed(tile, frame.eye, frame.fullDetailDistance, frame.coarseness[i], floor),
  );
  return { frame, heightmaps, tiles };
}

/** Draws a frame of another pyramid than the test area's, at the size of the level-change frames, and saves it. */
async function drawOf(pyramid, name, camera, options) {
  const frame = await renderPyramid(harness.page, pyramid, camera, ...SEAM_SIZE, options);
  writePng(frame, `${OUTPUT_DIR}pyramid-${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  return frame;
}

const levelOf = (key) => Number(key.split("/")[0]);
const parse = (key) => key.split("/").map(Number);

/** Whether tile `a` covers ground that tile `b` also covers. */
function overlaps(a, b) {
  const [coarse, fine] = levelOf(a) >= levelOf(b) ? [a, b] : [b, a];
  const [level, column, row] = parse(coarse);
  const [fineLevel, fineColumn, fineRow] = parse(fine);
  const shift = level - fineLevel;
  return fineColumn >> shift === column && fineRow >> shift === row;
}

/** How wide one cell of a tile is on screen, in pixels, at the tile's nearest point. */
function cellPixels(heightmap, frame, fovY) {
  const side = (heightmap.size - 1) * heightmap.spacing;
  const low = [heightmap.west, heightmap.north - side, heightmap.minHeight];
  const high = [heightmap.west + side, heightmap.north, heightmap.maxHeight];
  const distance = Math.hypot(
    ...frame.eye.map((value, axis) => Math.max(low[axis] - value, 0, value - high[axis])),
  );
  return (heightmap.spacing * (frame.height / (2 * Math.tan(fovY / 2)))) / distance;
}

// The manifest and the decoder.

test("the world is measured from a whole-meter origin in the middle of the built area", () => {
  const { built } = manifest;
  const { easting, northing } = info.worldOrigin;
  assert.ok(Number.isInteger(easting) && Number.isInteger(northing));
  assert.ok(Math.abs(easting - (built.west + built.east) / 2) <= 0.5);
  assert.ok(Math.abs(northing - (built.south + built.north) / 2) <= 0.5);
  // The opening view frames the built area, not the far larger coarse tiles.
  assert.equal(info.extent.west, built.west - easting);
  assert.equal(info.extent.north, built.north - northing);
  const top = manifest.levels.at(-1);
  assert.deepEqual(
    info.roots,
    top.tiles.map(([column, row]) => `${top.level}/${column}/${row}`),
  );
});

test("the whole range opens on one canyon, and a small pyramid is framed whole", async () => {
  // Little Cottonwood Canyon's head, the app's OPENING_PLACE (src/terrain/view.ts).
  const place = { easting: 445_000, northing: 4_493_000, distance: 9_000 };
  const range = await callProbe(harness.page, "openingOf", RANGE_MANIFEST);
  assert.deepEqual(range.camera.target.slice(0, 2), [
    place.easting - range.worldOrigin.easting,
    place.northing - range.worldOrigin.northing,
  ]);
  assert.equal(range.camera.distance, place.distance);
  // Framed whole, the range would be seen from farther than the camera may go.
  assert.ok(range.whole.distance > 100_000);

  // The Alta test area holds the same place and is too small to need it.
  const { built } = manifest;
  assert.ok(place.easting > built.west && place.easting < built.east);
  assert.ok(place.northing > built.south && place.northing < built.north);
  const small = await callProbe(harness.page, "openingOf", manifest);
  assert.deepEqual(small.camera, small.whole);
});

test("on the whole range the target stays inside the built rectangle, not the square around it", async () => {
  const { built } = RANGE_MANIFEST;
  const targets = [
    [60_000, 0],
    [-60_000, 0],
    [0, 90_000],
    [0, -90_000],
  ];
  const { bounds, kept } = await callProbe(harness.page, "openingOf", RANGE_MANIFEST, targets);
  // The range is far longer than it is wide.
  assert.equal(bounds.east - bounds.west, built.east - built.west);
  assert.equal(bounds.north - bounds.south, built.north - built.south);
  assert.ok(bounds.north - bounds.south > 2 * (bounds.east - bounds.west));
  assert.deepEqual(kept, [
    [bounds.east, 0],
    [bounds.west, 0],
    [0, bounds.north],
    [0, bounds.south],
  ]);
});

test("a manifest that is missing or in another format is an error", async () => {
  assert.match(await pyramidError(harness.page, "/tiles/nowhere/"), /answered 404/);
  // A manifest.json that is some other format, kept with the tests.
  assert.match(
    await pyramidError(harness.page, "/test/fixtures/other-format/"),
    /Unknown terrain format/,
  );
});

test("a tile that is not there is an error, not an empty tile", async () => {
  // An address inside the grid that the manifest does not list.
  const [column, row] = manifest.levels[0].tiles[0];
  const missing = { level: 0, column: column - 1, row: row - 1 };
  assert.ok(!manifest.levels[0].tiles.some(([c, r]) => c === missing.column && r === missing.row));
  const message = await callProbe(harness.page, "pyramidTileError", NAME, missing);
  assert.match(String(message), /\.bin answered 404/);
  const [level, c, r] = parse(SAMPLE_TILES[0]);
  const found = await callProbe(harness.page, "pyramidTileError", NAME, {
    level,
    column: c,
    row: r,
  });
  assert.equal(found, null);
});

// One tile from every level. The coarse ones reach beyond the built area
// and are mostly samples with no data.
const SAMPLE_TILES = manifest.levels.map(({ level, tiles }) => {
  const [column, row] = tiles[Math.floor(tiles.length / 2)];
  return `${level}/${column}/${row}`;
});

test("the app decodes a tile of every level to the heights the test's decoder reads", async () => {
  for (const key of SAMPLE_TILES) {
    const [level, column, row] = parse(key);
    const expected = decodeFromDisk(key);
    const tile = await appTile(key);
    assert.equal(tile.size, manifest.tileSamples, key);
    assert.equal(tile.spacing, 2 ** level, key);
    // The same bits, sample for sample, with NaN where there is no data.
    assert.ok(
      Buffer.from(tile.heights.buffer, tile.heights.byteOffset, tile.heights.byteLength).equals(
        Buffer.from(expected.heights.buffer),
      ),
      `${key} decodes differently`,
    );
    const real = expected.heights.filter((height) => !Number.isNaN(height));
    assert.equal(
      tile.minHeight,
      real.reduce((a, b) => Math.min(a, b)),
      key,
    );
    assert.equal(
      tile.maxHeight,
      real.reduce((a, b) => Math.max(a, b)),
      key,
    );

    // Where the tile is: its address counted from the manifest's origin.
    const side = CELLS * 2 ** level;
    assert.equal(tile.west, manifest.origin.easting + column * side - info.worldOrigin.easting);
    assert.equal(tile.north, manifest.origin.northing - row * side - info.worldOrigin.northing);
  }
  const gaps = (await appTile(SAMPLE_TILES.at(-1))).heights.filter(Number.isNaN).length;
  assert.ok(gaps > 0, "the coarsest tile should reach past the built area");
});

test("neighboring tiles hold the same heights along the edge they share", async () => {
  const { tiles } = manifest.levels[0];
  const has = (column, row) => tiles.some(([c, r]) => c === column && r === row);
  const [column, row] = tiles.find(([c, r]) => has(c + 1, r) && has(c, r + 1));
  const size = manifest.tileSamples;
  const here = await appTile(`0/${column}/${row}`);
  const east = await appTile(`0/${column + 1}/${row}`);
  const south = await appTile(`0/${column}/${row + 1}`);
  assert.equal(here.west + CELLS, east.west);
  assert.equal(here.north - CELLS, south.north);
  for (let i = 0; i < size; i++) {
    // Each tile counts steps from its own base, so the same stored height
    // can differ in the last bit of a 32-bit float.
    const same = (a, b) => Math.abs(a - b) < 1e-3;
    assert.ok(same(here.heights[i * size + CELLS], east.heights[i * size]), `east, row ${i}`);
    assert.ok(same(here.heights[CELLS * size + i], south.heights[i]), `south, column ${i}`);
  }
});

test("the 1 m ground is continuous: no spikes or holes between neighbors", async () => {
  // The cliffs above the canyon road drop up to 29 m between samples one
  // meter apart. A decoding slip shows up as jumps of hundreds of meters.
  for (const [column, row] of manifest.levels[0].tiles) {
    const { heights, size } = decodeFromDisk(`0/${column}/${row}`);
    let steepest = 0;
    for (let i = 0; i < heights.length; i++) {
      if (i % size > 0) steepest = Math.max(steepest, Math.abs(heights[i] - heights[i - 1]));
      if (i >= size) steepest = Math.max(steepest, Math.abs(heights[i] - heights[i - size]));
    }
    // A step to or from a sample with no data is NaN and is not counted.
    assert.ok(steepest < 60, `0/${column}/${row}: neighbors differ by ${steepest} m`);
  }
});

// Level selection.

const VIEWS = [
  // `ground` is how many of the checked pixels must show ground, so a view
  // that has drifted off the terrain fails instead of passing on sky.
  { name: "far", camera: { distance: 30_000 }, ground: 3 },
  { name: "opening", camera: {}, ground: 80 },
  { name: "closer", camera: { distance: 2500 }, ground: 250 },
  { name: "close", camera: { distance: 600 }, ground: 350 },
  // Low over the ground: fine tiles in front, coarse ones toward the horizon.
  {
    name: "low",
    camera: { distance: 800, elevation: 8 * DEGREES, azimuth: 200 * DEGREES },
    ground: 200,
  },
];

test("the camera's distance picks the level of detail", async () => {
  const finest = [];
  for (const view of VIEWS.slice(0, 4)) {
    const { frame, heightmaps } = await draw(`levels-${view.name}`, view.camera);
    assert.equal(frame.waiting, 0, `${view.name}: the view still waits for tiles`);
    assert.deepEqual(frame.failures, []);
    assert.ok(frame.drawn.length > 0, `${view.name}: nothing was drawn`);
    finest.push(Math.min(...frame.drawn.map(levelOf)));

    for (const heightmap of heightmaps) {
      // Fine enough: a drawn tile's cells are at most the limit on screen,
      // unless it is already the finest there is.
      const pixels = cellPixels(heightmap, frame, info.camera.fovY);
      assert.ok(
        heightmap.level === 0 || pixels <= MAX_CELL_PIXELS,
        `${view.name}: ${heightmap.key} is drawn with cells ${pixels.toFixed(2)} pixels wide`,
      );
    }
    // No ground twice: no drawn tile lies over another.
    for (const a of frame.drawn) {
      for (const b of frame.drawn) {
        assert.ok(a === b || !overlaps(a, b), `${view.name}: ${a} and ${b} overlap`);
      }
    }
  }
  // From across the range one coarse tile is enough. Each step closer
  // brings a finer level, down to the 1 m tiles.
  assert.equal((await draw("levels-far", VIEWS[0].camera)).frame.drawn.length, 1);
  for (let i = 1; i < finest.length; i++) {
    assert.ok(finest[i] < finest[i - 1], `levels by distance: ${finest.join(", ")}`);
  }
  assert.equal(finest.at(-1), 0);
});

test("no tile is finer than the view needs", async () => {
  for (const view of VIEWS) {
    const { frame } = await draw(`needed-${view.name}`, view.camera);
    for (const key of frame.drawn) {
      // A tile is on screen because its parent's cells were too wide.
      const [level, column, row] = parse(key);
      if (!manifest.levels[level + 1]) continue;
      const parent = await appTile(`${level + 1}/${column >> 1}/${row >> 1}`);
      const pixels = cellPixels(parent, frame, info.camera.fovY);
      assert.ok(
        pixels > MAX_CELL_PIXELS,
        `${view.name}: ${key} is drawn though its parent's cells are ${pixels.toFixed(2)} pixels`,
      );
    }
  }
});

test("a view is whole from the first tile and sharpens as more arrive", async () => {
  const camera = VIEWS[3].camera;
  const session = "arriving";
  const first = (await draw("arriving-0", camera, { session, rounds: 0 })).frame;
  assert.deepEqual(first.drawn, [], "nothing can be drawn before any tile has arrived");
  assert.equal(first.waiting, info.roots.length);

  // Each round of fetching can only make the picture finer, never emptier,
  // and what is on screen is always whole ground.
  const finest = [];
  let waiting = first.waiting;
  for (let round = 1; waiting > 0; round++) {
    assert.ok(round < 20, "the view never settled");
    const { frame, heightmaps } = await draw(`arriving-${round}`, camera, { session, rounds: 1 });
    assert.ok(frame.drawn.length > 0, `round ${round} drew nothing`);
    finest.push(Math.min(...frame.drawn.map(levelOf)));
    assert.ok(finest.at(-1) <= finest.at(-2) || finest.length === 1, `levels: ${finest}`);
    assertDepthMatchesRayCast(frame, heightmaps);
    waiting = frame.waiting;
  }
  // The coarse tiles come first, and the 1 m tiles last.
  assert.ok(new Set(finest).size >= 4, `levels by round: ${finest}`);
  assert.ok(finest[0] >= 4, `the first picture was already level ${finest[0]}`);
  assert.equal(finest.at(-1), 0);
});

test("a tile that fails to load leaves its parent on screen", async () => {
  // Every tile finer than level 2 fails, as if the network dropped them.
  const { frame, heightmaps } = await draw("dropped", VIEWS[3].camera, { finestLevel: 2 });
  assert.ok(frame.failures.length > 0);
  assert.equal(frame.waiting, 0, "failed tiles must not be asked for again");
  assert.equal(Math.min(...frame.drawn.map(levelOf)), 2);
  const counted = assertDepthMatchesRayCast(frame, heightmaps);
  assert.ok(counted.ground >= 100, `only ${counted.ground} ground pixels were checked`);
});

test("the opening view frames the whole built area", async () => {
  const { frame } = await draw("framing", {});
  const { west, north, size, spacing, minHeight } = info.extent;
  const side = (size - 1) * spacing;
  const corners = {
    northWest: [west, north],
    northEast: [west + side, north],
    southWest: [west, north - side],
    southEast: [west + side, north - side],
  };
  for (const [name, [x, y]] of Object.entries(corners)) {
    const [column, row] = project(frame, [x, y, minHeight]);
    assert.ok(
      column >= 0 && column <= WIDTH && row >= 0 && row <= HEIGHT,
      `the ${name} corner lands at (${column.toFixed(0)}, ${row.toFixed(0)}), outside the frame`,
    );
  }
  let drawn = 0;
  for (let i = 0; i < frame.depth.length; i++) if (frame.depth[i] !== 0) drawn++;
  const share = drawn / frame.depth.length;
  assert.ok(share > 0.25, `the ground fills only ${(share * 100).toFixed(0)}% of the frame`);
});

// Many tiles in one frame.

for (const view of VIEWS) {
  test(`tiles of mixed levels are drawn where a ray cast says they are: ${view.name}`, async () => {
    // Without skirts or walls, so the picture is the heightmaps and nothing else.
    const { frame, heightmaps } = await draw(`depth-${view.name}`, view.camera, {
      skirtCells: 0,
      walls: false,
    });
    const counted = assertDepthMatchesRayCast(frame, heightmaps);
    assert.ok(
      counted.ground >= view.ground,
      `${view.name}: only ${counted.ground} ground pixels were checked`,
    );
  });
}

test("ground with no data is not drawn", async () => {
  // From far away the one drawn tile is 16 km wide, and only the built
  // area inside it has heights. The rest must be sky, not a floor.
  const { frame, heightmaps } = await draw("no-data", VIEWS[0].camera, { skirtCells: 0 });
  assert.equal(heightmaps.length, 1);
  const [tile] = heightmaps;
  const gaps = tile.heights.filter(Number.isNaN).length / tile.heights.length;
  assert.ok(gaps > 0.5, "the far tile should be mostly samples with no data");

  let ground = 0;
  for (let i = 0; i < frame.depth.length; i++) if (frame.depth[i] !== 0) ground++;
  const share = ground / frame.depth.length;
  // The built area is a 4.6 km square seen from 30 km: a few percent of the frame.
  assert.ok(share > 0.002 && share < 0.05, `${(share * 100).toFixed(2)}% of the frame is ground`);
});

/**
 * Counts pixels of sky that have ground above and below them in their
 * column and where the CPU ray cast says there is ground too. Seen from
 * above, terrain has no such pixels: they are slivers between two tiles.
 */
function countHoles(frame, heightmaps) {
  let holes = 0;
  for (let column = 0; column < frame.width; column++) {
    let top = -1;
    let bottom = -1;
    for (let row = 0; row < frame.height; row++) {
      if (depthAt(frame, column, row) === 0) continue;
      if (top < 0) top = row;
      bottom = row;
    }
    for (let row = top + 1; row < bottom; row++) {
      if (depthAt(frame, column, row) !== 0) continue;
      const corners = [
        [column + 0.5, row + 0.5],
        [column, row],
        [column + 1, row],
        [column, row + 1],
        [column + 1, row + 1],
      ];
      const hits = corners.map(([x, y]) =>
        castRayAt(heightmaps, frame.eye, rayThrough(frame, x, y)),
      );
      if (hits.some((hit) => hit === null)) continue;
      // A silhouette can show sky between a near ridge and far ground.
      const depths = hits.map((hit) => project(frame, hit.point)[2]);
      if (Math.max(...depths) > Math.min(...depths) * (1 + MAX_SPREAD)) continue;
      holes++;
    }
  }
  return holes;
}

// Views where neighboring tiles of different levels meet on rough ground,
// drawn larger than the other tests so a sliver one pixel wide is caught.
const SEAM_VIEWS = [
  { name: "closer", camera: { distance: 2500 } },
  {
    name: "low-from-north-west",
    camera: { distance: 1500, elevation: 12 * DEGREES, azimuth: 300 * DEGREES },
  },
];
const SEAM_SIZE = [768, 512];

test("no sky shows between tiles of different levels", async () => {
  let withoutSkirts = 0;
  for (const view of SEAM_VIEWS) {
    const { frame, heightmaps } = await draw(`seams-${view.name}`, view.camera, {}, SEAM_SIZE);
    assert.ok(new Set(frame.drawn.map(levelOf)).size >= 2, `${view.name} has one level only`);
    assert.equal(countHoles(frame, heightmaps), 0, `${view.name}: sky shows through the ground`);

    const bare = await draw(`seams-bare-${view.name}`, view.camera, { skirtCells: 0 }, SEAM_SIZE);
    withoutSkirts += countHoles(bare.frame, bare.heightmaps);
  }
  // The check has to be able to see a sliver: these views have them when
  // the skirts are taken away.
  assert.ok(withoutSkirts > 0, "the views no longer show slivers without skirts");
});

// Walls where the ground ends.

/** The world position a pixel shows, from its depth, or null for sky. */
function shownAt(frame, column, row) {
  const depth = depthAt(frame, column, row);
  if (depth === 0) return null;
  const m = frame.inverseViewProjection;
  const v = [
    ((column + 0.5) / frame.width) * 2 - 1,
    1 - ((row + 0.5) / frame.height) * 2,
    depth,
    1,
  ];
  const out = [0, 1, 2, 3].map(
    (r) => m[r] * v[0] + m[4 + r] * v[1] + m[8 + r] * v[2] + m[12 + r] * v[3],
  );
  return [out[0] / out[3], out[1] / out[3], out[2] / out[3]];
}

const isWall = (frame, pixel) =>
  WALL_COLOR.every((value, channel) => Math.abs(frame.rgba[pixel * 4 + channel] - value) <= 1);

/**
 * In how many columns of the frame the lowest thing drawn is at the floor,
 * and in how many it is above it, with nothing but sky below. Columns
 * where the drawing runs out of the frame's bottom are left out.
 */
function columnFeet(frame) {
  let onFloor = 0;
  let above = 0;
  for (let column = 0; column < frame.width; column++) {
    let last = -1;
    for (let row = 0; row < frame.height; row++) if (depthAt(frame, column, row) !== 0) last = row;
    if (last < 0 || last === frame.height - 1) continue;
    const foot = shownAt(frame, column, last);
    // What one pixel is tall at that distance, on a wall.
    const pixel =
      (Math.hypot(...foot.map((value, axis) => value - frame.eye[axis])) *
        2 *
        Math.tan(info.camera.fovY / 2)) /
      frame.height;
    if (foot[2] <= FLOOR + 2 * pixel) onFloor++;
    else above++;
  }
  return { onFloor, above };
}

/**
 * How many sky pixels of the columns from `first` to `last` have something
 * drawn both above and below them. The built area is a solid block seen
 * from outside, so there are none unless the camera sees through it.
 */
function skyInside(frame, first = 0, last = frame.width - 1) {
  let inside = 0;
  for (let column = first; column <= last; column++) {
    let seen = false;
    let run = 0;
    for (let row = 0; row < frame.height; row++) {
      if (depthAt(frame, column, row) === 0) {
        if (seen) run++;
      } else {
        inside += run;
        run = 0;
        seen = true;
      }
    }
  }
  return inside;
}

test("where the ground ends, a wall of one color closes it down to the floor", async () => {
  // The two views that see the edge of the built area from low down: tile
  // edges with no tile beyond them, and ground that ends inside a tile.
  const views = [
    {
      name: "low, far",
      camera: { distance: 5500, elevation: 12 * DEGREES, azimuth: 300 * DEGREES },
    },
    {
      name: "from the south-east",
      camera: { distance: 7000, elevation: 15 * DEGREES, azimuth: 130 * DEGREES },
    },
  ];
  for (const { name, camera } of views) {
    const walled = (await draw(`walls-${name}`, camera, { session: "walls" }, SEAM_SIZE)).frame;
    const open = (
      await draw(`walls-open-${name}`, camera, { session: "open", walls: false }, SEAM_SIZE)
    ).frame;

    // Nobody sees under the ground: below it there is wall down to the floor.
    const feet = columnFeet(walled);
    if (process.env.RENDER_TEST_VERBOSE) console.log(name, feet, columnFeet(open));
    assert.ok(feet.onFloor >= 300, `${name}: only ${feet.onFloor} columns were checked`);
    // At either end of the outline a wall's far edge runs up through a column or two.
    assert.ok(
      feet.above <= 4,
      `${name}: in ${feet.above} columns the drawing ends above the floor`,
    );
    // The check can see open ground: without walls no column reaches the floor.
    assert.equal(
      columnFeet(open).onFloor,
      0,
      `${name}: without walls a column still reaches the floor`,
    );

    // The walls change nothing but themselves: every pixel that differs is wall, in the one wall color.
    let walls = 0;
    let other = 0;
    let lowest = Infinity;
    for (let pixel = 0; pixel < walled.depth.length; pixel++) {
      const same = [0, 1, 2].every((c) => walled.rgba[pixel * 4 + c] === open.rgba[pixel * 4 + c]);
      if (same) continue;
      if (!isWall(walled, pixel)) {
        other++;
        continue;
      }
      walls++;
      const height = shownAt(walled, pixel % walled.width, Math.floor(pixel / walled.width))[2];
      lowest = Math.min(lowest, height);
      assert.ok(height <= manifest.maxHeight + 1, `${name}: wall at ${height} m, above all ground`);
    }
    if (process.env.RENDER_TEST_VERBOSE) console.log(name, { walls, other, lowest, FLOOR });
    assert.ok(walls >= 0.02 * walled.depth.length, `${name}: only ${walls} pixels of wall`);
    // A pixel on the line where wall meets ground or sky can be either.
    assert.ok(other <= 0.02 * walls, `${name}: ${other} changed pixels are not wall`);
    assert.ok(lowest >= FLOOR - 1, `${name}: a wall goes down to ${lowest} m, below the floor`);
  }
});

test("a snapshot's snow lies on streamed tiles where the map has it", async () => {
  // The made-up conditions of test/fixtures/conditions: (row * 17 + column) * 5 + 21
  // millimeters on samples 3 km apart over the whole box, and one with no value.
  const columns = 17;
  const rows = 42;
  const { worldOrigin } = await pyramidInfo(harness.page, NAME);
  const grid = {
    columns,
    rows,
    values: Array.from({ length: columns * rows }, (_, i) =>
      i === 3 * 17 + 2 ? null : i * 5 + 21,
    ),
    west: 418_000 - worldOrigin.easting,
    north: 4_588_000 - worldOrigin.northing,
    spacing: 3000,
  };
  const colorRange = { minHeight: manifest.minHeight, maxHeight: manifest.maxHeight };
  const view = VIEWS[2];
  const { frame, heightmaps } = await draw(`snow-${view.name}`, view.camera, {
    layers: { snow_depth: 1 },
    snow: "/test/fixtures/conditions/snow-depth/2026/12/21/0600/grid.bin",
  });
  const slope = (heightmap, point) =>
    shadedSlopeAt(
      heightmap.decoded,
      point,
      frame.eye,
      frame.fullDetailDistance,
      heightmap.coarseness,
    );
  const depths = [];
  const snowy = compareShading(frame, heightmaps, colorRange, slope, ([x, y]) => {
    const { value, valued } = gridAt(grid, x, y);
    depths.push(value);
    return { snow_depth: { strength: 1, depth: value, valued } };
  });
  assert.ok(snowy.errors.length >= 100, `only ${snowy.errors.length} pixels were compared`);
  // Alta is in the south of the box, where the made-up snow is deep.
  assert.ok(Math.min(...depths) > 2000 && Math.max(...depths) < 3586, `${Math.min(...depths)}`);
  const middle = (errors) => {
    const offs = errors.map((error) => error.off).sort((a, b) => a - b);
    return offs[Math.floor(offs.length / 2)];
  };
  const plain = compareShading(frame, heightmaps, colorRange, slope);
  // As near the model as the same view is with no layer, and nothing like the bare ground.
  assert.ok(middle(snowy.errors) <= 6, `median ${middle(snowy.errors)} from the model`);
  assert.ok(middle(plain.errors) > 30, "the frame looks like the ground with no layer");
  // Laid 3 km too far north, the snow would be 85 mm shallower: a color the eye cannot tell
  // apart. Laid from the wrong corner of the box, it would be the shallow north's.
  const turned = { ...grid, values: [...grid.values].reverse() };
  const wrong = compareShading(frame, heightmaps, colorRange, slope, ([x, y]) => {
    const { value, valued } = gridAt(turned, x, y);
    return { snow_depth: { strength: 1, depth: value, valued } };
  });
  assert.ok(middle(wrong.errors) > 20, "the frame fits the grid turned round as well");
});

test("tiles drawn together are lit and colored as one piece of ground", async () => {
  // The ground color runs over the whole pyramid's height range, not each tile's own.
  const colorRange = { minHeight: manifest.minHeight, maxHeight: manifest.maxHeight };
  // The three views where the ground fills most of the frame.
  for (const view of VIEWS.slice(2)) {
    const { frame, heightmaps } = await draw(`lit-${view.name}`, view.camera);
    // The slope each pixel is shaded with, from the CPU's copy of the morph.
    const { errors, drawnBrightness, expectedBrightness } = compareShading(
      frame,
      heightmaps,
      colorRange,
      (heightmap, point) =>
        shadedSlopeAt(
          heightmap.decoded,
          point,
          frame.eye,
          frame.fullDetailDistance,
          heightmap.coarseness,
        ),
    );
    assert.ok(errors.length >= 100, `${view.name}: only ${errors.length} pixels were compared`);
    const offs = errors.map((error) => error.off).sort((a, b) => a - b);
    const median = offs[Math.floor(offs.length / 2)];
    const most = offs[Math.floor(offs.length * 0.95)];
    const together = correlation(drawnBrightness, expectedBrightness);
    if (process.env.RENDER_TEST_VERBOSE) console.log(view.name, { median, most, together });
    assert.ok(median <= 1, `${view.name}: half the pixels are more than ${median} steps off`);
    assert.ok(most <= 2, `${view.name}: one pixel in twenty is more than ${most} steps off`);
    assert.ok(together >= 0.999, `${view.name}: brightness follows the model only ${together}`);
  }
});

// Changes of level.

const parentOf = (key) => {
  const [level, column, row] = parse(key);
  return `${level + 1}/${column >> 1}/${row >> 1}`;
};

/** A channel of a pixel differs by more than this many of its 255 steps: a change a person can see. */
const CLEAR_STEPS = 8;
/**
 * The written threshold for a level change. Of the frame's pixels, at most
 * this share may differ clearly between the frame before and the frame
 * after, and the average pixel may differ by at most MAX_MEAN_STEPS.
 */
const MAX_CLEAR_SHARE = 0.0006;
const MAX_MEAN_STEPS = 0.5;

/** A pixel that changes by more than this many steps when edge normals are mended is on a tile's edge. */
const LINE_STEPS = 2;

/**
 * The line along tile edges, measured. `mended` and `plain` are the same
 * frame with edge normals measured across the edge and one-sided. The
 * pixels where the two differ are the edges. Returns how many there are,
 * and how far each frame is on those pixels from its `reference`: the same
 * ground drawn with no tile edge there. `not`, if given, is a pair of
 * frames whose own edges are left out, so only new edges count.
 */
function lineAlongEdges({ mended, plain, reference, plainReference = reference, not }) {
  const steps = (a, b, i) =>
    Math.max(
      Math.abs(a.rgba[i] - b.rgba[i]),
      Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
      Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
    );
  let pixels = 0;
  let mendedSum = 0;
  let plainSum = 0;
  for (let i = 0; i < mended.rgba.length; i += 4) {
    // Ground in every frame: a skirt's wall against the sky is not what is measured here.
    const pixel = i / 4;
    if (!(mended.depth[pixel] > 0 && plain.depth[pixel] > 0)) continue;
    if (!(reference.depth[pixel] > 0 && plainReference.depth[pixel] > 0)) continue;
    if (steps(mended, plain, i) <= LINE_STEPS) continue;
    if (not && steps(not[0], not[1], i) > LINE_STEPS) continue;
    pixels++;
    mendedSum += steps(mended, reference, i);
    plainSum += steps(plain, plainReference, i);
  }
  return { pixels, mended: mendedSum / pixels, plain: plainSum / pixels };
}

/**
 * On the pixels along new edges, the most the picture may change on
 * average with mended edges, and the least it has to change with
 * one-sided ones for the check to count: one step of a channel's 255,
 * which nobody sees, against three. Measured: 0.2 to 0.6, against 3.9 to 7.4.
 */
const MAX_LINE_STEPS = 1;
const MIN_ONE_SIDED_LINE_STEPS = 3;

/** Checks that the line is gone with mended edges, and that the check could see it: it is there without. */
function assertNoLine(name, line) {
  if (process.env.RENDER_TEST_VERBOSE) console.log(name, "line along edges", line);
  assert.ok(line.pixels >= 50, `${name}: only ${line.pixels} pixels are on a tile's edge`);
  assert.ok(
    line.mended <= MAX_LINE_STEPS,
    `${name}: pixels on the new tiles' edges change by ${line.mended.toFixed(2)} steps on average`,
  );
  assert.ok(
    line.plain >= MIN_ONE_SIDED_LINE_STEPS,
    `${name}: with one-sided edges they change by only ${line.plain.toFixed(2)} steps`,
  );
}

/** How far apart two frames are: the share of clearly different pixels, and the average difference in steps. */
function frameDifference(a, b) {
  let clear = 0;
  let sum = 0;
  const pixels = a.width * a.height;
  for (let i = 0; i < pixels * 4; i += 4) {
    const off = Math.max(
      Math.abs(a.rgba[i] - b.rgba[i]),
      Math.abs(a.rgba[i + 1] - b.rgba[i + 1]),
      Math.abs(a.rgba[i + 2] - b.rgba[i + 2]),
    );
    sum += off;
    if (off > CLEAR_STEPS) clear++;
  }
  return { clearShare: clear / pixels, mean: sum / pixels };
}

/** How many pixels are sky in one frame and not in the other, in the columns from `first` to `last`. */
function skyChange(a, b, first = 0, last = a.width - 1) {
  let changed = 0;
  for (let i = 0; i < a.depth.length; i++) {
    const column = i % a.width;
    if (column < first || column > last) continue;
    if ((a.depth[i] === 0) !== (b.depth[i] === 0)) changed++;
  }
  return changed;
}

/** The most pixels that may turn from sky to ground or back at a level change: rounding along the skyline. Measured: 0 to 7. */
const MAX_SKY_CHANGE = 20;

// Four ways of coming closer, each from a distance a little beyond a
// change of level: a tile of 8 m, of 4 m and of 2 m samples gives way to
// its finer tiles. The second sees the edge of the built area against the
// sky from low down. Without a wall there, the camera sees under the
// ground, and a skirt between two of the new tiles shows from below
// (issue 91).
const APPROACHES = [
  { name: "from above", from: 6000, camera: { elevation: 60 * DEGREES } },
  { name: "low, far", from: 6000, camera: { elevation: 12 * DEGREES, azimuth: 300 * DEGREES } },
  { name: "low", from: 4200, camera: { elevation: 12 * DEGREES, azimuth: 300 * DEGREES } },
  { name: "opening", from: 1600, camera: {} },
];

/**
 * Comes closer from `from` until the tiles change, then closes in on the
 * distance where they do, to a tenth of a millimeter. Returns the distance
 * just before the change and just after it, the tiles drawn at each, the
 * one tile that gave way and the finer tiles that came.
 */
async function findLevelChange(name, from, camera, session, pyramid = NAME) {
  const at = (distance) => ({ ...camera, distance });
  const selected = (distance) =>
    callProbe(harness.page, "selectPyramid", pyramid, at(distance), ...SEAM_SIZE, { session });
  let far = from;
  const before = await selected(far);
  const same = async (distance) => (await selected(distance)).join() === before.join();
  let near = far * 0.8;
  while (await same(near)) {
    far = near;
    near *= 0.8;
    assert.ok(near > 100, `${name}: the tiles never changed`);
  }
  while (far - near > 1e-4) {
    const middle = (far + near) / 2;
    if (await same(middle)) far = middle;
    else near = middle;
  }
  // The change is one tile giving way to the tiles one level finer.
  const after = await selected(near);
  const gone = before.filter((key) => !after.includes(key));
  const came = after.filter((key) => !before.includes(key));
  assert.equal(gone.length, 1, `${name}: ${gone} gave way to ${came}`);
  assert.ok(came.length >= 1, `${name}: ${gone} gave way to ${came}`);
  for (const key of came) assert.equal(parentOf(key), gone[0], `${name}: ${key} is not a child`);
  return { at, far, near, before, after, gone: gone[0], came };
}

/**
 * Draws the frame just before a level change and the frame just after it,
 * and returns both with how far apart they are.
 */
async function drawLevelChange(label, { at, far, near, before, after }, options, pyramid = NAME) {
  const shot = async (step, distance) =>
    pyramid === NAME
      ? (await draw(`change-${label}-${step}`, at(distance), options, SEAM_SIZE)).frame
      : drawOf(pyramid, `change-${label}-${step}`, at(distance), options);
  const a = await shot("before", far);
  const b = await shot("after", near);
  assert.deepEqual(a.drawn, before);
  assert.deepEqual(b.drawn, after);
  return { a, b, ...frameDifference(a, b) };
}

test("a frame just before a level change and a frame just after it differ by less than the threshold", async () => {
  const session = "level change";
  const levels = new Set();
  for (const { name, from, camera } of APPROACHES) {
    const change = await findLevelChange(name, from, camera, session);
    const { far } = change;
    const gone = [change.gone];
    assert.ok(change.came.length >= 2, `${name}: ${gone} gave way to ${change.came}`);
    levels.add(levelOf(gone[0]));

    const pair = (label, options) => drawLevelChange(label, change, options);
    const morphedPair = await pair(`${name}`, { session });
    // The same two frames with every tile drawn from its own samples, as
    // the renderer drew them before: the pop this test is about.
    const plainPair = await pair(`${name}-plain`, { session, morph: false });
    if (process.env.RENDER_TEST_VERBOSE) {
      const numbers = ({ clearShare, mean }) => ({ clearShare, mean });
      console.log(name, gone[0], far, numbers(morphedPair), numbers(plainPair));
    }
    assert.ok(
      morphedPair.clearShare <= MAX_CLEAR_SHARE && morphedPair.mean <= MAX_MEAN_STEPS,
      `${name}: when ${gone[0]} gives way, ${(morphedPair.clearShare * 100).toFixed(3)}% of the pixels change clearly, ${morphedPair.mean.toFixed(3)} steps on average`,
    );
    // The check has to be able to see a pop: without morphing there is one.
    assert.ok(
      plainPair.clearShare > 5 * MAX_CLEAR_SHARE,
      `${name}: without morphing only ${(plainPair.clearShare * 100).toFixed(3)}% of the pixels change`,
    );
    // The outline of the ground against the sky stays where it is.
    const outline = skyChange(morphedPair.a, morphedPair.b);
    if (process.env.RENDER_TEST_VERBOSE) console.log(name, "sky change", outline);
    assert.ok(
      outline <= MAX_SKY_CHANGE,
      `${name}: ${outline} pixels turn from sky to ground or back`,
    );
    if (name === "low, far") {
      // Without walls this view sees under the ground, where a skirt of
      // the new tiles hangs that the old tile did not have.
      const open = await pair(`${name}-open`, { session: `${session} open`, walls: false });
      const openOutline = skyChange(open.a, open.b);
      if (process.env.RENDER_TEST_VERBOSE)
        console.log(name, "sky change without walls", openOutline);
      assert.ok(
        openOutline > 5 * MAX_SKY_CHANGE,
        `${name}: without walls only ${openOutline} pixels change`,
      );
      assert.ok(
        open.clearShare > MAX_CLEAR_SHARE,
        `${name}: without walls only ${(open.clearShare * 100).toFixed(3)}% of the pixels change clearly`,
      );
    }

    // No line is left along the edges of the new tiles. The same two
    // frames with edge normals left one-sided, as they were before issue
    // 80, show where the edges are, and that there was a line to remove.
    const oneSided = await pair(`${name}-one-sided`, {
      session: `${session} one-sided`,
      mendEdges: false,
    });
    assertNoLine(
      name,
      lineAlongEdges({
        mended: morphedPair.b,
        plain: oneSided.b,
        reference: morphedPair.a,
        plainReference: oneSided.a,
        // The edges the frame before had too are not new.
        not: [morphedPair.a, oneSided.a],
      }),
    );
  }
  assert.ok(levels.size >= 3, `only levels ${[...levels]} changed`);
});

// Level changes where the tile that gives way has the edge of the data
// inside it or along its side, seen from outside and low down, so that the
// wall there fills much of the frame. `gone` is the tile, and `came` how
// many finer tiles the pyramid has for it.
//
// - Along the north edge, from two places: the edge runs through the
//   middle of the 2 m tile, and is the north side of the two 1 m tiles
//   (issue 94).
// - The four corners of the built area. At the north-east one both edges
//   are inside the coarser tile. At the north-west and the south-east one
//   is inside it and the other is its side. At the south-west both are
//   its sides, and its children's.
const EDGE_APPROACHES = [
  {
    name: "north edge",
    from: 1600,
    camera: { target: [-1500, 2250, 2700], elevation: 0.14, azimuth: 5.0 },
    gone: "1/24/88",
    came: 2,
  },
  {
    // Straight along the wall, so that anything standing out of it shows.
    name: "along the north edge",
    from: 1300,
    camera: { target: [-1700, 2300, 2700], elevation: 0.05, azimuth: 1.5 * Math.PI },
    gone: "1/24/88",
    came: 2,
  },
  {
    name: "north-west corner",
    from: 1700,
    camera: { target: [-2250, 2250, 2750], elevation: 0.14, azimuth: 0.8 },
    gone: "1/24/88",
    came: 2,
  },
  {
    name: "north-east corner",
    from: 1500,
    camera: { target: [2250, 2250, 2900], elevation: 0.14, azimuth: 0.8 },
    gone: "1/28/88",
    came: 1,
  },
  {
    name: "south-east corner",
    from: 1400,
    camera: { target: [2200, -2200, 2900], elevation: 0.14, azimuth: 1.2 },
    gone: "1/28/92",
    came: 2,
  },
  {
    name: "south-west corner",
    from: 800,
    camera: { target: [-2250, -2250, 2900], elevation: 0.14, azimuth: 3.9 },
    gone: "1/24/92",
    came: 4,
  },
];

test("a level change at the edge of the data does not move the wall that closes it", async () => {
  const session = "edge change";
  for (const { name, from, camera, gone, came } of EDGE_APPROACHES) {
    const change = await findLevelChange(name, from, camera, session);
    assert.equal(change.gone, gone, `${name}: ${change.gone} gave way`);
    assert.equal(change.came.length, came, `${name}: ${change.came} came`);
    // The ground ends at the tile that gave way, and at one that came.
    const groundEndsAt = async (key) => {
      const [level, column, row] = parse(key);
      const open = [
        [column, row - 1],
        [column + 1, row],
        [column, row + 1],
        [column - 1, row],
      ].some((beside) => !(`${level}/${beside.join("/")}` in info.footprints));
      return open || (await appTile(key)).heights.some(Number.isNaN);
    };
    const ends = await Promise.all([change.gone, ...change.came].map(groundEndsAt));
    assert.ok(ends[0] && ends.slice(1).includes(true), `${name}: the ground does not end there`);

    const walled = await drawLevelChange(name, change, { session });
    const outline = skyChange(walled.a, walled.b);
    // Nobody sees through the wall, before the change or after it. The
    // view along the wall is left out: far off the wall is coarser and its
    // foot farther out, so it shows past the near wall with sky between.
    const holes = [skyInside(walled.a), skyInside(walled.b)];
    if (name !== "along the north edge") {
      assert.deepEqual(holes, [0, 0], `${name}: sky shows through the wall`);
    }
    // The wall is in the picture: a level change that moved it would show.
    let wall = 0;
    for (let pixel = 0; pixel < walled.b.depth.length; pixel++) if (isWall(walled.b, pixel)) wall++;
    if (process.env.RENDER_TEST_VERBOSE) {
      const { clearShare, mean } = walled;
      console.log(name, change.gone, change.far, { clearShare, mean, outline, wall }, holes);
    }
    assert.ok(wall >= 0.1 * walled.b.depth.length, `${name}: only ${wall} pixels of wall`);
    assert.ok(
      walled.clearShare <= MAX_CLEAR_SHARE && walled.mean <= MAX_MEAN_STEPS,
      `${name}: when ${change.gone} gives way, ${(walled.clearShare * 100).toFixed(3)}% of the pixels change clearly, ${walled.mean.toFixed(3)} steps on average`,
    );
    assert.ok(
      outline <= MAX_SKY_CHANGE,
      `${name}: ${outline} pixels turn from sky to wall or ground or back`,
    );
    if (name === "north edge") {
      // The check has to be able to see a change in what closes the edge:
      // with the ground left open, the skirts there change with the tiles.
      const open = await drawLevelChange(`${name}-open`, change, {
        session: `${session} open`,
        walls: false,
      });
      assert.ok(
        open.clearShare > 2 * MAX_CLEAR_SHARE && skyChange(open.a, open.b) > 5 * MAX_SKY_CHANGE,
        `${name}: without walls only ${(open.clearShare * 100).toFixed(3)}% of the pixels change clearly`,
      );
    }
  }
});

// Views in which the level drawn changes part of the way along a wall: the
// distance at which one band ends and the next begins crosses the wall from
// its top to its foot. The wall's triangles there have corners of two
// levels. Before issue 98 was mended, each of these frames had a broken
// line of sky pixels down the wall at that place.
const WALL_BAND_VIEWS = [
  {
    // The wall inside a 2 m tile on the north edge, and the wall on a 2 m tile's open west edge.
    name: "north edge",
    camera: { target: [-1500, 2250, 2700], distance: 1700, elevation: 0.14, azimuth: 5.0 },
  },
  {
    name: "north-east corner",
    camera: { target: [2250, 2250, 2900], distance: 1558.7, elevation: 0.14, azimuth: 0.8 },
  },
  {
    // Walls on open edges on both sides of the corner.
    name: "south-west corner",
    camera: { target: [-2250, -2250, 2900], distance: 821.2, elevation: 0.14, azimuth: 3.9 },
  },
];

test("no sky shows through a wall where the level drawn changes along it", async () => {
  for (const { name, camera } of WALL_BAND_VIEWS) {
    const { frame } = await draw(`wall-band-${name}`, camera, { session: "wall band" }, SEAM_SIZE);
    let wall = 0;
    for (let pixel = 0; pixel < frame.depth.length; pixel++) if (isWall(frame, pixel)) wall++;
    assert.ok(wall >= 0.1 * frame.depth.length, `${name}: only ${wall} pixels of wall`);
    const holes = skyInside(frame);
    if (process.env.RENDER_TEST_VERBOSE) console.log(name, { wall, holes });
    assert.equal(holes, 0, `${name}: ${holes} sky pixels show through the wall`);
    // The wall goes down to the floor all the way along.
    const { onFloor, above } = columnFeet(frame);
    assert.ok(onFloor >= 100, `${name}: only ${onFloor} columns reach the floor`);
    assert.ok(above <= 4, `${name}: ${above} columns end above the floor`);
  }
});

/** One level of an ease, in milliseconds. EASE_MS in src/terrain/ease.ts. */
const EASE_MS = 250;
/** Long enough for any ease to be over. */
const LONG_MS = 20 * EASE_MS;

// Inside corners of the built area.
//
// The test area is a square, so it has none. The probe cuts a quarter out
// of it (`cutPyramid` in probe.ts): everything from the middle of tile
// 1/26/90 on, toward one of the four diagonals. What is left is an L with
// its inside corner on the corner that three 1 m tiles share, and the 2 m
// tile has that corner inside it.
const INSIDE_CORNER = [255.5, 255.5];
/** The quarters that can be cut out, each with the direction it lies in from the corner and the 1 m tile it takes. */
const QUARTERS = [
  { quarter: "ne", azimuth: 45 * DEGREES, taken: "0/53/180" },
  { quarter: "se", azimuth: 135 * DEGREES, taken: "0/53/181" },
  { quarter: "sw", azimuth: 225 * DEGREES, taken: "0/52/181" },
  { quarter: "nw", azimuth: 315 * DEGREES, taken: "0/52/180" },
];
const HOLDS_CORNER = "1/26/90";
const AROUND_CORNER = ["0/52/180", "0/53/180", "0/52/181", "0/53/181"];
const cutName = (quarter) => `${NAME} without ${quarter} of ${INSIDE_CORNER.join(",")}`;

/** The height of the ground at the inside corner. */
async function cornerHeight() {
  const southWest = await appTile("0/52/181");
  return southWest.heights[CELLS];
}

test("a pyramid cut to an L is what a build of the L alone would be", async () => {
  for (const { quarter, taken } of QUARTERS) {
    const cut = await pyramidInfo(harness.page, cutName(quarter));
    // Of the four 1 m tiles around the corner one is gone, and the 2 m tile over them is there.
    for (const key of AROUND_CORNER) {
      assert.equal(key in cut.footprints, key !== taken, `${quarter}: ${key}`);
    }
    assert.ok(HOLDS_CORNER in cut.footprints);
    const east = quarter[1] === "e" ? 1 : -1;
    const south = quarter[0] === "s" ? 1 : -1;
    // Of the 9 by 9 1 m tiles, 4 columns lie east of the corner and 5 rows south of it.
    const left = Object.keys(cut.footprints).filter((key) => levelOf(key) === 0).length;
    const gone = (east > 0 ? 4 : 5) * (south > 0 ? 5 : 4);
    assert.equal(left, 81 - gone, `${quarter}: ${left} 1 m tiles`);

    // The 2 m tile has no ground in the quarter, and all it had on the two lines that bound it.
    const whole = await appTile(HOLDS_CORNER);
    const tile = await pyramidTile(harness.page, cutName(quarter), HOLDS_CORNER);
    const half = CELLS / 2;
    let missing = 0;
    for (let row = 0; row <= CELLS; row++) {
      for (let column = 0; column <= CELLS; column++) {
        const height = tile.heights[row * tile.size + column];
        if ((column - half) * east > 0 && (row - half) * south > 0) {
          assert.ok(Number.isNaN(height), `${quarter}: ground left at ${column}, ${row}`);
          missing++;
        } else {
          assert.equal(height, whole.heights[row * tile.size + column]);
        }
      }
    }
    assert.equal(missing, half * half);
    assert.equal(tile.missing, missing, `${quarter}: the tile counts ${tile.missing} missing`);
    // Its lowest and highest ground are those of what is left.
    const ground = tile.heights.filter((value) => !Number.isNaN(value));
    assert.ok(Math.abs(tile.minHeight - ground.reduce((a, b) => Math.min(a, b))) < 0.01);
    assert.ok(Math.abs(tile.maxHeight - ground.reduce((a, b) => Math.max(a, b))) < 0.01);
  }
});

test("at an inside corner of the built area the ground is closed, and a level change moves nothing", async () => {
  const height = await cornerHeight();
  for (const { quarter, azimuth, taken } of QUARTERS) {
    const name = `inside corner ${quarter}`;
    const session = "inside corner";
    // From the quarter that was cut out, low, looking into the corner the
    // two walls make, with the foot of the corner in the frame.
    const camera = { target: [...INSIDE_CORNER, height - 120], elevation: 0.14, azimuth };
    const change = await findLevelChange(name, 1500, camera, session, cutName(quarter));
    assert.equal(change.gone, HOLDS_CORNER, `${name}: ${change.gone} gave way`);
    assert.deepEqual(
      [...change.came].sort(),
      AROUND_CORNER.filter((key) => key !== taken).sort(),
      `${name}: ${change.came} came`,
    );

    const walled = await drawLevelChange(name, change, { session }, cutName(quarter));
    const outline = skyChange(walled.a, walled.b);
    const holes = [skyInside(walled.a), skyInside(walled.b)];
    let wall = 0;
    for (let pixel = 0; pixel < walled.b.depth.length; pixel++) if (isWall(walled.b, pixel)) wall++;
    const feet = [columnFeet(walled.a), columnFeet(walled.b)];
    if (process.env.RENDER_TEST_VERBOSE) {
      const { clearShare, mean } = walled;
      console.log(name, change.far, { clearShare, mean, outline, wall }, feet, holes);
    }
    assert.ok(wall >= 0.1 * walled.b.depth.length, `${name}: only ${wall} pixels of wall`);
    // Nobody sees under the ground, from the coarse tile or from the three finer ones.
    for (const { onFloor, above } of feet) {
      assert.ok(onFloor >= 100, `${name}: only ${onFloor} columns reach the floor`);
      assert.ok(above <= 4, `${name}: ${above} columns end above the floor`);
    }
    assert.deepEqual(holes, [0, 0], `${name}: sky shows through the corner`);
    assert.ok(
      walled.clearShare <= MAX_CLEAR_SHARE && walled.mean <= MAX_MEAN_STEPS,
      `${name}: when ${change.gone} gives way, ${(walled.clearShare * 100).toFixed(3)}% of the pixels change clearly, ${walled.mean.toFixed(3)} steps on average`,
    );
    assert.ok(
      outline <= MAX_SKY_CHANGE,
      `${name}: ${outline} pixels turn from sky to wall or ground or back`,
    );
  }
});

/**
 * How many pixels within `reach` pixels of a world point show a surface
 * in one frame that is more than `meters` higher or lower than in the
 * other, or sky in one and not in the other.
 */
function surfaceMoved(a, b, point, reach = 40, meters = 3) {
  const [x, y] = project(a, point).map(Math.round);
  let moved = 0;
  for (let row = Math.max(0, y - reach); row <= Math.min(a.height - 1, y + reach); row++) {
    for (
      let column = Math.max(0, x - reach);
      column <= Math.min(a.width - 1, x + reach);
      column++
    ) {
      const before = shownAt(a, column, row);
      const after = shownAt(b, column, row);
      if (before === null || after === null) {
        if (before !== after) moved++;
      } else if (Math.abs(before[2] - after[2]) > meters) moved++;
    }
  }
  return moved;
}

test("late tiles at an inside corner start with the corner as the coarser tile closed it", async () => {
  // A level change by distance cannot show what is at stake here: the
  // cells of a wall are those of the level its foot's distance calls for,
  // a pixel or two wide, and the corner is one cell. So the camera is put
  // close over the corner, looking down into it from the quarter that was
  // cut out, while only 4 m tiles have arrived. The corner is then a cell
  // of 4 m. The 1 m tiles arrive all at once and start in the shape of
  // the 4 m tile, corner and all.
  const height = await cornerHeight();
  const corner = [...INSIDE_CORNER, height];
  for (const { quarter, azimuth } of QUARTERS) {
    const camera = {
      target: [INSIDE_CORNER[0], INSIDE_CORNER[1], height + 60],
      distance: 300,
      elevation: 1,
      azimuth,
    };
    const late = async (label, options) => {
      const session = `late corner ${label}`;
      const shot = (step, more) =>
        drawOf(cutName(quarter), `corner-${quarter}-${label}-${step}`, camera, {
          session,
          easeMs: EASE_MS,
          ...options,
          ...more,
        });
      await shot("loading", { rounds: 6 });
      const before = await shot("before", { rounds: 0, landed: true, waitMs: LONG_MS });
      const arrived = await shot("arrived", {});
      assert.ok(
        before.drawn.every((key) => levelOf(key) === 2),
        `${quarter}: ${before.drawn}`,
      );
      assert.ok(
        arrived.drawn.some((key) => AROUND_CORNER.includes(key)),
        `${quarter}: ${arrived.drawn}`,
      );
      return surfaceMoved(before, arrived, corner);
    };
    const moved = await late("told", {});
    const untold = await late("untold", { closeCorners: false });
    if (process.env.RENDER_TEST_VERBOSE)
      console.log("late at inside corner", quarter, { moved, untold });
    assert.ok(moved <= 5, `${quarter}: the surface moves at ${moved} pixels by the corner`);
    // The quarter lies along the cells' diagonal or across it. Along it,
    // each tile's wall lies inside the other's, and nothing has to be told.
    // Across it, a tile that is not told the ground past its corner leaves
    // a notch where the coarser tile had ground.
    if (quarter === "se" || quarter === "nw") {
      assert.ok(untold >= 100, `${quarter}: untold, the surface moves at only ${untold} pixels`);
    } else {
      assert.ok(untold <= 5, `${quarter}: untold, the surface moves at ${untold} pixels`);
    }
  }
});

test("a tile is told the ground past its corners from whatever tile holds it", async () => {
  // Three tiles of 9 samples a side around the south-east end of an L:
  // the tile itself, the tile across its north-east corner at its own
  // spacing, and a tile of twice the spacing that covers the same ground.
  const size = 9;
  const ground = (x, y) => 100 + 3 * x - 2 * y + 0.01 * x * y;
  const patch = (spacing, west, north, has = () => true) => ({
    size,
    spacing,
    west,
    north,
    heights: Array.from({ length: size * size }, (_, i) => {
      const x = west + (i % size) * spacing;
      const y = north - Math.floor(i / size) * spacing;
      return has(x, y) ? ground(x, y) : null;
    }),
  });
  const own = patch(1, 0, 0);
  const across = patch(1, 8, 8);
  // The coarser tile has no ground east of the tile, as where the tile beside it there was never built.
  const coarser = patch(2, 0, 8, (x, y) => !(x > 8 && y < 0));
  const told = (tiles, from) => callProbe(harness.page, "groundPastCorners", tiles, from);
  const COUNT = 10;
  const close = (a, b) => a !== null && Math.abs(a - b) < 0.02;

  // Nothing loaded across: nothing is known.
  assert.ok((await told([own], [null, null])).every((height) => height === null));

  // The tile across at the same spacing gives the samples 1, 2, 4 and 8 east of the corner on the north row.
  const exact = await told([own, across], [1, null]);
  assert.equal(exact.length, 2 * COUNT);
  for (const [level, out] of [1, 2, 4, 8].entries()) {
    assert.ok(close(exact[level], ground(8 + out, 0)), `${out} out: ${exact[level]}`);
  }
  // Past the tile's own side there is nothing to ask for, and the other corner was not looked at.
  assert.ok(exact.slice(4).every((height) => height === null));

  // A coarser tile has every second sample. The one in between is on the line between two.
  const fromCoarser = await told([own, coarser], [1, null]);
  assert.ok(close(fromCoarser[0], (ground(8, 0) + ground(10, 0)) / 2), `1 out: ${fromCoarser[0]}`);
  for (const [at, out] of [2, 4, 8].entries()) {
    assert.ok(close(fromCoarser[at + 1], ground(8 + out, 0)), `${out} out: ${fromCoarser[at + 1]}`);
  }

  // The south-west corner: west of the tile, on its south row. No ground there is told as none.
  const west = patch(1, -8, -8, (x) => x >= -3);
  const southWest = await told([own, west], [null, 1]);
  assert.ok(southWest.slice(0, COUNT).every((height) => height === null));
  for (const [level, out] of [1, 2].entries()) {
    assert.ok(
      close(southWest[COUNT + level], ground(-out, -8)),
      `${out} out: ${southWest[COUNT + level]}`,
    );
  }
  assert.equal(southWest[COUNT + 2], null);
  assert.equal(southWest[COUNT + 3], null);
});

// Tiles that arrive late.

// Views whose finer tiles are held back: the camera is already where it
// means to be, far closer than the distance morphing covers, when the
// last two levels arrive. `rounds` is how many rounds of fetching the view
// gets before they do.
//
// Drawn at once, 6.7% of the pixels of the view from above change. Until
// slopes on a tile's edge were measured across it (issue 80) that view
// needed twice the share of an ordinary change of level: the coarser the
// level a tile is held at, the more of its normals are on an edge.
const LATE_VIEWS = [
  { name: "close", camera: { distance: 600 }, rounds: 6 },
  {
    name: "low",
    camera: { distance: 800, elevation: 12 * DEGREES, azimuth: 300 * DEGREES },
    rounds: 6,
  },
  {
    name: "from above",
    camera: { distance: 1500, elevation: 60 * DEGREES },
    rounds: 5,
  },
];

/** How many levels `key` is under the tile of `keys` that covers it, and that tile's place in `keys`. */
function coveredBy(key, keys) {
  let [level, column, row] = parse(key);
  for (let up = 0; level <= 8; up++, level++, column >>= 1, row >>= 1) {
    const at = keys.indexOf(`${level}/${column}/${row}`);
    if (at >= 0) return { up, at };
  }
  return undefined;
}

test("a tile that goes on screen late starts as the ground was drawn before it and is its own a moment later", async () => {
  let mostLevels = 0;
  for (const { name, camera, rounds } of LATE_VIEWS) {
    const late = async (label, options) => {
      const session = `late ${label} ${name}`;
      const shot = (step, more) =>
        draw(`late-${name}-${label}-${step}`, camera, { session, ...options, ...more }, SEAM_SIZE);
      // The view loads its coarse tiles and comes to rest on them.
      await shot("loading", { rounds });
      const before = await shot("before", { rounds: 0, landed: true, waitMs: LONG_MS });
      // Then everything finer arrives at once.
      const arrived = await shot("arrived", {});
      return { before, arrived, shot };
    };

    const eased = await late("eased", { easeMs: EASE_MS });
    const plain = await late("plain", {});
    const { before, arrived } = eased;
    assert.ok(before.frame.waiting > 0, `${name}: nothing was left to arrive`);
    assert.equal(arrived.frame.waiting, 0);
    assert.deepEqual(arrived.frame.drawn, plain.arrived.frame.drawn);

    // Every new tile is held as many levels up as the tile it replaced
    // was above it, on top of what that tile was held at itself.
    let most = 0;
    for (const [i, key] of arrived.frame.drawn.entries()) {
      const { up, at } = coveredBy(key, before.frame.drawn);
      assert.equal(
        arrived.frame.coarseness[i],
        before.frame.coarseness[at] + up,
        `${name}: ${key} replaced ${before.frame.drawn[at]}`,
      );
      most = Math.max(most, up);
    }
    mostLevels = Math.max(mostLevels, most);
    assert.ok(arrived.frame.easing, `${name}: the stream did not ask for another frame`);

    // So the frame they arrive in is the frame before, to within the
    // threshold of an ordinary change of level.
    const easedIn = frameDifference(before.frame, arrived.frame);
    const popped = frameDifference(plain.before.frame, plain.arrived.frame);
    if (process.env.RENDER_TEST_VERBOSE) console.log(name, { easedIn, popped });
    assert.ok(
      easedIn.clearShare <= MAX_CLEAR_SHARE && easedIn.mean <= MAX_MEAN_STEPS,
      `${name}: when late tiles arrive, ${(easedIn.clearShare * 100).toFixed(3)}% of the pixels change clearly, ${easedIn.mean.toFixed(3)} steps on average`,
    );
    // The check has to be able to see a pop: drawn at once there is one.
    assert.ok(
      popped.clearShare > 5 * MAX_CLEAR_SHARE,
      `${name}: drawn at once only ${(popped.clearShare * 100).toFixed(3)}% of the pixels change`,
    );

    // Part of the way down, each tile is where the curve puts it, and the
    // picture is on the way from the one to the other.
    const partWay = await eased.shot("part-way", { waitMs: EASE_MS / 2 });
    for (const [i, key] of partWay.frame.drawn.entries()) {
      const expected = easedCoarseness(arrived.frame.coarseness[i], EASE_MS / 2, EASE_MS);
      assert.ok(
        Math.abs(partWay.frame.coarseness[i] - expected) < 1e-6,
        `${name}: ${key} is held ${partWay.frame.coarseness[i]} levels up, not ${expected}`,
      );
    }
    assert.ok(partWay.frame.easing);
    const toStart = frameDifference(partWay.frame, arrived.frame);
    const toEnd = frameDifference(partWay.frame, plain.arrived.frame);
    assert.ok(toStart.mean > 0 && toEnd.mean > 0, `${name}: part way is not in between`);
    assert.ok(toEnd.mean < popped.mean, `${name}: part way is no closer to the end`);

    // At rest the picture is the one the view alone decides, to the bit.
    const rested = await eased.shot("rested", { waitMs: LONG_MS });
    assert.ok(!rested.frame.easing, `${name}: the ease never ended`);
    assert.ok(rested.frame.coarseness.every((left) => left === 0));
    assert.ok(rested.frame.rgba.equals(plain.arrived.frame.rgba), `${name}: color at rest differs`);
    assert.ok(sameFloats(rested.frame.depth, plain.arrived.frame.depth), `${name}: depth differs`);
  }
  assert.ok(mostLevels >= 2, "no tile came in two levels late");
});

test("a tile held coarser is drawn in that shape, and the curve down ends where it should", async () => {
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const { camera, rounds } = LATE_VIEWS[0];
  // Without skirts, so the picture is the heightmaps and nothing else.
  const options = { session: "late shape", easeMs: EASE_MS, skirtCells: 0 };
  await draw("late-shape-loading", camera, { ...options, rounds });
  await draw("late-shape-before", camera, { ...options, rounds: 0, landed: true, waitMs: LONG_MS });
  let started;
  for (const waitMs of [0, EASE_MS / 2]) {
    const { frame, heightmaps, tiles } = await draw(`late-shape-${waitMs}`, camera, {
      ...options,
      waitMs,
    });
    assert.ok(frame.coarseness.some((left) => left > 0.5));
    // The depth buffer is the ground held coarser, as the test's own copy
    // of the rule has it, and not the ground the view comes to rest on.
    const rested = tiles.map((tile) => morphed(tile, frame.eye, frame.fullDetailDistance));
    const toHeld = mean(depthErrors(frame, heightmaps));
    const toRested = mean(depthErrors(frame, rested));
    if (process.env.RENDER_TEST_VERBOSE) console.log(waitMs, { toHeld, toRested });
    assert.ok(toHeld < 1.5e-4, `${waitMs} ms: depth is ${toHeld} off the ground held coarser`);
    assert.ok(
      toRested > (waitMs === 0 ? 3 : 1.3) * toHeld,
      `${waitMs} ms: depth is as close to the ground at rest (${toRested}) as to the held one (${toHeld})`,
    );
    // Part of the way down it is no longer the shape it started in either.
    if (waitMs > 0) {
      const toStart = mean(depthErrors(frame, started));
      assert.ok(
        toStart > 1.3 * toHeld,
        `depth is still the starting shape (${toStart}, ${toHeld})`,
      );
    } else {
      started = heightmaps;
    }
  }

  // The app's curve against the test's copy of it, and where it ends: one
  // level takes EASE_MS, and eight take three times that, not eight times.
  const times = Array.from({ length: 41 }, (_, i) => i * 25);
  for (const start of [0, 0.4, 1, 1.7, 3, 8]) {
    const { easeMs, left } = await callProbe(harness.page, "easeCurve", start, times);
    assert.equal(easeMs, EASE_MS);
    assert.equal(left[0], start);
    for (const [i, ms] of times.entries()) {
      assert.ok(
        Math.abs(left[i] - easedCoarseness(start, ms, EASE_MS)) < 1e-9,
        `${start} at ${ms}`,
      );
      assert.ok(i === 0 || left[i] <= left[i - 1], `from ${start} the curve rises at ${ms} ms`);
      // No jump from one frame to the next: 25 ms is a tenth of a level at the last, even pace.
      assert.ok(i === 0 || left[i - 1] - left[i] <= Math.max(0.1, left[i - 1] * 0.1) + 1e-9);
    }
  }
  const after = async (start, ms) =>
    (await callProbe(harness.page, "easeCurve", start, [ms])).left[0];
  assert.equal(await after(1, EASE_MS), 0);
  assert.ok((await after(1, EASE_MS - 1)) > 0);
  assert.equal(await after(8, 3.1 * EASE_MS), 0);
});

test("a coarser tile that comes back takes what the finer ones had left, and ground new on screen starts as it is", async () => {
  const [{ camera, rounds }] = LATE_VIEWS;
  const options = { session: "late back", easeMs: EASE_MS };
  const shot = (more, [width, height] = [WIDTH, HEIGHT]) =>
    renderPyramid(harness.page, NAME, camera, width, height, { ...options, ...more });
  await shot({ rounds });
  await shot({ rounds: 0, landed: true, waitMs: LONG_MS });
  const arrived = await shot({});
  // The same view on a screen a third the size, in the same instant, puts
  // coarser tiles back over finer ones that had only just arrived. It sees
  // no new ground, so nothing has to load.
  const away = await shot({}, [WIDTH / 3, HEIGHT / 3]);
  assert.equal(away.rounds, 0, "the smaller screen had to fetch tiles");
  assert.notDeepEqual(away.drawn, arrived.drawn);
  let kept = 0;
  for (const [i, key] of away.drawn.entries()) {
    const level = levelOf(key);
    const under = arrived.drawn
      .map((fine, at) => ({ down: coveredBy(fine, [key])?.up, left: arrived.coarseness[at] }))
      .filter(({ down }) => down !== undefined);
    const expected = Math.max(0, ...under.map(({ down, left }) => left - down));
    assert.equal(away.coarseness[i], expected, `${key} at level ${level}`);
    if (expected > 0) kept++;
  }
  assert.ok(kept > 0, "no coarser tile had anything to take over");

  // Ground that was not on screen a frame ago has nothing to keep to:
  // the first tile of a visit is drawn as it is.
  const first = await shot({ session: "late first", rounds: 1 });
  assert.equal(first.drawn.length, 1);
  assert.deepEqual(first.coarseness, [0]);
  assert.ok(!first.easing);
});

// A tile against the four finer tiles under it, each drawn without the
// other and without selection: the same ground from two sets of samples.
// The camera stands where the coarse tile is fine enough for all it
// covers, which is where selection may draw either.
const COARSE_AND_FINE = [
  { name: "2 m and 1 m", coarse: "1/25/89", above: 700 },
  { name: "4 m and 2 m", coarse: "2/13/45", above: 1400 },
  // From half as far again, where the ground is changing into the level above.
  { name: "2 m and 1 m, farther", coarse: "1/25/89", above: 1050 },
];

test("a slope is lit the same from a coarse tile as from the fine tiles under it", async () => {
  for (const { name, coarse, above } of COARSE_AND_FINE) {
    const [level, column, row] = parse(coarse);
    const fine = [0, 1, 2, 3].map(
      (i) => `${level - 1}/${2 * column + (i % 2)}/${2 * row + (i >> 1)}`,
    );
    const parent = await appTile(coarse);
    const side = (parent.size - 1) * parent.spacing;
    // Looking steeply down at the middle of the tile from above its highest point.
    const camera = {
      target: [parent.west + side / 2, parent.north - side / 2, parent.maxHeight],
      distance: above,
      elevation: 70 * DEGREES,
      azimuth: 30 * DEGREES,
    };
    const pair = async (label, options) => {
      const shot = (keys, which) =>
        renderTiles(harness.page, NAME, keys, camera, ...SEAM_SIZE, options).then((frame) => {
          writePng(frame, `${OUTPUT_DIR}pyramid-same-light-${label}-${which}.png`);
          assert.deepEqual(frame.errors, [], "WebGPU reported errors");
          return frame;
        });
      const a = await shot([coarse], "coarse");
      const b = await shot(fine, "fine");
      return { a, b, ...frameDifference(a, b) };
    };
    const morphedPair = await pair(name.replaceAll(" ", "-"), {});
    const plainPair = await pair(`${name.replaceAll(" ", "-")}-plain`, { morph: false });
    if (process.env.RENDER_TEST_VERBOSE) {
      const numbers = ({ clearShare, mean }) => ({ clearShare, mean });
      console.log(name, numbers(morphedPair), numbers(plainPair));
    }
    // The coarse tile is one selection could draw here, and most of the frame is ground.
    const pixels = cellPixels(parent, morphedPair.a, info.camera.fovY);
    assert.ok(pixels <= MAX_CELL_PIXELS, `${name}: the coarse tile's cells are ${pixels} px wide`);
    let ground = 0;
    for (let i = 0; i < morphedPair.a.depth.length; i++) if (morphedPair.a.depth[i] > 0) ground++;
    assert.ok(ground > morphedPair.a.depth.length / 2, `${name}: only ${ground} pixels of ground`);
    // The same written tolerance as for a change of level.
    assert.ok(
      morphedPair.clearShare <= MAX_CLEAR_SHARE && morphedPair.mean <= MAX_MEAN_STEPS,
      `${name}: ${(morphedPair.clearShare * 100).toFixed(3)}% of the pixels differ clearly, ${morphedPair.mean.toFixed(3)} steps on average`,
    );
    // The check has to be able to tell the two apart: drawn from their own samples they differ.
    assert.ok(
      plainPair.clearShare > 5 * MAX_CLEAR_SHARE,
      `${name}: from their own samples only ${(plainPair.clearShare * 100).toFixed(3)}% of the pixels differ`,
    );
    // The coarse tile has no edge along its middle, where the four fine
    // tiles meet. With their normals measured across those edges there is
    // no line there. Left one-sided there is one.
    const oneSided = await pair(`${name.replaceAll(" ", "-")}-one-sided`, { mendEdges: false });
    assertNoLine(
      name,
      lineAlongEdges({ mended: morphedPair.b, plain: oneSided.b, reference: morphedPair.a }),
    );
  }
});

test("edges are mended a little each frame, and the picture at rest is the same however they were", async () => {
  const camera = { distance: 1500, elevation: 60 * DEGREES };
  const shot = (name, { camera: moved, ...options }) =>
    draw(`mend-${name}`, { ...camera, ...moved }, options, SEAM_SIZE);
  const { frame: rested } = await shot("rested", { session: "mend rested" });
  assert.ok(!rested.mending);
  assert.ok(rested.drawn.length >= 8, `only ${rested.drawn.length} tiles are drawn`);

  // With no time for it, a frame mends one tile and leaves the rest. The
  // frame says so, which is what has the page draw again.
  const slow = { session: "mend slow", mendMsPerFrame: 0 };
  const { frame: first } = await shot("first", { ...slow, rest: false });
  assert.deepEqual(first.drawn, rested.drawn);
  assert.ok(first.mending, "the first frame mended every edge");
  assert.ok(!first.rgba.equals(rested.rgba), "nothing was left to mend");
  // Frame after frame of the same view, the work ends, and the picture is
  // the one that was mended all at once, to the bit.
  let frame = first;
  let frames = 0;
  for (; frame.mending; frames++) {
    assert.ok(frames < 200, "the edges were never all mended");
    frame = (await shot("later", { ...slow, rest: false })).frame;
  }
  assert.ok(frames >= 2, `it took only ${frames} more frames`);
  assert.ok(frame.rgba.equals(rested.rgba), "mended a tile at a time, the picture differs");

  // Tiles that arrive a level at a time are mended from coarser tiles
  // first and from their neighbors later. It comes to the same.
  const stepped = { session: "mend stepped" };
  for (let rounds = 1; rounds < 6; rounds++) await shot("stepped", { ...stepped, rounds });
  const { frame: steppedRest } = await shot("stepped", stepped);
  assert.deepEqual(steppedRest.drawn, rested.drawn);
  assert.ok(
    steppedRest.rgba.equals(rested.rgba),
    "arriving a level at a time, the picture differs",
  );

  // Every edge between two drawn tiles is measured across, at the level
  // that is drawn there or finer: a tile beside a coarser one from the
  // coarser tile's samples, and the coarser one from the tile above its
  // finer neighbors, which is always loaded.
  const across = [
    [0, -1],
    [1, 0],
    [0, 1],
    [-1, 0],
  ];
  let besideCoarser = 0;
  let besideFiner = 0;
  for (const [i, key] of rested.drawn.entries()) {
    const [level, column, row] = parse(key);
    for (const [edge, [east, south]] of across.entries()) {
      const there = `${level}/${column + east}/${row + south}`;
      const beside = rested.drawn.find((other) => other !== key && overlaps(other, there));
      if (!beside) continue;
      const coarser = Math.max(0, levelOf(beside) - level);
      if (levelOf(beside) > level) besideCoarser++;
      if (levelOf(beside) < level) besideFiner++;
      const from = rested.mendedFrom[i][edge];
      assert.ok(
        from !== null && from <= coarser,
        `${key} beside ${beside}: its edge is mended from level ${from}, not ${coarser}`,
      );
    }
  }
  assert.ok(besideCoarser >= 2 && besideFiner >= 2, "the view has no edge between two levels");

  // A tile whose normals were freed and worked out again is mended again.
  // From close by, the coarse tiles of the view go off screen and lose
  // their textures. Back at the view they are drawn in the same frame.
  const freed = { session: "mend freed", idleFrames: 1, longIdleFrames: 3 };
  await shot("freed", freed);
  for (let i = 0; i < 6; i++) await shot("freed-close", { ...freed, camera: { distance: 300 } });
  const { frame: back } = await shot("freed-back", freed);
  assert.ok(back.memory.remade >= 1, "no tile had its normals worked out again");
  assert.deepEqual(back.drawn, rested.drawn);
  assert.ok(back.rgba.equals(rested.rgba), "normals worked out again were left one-sided");

  // Left one-sided, the same view differs along the edges, and nothing is ever left to mend.
  const { frame: oneSided } = await shot("one-sided", {
    session: "mend one-sided",
    mendEdges: false,
    rest: false,
  });
  assert.ok(!oneSided.mending);
  const { clearShare, mean } = frameDifference(oneSided, rested);
  assert.ok(mean > 0 && clearShare < 0.01, `one-sided edges change ${clearShare} of the pixels`);
});

test("far ground is drawn in the morphed shape, not as the tiles were decoded", async () => {
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  for (const view of VIEWS.slice(2)) {
    // Without skirts, so the picture is the heightmaps and nothing else.
    const { frame, heightmaps, tiles } = await draw(`morphed-${view.name}`, view.camera, {
      skirtCells: 0,
    });
    const moved = heightmaps.reduce(
      (count, heightmap, i) =>
        count + heightmap.heights.filter((height, j) => height !== tiles[i].heights[j]).length,
      0,
    );
    const total = tiles.length * manifest.tileSamples ** 2;
    assert.ok(moved > total / 4, `${view.name}: only ${moved} of ${total} samples are morphed`);
    // The depth buffer is far closer to a ray cast of the morphed tiles
    // than to one of the tiles as decoded.
    const toMorphed = mean(depthErrors(frame, heightmaps));
    const toDecoded = mean(depthErrors(frame, tiles));
    if (process.env.RENDER_TEST_VERBOSE) console.log(view.name, { toMorphed, toDecoded, moved });
    assert.ok(toMorphed < 1.5e-4, `${view.name}: depth is ${toMorphed} off the morphed ground`);
    assert.ok(
      toDecoded > 3 * toMorphed,
      `${view.name}: depth is as close to the decoded tiles (${toDecoded}) as to the morphed ones (${toMorphed})`,
    );
  }
});

test("neighbors of different levels are drawn with the same edge", async () => {
  for (const view of SEAM_VIEWS) {
    const { frame, heightmaps, tiles } = await draw(
      `edges-${view.name}`,
      view.camera,
      {},
      SEAM_SIZE,
    );
    // How far a fine tile's edge samples are from the ground its coarser
    // neighbor draws at the same spot, in cells of the coarser neighbor.
    const worstGap = (ground) => {
      let worst = 0;
      let edges = 0;
      ground.forEach((fine, i) => {
        const { size, spacing, west, north, heights } = fine;
        ground.forEach((coarse, j) => {
          if (i === j || coarse.spacing <= spacing) return;
          let shared = 0;
          for (let k = 0; k < size; k++) {
            for (const [column, row] of [
              [k, 0],
              [k, size - 1],
              [0, k],
              [size - 1, k],
            ]) {
              const own = heights[row * size + column];
              const theirs = heightAt(coarse, west + column * spacing, north - row * spacing);
              if (theirs === null || Number.isNaN(own)) continue;
              shared++;
              worst = Math.max(worst, Math.abs(own - theirs) / coarse.spacing);
            }
          }
          // A corner alone is not an edge.
          if (shared > 1) edges++;
        });
      });
      return { worst, edges };
    };
    const drawn = worstGap(heightmaps);
    const decodedGap = worstGap(tiles);
    if (process.env.RENDER_TEST_VERBOSE) console.log(view.name, drawn, decodedGap);
    assert.ok(drawn.edges >= 3, `${view.name}: only ${drawn.edges} edges between levels`);
    // A cell is at most two pixels wide, so this is a twentieth of a pixel.
    assert.ok(
      drawn.worst <= 0.025,
      `${view.name}: an edge is ${drawn.worst.toFixed(3)} cells from its coarser neighbor`,
    );
    // As decoded, the same edges are far apart: that gap is what morphing closes.
    assert.ok(decodedGap.worst > 0.25, `${view.name}: the decoded edges already agree`);
  }
});

// The memory budget.

/** A camera close above a spot of the test area, looking almost straight down. */
const above = (x, y) => ({
  target: [x, y, 2900],
  distance: 400,
  elevation: 75 * DEGREES,
  azimuth: 0,
});
// Four spots far enough apart that no two share a 1 m tile.
/** One tile with its textures: 16-bit heights on the CPU and the GPU, the normals, the uniform block. */
const TILE_BYTES = 513 * 513 * 4 + 770 * 520 * 2 + 128;
/** One tile with its heights only. */
const BARE_BYTES = 513 * 513 * 2;
/** A stream that never frees the textures of a tile it still uses, to test dropping on its own. */
const KEEP_TEXTURES = { idleFrames: 1e9, longIdleFrames: 1e9 };
const FREE = { ...KEEP_TEXTURES, session: "free" };
const SPOTS = {
  west: above(-1400, 1200),
  south: above(0, -1400),
  east: above(1400, 1200),
  middle: above(1500, -300),
};

test("a drawn tile costs its 16-bit heights twice over and its normals once, and the budget follows the device", async () => {
  const { frame } = await draw("budget-cost", SPOTS.west, { session: "cost" });
  const samples = manifest.tileSamples ** 2;
  // The normal texture: the tile's own level, and beside it a column as
  // wide as the next level and as tall as all the coarser levels together,
  // at two bytes a texel.
  let column = 0;
  for (let side = CELLS / 2; Number.isInteger(side); side /= 2) column += side + 1;
  const normals = (manifest.tileSamples + CELLS / 2 + 1) * column * 2;
  assert.equal(normals, 770 * 520 * 2);
  // Two bytes a sample on the CPU, two in the texture, the normals and the
  // uniform block. Every tile here was on screen a few frames ago at most.
  const { tiles, textured, bytes } = frame.memory;
  assert.equal(TILE_BYTES, samples * 4 + normals + 128);
  assert.equal(BARE_BYTES, samples * 2);
  assert.equal(bytes, tiles * TILE_BYTES);
  assert.equal(textured, tiles);
  assert.equal(tiles, frame.live.length);

  const { laptop, phone, picked, text } = await callProbe(harness.page, "budgets", [
    { deviceMemory: 8, coarsePointer: false },
    { deviceMemory: 4, coarsePointer: false },
    { deviceMemory: 8, coarsePointer: true },
    { coarsePointer: true },
    { coarsePointer: false },
  ]);
  assert.equal(frame.memory.budget, laptop, "a stream given no budget has the laptop's");
  assert.deepEqual(picked, [laptop, phone, laptop, phone, laptop]);
  assert.ok(phone < laptop);
  assert.equal(text, `${laptop / 2 ** 20} MB`);
});

test("the tiles used longest ago are dropped, and load again when the camera returns", async () => {
  // With no budget to speak of, the four spots leave this many tiles loaded.
  const free = {};
  for (const [name, camera] of Object.entries(SPOTS)) {
    free[name] = (await draw(`budget-free-${name}`, camera, FREE)).frame;
  }
  assert.equal(free.middle.memory.dropped, 0);
  const newAtLast = free.middle.memory.tiles - free.east.memory.tiles;
  assert.ok(newAtLast >= 4, `the last spot brought only ${newAtLast} new tiles`);

  // A budget that the first three spots fill exactly: the fourth has to
  // push out as many tiles as it brings.
  const budget = free.east.memory.tiles * TILE_BYTES;
  const options = { ...KEEP_TEXTURES, session: "tight", budget };
  const visit = async (name) => {
    const shot = await draw(`budget-tight-${name}`, SPOTS[name], options);
    const { frame } = shot;
    assert.equal(frame.waiting, 0);
    assert.ok(frame.memory.bytes <= budget, `${name}: ${frame.memory.bytes} bytes are held`);
    // What is counted is what is on the GPU, and nothing drawn has been freed.
    assert.equal(frame.live.length, frame.memory.tiles);
    for (const key of frame.drawn) assert.ok(frame.live.includes(key), `${key} was freed`);
    return shot;
  };
  const first = {};
  for (const name of ["west", "south", "east"]) first[name] = (await visit(name)).frame;
  assert.equal(first.east.memory.dropped, 0, "nothing is dropped while the budget holds");
  const fetchedBefore = first.east.fetched.length;

  const { frame: last, heightmaps } = await visit("middle");
  const droppedAtLast = last.memory.dropped;
  assert.equal(droppedAtLast, newAtLast);
  assert.deepEqual(last.drawn, free.middle.drawn);
  assertDepthMatchesRayCast(last, heightmaps);
  // Only tiles loaded for the first spot went, and of those the finest
  // first. The tiles of the two spots visited since still hold, with
  // nothing fetched to draw them again.
  const gone = first.east.live.filter((key) => !last.live.includes(key));
  assert.equal(gone.length, droppedAtLast);
  for (const key of gone) {
    assert.ok(first.west.live.includes(key), `${key} was dropped, and is not the west spot's`);
  }
  const kept = first.west.live.filter((key) => last.live.includes(key));
  const coarsestGone = Math.max(...gone.map(levelOf));
  for (const key of kept) {
    assert.ok(levelOf(key) >= coarsestGone, `${key} was kept, and a coarser tile dropped`);
  }
  assert.ok(gone.some((key) => first.west.drawn.includes(key)));
  const fetchedAfter = fetchedBefore + newAtLast;
  assert.equal(last.fetched.length, fetchedAfter);
  for (const name of ["east", "south"]) {
    const { frame } = await visit(name);
    assert.equal(frame.fetched.length, fetchedAfter, `${name} had to fetch tiles again`);
    assert.deepEqual(frame.drawn, first[name].drawn);
  }

  // Back at the first spot the dropped tiles are fetched again, and the
  // picture is the one drawn the first time, byte for byte.
  const { frame: back } = await visit("west");
  assert.deepEqual(back.fetched.slice(fetchedAfter).sort(), [...gone].sort());
  assert.deepEqual(back.drawn, first.west.drawn);
  assert.ok(back.rgba.equals(first.west.rgba), "the picture changed after its tiles were reloaded");
  assert.ok(
    back.memory.dropped > droppedAtLast,
    "nothing was dropped to make room on the way back",
  );
});

test("a view that needs more than the budget keeps every tile it uses", async () => {
  const { frame: free } = await draw("budget-free-south", SPOTS.south, FREE);
  const budget = 5 * BARE_BYTES;
  const { frame, heightmaps } = await draw("budget-small", SPOTS.south, {
    session: "small",
    budget,
  });
  // The view comes first: it is drawn in full, and holds only what it uses.
  assert.equal(frame.waiting, 0);
  assert.deepEqual(frame.drawn, free.drawn);
  assert.ok(frame.rgba.equals(free.rgba));
  assertDepthMatchesRayCast(frame, heightmaps);
  assert.ok(frame.memory.bytes > budget);
  assert.equal(frame.memory.tiles, frame.memory.inUse);
  // And nothing it does not draw has textures left.
  assert.equal(frame.memory.textured, frame.drawn.length);
  // Moving on, the tiles left behind are dropped at once.
  const { frame: next } = await draw("budget-small-next", SPOTS.west, { session: "small", budget });
  assert.equal(next.waiting, 0);
  assert.equal(next.memory.tiles, next.memory.inUse);
  for (const key of frame.drawn) assert.ok(!next.live.includes(key), `${key} is still held`);
});

const bytesOf = (floats) => Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
const sameFloats = (a, b) => bytesOf(a).equals(bytesOf(b));

/** A camera high above the same spot, which draws the coarse tiles a close view only walks through. */
const highAbove = ({ target }) => ({ ...above(target[0], target[1]), distance: 6000 });

test("a tile that goes off screen gives up its textures, and is drawn right when it comes back", async () => {
  const near = SPOTS.west;
  const far = highAbove(near);
  // What the far view looks like from a stream that has drawn nothing else.
  const { frame: fresh } = await draw("idle-fresh", far, { session: "idle-fresh" });

  for (const [name, longIdleFrames] of Object.entries({ heights: 1e9, normals: 3 })) {
    const options = { session: `idle-${name}`, idleFrames: 1, longIdleFrames };
    const { frame: first } = await draw(`idle-${name}-near`, near, options);
    // The view is only this stream's, so every tile held is one it uses.
    const { tiles } = first.memory;
    assert.equal(first.memory.inUse, tiles);
    const offScreen = tiles - first.drawn.length;
    assert.ok(offScreen >= 3, `only ${offScreen} tiles are held and not drawn`);
    assert.ok(first.memory.textured >= first.drawn.length);

    // Five more frames of the same view, and nothing more arrives.
    let rested = first;
    for (let i = 0; i < 5; i++) rested = (await draw(`idle-${name}-near`, near, options)).frame;
    assert.deepEqual(rested.drawn, first.drawn);
    assert.ok(rested.rgba.equals(first.rgba), "freeing textures changed the picture");
    assert.equal(rested.memory.tiles, tiles, "a tile in use was dropped");
    assert.equal(rested.memory.textured, first.drawn.length);
    const drawnBytes = first.drawn.length * TILE_BYTES;
    // A tile close to being drawn keeps its normals however long it waits.
    const close = rested.soon.filter((key) => !first.drawn.includes(key));
    if (name === "normals") {
      // Only heights are left of the other tiles that are not on screen.
      assert.equal(
        rested.memory.bytes,
        drawnBytes +
          close.length * (TILE_BYTES - BARE_BYTES) +
          (offScreen - close.length) * BARE_BYTES,
      );
    } else {
      // The heightmap texture is gone and the normals are still there.
      assert.equal(rested.memory.bytes, drawnBytes + offScreen * (TILE_BYTES - BARE_BYTES));
    }
    assert.equal(rested.memory.remade, 0);

    // The camera pulls away, and coarse tiles that had lost their textures
    // are on screen in the same frame, with the picture a fresh stream draws.
    const { frame: back } = await draw(`idle-${name}-far`, far, options);
    const returned = back.drawn.filter(
      (key) => first.live.includes(key) && !first.drawn.includes(key),
    );
    assert.ok(returned.length >= 1, "no tile came back on screen");
    assert.equal(back.rounds, 0, "the far view had to wait for a tile");
    assert.deepEqual(back.drawn, fresh.drawn);
    assert.ok(back.rgba.equals(fresh.rgba), `${name}: the picture differs from a fresh stream's`);
    assert.ok(
      sameFloats(back.depth, fresh.depth),
      `${name}: the ground differs from a fresh stream's`,
    );
    // Normals are worked out again only where they had been freed. The
    // camera got here in one jump, so no worker had them back in time.
    const freed = returned.filter((key) => !close.includes(key));
    assert.ok(freed.length >= 1, "every tile that came back had kept its normals");
    assert.equal(back.memory.remade, name === "normals" ? freed.length : 0);
    assert.equal(back.memory.remadeAhead, 0);
  }
});

test("a tile that lost its normals has them back from a worker before it is drawn again", async () => {
  const near = SPOTS.west;
  const far = highAbove(near);
  const { frame: fresh } = await draw("ahead-fresh", far, { session: "idle-fresh" });
  // Pulling back toward the far view, the last view that does not draw the
  // far view's tiles yet: they are close to being drawn there.
  let nearly;
  for (let distance = far.distance * 0.97; !nearly; distance *= 0.97) {
    assert.ok(distance > near.distance, "the far view's tiles are drawn from everywhere");
    const camera = { ...far, distance };
    const { frame } = await draw("ahead-search", camera, { session: "ahead-search" });
    if (fresh.drawn.some((key) => frame.drawn.includes(key))) continue;
    for (const key of fresh.drawn) assert.ok(frame.soon.includes(key), `${key} is not close`);
    nearly = camera;
  }

  const bytes = {};
  for (const bakeAhead of [true, false]) {
    const options = { session: `ahead-${bakeAhead}`, idleFrames: 1, longIdleFrames: 3, bakeAhead };
    let rested;
    for (let i = 0; i < 6; i++) rested = (await draw("ahead-near", near, options)).frame;
    for (const key of fresh.drawn) {
      assert.ok(rested.live.includes(key) && !rested.drawn.includes(key));
      assert.ok(!rested.soon.includes(key), `${key} is close to being drawn from the near view`);
    }
    assert.equal(rested.memory.textured, rested.drawn.length);

    // Close to the far view, a worker is asked for the normals, and the
    // view at rest has them.
    const { frame: close } = await draw("ahead-nearly", nearly, options);
    assert.equal(close.memory.remaking, 0);
    if (bakeAhead) assert.ok(close.memory.remadeAhead >= fresh.drawn.length);
    else assert.equal(close.memory.remadeAhead, 0);
    bytes[bakeAhead] = close.memory.bytes;

    // In the far view the tiles are on screen in the same frame, with the
    // picture of a stream that has drawn nothing else.
    const { frame: back } = await draw(`ahead-far-${bakeAhead}`, far, options);
    assert.equal(back.rounds, 0, "the far view had to wait for a tile");
    assert.deepEqual(back.drawn, fresh.drawn);
    assert.ok(back.rgba.equals(fresh.rgba), "the picture differs from a fresh stream's");
    assert.ok(sameFloats(back.depth, fresh.depth), "the ground differs from a fresh stream's");
    // Without the workers the page works them out, as it did before.
    const onPage = back.memory.remade - close.memory.remade;
    assert.equal(onPage, bakeAhead ? 0 : fresh.drawn.length);
  }
  // Normals a worker gave back are counted: a normal texture for each tile.
  assert.ok(bytes.true - bytes.false >= fresh.drawn.length * 770 * 520 * 2);
});

test("a view that passes the budget with its textures fits it without those it does not draw", async () => {
  // The view on its own, with nothing freed.
  const { frame: free } = await draw("budget-alone-south", SPOTS.south, {
    ...KEEP_TEXTURES,
    session: "alone",
  });
  const { tiles } = free.memory;
  const drawn = free.drawn.length;
  // Room for the drawn tiles' textures and everyone's heights, and no more.
  const budget = drawn * TILE_BYTES + (tiles - drawn) * BARE_BYTES;
  assert.ok(budget < free.memory.bytes, "the view fits the budget as it is");
  const { frame } = await draw("budget-fits", SPOTS.south, {
    ...KEEP_TEXTURES,
    session: "fits",
    budget,
  });
  assert.equal(frame.waiting, 0);
  assert.ok(frame.memory.bytes <= budget, `${frame.memory.bytes} bytes are held`);
  assert.equal(frame.memory.tiles, tiles, "a tile the view uses was dropped");
  assert.equal(frame.memory.dropped, 0);
  assert.equal(frame.memory.textured, drawn);
  assert.deepEqual(frame.drawn, free.drawn);
  assert.ok(frame.rgba.equals(free.rgba));
});

// Flights along the crest of the whole range, 110 km in steps of 500 m.
// The low ones look along the ground toward the horizon, which takes the
// most tiles: fine ones in front and every coarser level behind them.
const FLIGHTS = {
  "low along the crest": { distance: 1500, elevation: 8 * DEGREES, azimuth: 180 * DEGREES },
  "skimming the ground": { distance: 300, elevation: 2 * DEGREES, azimuth: 180 * DEGREES },
  "over the shoulder": { distance: 6000, elevation: 30 * DEGREES, azimuth: 200 * DEGREES },
  "looking down": { distance: 2500, elevation: 80 * DEGREES, azimuth: 0 },
};
const SCREENS = {
  laptop: [2880, 1800],
  phone: [1179, 2556],
};

function flightPath(camera, { andBack = false } = {}) {
  const path = [];
  for (let y = -55_000; y <= 55_000; y += 500) path.push({ ...camera, target: [2000, y, 2400] });
  return andBack ? [...path, ...path.toReversed()] : path;
}

test("a flight across the whole range holds no more than the budget, or than one view needs", async () => {
  const budgets = await callProbe(harness.page, "budgets", []);
  const peaks = [];
  for (const [device, [width, height]] of Object.entries(SCREENS)) {
    const budget = budgets[device];
    for (const [name, camera] of Object.entries(FLIGHTS)) {
      // Once resting at each step until the view is final, once moving on
      // after a single round of fetches.
      for (const roundsPerStep of [0, 1]) {
        const log = await callProbe(harness.page, "fly", RANGE_MANIFEST, {
          width,
          height,
          budget,
          path: flightPath(camera),
          roundsPerStep,
        });
        const label = `${device}, ${name}, ${roundsPerStep === 0 ? "resting" : "moving"}`;
        assert.deepEqual(log.faults, [], label);
        // A view's own tiles are kept whatever they cost. Nothing else may pass the budget.
        for (const [at, step] of log.steps.entries()) {
          assert.ok(
            step.bytes <= Math.max(budget, step.inUseBytes),
            `${label}, view ${at}: ${step.bytes} bytes were held, over ${budget} and over the ${step.inUseBytes} the view held`,
          );
        }
        // What a view cannot do without: the textures of the tiles it
        // draws, and the heights of every tile it uses.
        const needOf = (step) =>
          step.drawn * log.tileBytes + (step.inUse - step.drawn) * log.bareBytes;
        const worst = log.steps.reduce((a, b) => (needOf(b) > needOf(a) ? b : a));
        const needed = needOf(worst);
        const withTextures = worst.inUse * log.tileBytes;
        // Each budget is large enough that no view alone fills it past the
        // brim: see "The memory budget" in
        // docs/architecture/renderer/streaming.md.
        assert.ok(
          needed <= budget,
          `${label}: one view used ${worst.inUse} tiles, ${Math.round(needed / 2 ** 20)} MB`,
        );
        // Textures only for what is drawn saves a sixth at the least.
        assert.ok(needed <= (withTextures * 5) / 6, `${label}: ${needed} of ${withTextures}`);
        // And it was needed: the flight fetched far more than it may hold.
        assert.ok(log.fetched * log.tileBytes > 4 * budget, `${label}: ${log.fetched} fetched`);
        assert.ok(log.steps.at(-1).dropped > 0, label);
        if (roundsPerStep === 0) assert.equal(log.steps.at(-1).waiting, 0, label);
        peaks.push(
          `${label}: ${worst.inUse} tiles in one view, ${worst.drawn} drawn (${Math.round(needed / 2 ** 20)} MB, ${Math.round(withTextures / 2 ** 20)} MB if all had textures), ${log.fetched} fetched`,
        );
      }
    }
  }
  console.log(peaks.join("\n"));
});

test("a budget smaller than a view with all its textures still holds, by freeing the ones not drawn", async () => {
  // Skimming the ground on the laptop screen: 327 MB with textures on every tile, 240 MB without the idle ones.
  const [width, height] = SCREENS.laptop;
  const budget = 256 * 2 ** 20;
  for (const roundsPerStep of [0, 1]) {
    const log = await callProbe(harness.page, "fly", RANGE_MANIFEST, {
      ...KEEP_TEXTURES,
      width,
      height,
      budget,
      path: flightPath(FLIGHTS["skimming the ground"]),
      roundsPerStep,
    });
    assert.deepEqual(log.faults, []);
    const most = Math.max(...log.steps.map((step) => step.inUse));
    assert.ok(most * log.tileBytes > budget, "no view would have passed the budget");
    for (const [at, step] of log.steps.entries()) {
      assert.ok(step.bytes <= budget, `view ${at}: ${step.bytes} bytes are held`);
      assert.ok(step.textured >= step.drawn, `view ${at}: a drawn tile has no textures`);
    }
  }
});

test("flying out and back fetches the ground behind again, and no more than that", async () => {
  const { laptop } = await callProbe(harness.page, "budgets", []);
  const [width, height] = SCREENS.laptop;
  const camera = FLIGHTS["looking down"];
  const fly = (path, budget) =>
    callProbe(harness.page, "fly", RANGE_MANIFEST, {
      width,
      height,
      budget,
      path,
      roundsPerStep: 0,
    });
  const out = await fly(flightPath(camera), laptop);
  const unlimited = await fly(flightPath(camera), Number.MAX_SAFE_INTEGER);
  // Flying one way, a dropped tile is never one the flight comes to need.
  assert.equal(out.fetched, unlimited.fetched);
  assert.equal(unlimited.steps.at(-1).dropped, 0);

  const outAndBack = await fly(flightPath(camera, { andBack: true }), laptop);
  assert.deepEqual(outAndBack.faults, []);
  assert.ok(outAndBack.fetched > out.fetched, "nothing was fetched again on the way back");
  assert.ok(outAndBack.fetched <= 2 * out.fetched);
  // The turn itself costs nothing: the ground just flown over is still held.
  const turn = flightPath(camera).length;
  const atTurn = outAndBack.steps[turn - 1];
  // Six kilometers back, about what the budget keeps behind this view.
  const afterTurn = outAndBack.steps[turn + 12];
  assert.equal(afterTurn.dropped, atTurn.dropped, "tiles were dropped just after turning back");
});

test("flying, zooming out and turning at ordinary speeds work no normals out on the page's thread", async () => {
  const budgets = await callProbe(harness.page, "budgets", []);
  // Ground speed of a fast drag, a wheel turned steadily, and a slow orbit.
  const shoulder = FLIGHTS["over the shoulder"];
  const flight = Array.from({ length: 2000 }, (_, i) => ({
    ...shoulder,
    target: [2000, -10_000 + 10 * i, 2400],
  }));
  // Both of the others first skim along for 700 frames, long enough for
  // the coarse tiles above the view to lose their normals.
  const skim = (camera) =>
    Array.from({ length: 700 }, (_, i) => ({ ...camera, target: [2000 + i, 0, 2400] }));
  const over = { target: [2700, 0, 2400], elevation: 45 * DEGREES, azimuth: 0, distance: 300 };
  const zoomOut = (rate) => {
    const path = skim(over);
    for (let distance = 300; distance < 80_000; distance *= rate) path.push({ ...over, distance });
    return path;
  };
  const low = { target: [2700, 0, 2400], elevation: 15 * DEGREES, azimuth: 0, distance: 1500 };
  const turn = skim(low);
  // A degree a frame: all the way round in six seconds.
  for (let degrees = 0; degrees <= 360; degrees++) {
    turn.push({ ...low, azimuth: degrees * DEGREES });
  }

  const counts = [];
  for (const [device, [width, height]] of Object.entries(SCREENS)) {
    const fly = async (path, bakeFrames) => {
      const log = await callProbe(harness.page, "fly", RANGE_MANIFEST, {
        width,
        height,
        budget: budgets[device],
        path,
        roundsPerStep: 1,
        bakeFrames,
      });
      assert.deepEqual(log.faults, []);
      return log.steps.at(-1);
    };
    // A worker has a tile's normals back three frames after it is asked.
    const paths = { flight, "zoom out": zoomOut(1.02), turn };
    for (const [name, path] of Object.entries(paths)) {
      const end = await fly(path, 3);
      assert.equal(end.remade, 0, `${device}, ${name}`);
      counts.push(`${device}, ${name}: ${end.remadeAhead} from a worker`);
    }
    // The same zoom out with no worker to ask: the page works them out.
    const onPage = await fly(zoomOut(1.02), 0);
    assert.ok(onPage.remade >= 10, `${device}: ${onPage.remade} worked out on the page`);
    assert.equal(onPage.remadeAhead, 0);
    // A zoom out too fast for the workers, 300 m to 80 km in under half a
    // second, still draws every tile it needs: the page fills in.
    const fast = await fly(zoomOut(1.25), 3);
    assert.ok(fast.remade > 0 && fast.remade < onPage.remade, `${device}: ${fast.remade}`);
    counts.push(
      `${device}, fast zoom out: ${fast.remade} on the page, ${onPage.remade} with no workers`,
    );
  }
  console.log(counts.join("\n"));
});

// Tiles asked for before they are on screen (issue 86).

const BIG_SCREEN = [1920, 1080];
/** A camera 400 m from a spot of the test area, looking down on it. */
const closeOver = (x, y, { elevation = 60, azimuth = 0 } = {}) => ({
  target: [x, y, 2900],
  distance: 400,
  elevation: elevation * DEGREES,
  azimuth: azimuth * DEGREES,
});

test("tiles just off screen are asked for too, after the ones the view needs, and change nothing on screen", async () => {
  const fetchOrder = (margin) =>
    callProbe(
      harness.page,
      "fetchOrder",
      NAME,
      { ...closeOver(0, 0), distance: 800 },
      ...BIG_SCREEN,
      margin,
    );
  const ahead = await fetchOrder(undefined);
  const onScreenOnly = await fetchOrder(0);
  assert.deepEqual(ahead.drawn, onScreenOnly.drawn);

  const needed = new Set(onScreenOnly.started.map(({ key }) => key));
  const keys = ahead.started.map(({ key }) => key);
  assert.equal(new Set(keys).size, keys.length, "a tile was asked for twice");
  for (const key of needed) assert.ok(keys.includes(key), `${key} was not asked for`);
  const extra = keys.filter((key) => !needed.has(key));
  assert.ok(extra.length >= 4, `only ${extra.length} tiles were asked for ahead`);
  // A margin is a ring around the view, not another view: fewer tiles than the view itself.
  assert.ok(extra.length < needed.size, `${extra.length} tiles ahead of a view of ${needed.size}`);
  for (const key of extra) assert.ok(!ahead.drawn.includes(key), `${key} is drawn`);
  // They are in use, or the budget could drop them before they are seen.
  assert.equal(ahead.inUse, onScreenOnly.inUse + extra.length);

  // Among tiles started from the same frame's list, the needed come first.
  let mixed = 0;
  for (const frame of new Set(ahead.started.map((start) => start.frame))) {
    const kinds = ahead.started
      .filter((start) => start.frame === frame)
      .map(({ key }) => needed.has(key));
    if (kinds.includes(true) && kinds.includes(false)) mixed++;
    assert.ok(
      kinds.lastIndexOf(true) < (kinds.indexOf(false) + 1 || Infinity),
      `in frame ${frame} a tile off screen was started before one the view needed`,
    );
  }
  assert.ok(mixed > 0, "no round had tiles of both kinds, so the order was not tested");
});

test("a pan brings no coarser tile back over sharp ground, and no tile on screen late", async () => {
  /** Corner to corner over the test area, 4.5 km at 150 m a second. */
  const pan = (angles) => {
    const frames = Math.round((4534 / 150) * 60);
    return Array.from({ length: frames }, (_, frame) => {
      const t = frame / (frames - 1);
      return closeOver(-1700 + 3400 * t, 1500 - 3000 * t, angles);
    });
  };
  const fly = (path, delayMs, aheadMargin, lead) =>
    callProbe(harness.page, "lateSwaps", NAME, {
      width: BIG_SCREEN[0],
      height: BIG_SCREEN[1],
      path,
      delayMs,
      fromEmpty: false,
      aheadMargin,
      lead,
    });
  const late = (log) => log.swaps.filter((bands) => bands < 1.5).length;
  // Each pan caught a different fault while this was built: the margin
  // itself, a large tile past a corner of the turned view that was taken
  // to be on screen, and a tile at the edge of the built area that was
  // drawn after the last of its children had left.
  const pans = {
    "looking north": pan(),
    "turned 45 degrees": pan({ azimuth: 45 }),
    "looking along the ground": pan({ elevation: 25 }),
  };
  for (const [name, path] of Object.entries(pans)) {
    for (const delayMs of [80, 200]) {
      const log = await fly(path, delayMs);
      assert.deepEqual(log.putBack, [], `${name}, ${delayMs} ms a tile`);
      assert.equal(late(log), 0, `${name}, ${delayMs} ms a tile`);
      assert.equal(log.givenUp, 0, `${name}, ${delayMs} ms a tile`);
    }
  }
  // The check sees the fault: asked for only once on screen, and only
  // where the camera is, the same pan puts tiles back.
  const before = await fly(pans["looking north"], 200, 0, false);
  assert.ok(before.putBack.length >= 10, `${before.putBack.length} tiles put back`);
  assert.ok(late(before) >= 50, `${late(before)} late tiles`);
});

// Tiles asked for where the camera will be (issue 89).

/** Corner to corner over the test area, 4.5 km from 400 m away, or back the other way. */
function fastPan(metersPerSecond, { back = false, ...angles } = {}) {
  const frames = Math.round((4534 / metersPerSecond) * 60);
  return Array.from({ length: frames }, (_, frame) => {
    const t = back ? 1 - frame / (frames - 1) : frame / (frames - 1);
    return closeOver(-1700 + 3400 * t, 1500 - 3000 * t, angles);
  });
}

const lateSwapsOf = (path, delayMs, lead) =>
  callProbe(harness.page, "lateSwaps", NAME, {
    width: BIG_SCREEN[0],
    height: BIG_SCREEN[1],
    path,
    delayMs,
    fromEmpty: false,
    lead,
  });
const lateIn = (log) => log.swaps.filter((bands) => bands < 1.5).length;

test("a pan faster than its tiles asks for them where it is going, and puts far fewer coarse tiles back", async () => {
  // The ground crosses the screen in under a second: 900 m a second from 400 m away.
  const pan = fastPan(900);
  const quick = await lateSwapsOf(pan, 200);
  assert.deepEqual(quick.putBack, []);
  assert.equal(lateIn(quick), 0);

  // Half a second a tile: the camera is 450 m on by the time a tile lands.
  const led = await lateSwapsOf(pan, 500);
  const unled = await lateSwapsOf(pan, 500, false);
  assert.ok(unled.putBack.length >= 8, `${unled.putBack.length} put back with no lead`);
  assert.deepEqual(led.putBack, []);
  assert.ok(lateIn(led) * 2 < lateIn(unled), `${lateIn(led)} late, ${lateIn(unled)} with no lead`);
  // Tiles asked for where the camera is are passed before they land, and given up.
  assert.ok(led.givenUp * 4 < unled.givenUp, `${led.givenUp} given up, ${unled.givenUp} before`);
  assert.ok(led.fetched <= unled.fetched, `${led.fetched} fetched, ${unled.fetched} before`);

  // Toward the far edge of the screen the margin is the thinnest, in time:
  // a pan that way put tiles back on the best connection.
  const away = fastPan(900, { back: true });
  const awayUnled = await lateSwapsOf(away, 80, false);
  const awayLed = await lateSwapsOf(away, 80);
  assert.ok(awayUnled.putBack.length >= 8, `${awayUnled.putBack.length} put back with no lead`);
  // What is left is the pan's first frames: it starts at full speed, with no warning.
  assert.ok(awayLed.putBack.length <= 1, `${awayLed.putBack}`);
  assert.ok(
    awayLed.putBack.every((frame) => frame < 6),
    `${awayLed.putBack}`,
  );

  // And with the camera turned, where the pan leaves by a corner of the screen.
  const turned = fastPan(900, { azimuth: 45 });
  const turnedUnled = await lateSwapsOf(turned, 200, false);
  const turnedLed = await lateSwapsOf(turned, 200);
  assert.ok(turnedUnled.putBack.length >= 10, `${turnedUnled.putBack.length} put back`);
  assert.deepEqual(turnedLed.putBack, []);
});

test("a lead changes what is asked for and never what is drawn", async () => {
  // Each with the move the camera is expected to make: pans, two zooms in and a climb.
  const views = [
    [closeOver(-500, 300), [500, -450, 0]],
    [closeOver(500, -300, { azimuth: 45 }), [-400, 500, 0]],
    [closeOver(0, 0, { elevation: 25 }), [0, 600, 0]],
    // Two thirds of the way down to the ground: the tiles drawn there are
    // two levels finer, under tiles that are drawn from here.
    [{ ...closeOver(0, 0), distance: 3000 }, [0, 1000, -1732]],
    [
      { ...closeOver(300, 200, { elevation: 40, azimuth: 30 }), distance: 1200 },
      [-268, -464, -450],
    ],
    [{ ...closeOver(0, 0, { azimuth: 200 }), distance: 800 }, [300, 100, 700]],
  ];
  for (const [at, [camera, lead]] of views.entries()) {
    const picked = await callProbe(harness.page, "ledSelection", NAME, camera, lead, ...BIG_SCREEN);
    assert.deepEqual(picked.drawn, picked.drawnUnled, `view ${at}`);
    // Every tile the view draws once the camera is there was asked about
    // from here. Without the lead some were not.
    assert.ok(picked.drawnThere.length > 0);
    assert.deepEqual(picked.unasked, [], `view ${at}`);
    assert.ok(picked.unaskedUnled.length > 0, `view ${at}: nothing was missed without the lead`);
  }
});

test("a camera that turns is not taken to be going anywhere", async () => {
  // All the way round a spot in six seconds. The eye moves 40 m a frame, and none of it is a pan.
  const orbit = Array.from({ length: 360 }, (_, degrees) =>
    closeOver(200, -100, { azimuth: degrees }),
  );
  const led = await lateSwapsOf(orbit, 200);
  const unled = await lateSwapsOf(orbit, 200, false);
  assert.ok(led.fetched > 10);
  assert.deepEqual(led, unled);
});

test("tiles asked for where a fast flight is going stay inside the budget, and are not fetched twice", async () => {
  const budgets = await callProbe(harness.page, "budgets", []);
  // Over the shoulder, across the range's corner at 2.25 times the
  // camera's distance a second: the view and speed that asked for the most.
  const camera = FLIGHTS["over the shoulder"];
  const perFrame = (2.25 * camera.distance) / 60;
  const path = Array.from({ length: 178 }, (_, i) => ({
    ...camera,
    target: [2000 + 0.7 * perFrame * i, 14_000 - 0.7 * perFrame * i, 2400],
  }));
  const lines = [];
  for (const [device, [width, height]] of Object.entries(SCREENS)) {
    const budget = budgets[device];
    const fly = (tileMs) =>
      callProbe(harness.page, "fly", RANGE_MANIFEST, {
        width,
        height,
        budget,
        path,
        roundsPerStep: 1,
        tileMs,
        frameMs: 1000 / 60,
      });
    const unled = await fly(0);
    // A second a tile is the longest way the stream ever takes.
    const led = await fly(1000);
    assert.deepEqual(led.faults, [], device);
    const needOf = (log) =>
      Math.max(
        ...log.steps.map(
          (step) => step.drawn * log.tileBytes + (step.inUse - step.drawn) * log.bareBytes,
        ),
      );
    const most = (log) => Math.max(...log.steps.map((step) => step.inUse));
    assert.ok(most(led) > most(unled) + 20, `${device}: ${most(led)} tiles in use, ${most(unled)}`);
    assert.ok(needOf(led) <= budget, `${device}: ${Math.round(needOf(led) / 2 ** 20)} MB`);
    // The way is shortened as the budget fills. Cut off instead, it lets
    // its tiles go, they are dropped, and it asks for them again.
    assert.ok(led.fetched < 2 * unled.fetched, `${device}: ${led.fetched}, ${unled.fetched}`);
    lines.push(
      `${device}: ${most(led)} tiles in one view (${Math.round(needOf(led) / 2 ** 20)} MB), ${most(unled)} (${Math.round(needOf(unled) / 2 ** 20)} MB) with no lead; ${led.fetched} fetched, ${unled.fetched} with no lead`,
    );
  }
  console.log(lines.join("\n"));
});

test("a box taken to be off screen never has a point in view, and few boxes out of view are taken to be on screen", async () => {
  const count = 20_000;
  for (const margin of [0, 0.25]) {
    const trial = await callProbe(harness.page, "offScreenTrial", count, margin, ...BIG_SCREEN);
    // A box ruled out with a point in view would be a hole in the ground.
    assert.equal(trial.wrong, 0, `margin ${margin}`);
    assert.ok(trial.inView > count / 4 && trial.ruledOut > count / 2, JSON.stringify(trial));
    // What is left is neither seen at one of the points tried nor ruled
    // out. By the view's edges alone that is 3% of the boxes: the large
    // ones past a corner of the screen. With the other directions, 0.5%.
    const undecided = count - trial.inView - trial.ruledOut;
    assert.ok(undecided < count / 100, `margin ${margin}: ${undecided} boxes undecided`);
  }
  // The same with each camera on its way somewhere: a box is ruled out
  // only if no place on the way has a point of it in view.
  for (const margin of [0, 0.25]) {
    const trial = await callProbe(
      harness.page,
      "offScreenTrial",
      count,
      margin,
      ...BIG_SCREEN,
      true,
    );
    assert.equal(trial.wrong, 0, `margin ${margin}, led`);
    assert.ok(trial.ruledOut > count / 2, JSON.stringify(trial));
    assert.ok(count - trial.inView - trial.ruledOut < count / 50, JSON.stringify(trial));
  }
});
