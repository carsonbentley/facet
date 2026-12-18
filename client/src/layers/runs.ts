// The runs layer: ski runs and lifts, drawn on the ground as lines.
//
// The lines come from OpenStreetMap through the resort pipeline, as one
// file in the terrain's own grid (docs/architecture/pipelines/resort-runs.md).
// The layer has a picture for each tile (ADR 013): the lines that cross the
// tile, drawn here with the browser's 2D canvas when the tile is first
// shown. The shader lays the picture over the lit ground as it is.

import type { Painter } from "../terrain/renderer";
import type { Layer } from "./layer";

/**
 * A point of a line: meters east and north. In the file, on the map (UTM
 * 12N). In a stroke, in the page's world, which is measured from the
 * middle of the terrain so that the GPU's 32-bit numbers hold it.
 */
type Point = readonly [number, number];

/** What the terrain says about a run, from the resort pipeline (run_stats.py). Meters and degrees. */
interface RunStats {
  length: number;
  top: number;
  bottom: number;
  /** Meters down from its top end to its bottom end. */
  fall: number;
  /** How steeply the line itself goes down. */
  pitch: number;
  /** How steep the ground under it is, in the middle of its length and over its steepest tenth. */
  slope?: number;
  steepest?: number;
  /** The way it faces, one of eight, or null on ground too flat to face any way. */
  aspect?: string | null;
}

interface Run {
  osm: number;
  name: string | null;
  /** OpenStreetMap's `piste:difficulty`, or null where the map does not say. */
  difficulty: string | null;
  /** True if `line` is the outline of an open slope and not a path down one. */
  area: boolean;
  line: Point[];
  /** Left out for an open slope, a run off the terrain, and a file that was not measured. */
  stats?: RunStats;
}

