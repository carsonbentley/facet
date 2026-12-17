// Measures how often finer tiles go on screen late: after the camera has
// already come closer than the distance at which their own samples start
// to show (band 1.5, see docs/architecture/renderer/streaming.md). Such a
// tile cannot be hidden by morphing with distance, and is eased in instead.
//
// The camera is moved through the app's own selection and stream over the
// Alta test pyramid, 60 frames a second, with every tile a fixed time on
// its way (test/probe.ts, `lateSwaps`). The clock is counted, not real, and
// nothing is drawn, so the numbers are the same on every run and machine.
// What they depend on is the delay, which is an assumption: see the
// streaming page for where the three delays come from.
//
// Run from client/:
//
//     node bench/late.mjs
//
// It writes bench/results/late-swaps.json and prints a table.

import { mkdirSync, writeFileSync } from "node:fs";
import { callProbe, openHarness } from "../test/browser.mjs";

const NAME = "alta-dev";
const DEGREES = Math.PI / 180;
const FPS = 60;
const SCREEN = { width: 1920, height: 1080 };
/** Where a tile's own samples start to show, in its bands. MORPH_START in terrain.wgsl. */
const MORPH_START = 1.5;
/** Milliseconds from asking for a tile to having it. */
const DELAYS = [80, 200, 500];
/**
 * How far beyond the screen's edge tiles are asked for, to choose the
 * app's number by (AHEAD_MARGIN in select.ts). 0 is how it was before
 * issue 86: a tile was asked for only once it was on screen.
 */
const MARGINS = [0, 0.1, 0.15, 0.25, 0.35];

/** A camera looking down on a spot of the test area, at 60 degrees and from the south unless told otherwise. */
const over = (x, y, distance, { elevation = 60, azimuth = 0 } = {}) => ({
  target: [x, y, 2900],
  distance,
  elevation: elevation * DEGREES,
  azimuth: azimuth * DEGREES,
});

/** Corner to corner over the test area, 4.5 km, from 400 m away. With `back`, the other way. */
function pan(metersPerSecond, { back = false, ...angles } = {}) {
  const frames = Math.round((4534 / metersPerSecond) * FPS);
  return Array.from({ length: frames }, (_, frame) => {
    const t = back ? 1 - frame / (frames - 1) : frame / (frames - 1);
    return over(-1700 + 3400 * t, 1500 - 3000 * t, 400, angles);
  });
}

/** Toward the middle of the area from 6 km to 300 m, the distance halving in `halfSeconds`. */
function zoom(halfSeconds) {
  const frames = Math.round(Math.log2(6000 / 300) * halfSeconds * FPS);
  return Array.from({ length: frames }, (_, frame) =>
    over(0, 0, 6000 * (300 / 6000) ** (frame / (frames - 1))),
  );
}

const MOVES = [
  { name: "The page opens, camera at rest", path: [{}], fromEmpty: true },
  { name: "Pan at 150 m a second, 400 m up", path: pan(150) },
  { name: "Pan at 900 m a second, 400 m up", path: pan(900) },
  { name: "Pan at 150 m a second, the camera turned 45 degrees", path: pan(150, { azimuth: 45 }) },
  { name: "Pan at 150 m a second, looking along the ground", path: pan(150, { elevation: 25 }) },
  { name: "Pan at 450 m a second, 400 m up", path: pan(450) },
  { name: "Pan at 900 m a second, the camera turned 45 degrees", path: pan(900, { azimuth: 45 }) },
  { name: "Pan at 900 m a second, looking along the ground", path: pan(900, { elevation: 25 }) },
  // The camera looks north, so this pan brings ground in at the far edge of the screen.
  { name: "Pan at 900 m a second, back the other way", path: pan(900, { back: true }) },
  { name: "Zoom in from 6 km to 300 m, halving each second", path: zoom(1) },
  { name: "The same zoom, halving each quarter second", path: zoom(0.25) },
];

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/**
 * One move at one delay, boiled down to the numbers that are reported.
 * `lead` false asks for tiles only where the camera is, as before issue 89.
 */
