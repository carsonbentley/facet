// The runs layer: ski runs and lifts, drawn on the ground as lines.
//
// The lines come from OpenStreetMap through the resort pipeline, as one
// file in the terrain's own grid (docs/architecture/pipelines/resort-runs.md).
// The layer has a picture for each tile (ADR 013): the lines that cross the
// tile, drawn here with the browser's 2D canvas when the tile is first
// shown. The shader lays the picture over the lit ground as it is.

import type { Painter } from "../terrain/renderer";
import type { Layer } from "./layer";

/** A point of a line: meters east and north in the terrain's grid. */
type Point = readonly [number, number];

interface Run {
  osm: number;
  name: string | null;
  /** OpenStreetMap's `piste:difficulty`, or null where the map does not say. */
  difficulty: string | null;
  /** True if `line` is the outline of an open slope and not a path down one. */
  area: boolean;
  line: Point[];
}

interface Lift {
  osm: number;
  name: string | null;
  kind: string;
  line: Point[];
}

/** The resort pipeline's file, `facet-resorts/1`: what of it the layer reads. */
export interface RunsFile {
  format: string;
  /** Who the lines are from, to show on the page. */
  credit: string;
  resorts: { name: string; runs: Run[]; lifts: Lift[] }[];
  outside: { runs: Run[]; lifts: Lift[] };
}

/** The file format this code reads. */
export const RUNS_FORMAT = "facet-resorts/1";
/** Pixels along a side of a tile's picture. */
export const RUN_PICTURE_SIZE = 512;

/** What a run or lift is drawn as. The legend and the pictures are both made from these. */
const STYLES = {
  easy: { color: "rgb(46 160 67)", label: "Easy" },
  intermediate: { color: "rgb(31 111 235)", label: "Intermediate" },
  advanced: { color: "rgb(22 22 26)", label: "Advanced and expert" },
  unknown: { color: "rgb(125 120 130)", label: "Not graded" },
  lift: { color: "rgb(207 34 46)", label: "Lift" },
} as const;
type Style = keyof typeof STYLES;

/** OpenStreetMap's grades, each as the color North American resorts sign it with. */
const GRADES: Record<string, Style> = {
  novice: "easy",
  easy: "easy",
  intermediate: "intermediate",
  advanced: "advanced",
  expert: "advanced",
  freeride: "advanced",
  extreme: "advanced",
};

/** Pixels across a line in a tile's picture, and across the pale edge that sets it off from the ground. */
const LINE_PIXELS = 3;
const LIFT_PIXELS = 2;
const EDGE_PIXELS = 1.25;
const EDGE_COLOR = "rgb(255 255 255 / 0.85)";
/** How much of an open slope's color covers the ground inside its outline. */
const AREA_COVER = 0.3;

/** One run or lift as it is drawn, with the rectangle of ground it lies in. */
export interface Stroke {
  style: Style;
  /** True for the outline of an open slope, which is filled and not only drawn round. */
  area: boolean;
  line: readonly Point[];
  west: number;
  east: number;
  south: number;
  north: number;
}

/** Every run and lift of the file, ready to draw. Throws if the file is not one this code reads. */
export function strokesOf(file: RunsFile): Stroke[] {
  if (file.format !== RUNS_FORMAT) {
    throw new Error(`the runs file is "${file.format}", and this page reads "${RUNS_FORMAT}"`);
  }
  const strokes: Stroke[] = [];
  const add = (style: Style, area: boolean, line: readonly Point[]) => {
    if (line.length < 2) return;
    let west = Infinity;
    let east = -Infinity;
    let south = Infinity;
    let north = -Infinity;
    for (const [x, y] of line) {
      west = Math.min(west, x);
      east = Math.max(east, x);
      south = Math.min(south, y);
      north = Math.max(north, y);
    }
    strokes.push({ style, area, line, west, east, south, north });
  };
  for (const { runs, lifts } of [...file.resorts, file.outside]) {
    for (const run of runs) add(GRADES[run.difficulty ?? ""] ?? "unknown", run.area, run.line);
    for (const lift of lifts) add("lift", false, lift.line);
  }
  return strokes;
}

/** The square of ground a tile's picture covers. */
export interface Ground {
  west: number;
  north: number;
  /** Meters along a side. */
  reach: number;
}

/** The strokes that can leave a mark on the picture of `ground`, in the order they are drawn. */
export function strokesOn(
  strokes: readonly Stroke[],
  ground: Ground,
  size = RUN_PICTURE_SIZE,
): Stroke[] {
  // A line just outside still reaches in by half its width.
  const margin = ((LINE_PIXELS / 2 + EDGE_PIXELS) * ground.reach) / size;
  const east = ground.west + ground.reach + margin;
  const south = ground.north - ground.reach - margin;
  const found = strokes.filter(
    (stroke) =>
      stroke.east >= ground.west - margin &&
      stroke.west <= east &&
      stroke.north >= south &&
      stroke.south <= ground.north + margin,
  );
  // Open slopes under the runs, runs under the lifts, as they are on the hill.
  const order = (stroke: Stroke) => (stroke.area ? 0 : stroke.style === "lift" ? 2 : 1);
  return found.sort((a, b) => order(a) - order(b));
}

/**
 * What paints the runs layer's picture of the tile on `ground`, or
 * `undefined` if no run or lift comes near it: most tiles, which then
 * have no picture and cost nothing.
 */
export function runsPainter(
  strokes: readonly Stroke[],
  ground: Ground,
  size = RUN_PICTURE_SIZE,
): Painter | undefined {
  const mine = strokesOn(strokes, ground, size);
  if (mine.length === 0) return undefined;
  return () => {
    const canvas = new OffscreenCanvas(size, size);
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    const scale = size / ground.reach;
    const trace = ({ line }: Stroke) => {
      context.beginPath();
      line.forEach(([x, y], index) => {
        // The picture's top is north, and its rows run south.
        const px = (x - ground.west) * scale;
        const py = (ground.north - y) * scale;
        if (index === 0) context.moveTo(px, py);
        else context.lineTo(px, py);
      });
    };
    context.lineJoin = "round";
    context.lineCap = "round";
    for (const stroke of mine) {
      const { color } = STYLES[stroke.style];
      const width = stroke.style === "lift" ? LIFT_PIXELS : LINE_PIXELS;
      trace(stroke);
      if (stroke.area) {
        context.closePath();
        context.globalAlpha = AREA_COVER;
        context.fillStyle = color;
        context.fill();
        context.globalAlpha = 1;
      } else {
        context.strokeStyle = EDGE_COLOR;
        context.lineWidth = width + 2 * EDGE_PIXELS;
        context.stroke();
      }
      context.strokeStyle = color;
      context.lineWidth = width;
      context.stroke();
    }
    return canvas;
  };
}

export const runs: Layer = {
  id: "runs",
  title: "Runs and lifts",
  stage: "ink",
  picture: true,
  legend: Object.values(STYLES).map(({ color, label }) => ({ color, label })),
  wgsl: /* wgsl */ `
fn layer_runs(surface: Surface, values: LayerValues) -> vec4f {
  return picture_at(layer_runs_picture, surface);
}
`,
};
