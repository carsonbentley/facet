// Conditions test: the snow depth layer and the time slider (issue 138).
// The index and the grids are read the way the page reads them, from
// made-up files the pipeline's own packer wrote. The layer is drawn in
// headless Chrome through the real renderer and checked against the CPU
// copy in shade.mjs. The slider is the app's own, moved as a person would.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { callProbe, loadTerrain, openHarness, renderFrame } from "./browser.mjs";
import { compareShading } from "./checks.mjs";
import { writePng } from "./image.mjs";
import { gridAt, SLOPE_BANDS, slopeDegrees, SNOW_LEAST, SNOW_STOPS } from "./shade.mjs";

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

async function drawSnow(name, grid, layers = { snow_depth: 1 }) {
  const frame = decoded(
    await callProbe(harness.page, "renderSnow", grid, WIDTH, HEIGHT, "synthetic", layers),
  );
  writePng(frame, `${OUTPUT_DIR}${name}.png`);
  assert.deepEqual(frame.errors, [], "WebGPU reported errors");
  return frame;
}

/**
 * A grid of `columns` by `rows` laid over the hills from their north-west
 * corner, as wide as they are. It reaches their south edge when it has as
 * many rows as columns.
 */
function overHills(columns, rows, values) {
  const side = (hills.size - 1) * hills.spacing;
  assert.equal(values.length, columns * rows);
  return {
    columns,
    rows,
    values,
    west: hills.west,
    north: hills.north,
    spacing: side / (columns - 1),
  };
}

/** What the layer should lay over a place, for `compareShading`. */
const snowOf =
  (grid, more = {}) =>
  ([x, y]) => {
    const { value, valued } = gridAt(grid, x, y);
    return { ...more, snow_depth: { strength: 1, depth: value, valued } };
  };

const median = (errors) => {
  const offs = errors.map((error) => error.off).sort((a, b) => a - b);
  return offs[Math.floor(offs.length / 2)];
};

test("the index and its grids are read as the pipeline wrote them", async () => {
  const days = await callProbe(harness.page, "conditionsFixture");
  assert.deepEqual(
    days.map((day) => day.snapshot.for),
    ["2026-12-18T06:00:00Z", "2026-12-19T06:00:00Z", "2026-12-21T06:00:00Z"],
  );
  for (const [at, { grid }] of days.entries()) {
    const day = [18, 19, 21][at];
    assert.equal(grid.columns, 17);
    assert.equal(grid.rows, 42);
    // test/fixtures/conditions/make.py: (row * 17 + column) * 5 + the day, and one sample with no value.
    const expected = Array.from({ length: 714 }, (_, i) =>
      i === 3 * 17 + 2 ? 65535 : i * 5 + day,
    );
    assert.deepEqual(grid.stored, expected);
    assert.equal(grid.missing, 1);
    assert.equal(grid.least, day);
    assert.equal(grid.most, 713 * 5 + day);
  }
  // The grid spans the box whatever its counts: 48 km in 16 steps, 123 km in 41.
  assert.deepEqual(days[0].place, { west: -24000, north: 61500, spacing: 3000 });
});

test("a moment is shown in mountain time with its zone, and missing days are counted", async () => {
  const days = await callProbe(harness.page, "conditionsFixture");
  // 06:00 UTC is 11 at night the day before in Utah's winter.
  assert.deepEqual(
    days.map((day) => day.shown),
    ["Thu, Dec 17, 11 PM MST", "Fri, Dec 18, 11 PM MST", "Sun, Dec 20, 11 PM MST"],
  );
  assert.deepEqual(
    days.map((day) => day.missingBefore),
    [0, 0, 1],
  );
});

test("an index of another format, and a file that is not a grid, are refused", async () => {
  const other = await callProbe(
    harness.page,
    "conditionsIndexError",
    "/test/fixtures/other-format/",
  );
  assert.match(other ?? "", /index\.json answered 404/);
  const header = [0x46, 0x43, 0x47, 0x31, 2, 0, 2, 0];
  const samples = new Array(8).fill(0);
  assert.equal(await callProbe(harness.page, "gridError", [...header, ...samples]), null);
  assert.match(
    await callProbe(harness.page, "gridError", [0x46, 0x48, 0x54, 0x31, 2, 0, 2, 0, ...samples]),
    /does not start with FCG1/,
  );
  assert.match(
    await callProbe(harness.page, "gridError", [...header, ...samples, 0]),
    /2 by 2 grid cannot be 17 bytes long/,
  );
  assert.match(
    await callProbe(harness.page, "gridError", [0x46, 0x43, 0x47, 0x31, 1, 0, 2, 0, 0, 0, 0, 0]),
    /cannot span the box/,
  );
  // Columns and rows that do not have the box's shape between them.
  assert.equal(await callProbe(harness.page, "placeError", 97, 247), null);
  assert.match(await callProbe(harness.page, "placeError", 97, 246), /97 by 246 does not span/);
});