async function measure(page, { path, fromEmpty = false }, delayMs, aheadMargin, lead) {
  const log = await callProbe(page, "lateSwaps", NAME, {
    ...SCREEN,
    path,
    delayMs,
    fromEmpty,
    aheadMargin,
    lead,
  });
  const late = log.swaps.filter((bands) => bands < MORPH_START);
  return {
    delayMs,
    seconds: Math.round((path.length / FPS) * 10) / 10,
    swaps: log.swaps.length,
    late: late.length,
    lateShare: log.swaps.length > 0 ? late.length / log.swaps.length : 0,
    // How close the late ones were: 1.5 is just late, 0 is under the camera.
    lateBandsMedian: late.length > 0 ? median(late) : null,
    // Late ones that went on screen while the camera was still moving.
    lateMoving: log.swaps.filter((bands, i) => bands < MORPH_START && log.frames[i] < path.length)
      .length,
    // Times a coarser tile went back over finer ones the camera was close enough for.
    putBack: log.putBack.length,
    // Of those, the ones in the move's first half second: it starts at full speed, with no warning.
    putBackAtStart: log.putBack.filter((frame) => frame < FPS / 2).length,
    fetched: log.fetched,
    givenUp: log.givenUp,
  };
}

const harness = await openHarness();
// Every move with the app's own margin.
const rows = [];
for (const move of MOVES) {
  for (const delayMs of DELAYS) {
    rows.push({ move: move.name, ...(await measure(harness.page, move, delayMs)) });
  }
}
// Every move again with tiles asked for only where the camera is.
const unled = [];
for (const move of MOVES) {
  for (const delayMs of DELAYS) {
    unled.push({
      move: move.name,
      ...(await measure(harness.page, move, delayMs, undefined, false)),
    });
  }
}
// The pans the margin was chosen by, with each margin, also asked for only where the camera is.
const MARGIN_PANS = [
  "Pan at 150 m a second, 400 m up",
  "Pan at 900 m a second, 400 m up",
  "Pan at 150 m a second, the camera turned 45 degrees",
  "Pan at 150 m a second, looking along the ground",
];
const margins = [];
for (const move of MOVES.filter(({ name }) => MARGIN_PANS.includes(name))) {
  for (const aheadMargin of MARGINS) {
    for (const delayMs of DELAYS) {
      const { putBack, late, swaps, fetched, givenUp } = await measure(
        harness.page,
        move,
        delayMs,
        aheadMargin,
        false,
      );
      margins.push({
        move: move.name,
        aheadMargin,
        delayMs,
        putBack,
        late,
        swaps,
        fetched,
        givenUp,
      });
    }
  }
}
await harness.close();

mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(
  new URL("./results/late-swaps.json", import.meta.url),
  `${JSON.stringify({ pyramid: NAME, screen: SCREEN, fps: FPS, morphStart: MORPH_START, rows, unled, margins }, null, 2)}\n`,
);
console.table(
  rows.map(({ lateShare, lateBandsMedian, ...row }) => ({
    ...row,
    lateShare: `${Math.round(lateShare * 100)}%`,
    lateBandsMedian: lateBandsMedian === null ? "" : Math.round(lateBandsMedian * 100) / 100,
  })),
);
console.table(
  rows.map(({ move, delayMs, putBack, putBackAtStart, late, swaps, fetched, givenUp }, i) => ({
    move,
    delayMs,
    putBack: `${putBack} (${putBackAtStart} at the start), was ${unled[i].putBack}`,
    late: `${late} of ${swaps}, was ${unled[i].late} of ${unled[i].swaps}`,
    fetched: `${fetched}, was ${unled[i].fetched}`,
    givenUp: `${givenUp}, was ${unled[i].givenUp}`,
  })),
);
console.table(margins);