interface Lift {
  osm: number;
  name: string | null;
  kind: string;
  line: Point[];
  stats?: { length: number; top: number; bottom: number; rise: number };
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
/** The color round a run or lift that has been picked, and how far it reaches past the line, in pixels. */
const PICKED_COLOR = "rgb(255 214 10)";
const PICKED_PIXELS = 3;

/** What OpenStreetMap calls each kind of lift, in words for the page. */
const LIFT_KINDS: Record<string, string> = {
  chair_lift: "Chair lift",
  gondola: "Gondola",
  cable_car: "Tram",
  magic_carpet: "Magic carpet",
  rope_tow: "Rope tow",
  platter: "Platter lift",
};

/** One run or lift as it is drawn, with the rectangle of ground it lies in. */
export interface Stroke {
  /** OpenStreetMap's number for the way, which is also how a picked one is told from the rest. */
  osm: number;
  /** Its name on the map, or null if the map has none. */
  name: string | null;
  /** What it is, in words: "Easy run", "Intermediate open slope", "Run, not graded", "Chair lift". */
  what: string;
  /** The resort it belongs to, or null for one that is in none. */
  resort: string | null;
  /** Meters along the line, on the map: the slope's own length is a little more. */
  length: number;
  /** What the terrain says about it, in words, or "" if it was not measured: "falls 278 m, ground 36° and 47° at its steepest, faces NW". */
  measured: string;
  style: Style;
  /** True for the outline of an open slope, which is filled and not only drawn round. */
  area: boolean;
  line: readonly Point[];
  west: number;
  east: number;
  south: number;
  north: number;
}

/** What the terrain says about a run, in words: "falls 278 m, ground 36° and 47° at its steepest, faces NW". */
function runInWords({ fall, slope, steepest, aspect }: RunStats): string {
  const parts = [`falls ${fall} m`];
  if (slope !== undefined && steepest !== undefined) {
    parts.push(`ground ${Math.round(slope)}° and ${Math.round(steepest)}° at its steepest`);
  }
  if (aspect) parts.push(`faces ${aspect}`);
  return parts.join(", ");
}

/**
 * Every run and lift of the file, ready to draw, moved from the map into
 * the page's world: `origin` is where the world is measured from
 * (`worldOrigin` of the terrain's pyramid). Throws if the file is not one
 * this code reads.
 */
export function strokesOf(file: RunsFile, origin: { easting: number; northing: number }): Stroke[] {
  if (file.format !== RUNS_FORMAT) {
    throw new Error(`the runs file is "${file.format}", and this page reads "${RUNS_FORMAT}"`);
  }
  const strokes: Stroke[] = [];
  const add = (
    way: { osm: number; name: string | null; line: readonly Point[] },
    resort: string | null,
    what: string,
    style: Style,
    area: boolean,
    measured: string,
  ) => {
    const { osm, name } = way;
    if (way.line.length < 2) return;
    const line = way.line.map(([x, y]): Point => [x - origin.easting, y - origin.northing]);
    let length = 0;
    line.forEach(([x, y], index) => {
      const before = line[index - 1];
      if (before) length += Math.hypot(x - before[0], y - before[1]);
    });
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
    strokes.push({
      osm,
      name,
      what,
      resort,
      length,
      measured,
      style,
      area,
      line,
      west,
      east,
      south,
      north,
    });
  };
  const places = [...file.resorts, { name: null, ...file.outside }];
  for (const { name: resort, runs, lifts } of places) {
    for (const run of runs) {
      const style = GRADES[run.difficulty ?? ""] ?? "unknown";
      // The map's own word for the grade: "expert" is not lost in "advanced".
      const grade = run.difficulty ?? "";
      const kind = run.area ? "open slope" : "run";
      const what =
        style === "unknown"
          ? `${kind[0]?.toUpperCase()}${kind.slice(1)}, not graded`
          : `${grade[0]?.toUpperCase()}${grade.slice(1)} ${kind}`;
      add(run, resort, what, style, run.area, run.stats ? runInWords(run.stats) : "");
    }
    for (const lift of lifts) {
      const measured = lift.stats ? `rises ${lift.stats.rise} m to ${lift.stats.top} m` : "";
      add(lift, resort, LIFT_KINDS[lift.kind] ?? "Lift", "lift", false, measured);
    }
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
  // A line just outside still reaches in by half its width, and by the
  // color round it if it is the picked one.
  const margin = ((LINE_PIXELS / 2 + PICKED_PIXELS) * ground.reach) / size;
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
 * have no picture and cost nothing. `picked` is drawn last, with a bright
 * color round it.
 */
export function runsPainter(
  strokes: readonly Stroke[],
  ground: Ground,
  picked?: Stroke,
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
    const draw = (stroke: Stroke, isPicked: boolean) => {
      const { color } = STYLES[stroke.style];
      const width = stroke.style === "lift" ? LIFT_PIXELS : LINE_PIXELS;
      trace(stroke);
      if (isPicked) {
        if (stroke.area) context.closePath();
        context.strokeStyle = PICKED_COLOR;
        context.lineWidth = width + 2 * PICKED_PIXELS;
        context.stroke();
      } else if (stroke.area) {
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
    };
    for (const stroke of mine) if (stroke !== picked) draw(stroke, false);
    if (picked && mine.includes(picked)) {
      // An open slope keeps its fill under the bright outline.
      if (picked.area) draw(picked, false);
      draw(picked, true);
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

/** How far a point is from a piece of a line, in meters. */
function distanceToPiece(x: number, y: number, [ax, ay]: Point, [bx, by]: Point): number {
  const dx = bx - ax;
  const dy = by - ay;
  const span = dx * dx + dy * dy;
  const t = span === 0 ? 0 : Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / span));
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
}

/** Whether a point is inside a closed outline: a ray east from it crosses the outline an odd number of times. */
function isInside(x: number, y: number, outline: readonly Point[]): boolean {
  let inside = false;
  outline.forEach(([ax, ay], index) => {
    const [bx, by] = outline[(index + 1) % outline.length] as Point;
    if (ay > y !== by > y && x < ax + ((y - ay) / (by - ay)) * (bx - ax)) inside = !inside;
  });
  return inside;
}

/**
 * The run or lift at a place on the map: the one whose line passes
 * nearest, if that is within `reach` meters. Failing that, the smallest
 * open slope the place is inside. `undefined` if there is neither.
 */
export function strokeAt(
  strokes: readonly Stroke[],
  x: number,
  y: number,
  reach: number,
): Stroke | undefined {
  let nearest: Stroke | undefined;
  let nearestDistance = reach;
  let around: Stroke | undefined;
  for (const stroke of strokes) {
    if (
      x < stroke.west - reach ||
      x > stroke.east + reach ||
      y < stroke.south - reach ||
      y > stroke.north + reach
    ) {
      continue;
    }
    for (let index = 1; index < stroke.line.length; index++) {
      const distance = distanceToPiece(
        x,
        y,
        stroke.line[index - 1] as Point,
        stroke.line[index] as Point,
      );
      if (distance <= nearestDistance) {
        nearest = stroke;
        nearestDistance = distance;
      }
    }
    if (stroke.area && isInside(x, y, stroke.line)) {
      const size = (s: Stroke) => (s.east - s.west) * (s.north - s.south);
      if (!around || size(stroke) < size(around)) around = stroke;
    }
  }
  return nearest ?? around;
}

/** A run or lift in a line for the page: "Wildcat. Chair lift, Alta Ski Area, 1.1 km". */
export function describeStroke({ name, what, resort, length, measured }: Stroke): string {
  const long = length >= 1000 ? `${(length / 1000).toFixed(1)} km` : `${Math.round(length)} m`;
  const parts = [what, ...(resort ? [resort] : []), long, ...(measured ? [measured] : [])];
  return `${name ?? "No name on the map"}. ${parts.join(", ")}`;
}