test("a grid that is held is not fetched again, the oldest is dropped, and a failure is tried again", async () => {
  const asks = ["a", "b", "a", "c", "b", "a"];
  // Two are kept. "c" pushes out "b", the one asked for longest ago, and "b" then pushes out "a".
  const { fetched, held } = await callProbe(harness.page, "gridCacheTrial", 2, asks);
  assert.deepEqual(fetched, ["a", "b", "c", "b", "a"]);
  assert.equal(held, 2);
  const failing = await callProbe(harness.page, "gridCacheTrial", 2, ["x", "x", "a", "a"], ["x"]);
  assert.deepEqual(failing.fetched, ["x", "x", "a"]);
  assert.deepEqual(failing.got, [false, false, true, true]);
  assert.equal(failing.held, 1);
});

test("with no grid the snow layer adds nothing, and only a layer with a grid can be given one", async () => {
  const none = await drawSnow("snow-none", null);
  const plain = await renderFrame(harness.page, {}, WIDTH, HEIGHT);
  assert.equal(none.gridBytes, 0);
  assert.ok(none.rgba.equals(plain.rgba), "the frame is not the ground with no layer");
  // A grid in which no sample has a value is the same.
  const empty = await drawSnow("snow-empty", overHills(2, 2, [null, null, null, null]));
  assert.ok(empty.rgba.equals(plain.rgba), "a grid with no values changed the frame");
  assert.match(
    await callProbe(harness.page, "setGridError", "slope", 4),
    /no layer "slope" with a grid/,
  );
  assert.match(
    await callProbe(harness.page, "setGridError", "snow_depth", 5),
    /2 by 2 has not 5 samples/,
  );
  assert.equal(await callProbe(harness.page, "setGridError", "snow_depth", 4), null);
});

test("the hills are colored by the depth blended between the grid's samples", async () => {
  // Depths from none to past the last color, rising to the south-east.
  const grid = overHills(
    4,
    4,
    [0, 60, 300, 700, 40, 400, 1200, 1800, 200, 900, 2400, 3600, 500, 1500, 3000, 4200],
  );
  const frame = await drawSnow("snow-hills", grid);
  // 4 by 4 samples of two bytes.
  assert.equal(frame.gridBytes, 32);
  const { errors } = compareShading(frame, [hills], hills, undefined, snowOf(grid));
  assert.ok(errors.length >= 60, `only ${errors.length} pixels were compared`);
  for (const { column, row, drawn, expected, off } of errors) {
    assert.ok(off <= 8, `pixel (${column}, ${row}): drawn ${drawn}, the model says ${expected}`);
  }
  // And not as the ground with no layer, nor as the same grid turned round.
  const plain = compareShading(frame, [hills]);
  assert.ok(median(plain.errors) > 30, "the frame looks like the ground with no layer");
  const turned = { ...grid, values: [...grid.values].reverse() };
  const wrong = compareShading(frame, [hills], hills, undefined, snowOf(turned));
  assert.ok(median(wrong.errors) > 20, "the frame fits the grid turned round as well");
});

test("a sample with no value takes no part, and the snow fades toward it", async () => {
  // Deep snow everywhere but the middle column, which has no value: a lake.
  const grid = overHills(3, 3, [1500, null, 1500, 1500, null, 1500, 1500, null, 1500]);
  const frame = await drawSnow("snow-lake", grid);
  const { errors } = compareShading(frame, [hills], hills, undefined, snowOf(grid));
  assert.ok(errors.length >= 60, `only ${errors.length} pixels were compared`);
  for (const { column, row, drawn, expected, off } of errors) {
    assert.ok(off <= 8, `pixel (${column}, ${row}): drawn ${drawn}, the model says ${expected}`);
  }
  // Had the 65,535 been blended as a depth, the middle would be the deepest color all over.
  const asDepth = { ...grid, values: grid.values.map((value) => value ?? 65535) };
  const wrong = compareShading(frame, [hills], hills, undefined, snowOf(asDepth));
  assert.ok(Math.max(...wrong.errors.map((error) => error.off)) > 60);
});

