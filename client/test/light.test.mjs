// Tests the light panel: the switch between the map light and the real sun,
// the date and the time of day in mountain time, and the frames that come
// out lit by them. The app's own controls and renderer run in headless
// Chrome. Run with `npm test`.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { callProbe, loadTerrain, openHarness, renderFrame } from "./browser.mjs";
import { compareShading } from "./checks.mjs";
import { pixelAt, project, writePng } from "./image.mjs";

const WIDTH = 384;
const HEIGHT = 256;
const OUTPUT_DIR = new URL("./output/", import.meta.url).pathname;
const DEGREES = Math.PI / 180;
const ms = (utc) => new Date(utc).getTime();
/** The turn from true north to the grid's north at the middle of the box, in degrees. */
const GRID_TURN = 0.4507;

let harness;
let terrain;
before(async () => {
  harness = await openHarness();
  terrain = await loadTerrain(harness.page);
});
after(async () => {
  await harness?.close();
});

const probe = (name, ...args) => callProbe(harness.page, name, ...args);
/** Opens the light panel at `now` (a UTC time) and does `steps` to it. */
const work = (now, steps) => probe("workLightPanel", ms(now), steps);

// The clock.

test("a date and a time in mountain time are one moment, summer and winter", async () => {
  const asked = [
    ["2026-12-21", 12 * 60 + 25],
    ["2026-06-21", 13 * 60 + 25],
    ["2026-12-21", 0],
    ["2026-12-21", 23 * 60 + 55],
    // The clocks go back on 1 November 2026 and forward on 8 March.
    ["2026-11-01", 30],
    ["2026-11-01", 3 * 60],
    ["2026-03-08", 60],
    ["2026-03-08", 3 * 60 + 30],
  ];
  const utc = [
    "2026-12-21T19:25Z",
    "2026-06-21T19:25Z",
    "2026-12-21T07:00Z",
    "2026-12-22T06:55Z",
    "2026-11-01T06:30Z",
    "2026-11-01T10:00Z",
    "2026-03-08T08:00Z",
    "2026-03-08T09:30Z",
  ];
  const found = await probe("mountainMoments", asked);
  found.forEach((one, index) => {
    const [date, minutes] = asked[index];
    assert.equal(new Date(one.moment).toISOString(), new Date(utc[index]).toISOString());
    // And back: the wall shows what was asked for.
    assert.deepEqual(one.wall, { date, minutes });
  });
  assert.equal(found[0].spoken, "12:25 PM MST");
  assert.equal(found[1].spoken, "1:25 PM MDT");
});

test("a date that is not on the calendar is no moment", async () => {
  const found = await probe("mountainMoments", [
    ["", 600],
    ["2026-02-30", 600],
    ["21 December", 600],
    ["2028-02-29", 600],
  ]);
  assert.deepEqual(found.slice(0, 3), [null, null, null]);
  assert.equal(new Date(found[3].moment).toISOString(), "2028-02-29T17:00:00.000Z");
});

// The panel.

test("the page opens with the map light, at any hour", async () => {
  // Half past two at night in Utah, and noon.
  for (const now of ["2026-12-29T09:32Z", "2026-12-29T19:00Z"]) {
    const { opened } = await work(now, []);
    assert.equal(opened.panelHidden, false, "the panel is shown once the controls are attached");
    assert.equal(opened.real, false, "the switch for the real sun is off");
    assert.equal(opened.whenHidden, true, "no date or time is shown for a light that has none");
    assert.ok(Math.abs(opened.sun.azimuth - 315 * DEGREES) < 1e-12, "from the north-west");
    assert.ok(Math.abs(opened.sun.elevation - 45 * DEGREES) < 1e-12, "halfway up the sky");
    assert.equal(opened.light, 1);
    assert.equal(opened.changes, 1);
  }
});

test("the date and the time start at the Wasatch's own clock", async () => {
  // 02:32 mountain time, on the 29th there and in UTC; the slider stops every 5 minutes.
  const night = await work("2026-12-29T09:32Z", [{ real: true }]);
  assert.equal(night.opened.date, "2026-12-29");
  assert.equal(night.opened.minutes, 150);
  assert.equal(night.after[0].timeText, "2:30 AM MST");
  // 20:58 on the 3rd in Utah is already the 4th in UTC, and daylight time.
  const evening = await work("2026-07-04T02:58Z", [{ real: true }]);
  assert.equal(evening.opened.date, "2026-07-03");
  assert.equal(evening.opened.minutes, 21 * 60);
  assert.equal(evening.after[0].timeText, "9:00 PM MDT");
});

