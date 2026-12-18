// Measures what it costs the browser to draw runs and lifts into a texture
// for each terrain tile they cross, from the resort pipeline's file of
// lines. The numbers are behind ADR 013.
//
// Every tile of a level that a run or lift crosses gets one texture, drawn
// with the browser's own 2D canvas off screen, as a worker would draw it.
// Timed: making the canvas, stroking every line that touches the tile, and
// handing the picture over as an ImageBitmap. Uploading it to the GPU is
// not timed.
//
// Needs the runs file, which is not kept in the repository:
//
//     python pipeline/resorts/runs.py
//
// Run from client/:
//
//     node bench/run-textures.mjs
//
// It writes bench/results/run-textures.json and prints a table. Times
// depend on the machine, so the file records which processor they are from.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { openHarness } from "../test/browser.mjs";

const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const manifest = read("../../pipeline/pyramid/results/wasatch-1/manifest.json");
const built = read("../../pipeline/resorts/data/runs.json");

const lines = [];
for (const group of [...built.resorts, built.outside]) {
  for (const kind of ["runs", "lifts"]) for (const item of group[kind]) lines.push(item.line);
}

const harness = await openHarness();
const rows = await harness.page.evaluate(
  ({ lines, west, north, cells, levels, sizes }) => {
    const rows = [];
    for (const level of levels) {
      const side = cells * 2 ** level;
      const tiles = new Map();
      for (const line of lines) {
        const touched = new Set();
        for (const [x, y] of line) {
          touched.add(`${Math.floor((x - west) / side)},${Math.floor((north - y) / side)}`);
        }
        for (const key of touched) tiles.set(key, [...(tiles.get(key) ?? []), line]);
      }
      for (const size of sizes) {
        const times = [];
        for (const [key, own] of tiles) {
          const [column, row] = key.split(",").map(Number);
          const scale = size / side;
          const start = performance.now();
          const canvas = new OffscreenCanvas(size, size);
          const context = canvas.getContext("2d");
          context.lineWidth = 3;
          context.lineJoin = "round";
          context.lineCap = "round";
          for (const line of own) {
            context.beginPath();
            for (const [x, y] of line) {
              context.lineTo((x - west - column * side) * scale, (north - y - row * side) * scale);
            }
            context.stroke();
          }
          canvas.transferToImageBitmap().close();
          times.push(performance.now() - start);
        }
        times.sort((a, b) => a - b);
        const round = (value) => Math.round(value * 10) / 10;
        rows.push({
          level,
          metersPerSample: 2 ** level,
          textureSize: size,
          tiles: tiles.size,
          medianMs: round(times[times.length >> 1]),
          worstMs: round(times.at(-1)),
          allTilesMs: Math.round(times.reduce((a, b) => a + b, 0)),
        });
      }
    }
    return rows;
  },
  {
    lines,
    west: manifest.origin.easting,
    north: manifest.origin.northing,
    cells: manifest.tileSamples - 1,
    levels: manifest.levels.map(({ level }) => level),
    sizes: [512, 1024],
  },
);
await harness.close();

console.table(rows);
const tilesInPyramid = Object.fromEntries(
  manifest.levels.map(({ level, tiles }) => [level, tiles.length]),
);
const results = {
  what: "Drawing runs and lifts into one texture a tile with an off-screen 2D canvas. Written by bench/run-textures.mjs.",
  processor: cpus()[0]?.model ?? "unknown",
  osmDataAsOf: built.osmDataAsOf,
  lines: lines.length,
  segments: lines.reduce((sum, line) => sum + line.length - 1, 0),
  tilesInPyramid,
  rows,
};
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(
  new URL("./results/run-textures.json", import.meta.url),
  `${JSON.stringify(results, null, 2)}\n`,
);
