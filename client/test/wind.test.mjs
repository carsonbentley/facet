// Wind test: the wind layer and its slider of hours (issue 149). The
// index and the files of three grids are read the way the page reads
// them, from made-up files the pipeline's own packer wrote. A made-up
// wind is drawn in headless Chrome through the real renderer and checked
// against the CPU copy in shade.mjs: the color of the speed, and the
// arrows that point the way the wind blows.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { callProbe, loadTerrain, openHarness, renderFrame } from "./browser.mjs";
import { compareShading } from "./checks.mjs";
import { writePng } from "./image.mjs";
import { WIND_CALM, windArrowAt, windAt, windStored } from "./shade.mjs";

const WIDTH = 384;
const HEIGHT = 256;
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;

let harness;
let hills;

before(async () => {
  harness = await openHarness();
  hills = await loadTerrain(harness.page);
});

after(async () => {
  await harness?.close();
});

/** A frame from the probe with its bytes as the checks read them. */
function decoded(frame) {
  const depth = Buffer.from(frame.depth, "base64");
  return {
    ...frame,
    rgba: Buffer.from(frame.rgba, "base64"),
    depth: new Float32Array(depth.buffer, depth.byteOffset, depth.byteLength / 4),
  };
}

async function drawWind(name, grid, layers = { wind: 1 }, width = WIDTH, height = HEIGHT) {
  const frame = decoded(
    await callProbe(harness.page, "renderWind", grid, width, height, "synthetic", layers),
  );
  writePng(frame, `${OUTPUT_DIR}${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  return frame;
}

/**
 * A wind on a grid of `count` by `count` samples laid over the hills from
 * edge to edge. `blowing` gives the wind at a sample, counted in columns
 * and rows from the north-west: its parts to the east and to the north in
 * meters a second, or null for a sample with no value. Either part may
 * be null by itself.
 */
function overHills(count, blowing) {
  const parts = [[], []];
  for (let row = 0; row < count; row++) {
    for (let column = 0; column < count; column++) {
      const wind = blowing(column, row);
      for (const [number, part] of parts.entries()) {
        const value = wind ? wind[number] : null;
        part.push(value === null ? null : windStored(value));
      }
    }
  }
  return {
    columns: count,
    rows: count,
    // The gust is in the file and the layer does not draw it yet.
    parts: [...parts, parts[0].map(() => 0)],
    west: hills.west,
    north: hills.north,
    spacing: ((hills.size - 1) * hills.spacing) / (count - 1),
  };
}

/**
 * What the layer should lay over a place, for `compareShading`: the color
 * of the speed there, and the arrow's where the place is inside one. A
 * pixel within two of its own widths of an arrow's edge is left out: the
 * edge is softened over a pixel and may fall either side of its middle.
 * `seen` counts the pixels inside an arrow of each size.
 */
const windOf =
  (grid, frame, { speedOf = (wind) => Math.hypot(wind.east, wind.north), seen = [] } = {}) =>
  ([x, y], corners) => {
    const wind = windAt(grid, x, y);
    const level = (hills.minHeight + hills.maxHeight) / 2;
    const { edge, level: size } = windArrowAt(grid, [x, y], frame.eye, level);
    const width = Math.max(...corners.map((corner) => Math.hypot(corner[0] - x, corner[1] - y)));
    if (Math.abs(edge) < 2 * width) return null;
    if (edge < 0) seen[size] = (seen[size] ?? 0) + 1;
    return {
      wind: { strength: 1, speed: speedOf(wind), valued: wind.valued, arrow: edge < 0 ? 1 : 0 },
    };
  };

const median = (errors) => {
  const offs = errors.map((error) => error.off).sort((a, b) => a - b);
  return offs[Math.floor(offs.length / 2)];
};

const worst = (errors) => Math.max(...errors.map((error) => error.off));

function assertFits(errors, least = 60) {
  assert.ok(errors.length >= least, `only ${errors.length} pixels were compared`);
  for (const { column, row, drawn, expected, off } of errors) {
    assert.ok(off <= 8, `pixel (${column}, ${row}): drawn ${drawn}, the model says ${expected}`);
  }
}

test("an hour of wind is read as the pipeline wrote it: three grids in one file", async () => {
  const hours = await callProbe(harness.page, "windFixture");
  assert.deepEqual(
    hours.map((hour) => hour.snapshot.for),
    ["2026-12-21T15:00:00Z", "2026-12-21T16:00:00Z", "2026-12-21T19:00:00Z"],
  );
  for (const [at, { grids }] of hours.entries()) {
    const hour = [15, 16, 19][at];
    assert.equal(grids.length, 3);
    // test/fixtures/conditions/make.py says what each grid holds.
    const expected = [
      (column) => 30000 + (column - 8) * 10,
      (_, row) => 30000 - (row - 20) * 5,
      (column, row) => row * 17 + column + hour,
    ];
    for (const [number, grid] of grids.entries()) {
      assert.equal(grid.columns, 17);
      assert.equal(grid.rows, 42);
      assert.equal(grid.missing, 0);
      assert.deepEqual(
        grid.stored,
        Array.from({ length: 714 }, (_, i) => expected[number](i % 17, Math.floor(i / 17))),
        `grid ${number} of hour ${hour}`,
      );
    }
    // A wind to the west is a whole number under 30,000 and not a huge one.
    assert.equal(grids[0].least, 29920);
    assert.equal(grids[0].most, 30080);
  }
});

test("an hour is shown in mountain time, and missing hours are counted", async () => {
  const hours = await callProbe(harness.page, "windFixture");
  assert.deepEqual(
    hours.map((hour) => hour.shown),
    ["Mon, Dec 21, 8 AM MST", "Mon, Dec 21, 9 AM MST", "Mon, Dec 21, 12 PM MST"],
  );
  assert.deepEqual(
    hours.map((hour) => hour.missingBefore),
    [0, 0, 2],
  );
});

test("a file of several grids whose length does not fit its header is refused", async () => {
  const header = (grids) => [0x46, 0x43, 0x47, 0x32, 2, 0, 2, 0, grids, 0];
  const grid = new Array(8).fill(0);
  assert.equal(await callProbe(harness.page, "gridsError", [...header(2), ...grid, ...grid]), 2);
  // A file of one grid is read by the same reader.
  assert.equal(
    await callProbe(harness.page, "gridsError", [0x46, 0x43, 0x47, 0x31, 2, 0, 2, 0, ...grid]),
    1,
  );
  assert.match(
    await callProbe(harness.page, "gridsError", [...header(3), ...grid, ...grid]),
    /3 grids of 2 by 2 cannot be 26 bytes long/,
  );
  assert.match(
    await callProbe(harness.page, "gridsError", header(0)),
    /0 grids of 2 by 2 cannot be 10 bytes long/,
  );
  assert.match(
    await callProbe(harness.page, "gridsError", [0x46, 0x43, 0x47, 0x33, 2, 0, 2, 0, 1, 0]),
    /does not start with FCG1/,
  );
});

test("a grid may have up to four numbers at a sample, each for every sample", async () => {
  assert.equal(await callProbe(harness.page, "setGridError", "wind", 4, 3), null);
  assert.equal(await callProbe(harness.page, "setGridError", "wind", 4, 2), null);
  assert.match(
    await callProbe(harness.page, "setGridError", "wind", 4, 5),
    /1 to 4 numbers, not 5/,
  );
  assert.match(await callProbe(harness.page, "setGridError", "wind", 4, 0), /not 0/);
  assert.match(
    await callProbe(harness.page, "setGridError", "wind", 3, 3),
    /2 by 2 has not 3 samples/,
  );
});

test("with no grid, and in still air, the wind layer adds nothing", async () => {
  const plain = await renderFrame(harness.page, {}, WIDTH, HEIGHT);
  const none = await drawWind("wind-none", null);
  assert.equal(none.gridBytes, 0);
  assert.ok(none.rgba.equals(plain.rgba), "the frame is not the ground with no layer");
  // Air that moves less than the least has no color and no arrow.
  const still = await drawWind(
    "wind-still",
    overHills(4, () => [WIND_CALM * 0.6, -WIND_CALM * 0.6]),
  );
  assert.ok(still.rgba.equals(plain.rgba), "still air changed the frame");
});

test("the hills are colored by the wind's speed, and arrows point the way it blows", async () => {
  // From a light wind in the north-west to a gale in the east, turning from south to north.
  const grid = overHills(9, (column, row) => [3 + 2 * column, 2 * row - 8]);
  const frame = await drawWind("wind-hills", grid, { wind: 1 }, 2 * WIDTH, 2 * HEIGHT);
  // 9 by 9 samples of three numbers, held as four of two bytes.
  assert.equal(frame.gridBytes, 9 * 9 * 8);
  const seen = [];
  const { errors } = compareShading(
    frame,
    [hills],
    hills,
    undefined,
    windOf(grid, frame, { seen }),
  );
  assertFits(errors, 200);
  assert.ok(seen[0] >= 12, `only ${seen[0]} of the pixels compared are inside an arrow`);
  // Not as the ground with no layer.
  assert.ok(median(compareShading(frame, [hills]).errors) > 30);
  // Nor as the same wind blowing the other way: the colors are the same, and every arrow is turned.
  const back = overHills(9, (column, row) => [-3 - 2 * column, 8 - 2 * row]);
  const turned = compareShading(frame, [hills], hills, undefined, windOf(back, frame)).errors;
  assert.ok(median(turned) <= 8, "the speeds of the wind turned round are not the same");
  assert.ok(worst(turned) > 60, "the arrows fit the wind turned round as well");
  // Nor with east and north changed over.
  const crossed = overHills(9, (column, row) => [2 * row - 8, 3 + 2 * column]);
  const wrong = compareShading(frame, [hills], hills, undefined, windOf(crossed, frame)).errors;
  assert.ok(worst(wrong) > 60, "the frame fits the wind with its parts changed over");
});

test("the speed is that of the blended parts: between two winds that meet, the air is still", async () => {
  // West wind, east wind, west wind, 12 m/s each. Halfway between two columns the parts cancel.
  const grid = overHills(3, (column) => [column === 1 ? -12 : 12, 0]);
  const frame = await drawWind("wind-meeting", grid);
  assertFits(compareShading(frame, [hills], hills, undefined, windOf(grid, frame)).errors);
  // Had the speeds been blended, it would be 12 m/s all over.
  const speeds = compareShading(
    frame,
    [hills],
    hills,
    undefined,
    windOf(grid, frame, { speedOf: () => 12 }),
  ).errors;
  assert.ok(worst(speeds) > 60, "the frame fits a blend of speeds as well");
});

test("a sample with no value takes no part, and the wind fades toward it", async () => {
  // The middle column has no value: its north part alone in the first
  // row, both parts in the others. One number missing is the sample missing.
  const grid = overHills(3, (column, row) =>
    column !== 1 ? [0, 14] : row === 0 ? [0, null] : null,
  );
  const frame = await drawWind("wind-gap", grid);
  assertFits(compareShading(frame, [hills], hills, undefined, windOf(grid, frame)).errors);
  const plain = compareShading(frame, [hills]).errors;
  assert.ok(Math.min(...plain.map((error) => error.off)) <= 8, "no ground is left as it was");
  assert.ok(worst(plain) > 60, "no ground has the wind's color");
});

test("far from the camera the arrows stand in squares twice the side, and none is cut in two", async () => {
  // Samples 34 m apart: squares of 101 m, and of 202 m from 2.6 km away,
  // which is the far half of the hills.
  const grid = overHills(77, () => [6, 5]);
  const frame = await drawWind("wind-far", grid, { wind: 1 }, 3 * WIDTH, 3 * HEIGHT);
  const seen = [];
  const { errors } = compareShading(
    frame,
    [hills],
    hills,
    undefined,
    windOf(grid, frame, { seen }),
  );
  assertFits(errors, 400);
  assert.ok(seen[0] >= 6, `only ${seen[0]} pixels inside an arrow of the first size`);
  assert.ok(seen[1] >= 6, `only ${seen[1]} pixels inside an arrow of the second size`);
});

test("slope bands show over the wind", async () => {
  const grid = overHills(2, () => [10, 0]);
  const frame = await drawWind("wind-and-slope", grid, { wind: 1, slope: 1 });
  const lay = windOf(grid, frame);
  const { errors } = compareShading(frame, [hills], hills, undefined, (place, corners) => {
    const laid = lay(place, corners);
    return laid && { ...laid, slope: 1 };
  });
  assert.ok(errors.length >= 60);
  assert.ok(median(errors) <= 8, "the frame is not the wind with slope bands over it");
});

test("the wind's slider stops on each hour there is and says how many hours are missing", async () => {
  const { hiddenInPage, states, current } = await callProbe(
    harness.page,
    "moveTimeSlider",
    [1, 0, 2],
    3,
    true,
  );
  assert.equal(hiddenInPage, true);
  assert.deepEqual(
    states.map(({ value, text, note, picked }) => ({ value, text, note, picked })),
    [
      {
        value: "2",
        text: "Mon, Dec 21, 12 PM MST",
        note: "No snapshot for the 2 hours before this one.",
        picked: "2026-12-21T19:00:00Z",
      },
      { value: "1", text: "Mon, Dec 21, 9 AM MST", note: "", picked: "2026-12-21T16:00:00Z" },
      { value: "0", text: "Mon, Dec 21, 8 AM MST", note: "", picked: "2026-12-21T15:00:00Z" },
      {
        value: "2",
        text: "Mon, Dec 21, 12 PM MST",
        note: "No snapshot for the 2 hours before this one.",
        picked: "2026-12-21T19:00:00Z",
      },
    ],
  );
  assert.equal(current, "2026-12-21T19:00:00Z");
});

test("the legend says whose the wind is and how far to trust it", async () => {
  const { layers } = await callProbe(harness.page, "layerInfo");
  const wind = layers.find((layer) => layer.id === "wind");
  assert.match(wind.note, /HRRR/);
  assert.match(wind.note, /3 km/);
  assert.match(wind.note, /Summits and ridges blow harder/);
  assert.match(wind.note, /trees are calmer/);
  assert.deepEqual(
    wind.legend.map((entry) => entry.label),
    [
      "4 mph (2 m/s)",
      "11 mph (5 m/s)",
      "22 mph (10 m/s)",
      "34 mph (15 m/s)",
      "45 mph (20 m/s)",
      "67 mph (30 m/s) and stronger",
    ],
  );
});