test("the switch puts the sun where it stands at that date and time", async () => {
  const { after } = await work("2026-12-29T19:00Z", [
    { real: true, date: "2026-12-21", minutes: 12 * 60 + 25 },
    { real: false },
    { real: true },
  ]);
  const [on, off, onAgain] = after;
  assert.equal(on.whenHidden, false);
  assert.equal(on.timeText, "12:25 PM MST");
  assert.equal(on.timeSpoken, "12:25 PM MST", "a screen reader says the time");
  // NOAA's calculator for the middle of the box at 19:25 UTC (sun.test.mjs):
  // bearing 180.0041 from true north, 25.708 up. The frame's sun is the
  // same sun against the grid's north.
  assert.ok(
    Math.abs(on.sun.azimuth / DEGREES - (180.0041 + GRID_TURN)) < 0.002,
    `bearing ${on.sun.azimuth / DEGREES}`,
  );
  assert.ok(Math.abs(on.sun.elevation / DEGREES - 25.708) < 0.002);
  assert.equal(on.light, 1);
  // The words give the bearing from true north, as a compass has it.
  assert.equal(
    on.note,
    "Sun 26° above the horizon, bearing 180° S. Level-ground sunrise 7:47 AM, sunset 5:02 PM.",
  );

  assert.equal(off.whenHidden, true);
  assert.ok(Math.abs(off.sun.azimuth - 315 * DEGREES) < 1e-12, "the map light is back");
  assert.ok(Math.abs(off.sun.elevation - 45 * DEGREES) < 1e-12);
  // The date and the time are kept while the map light is on.
  assert.deepEqual(onAgain.sun, on.sun);
  // Once on opening, three for the first step (switch, date, time), and one each for the other two.
  assert.equal(onAgain.changes, 6, "a frame is asked for after every change");
});

test("noon on the longest day is 47 degrees higher than on the shortest", async () => {
  const { after } = await work("2026-12-29T19:00Z", [
    { real: true, date: "2026-12-21", minutes: 12 * 60 + 25 },
    { date: "2026-06-21", minutes: 13 * 60 + 25 },
  ]);
  const [december, june] = after.map((state) => state.sun.elevation / DEGREES);
  // At latitude 40.8875 the noon sun is 90 - 40.8875 up, less or more the
  // 23.44 degrees the earth's axis leans.
  assert.ok(Math.abs(december - (90 - 40.8875 - 23.44)) < 0.05, `December ${december}`);
  assert.ok(Math.abs(june - (90 - 40.8875 + 23.44)) < 0.05, `June ${june}`);
  assert.ok(Math.abs(june - december - 2 * 23.44) < 0.05);
  assert.equal(after[1].timeText, "1:25 PM MDT");
  assert.match(after[1].note, /^Sun 73° above the horizon, bearing 1\d\d° S\./);
});

test("dragging the time through a day swings the light from east to west", async () => {
  const everyHalfHour = Array.from({ length: 48 }, (_, half) => ({ minutes: half * 30 }));
  const hoursOfSun = {};
  for (const [date, noon] of [
    ["2026-12-21", 12 * 60 + 25],
    ["2026-06-21", 13 * 60 + 28],
  ]) {
    const { after } = await work("2026-12-29T19:00Z", [{ real: true, date }, ...everyHalfHour]);
    const day = after.slice(1);
    const up = day.filter((state) => state.light > 0);
    hoursOfSun[date] = up.length / 2;
    for (const state of day) {
      if (state.light === 0) {
        assert.match(state.note, /^The sun is down\. Only the sky lights the ground\./);
        assert.ok(state.direction[2] < 0, "a sun that gives no light is under the horizon");
        continue;
      }
      const east = state.direction[0];
      if (state.minutes < noon - 15) assert.ok(east > 0, `${date} ${state.timeText}: east ${east}`);
      if (state.minutes > noon + 15) assert.ok(east < 0, `${date} ${state.timeText}: east ${east}`);
    }
    // Clockwise all day, from sunrise round through south to sunset.
    for (let i = 1; i < up.length; i++) {
      assert.ok(up[i].sun.azimuth > up[i - 1].sun.azimuth, `${date} ${up[i].timeText}`);
    }
    assert.ok(up[0].direction[0] > 0.8, "the first sun of the day is low in the east");
    assert.ok(up[up.length - 1].direction[0] < -0.8, "and the last is low in the west");
    assert.equal(day[0].light, 0, "midnight is dark");
    // Opening, the switch, the date, and every drag asked for a frame.
    assert.equal(after[after.length - 1].changes, 1 + 2 + 48);
  }
  assert.equal(hoursOfSun["2026-12-21"], 9.5);
  assert.equal(hoursOfSun["2026-06-21"], 15.5);
});

