// Tests tile decoding off the page's thread: the decode workers, the page
// taking over when they cannot start, and tiles being given up when the
// camera leaves them. Everything goes through the app's own pool, worker
// and stream in headless Chrome. Run with `npm test`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { gunzipSync } from "node:zlib";
import { callProbe, openHarness } from "./browser.mjs";
import { decodeTile } from "./fht1.mjs";

const NAME = "alta-dev";
const PYRAMID_DIR = new URL(`../public/tiles/${NAME}/`, import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", PYRAMID_DIR), "utf8"));
const DEGREES = Math.PI / 180;

let harness;

before(async () => {
  harness = await openHarness();
});

after(async () => {
  await harness?.close();
});

const idOf = (key) => {
  const [level, column, row] = key.split("/").map(Number);
  return { level, column, row };
};

/** One tile of every level, as "level/column/row". */
const ONE_OF_EACH = manifest.levels.map(({ level, tiles }) => {
  const [column, row] = tiles[Math.floor(tiles.length / 2)];
  return `${level}/${column}/${row}`;
});

/** Checks heights handed over by the app against the test's own decoder reading the file on disk. */
function assertSameAsDisk(tile, key) {
  const expected = decodeTile(gunzipSync(readFileSync(new URL(`${key}.bin`, PYRAMID_DIR))));
  const heights = Buffer.from(tile.heights, "base64");
  const bits = Buffer.from(expected.heights.buffer);
  assert.ok(heights.equals(bits), `${key}: the heights differ from the file's`);
  const ground = expected.heights.filter((height) => !Number.isNaN(height));
  assert.equal(
    tile.minHeight,
    ground.reduce((a, b) => Math.min(a, b)),
  );
  assert.equal(
    tile.maxHeight,
    ground.reduce((a, b) => Math.max(a, b)),
  );
  assert.equal(tile.spacing, 2 ** idOf(key).level);
  // The decoder counts the samples with no data, so the renderer need not look for them.
  assert.equal(tile.missing, expected.heights.length - ground.length);
}

test("a worker decodes a tile of every level to the file's heights, and the page fetches none", async () => {
  const result = await callProbe(harness.page, "workerTiles", NAME, ONE_OF_EACH.map(idOf), 2);
  assert.equal(result.tiles.length, ONE_OF_EACH.length);
  result.tiles.forEach((tile, i) => assertSameAsDisk(tile, ONE_OF_EACH[i]));
  // Each tile comes with its normal texture, worked out in the worker for
  // the tile's own spacing: 770 by 520 texels of two bytes.
  for (const [i, tile] of result.tiles.entries()) {
    assert.equal(tile.normalBytes, 770 * 520 * 2, ONE_OF_EACH[i]);
    assert.ok(
      tile.normalsAsOnPage,
      `${ONE_OF_EACH[i]}: the worker's normals differ from the page's`,
    );
  }
  // The bytes never reached the page's thread, so it cannot have decoded them.
  assert.deepEqual(result.pageFetches, []);
  assert.equal(result.loads, ONE_OF_EACH.length);
  assert.equal(result.replies, ONE_OF_EACH.length);
  assert.equal(
    result.workers,
    2,
    "nine tiles at once were given to more or fewer than the pool's two",
  );
});

test("one tile at a time starts one worker only", async () => {
  const result = await callProbe(harness.page, "workerTiles", NAME, [idOf(ONE_OF_EACH[0])], 2);
  assert.equal(result.workers, 1);
});

test("a tile that is not there fails in the worker with its HTTP status", async () => {
  const missing = { level: 0, column: 1, row: 1 };
  const message = await callProbe(harness.page, "workerTileError", NAME, missing);
  assert.match(message, /0\/1\/1\.bin answered 404/);
});

test("a tile given up is not answered, and the worker goes on to the next", async () => {
  const [first, next] = ONE_OF_EACH.map(idOf);
  const result = await callProbe(harness.page, "cancelWorkerTile", NAME, first, next);
  assert.equal(result.ended, "AbortError");
  assert.equal(result.cancels, 1, "the worker was not told to stop");
  assert.equal(result.nextSamples, manifest.tileSamples ** 2);
  // One answer, for the second tile. A worker that carried on with the
  // first would have sent two.
  assert.equal(result.replies, 1);
  // A tile already given up when it is asked for is not sent to the worker at all.
  assert.equal(result.refused, "AbortError");
  assert.equal(result.loads, 2);
});

test("when the workers cannot start, the page loads the tiles itself", async () => {
  const keys = ONE_OF_EACH.slice(0, 4);
  const result = await callProbe(harness.page, "brokenWorkerTiles", NAME, keys.map(idOf));
  result.tiles.forEach((tile, i) => assertSameAsDisk(tile, keys[i]));
  assert.equal(result.replies, 0);
  assert.equal(result.pageFetches.length, keys.length);
  keys.forEach((key, i) => assert.ok(result.pageFetches[i].endsWith(`/${key}.bin`)));
  assert.ok(result.workers <= 2);
});

test("a worker works a held tile's normals out again to the page's own, and the page keeps the heights", async () => {
  const keys = ONE_OF_EACH.slice(0, 3);
  const result = await callProbe(harness.page, "workerBakes", NAME, keys.map(idOf));
  assert.equal(result.tiles.length, keys.length);
  for (const [i, tile] of result.tiles.entries()) {
    assert.ok(tile.asOnPage, `${keys[i]}: the worker's normals differ from the page's`);
    // The worker is sent a copy. The page's heights would be empty had they been moved.
    assert.ok(tile.heightsKept, `${keys[i]}: the page lost the tile's heights`);
    assert.ok(tile.arrivedWith, `${keys[i]}: the tile's own normals were replaced`);
  }
  assert.equal(result.replies, keys.length);
  // Given up, a request ends at once, and one given up beforehand is not sent.
  assert.equal(result.givenUp, "AbortError");
  assert.equal(result.refused, "AbortError");
  assert.equal(result.next, "baked");
  assert.equal(result.bakes, keys.length + 2);
  // Without workers nobody works normals out ahead of time: the frame
  // that draws the tile does it.
  assert.match(result.withoutWorkers, /workers are not running/);
  assert.match(result.afterwards, /workers are not running/);
});

test("tiles on their way are given up when the camera leaves them, and fetched again when it returns", async () => {
  // Two spots of the test area far enough apart to share no 1 m tile.
  const above = (x, y) => ({
    target: [x, y, 2900],
    distance: 400,
    elevation: 75 * DEGREES,
    azimuth: 0,
  });
  const moved = await callProbe(
    harness.page,
    "moveWhileLoading",
    NAME,
    above(-1400, 1200),
    above(1400, 1200),
    1280,
    1024,
  );
  // The first view has 1 m tiles on their way when the camera moves.
  assert.ok(moved.onTheWay.length >= 4, `only ${moved.onTheWay.length} tiles were on their way`);
  assert.deepEqual([...moved.givenUp].sort(), [...moved.onTheWay].sort());
  // The places are free in the same frame, and go to tiles of the new view.
  assert.ok(moved.startedOnMove.length >= 1, "the new view started nothing");
  for (const key of moved.startedOnMove) {
    assert.ok(!moved.onTheWay.includes(key), `${key} was given up and started again at once`);
  }
  assert.deepEqual(moved.failuresAfterMove, [], "a tile given up was counted as failed");

  // Both views finish. Back at the first, the tiles given up are fetched a
  // second time and drawn.
  assert.deepEqual(moved.failures, []);
  assert.ok(moved.drawnAtSecond.some((key) => key.startsWith("0/")));
  for (const key of moved.onTheWay) {
    assert.equal(moved.fetched.filter((other) => other === key).length, 2, `${key}`);
    assert.ok(moved.live.includes(key), `${key} was not loaded in the end`);
  }
  assert.ok(moved.drawnBack.some((key) => moved.onTheWay.includes(key)));
  // Nothing else was fetched twice, and no tile given up was kept.
  const twice = moved.fetched.filter((key, i) => moved.fetched.indexOf(key) !== i);
  assert.deepEqual([...twice].sort(), [...moved.onTheWay].sort());
  assert.equal(moved.memoryTiles, moved.live.length);
});

test("a tile's normals are laid out level by level, and a hole takes its neighbors' normal", async () => {
  // A plane that rises 1 m a meter toward the east, 9 samples a side, 2 m
  // apart. Its normal is (-1, 0, 1) / sqrt 2 everywhere, at every level
  // and on every edge: -90 of 127 toward the east, 0 toward the north.
  const size = 9;
  const plane = Array.from({ length: size * size }, (_, i) => 100 + (i % size) * 2);
  const check = async (heights, label) => {
    const baked = await callProbe(harness.page, "bakedNormals", heights, size, 2);
    // The tile's own level, then every second, fourth and eighth sample in a column beside it.
    assert.deepEqual(baked.levels, [
      { x: 0, y: 0, size: 9, step: 1 },
      { x: 9, y: 0, size: 5, step: 2 },
      { x: 9, y: 5, size: 3, step: 4 },
      { x: 9, y: 8, size: 2, step: 8 },
    ]);
    assert.deepEqual([baked.width, baked.height], [14, 10]);
    assert.equal(baked.bytes.length, 14 * 10 * 2);
    assert.equal(baked.gpuBytes, size * size * 2 + 14 * 10 * 2 + 128);
    const inLevel = (x, y) =>
      baked.levels.some((l) => x >= l.x && x < l.x + l.size && y >= l.y && y < l.y + l.size);
    for (let y = 0; y < baked.height; y++) {
      for (let x = 0; x < baked.width; x++) {
        const texel = baked.bytes.slice((y * baked.width + x) * 2, (y * baked.width + x) * 2 + 2);
        const expected = inLevel(x, y) ? [-90, 0] : [0, 0];
        assert.deepEqual(texel, expected, `${label}: texel (${x}, ${y})`);
      }
    }
  };
  await check(plane, "plane");
  // The same plane with two samples that have no data, one inside and one
  // on the north edge. Their neighbors are measured one-sided and the
  // holes take the neighbors' normal, so nothing changes.
  const holed = plane.slice();
  holed[3 * size + 3] = null;
  holed[0 * size + 3] = null;
  await check(holed, "plane with holes");
});

// Normals on a tile's edge, measured across the edge (src/terrain/edges.ts).

/**
 * Made-up rough ground, 17 samples a side and 2 m apart, in whole
 * millimeters so that 16 bits hold every height as it is. It is cut into
 * four tiles of 9 samples that share their edge samples, as the pyramid's
 * tiles do. The ground as one piece has normals with no tile edge inside
 * it, which is what the four tiles' normals should come to.
 */
const WHOLE = 17;
const PART = 9;
const SPACING = 2;
const groundAt = (column, row) =>
  Math.round(
    1000 *
      (3 +
        1.4 * Math.sin(column * 0.9 + row * 0.35) +
        1.1 * Math.cos(row * 0.7 - column * 0.2) +
        0.4 * Math.sin(column * 2.1) * Math.cos(row * 1.7)),
  ) / 1000;
/** A square of the ground: `size` samples a side, every `every`-th one, from (column, row). */
const patch = (column, row, size = PART, every = 1) => ({
  heights: Array.from({ length: size * size }, (_, i) =>
    groundAt(column + (i % size) * every, row + Math.floor(i / size) * every),
  ),
  size,
  spacing: SPACING * every,
  west: column * SPACING,
  north: -row * SPACING,
});
const QUARTERS = {
  northWest: patch(0, 0),
  northEast: patch(8, 0),
  southWest: patch(0, 8),
  southEast: patch(8, 8),
};

/** The texel of a sample of one level of a normal texture. */
const texelOf = (texture, level, column, row) => {
  const { x, y } = texture.levels[level];
  const at = ((y + row) * texture.width + x + column) * 2;
  return texture.bytes.slice(at, at + 2);
};

/**
 * Compares a tile's normals with those of the ground as one piece, sample
 * by sample and level by level. `from` is where the tile's north-west
 * sample is in the whole. Returns the samples that differ, as text.
 */
function differences(tile, whole, [fromColumn, fromRow], levels = [0, 1, 2, 3]) {
  const differing = [];
  for (const level of levels) {
    const { size, step } = tile.levels[level];
    for (let row = 0; row < size; row++) {
      for (let column = 0; column < size; column++) {
        const expected = texelOf(whole, level, fromColumn / step + column, fromRow / step + row);
        const got = texelOf(tile, level, column, row);
        if (got[0] !== expected[0] || got[1] !== expected[1]) {
          differing.push(`level ${level} (${column}, ${row}): ${got} not ${expected}`);
        }
      }
    }
  }
  return differing;
}

test("normals on a tile's edge are measured across it once the tile beside it is loaded", async () => {
  const whole = await callProbe(
    harness.page,
    "bakedNormals",
    patch(0, 0, WHOLE).heights,
    WHOLE,
    SPACING,
  );
  const mended = (tiles, steps) => callProbe(harness.page, "mendedNormals", tiles, steps);
  const { northWest, northEast, southWest, southEast } = QUARTERS;

  // On its own a tile differs from the whole along the edges it shares, and nowhere else.
  const alone = await mended([northWest], []);
  const offAlone = differences(alone, whole, [0, 0]);
  assert.ok(offAlone.length >= 20, `only ${offAlone.length} samples differ on a tile's own`);
  for (const line of offAlone) {
    const [, level, column, row] = line.match(/level (\d) \((\d+), (\d+)\)/).map(Number);
    const last = alone.levels[level].size - 1;
    assert.ok(column === last || row === last, `not on a shared edge: ${line}`);
  }

  // With the tiles to its east and south it is the whole's, on every level.
  // Its north and west edges are the whole's own edges, one-sided in both.
  const both = await mended([northWest, northEast, southWest], [[null, 1, 2, null]]);
  assert.deepEqual(differences(both, whole, [0, 0]), []);
  assert.deepEqual(both.log[0].mendedFrom, [null, 0, 0, null]);
  // One strip for each level of each of the two edges.
  assert.equal(both.log[0].strips, 8);
  // The same for the tile whose shared edges are the other two.
  const opposite = await mended([southEast, northEast, southWest], [[1, null, null, 2]]);
  assert.deepEqual(differences(opposite, whole, [8, 8]), []);

  // One side at a time comes to the same, and a second look at a tile changes nothing.
  const inTurn = await mended(
    [northWest, northEast, southWest],
    [
      [null, 1, null, null],
      [null, 1, 2, null],
      [null, 1, 2, null],
    ],
  );
  assert.deepEqual(inTurn.bytes, both.bytes);
  assert.deepEqual(
    inTurn.log.map(({ strips }) => strips),
    [4, 4, 0],
  );
});

test("a coarser tile mends the levels it has samples for, and the neighbor mends the rest later", async () => {
  const whole = await callProbe(
    harness.page,
    "bakedNormals",
    patch(0, 0, WHOLE).heights,
    WHOLE,
    SPACING,
  );
  const { northWest, northEast, southWest } = QUARTERS;
  // The tile above the four: every second sample of the same ground.
  const parent = patch(0, 0, PART, 2);
  const alone = await callProbe(harness.page, "mendedNormals", [northWest], []);
  const tiles = [northWest, northEast, southWest, parent];
  const mended = await callProbe(harness.page, "mendedNormals", tiles, [[null, 3, 3, null]]);
  // The parent has the sample one step beyond the edge for every second
  // sample of the tile and coarser. The tile's own level is left as it was.
  assert.deepEqual(mended.log[0].mendedFrom, [null, 1, 1, null]);
  assert.deepEqual(differences(mended, whole, [0, 0], [1, 2, 3]), []);
  assert.deepEqual(differences(mended, alone, [0, 0], [0]), []);
  assert.ok(differences(mended, whole, [0, 0], [0]).length > 0);

  // When the tiles of its own level arrive, only that level is left to do.
  const later = await callProbe(harness.page, "mendedNormals", tiles, [
    [null, 3, 3, null],
    [null, 1, 2, null],
  ]);
  assert.deepEqual(later.log[1], { mendedFrom: [null, 0, 0, null], strips: 2 });
  assert.deepEqual(differences(later, whole, [0, 0]), []);

  // A tile that was mended from its neighbor and then finds only the
  // coarser tile there is not made worse: nothing is written.
  const dropped = await callProbe(harness.page, "mendedNormals", tiles, [
    [null, 1, 2, null],
    [null, 3, 3, null],
  ]);
  assert.deepEqual(dropped.log[1], { mendedFrom: [null, 0, 0, null], strips: 0 });
  assert.deepEqual(differences(dropped, whole, [0, 0]), []);
});

test("a corner keeps what one edge gave it when the other edge is mended later, and a hole keeps its normal", async () => {
  const { northWest, northEast, southWest } = QUARTERS;
  const mended = (tiles, steps) => callProbe(harness.page, "mendedNormals", tiles, steps);
  // East first. Then the tile to the east is gone, and the south is mended.
  const east = await mended([northWest, northEast, southWest], [[null, 1, null, null]]);
  const then = await mended(
    [northWest, northEast, southWest],
    [
      [null, 1, null, null],
      [null, null, 2, null],
    ],
  );
  assert.deepEqual(then.log[1].mendedFrom, [null, 0, 0, null]);
  for (const [level, { size }] of then.levels.entries()) {
    // The south-east corner is on both edges. Its slope to the east was
    // measured across the east edge, and that is not thrown away.
    const last = size - 1;
    assert.deepEqual(
      texelOf(then, level, last, last),
      texelOf(east, level, last, last),
      `level ${level}: the corner was written again`,
    );
  }

  // A sample with no data on the east edge, and one beside it in the tile to the east.
  const holed = { ...northWest, heights: northWest.heights.slice() };
  holed.heights[3 * PART + 8] = null;
  const wholeHeights = patch(0, 0, WHOLE).heights;
  wholeHeights[3 * WHOLE + 8] = null;
  const eastHoled = { ...northEast, heights: northEast.heights.slice() };
  eastHoled.heights[3 * PART] = null;
  const whole = await callProbe(harness.page, "bakedNormals", wholeHeights, WHOLE, SPACING);
  const alone = await mended([holed], []);
  const withHole = await mended([holed, eastHoled, southWest], [[null, 1, 2, null]]);
  // The edge is written in two runs around the hole at the tile's own level.
  assert.equal(withHole.log[0].strips, 9);
  const off = differences(withHole, whole, [0, 0]);
  // Only the hole itself differs from the whole: there it has the average
  // of three neighbors and the whole has that of four. It is never drawn.
  assert.deepEqual(
    off.map((line) => line.split(":")[0]),
    ["level 0 (8, 3)"],
  );
  assert.deepEqual(texelOf(withHole, 0, 8, 3), texelOf(alone, 0, 8, 3));
});
