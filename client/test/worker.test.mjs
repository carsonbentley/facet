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
    assert.equal(baked.gpuBytes, size * size * 4 + 14 * 10 * 2 + 32);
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