test("the sun's light comes and goes as it crosses the horizon, with no jump", async () => {
  // Level-ground sunset at the middle of the box on 21 December is 5:02 PM.
  const minutes = [16 * 60 + 55, 17 * 60, 17 * 60 + 5, 17 * 60 + 10];
  const { after } = await work("2026-12-29T19:00Z", [
    { real: true, date: "2026-12-21", minutes: minutes[0] },
    ...minutes.slice(1).map((at) => ({ minutes: at })),
  ]);
  const light = after.map((state) => state.light);
  assert.equal(light[0], 1, "all of the sun is up at 4:55");
  assert.ok(light[1] > 0 && light[1] < 1, `part of it at 5:00: ${light[1]}`);
  assert.equal(light[2], 0, "none of it at 5:05");
  assert.equal(light[3], 0);
});

test("an emptied date leaves the light where it was and says what is wanted", async () => {
  const { after } = await work("2026-12-29T19:00Z", [
    { real: true, date: "2026-12-21", minutes: 9 * 60 },
    { date: "" },
    { minutes: 15 * 60 },
    { date: "2026-12-22" },
  ]);
  const [set, emptied, dragged, filled] = after;
  assert.equal(emptied.note, "Choose a date.");
  assert.deepEqual(emptied.sun, set.sun);
  assert.deepEqual(dragged.sun, set.sun, "the time has no date to go with");
  assert.equal(filled.timeText, "3:00 PM MST");
  assert.ok(filled.direction[0] < 0, "three in the afternoon, once there is a date again");
});

// The frames.

/** The brightness (red + green + blue) of the 3 by 3 pixels around a world point, averaged. */
function brightnessAround(frame, point) {
  const [x, y] = project(frame, point);
  let sum = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const [red, green, blue] = pixelAt(frame, x + dx, y + dy);
      sum += red + green + blue;
    }
  }
  return sum / 9;
}

test("the hills are lit from the east in the morning, the west in the afternoon, and by the sky at night", async () => {
  // The east and west flanks of the big hill, 300 m from its top.
  let top = 0;
  for (let i = 1; i < terrain.heights.length; i++) {
    if (terrain.heights[i] > terrain.heights[top]) top = i;
  }
  const column = top % terrain.size;
  const row = Math.floor(top / terrain.size);
  const steps = Math.round(300 / terrain.spacing);
  const pointAt = (c, r) => [
    terrain.west + c * terrain.spacing,
    terrain.north - r * terrain.spacing,
    terrain.heights[r * terrain.size + c],
  ];
  const east = pointAt(column + steps, row);
  const west = pointAt(column - steps, row);

  // Mid morning, mid afternoon, and half an hour after sunset with the sun
  // 6 degrees under the horizon: still above the plane of a west-facing
  // slope, which would be lit from below if the sun were not put out.
  const { after } = await work("2026-12-29T19:00Z", [
    { real: true, date: "2026-12-21", minutes: 9 * 60 + 30 },
    { minutes: 15 * 60 + 30 },
    { minutes: 17 * 60 + 35 },
  ]);
  const frames = [];
  for (const [index, name] of ["morning", "afternoon", "dusk"].entries()) {
    const frame = await renderFrame(
      harness.page,
      { elevation: 89 * DEGREES },
      WIDTH,
      HEIGHT,
      undefined,
      after[index].sun,
    );
    writePng(frame, `${OUTPUT_DIR}real-sun-${name}.png`);
    assert.deepEqual(frame.errors, [], "WebGPU reported errors");
    assert.equal(frame.sunLight, after[index].light);
    // Every compared pixel is the color the shading model gives for that sun.
    const { errors } = compareShading(frame, [terrain]);
    assert.ok(errors.length >= 60, `only ${errors.length} pixels were compared (${name})`);
    for (const { column: x, row: y, drawn, expected, off } of errors) {
      assert.ok(
        off <= 8,
        `pixel (${x}, ${y}) at ${name}: drawn ${drawn}, the model says ${expected}`,
      );
    }
    frames.push({ east: brightnessAround(frame, east), west: brightnessAround(frame, west) });
  }
  const [morning, afternoon, dusk] = frames;
  assert.ok(morning.east > morning.west + 100, `morning: ${JSON.stringify(morning)}`);
  assert.ok(afternoon.west > afternoon.east + 100, `afternoon: ${JSON.stringify(afternoon)}`);

  assert.equal(after[2].light, 0);
  assert.ok(after[2].sun.elevation / DEGREES < -5, "the sun is well down at dusk");
  // By the sky alone each flank is as bright as it was when the hill stood
  // between it and the sun, and far dimmer than when the sun was on it.
  assert.ok(Math.abs(dusk.east - afternoon.east) < 6, `east: ${dusk.east}, ${afternoon.east}`);
  assert.ok(Math.abs(dusk.west - morning.west) < 6, `west: ${dusk.west}, ${morning.west}`);
  assert.ok(dusk.east < morning.east - 100 && dusk.west < afternoon.west - 100);
});