test("a grid that covers part of the ground leaves the rest as it was", async () => {
  // The west half of the hills only.
  const grid = { ...overHills(3, 5, new Array(15).fill(2000)) };
  grid.spacing /= 2;
  const frame = await drawSnow("snow-west-half", grid);
  const { errors } = compareShading(frame, [hills], hills, undefined, snowOf(grid));
  assert.ok(errors.length >= 60);
  for (const { column, row, drawn, expected, off } of errors) {
    assert.ok(off <= 8, `pixel (${column}, ${row}): drawn ${drawn}, the model says ${expected}`);
  }
  const plain = await renderFrame(harness.page, {}, WIDTH, HEIGHT);
  let same = 0;
  let changed = 0;
  for (let i = 0; i < frame.rgba.length; i += 4) {
    if (frame.rgba.readUInt32LE(i) === plain.rgba.readUInt32LE(i)) same++;
    else changed++;
  }
  assert.ok(same > 0.2 * WIDTH * HEIGHT, `only ${same} pixels are as the plain ground`);
  assert.ok(changed > 0.2 * WIDTH * HEIGHT, `only ${changed} pixels have snow`);
});

test("snow thinner than the least is not drawn, and slope bands show over snow", async () => {
  const thin = overHills(2, 2, new Array(4).fill(SNOW_LEAST));
  const plain = await renderFrame(harness.page, {}, WIDTH, HEIGHT);
  assert.ok((await drawSnow("snow-thin", thin)).rgba.equals(plain.rgba));

  const grid = overHills(2, 2, new Array(4).fill(SNOW_STOPS[2]));
  const layers = { snow_depth: 1, slope: 1 };
  const frame = await drawSnow("snow-and-slope", grid, layers);
  // A pixel within a degree of where a band starts may be either side of the line.
  const errors = compareShading(
    frame,
    [hills],
    hills,
    undefined,
    snowOf(grid, { slope: 1 }),
  ).errors.filter(({ gradient }) =>
    SLOPE_BANDS.every((start) => Math.abs(slopeDegrees(gradient) - start) >= 1),
  );
  assert.ok(errors.length >= 60);
  for (const { column, row, drawn, expected, off } of errors) {
    assert.ok(off <= 8, `pixel (${column}, ${row}): drawn ${drawn}, the model says ${expected}`);
  }
});

test("the slider starts on the newest snapshot, stops on each one there is, and says a gap", async () => {
  const { hiddenInPage, states, current } = await callProbe(
    harness.page,
    "moveTimeSlider",
    [1, 0, 2],
  );
  // Hidden in the page itself: the page shows it while the snow layer is on.
  assert.equal(hiddenInPage, true);
  const gap = "No snapshot for the day before this one.";
  assert.deepEqual(
    states.map(({ value, text, note, noteShown, picked, picks }) => ({
      value,
      text,
      note,
      noteShown,
      picked,
      picks,
    })),
    [
      // The newest, and the 20th is missing before it.
      {
        value: "2",
        text: "Sun, Dec 20, 11 PM MST",
        note: gap,
        noteShown: true,
        picked: "2026-12-21T06:00:00Z",
        picks: 1,
      },
      {
        value: "1",
        text: "Fri, Dec 18, 11 PM MST",
        note: "",
        noteShown: false,
        picked: "2026-12-19T06:00:00Z",
        picks: 2,
      },
      {
        value: "0",
        text: "Thu, Dec 17, 11 PM MST",
        note: "",
        noteShown: false,
        picked: "2026-12-18T06:00:00Z",
        picks: 3,
      },
      {
        value: "2",
        text: "Sun, Dec 20, 11 PM MST",
        note: gap,
        noteShown: true,
        picked: "2026-12-21T06:00:00Z",
        picks: 4,
      },
    ],
  );
  for (const state of states) {
    assert.equal(state.max, "2");
    assert.equal(state.disabled, false);
    assert.equal(state.spoken, state.text);
  }
  assert.equal(current, "2026-12-21T06:00:00Z");
});

test("a snapshot that could not be loaded is said under the slider until the slider moves", async () => {
  const { states } = await callProbe(harness.page, "moveTimeSlider", ["trouble", 1, 2, "trouble"]);
  const trouble = "This snapshot could not be loaded.";
  const gap = "No snapshot for the day before this one.";
  assert.deepEqual(
    states.map((state) => state.note),
    [gap, `${trouble} ${gap}`, "", gap, `${trouble} ${gap}`],
  );
  // Saying so is not a move: the page is not told to show anything again.
  assert.deepEqual(
    states.map((state) => state.picks),
    [1, 1, 2, 3, 3],
  );
});

test("with one snapshot there is nothing to move between", async () => {
  const { states } = await callProbe(harness.page, "moveTimeSlider", [], 1);
  assert.equal(states[0].disabled, true);
  assert.equal(states[0].max, "0");
  assert.equal(states[0].text, "Thu, Dec 17, 11 PM MST");
  assert.equal(states[0].noteShown, false);
});
