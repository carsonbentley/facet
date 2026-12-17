// Measures what streaming costs the page's thread while the camera pans:
// a fast pan across the Alta test pyramid, one browser frame at a time,
// with tiles fetched and decoded on the page (as before issue 68) or in the
// decode workers. The numbers are in docs/architecture/renderer/streaming.md.
//
// The pan goes through the app's own stream, and tiles are uploaded by the
// app's renderer, in the headless Chrome of the tests (test/probe.ts,
// `timePan`). No frame is drawn: that browser's software GPU would spend
// longer on the triangles than on everything measured here. So this is the
// page-thread cost of streaming, not the whole frame.
//
// Run from client/:
//
//     node bench/pan.mjs [label] [page,worker]
//
// It writes bench/results/pan-<label>.json and prints a table. Times depend
// on the machine, so the file records which browser and processor they are
// from. Each run starts a new browser, and the loaders take turns.

import { mkdirSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { callProbe, openHarness } from "../test/browser.mjs";

const NAME = "alta-dev";
const RUNS = 7;
const DEGREES = Math.PI / 180;
const FRAME_MS = 1000 / 60;
/** A frame is late when it takes half as long again as it should. */
const LATE_MS = 1.5 * FRAME_MS;

const label = process.argv[2] ?? "local";
const loaders = (process.argv[3] ?? "page,worker").split(",");

/** A camera 400 m from a spot of the test area, looking down at 60 degrees. */
const over = (x, y) => ({
  target: [x, y, 2900],
  distance: 400,
  elevation: 60 * DEGREES,
  azimuth: 0,
});
// Corner to corner, 4.5 km in 5 seconds: 900 m a second over the ground.
const PAN = {
  width: 1920,
  height: 1080,
  from: over(-1700, 1500),
  to: over(1700, -1500),
  frames: 300,
};

const sum = (values) => values.reduce((a, b) => a + b, 0);
const sorted = (values) => [...values].sort((a, b) => a - b);
const quantile = (values, q) =>
  sorted(values)[Math.min(values.length - 1, Math.floor(q * values.length))];
const median = (values) => quantile(values, 0.5);

/** One run's log boiled down to the numbers that are reported. */
function summarize(log) {
  const first = log.arrivals.findIndex((count) => count > 0);
  const later = log.tileWork.filter((_, frame) => frame !== first);
  return {
    tiles: log.arrived,
    givenUp: log.givenUp,
    // On the page's thread, over the whole pan.
    tileMsTotal: sum(log.tileWork),
    tileMsPerTile: sum(log.tileWork) / log.arrived,
    decodeMsMedian: log.decode.length > 0 ? median(log.decode) : 0,
    uploadMsMedian: median(log.upload),
    // Edge normals measured again across the edge: every time over the pan, and all of it.
    mendMsMedian: log.mend.length > 0 ? median(log.mend) : 0,
    mendMsTotal: sum(log.mend),
    // The first tile also builds the index buffer every tile shares.
    firstTileFrameMs: log.tileWork[first],
    worstFrameTileMs: Math.max(...later),
    framesOver4Ms: later.filter((ms) => ms > 4).length,
    selectMsWorst: Math.max(...log.selectWork.slice(1)),
    frameMsMedian: median(log.intervals),
    frameMsP95: quantile(log.intervals, 0.95),
    frameMsWorst: Math.max(...log.intervals),
    lateFrames: log.intervals.filter((ms) => ms > LATE_MS).length,
  };
}

const runs = Object.fromEntries(loaders.map((loader) => [loader, []]));
let browser = "";
/** One tile's four edges measured again at every level: the first time in a page, and once the code is compiled. */
let mendOneTile;
for (let run = 0; run < RUNS; run++) {
  for (const loader of loaders) {
    const harness = await openHarness();
    browser = await harness.page.browser().version();
    const log = await callProbe(harness.page, "timePan", NAME, {
      ...PAN,
      loader,
      run: `${label}-${run}`,
    });
    mendOneTile ??= await callProbe(
      harness.page,
      "timeMend",
      NAME,
      { level: 0, column: 50, row: 180 },
      2000,
    );
    await harness.close();
    runs[loader].push(summarize(log));
  }
}

const medians = Object.fromEntries(
  loaders.map((loader) => [
    loader,
    Object.fromEntries(
      Object.keys(runs[loader][0]).map((key) => [key, median(runs[loader].map((r) => r[key]))]),
    ),
  ]),
);
const results = {
  label,
  browser,
  processor: `${cpus()[0]?.model}, ${cpus().length} cores`,
  pan: PAN,
  runsEach: RUNS,
  mendOneTileMs: { first: mendOneTile.first, compiled: mendOneTile.mean },
  medians,
  runs,
};
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(
  new URL(`./results/pan-${label}.json`, import.meta.url),
  `${JSON.stringify(results, null, 2)}\n`,
);

console.log(`${label}: ${browser}, ${results.processor}. Medians of ${RUNS} runs.`);
console.table(
  Object.fromEntries(
    loaders.map((loader) => [
      loader,
      Object.fromEntries(
        Object.entries(medians[loader]).map(([key, value]) => [key, Math.round(value * 10) / 10]),
      ),
    ]),
  ),
);
