import { attachOrbitControls } from "./camera/controls";
import {
  cameraPosition,
  settleOnGround,
  viewProjection,
  type Bounds,
  type GroundHeight,
  type OrbitCamera,
} from "./camera/orbit";
import { initGpu } from "./gpu/device";
import { createCanvasTargets } from "./gpu/targets";
import { attachSunControls } from "./lighting/controls";
import { createDefaultSun, sunDirection, sunLight } from "./lighting/sun";
import { formatMegabytes, tileBudgetFor } from "./terrain/budget";
import { createSyntheticHeightmap, heightAt } from "./terrain/heightmap";
import { loadPyramid, type Pyramid } from "./terrain/pyramid";
import { attachTimeControls } from "./conditions/controls";
import { createGridCache, fetchGrids, placeInWorld, type ConditionsGrid } from "./conditions/grid";
import {
  CONDITIONS_URL,
  DAILY,
  gridUrl,
  HOURLY,
  loadIndex,
  snapshotsOf,
  type ConditionsIndex,
  type Snapshot,
  type Step,
} from "./conditions/snapshots";
import { LAYERS } from "./layers";
import { attachLayerControls } from "./layers/controls";
import { pickRun } from "./layers/pick";
import {
  describeStroke,
  runs,
  runsPainter,
  strokesOf,
  type RunsFile,
  type Stroke,
} from "./layers/runs";
import { createTerrainRenderer, type TerrainRenderer, type TerrainTile } from "./terrain/renderer";
import { fullDetailDistance, type SelectionView } from "./terrain/select";
import { createStreamedTerrain, type StreamedFrame } from "./terrain/stream";
import { defaultViewOf, openingViewOf } from "./terrain/view";
import { snowDepth } from "./layers/snow-depth";
import { wind } from "./layers/wind";
import { showUnsupported } from "./unsupported";

/** Matches the canvas's drawing buffer to its size on screen, in device pixels. */
function resizeToDisplay(canvas: HTMLCanvasElement, maxSize: number): boolean {
  const scale = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.min(maxSize, Math.round(canvas.clientWidth * scale)));
  const height = Math.max(1, Math.min(maxSize, Math.round(canvas.clientHeight * scale)));
  if (canvas.width === width && canvas.height === height) return false;
  canvas.width = width;
  canvas.height = height;
  return true;
}

/**
 * Where the terrain pyramid is looked for, in order. First the whole range,
 * read from the storage bucket through the tile Worker (ADR 027). Then the
 * Alta test area served with the page, so that a day when the Worker has
 * no requests left still shows real ground. BASE_URL is "/" in dev and
 * "/facet/" when deployed.
 *
 * Nothing is ever added to these addresses: the Worker refuses a query
 * string, so that every file has one address and is cached once.
 */
const PYRAMID_URLS = [
  "https://facet-tiles.carsonbentley7.workers.dev/terrain/wasatch-2/",
  `${import.meta.env.BASE_URL}tiles/alta-dev/`,
];

/** The first pyramid whose manifest loads. */
async function loadFirstPyramid(urls: string[]): Promise<Pyramid> {
  let failure: unknown;
  for (const url of urls) {
    try {
      return await loadPyramid(url);
    } catch (error) {
      console.warn(`Could not load the terrain at ${url}.`, error);
      failure = error;
    }
  }
  throw failure;
}
/** How far the pointer may move between going down and coming up, in pixels, and still be a click. */
const CLICK_SLACK = 4;
/**
 * The runs and lifts of the box, from the resort pipeline: one file, read
 * through the same Worker as the terrain (ADR 027). A new folder each time
 * the file changes, so a browser can keep it for good.
 */
const RUNS_URL = "https://facet-tiles.carsonbentley7.workers.dev/resorts/wasatch-1/runs.json";

interface Terrain {
  /** The camera the page opens with. */
  opening: OrbitCamera;
  /** The ground the camera's target is kept inside. */
  bounds: Bounds;
  /** Where on the map the world is measured from, in meters (UTM 12N). */
  worldOrigin: { easting: number; northing: number };
  /** False for the stand-in hills, which are nowhere on the map and have no runs and no snow. */
  mapped: boolean;
  /** Ground height at a world position, where it is known. */
  heightAt: GroundHeight;
  /**
   * The tiles to draw for a view, and a line on what is being drawn.
   * `easing` is true while the same view will draw differently a moment
   * later, because a tile that arrived late is still being eased in.
   * `mending` is true while edge normals are still being measured again.
   */
  frame(view: SelectionView): {
    tiles: TerrainTile[];
    status: string;
    easing: boolean;
    mending: boolean;
  };
  /** Shown in the corner: what is on screen and whose data it is. */
  caption: string;
  /** Gives every loaded tile its layers' pictures again, after what they are made from has arrived. */
  repaint(): void;
}

/** "12 tiles, 1 m to 8 m between samples, 3 more loading. 41 tiles in memory, 86 MB of 384 MB". */
function describe({ drawnByLevel, tiles, waiting, memory }: StreamedFrame): string {
  if (tiles.length === 0) return waiting > 0 ? "Loading terrain" : "No terrain could be loaded";
  const levels = drawnByLevel.flatMap((count, level) => (count > 0 ? [level] : []));
  const finest = 2 ** Math.min(...levels);
  const coarsest = 2 ** Math.max(...levels);
  const spacing = finest === coarsest ? `${finest} m` : `${finest} m to ${coarsest} m`;
  const count = tiles.length === 1 ? "1 tile" : `${tiles.length} tiles`;
  const loading = waiting > 0 ? `, ${waiting} more loading` : "";
  const held = `${memory.tiles} in memory, ${formatMegabytes(memory.bytes)} of ${formatMegabytes(memory.budget)}`;
  return `${count}, ${spacing} between samples${loading}. ${held}`;
}

/**
 * The real terrain if its manifest loads, the stand-in hills if it does
 * not. A failed download should leave a working page rather than a blank
 * one. The caption says which of the two is on screen, so made-up hills
 * are never mistaken for a real place.
 */
async function loadTerrain(
  renderer: TerrainRenderer,
  onChange: () => void,
  paint: (tile: TerrainTile) => void,
): Promise<Terrain> {
  try {
    const pyramid = await loadFirstPyramid(PYRAMID_URLS);
    const budget = tileBudgetFor({
      deviceMemory: (navigator as { deviceMemory?: number }).deviceMemory,
      coarsePointer: window.matchMedia("(pointer: coarse)").matches,
    });
    const streamed = createStreamedTerrain(pyramid, renderer, onChange, { budget, paint });
    const { built, license } = pyramid.manifest;
    return {
      opening: openingViewOf(pyramid),
      bounds: pyramid.bounds,
      worldOrigin: pyramid.worldOrigin,
      mapped: true,
      heightAt: streamed.heightAt,
      frame(view) {
        const frame = streamed.frame(view);
        return {
          tiles: frame.tiles,
          status: describe(frame),
          easing: frame.easing,
          mending: frame.mending,
        };
      },
      caption: `${built.title ?? "Terrain"}. Bare-earth lidar from the USGS 3D Elevation Program. ${license}`,
      repaint: streamed.repaint,
    };
  } catch (error) {
    console.warn("Could not load the terrain manifest, showing stand-in hills instead.", error);
    const heightmap = createSyntheticHeightmap();
    const tiles = [renderer.createTile(heightmap)];
    const side = (heightmap.size - 1) * heightmap.spacing;
    return {
      opening: defaultViewOf(heightmap),
      bounds: {
        west: heightmap.west,
        east: heightmap.west + side,
        south: heightmap.north - side,
        north: heightmap.north,
      },
      // Made-up hills are nowhere on the map.
      worldOrigin: { easting: 0, northing: 0 },
      mapped: false,
      heightAt: (x, y) => heightAt(heightmap, x, y),
      frame: () => ({ tiles, status: "", easing: false, mending: false }),
      caption: "Stand-in hills, not a real place. The terrain could not be loaded.",
      // Made-up hills have no runs.
      repaint() {},
    };
  }
}

/** The runs and lifts, ready to draw. Throws if the file cannot be had or read. */
async function loadRuns(origin: Terrain["worldOrigin"]): Promise<{
  strokes: Stroke[];
  credit: string;
}> {
  const response = await fetch(RUNS_URL);
  if (!response.ok) throw new Error(`${RUNS_URL} answered ${response.status}`);
  const file = (await response.json()) as RunsFile;
  return { strokes: strokesOf(file, origin), credit: file.credit };
}

/**
 * A layer whose data is a grid for the whole box at one moment, with a
 * slider of its own to choose the moment (ADR 014, ADR 028).
 */
interface TimedLayer {
  /** The layer's id in the renderer. */
  id: string;
  /** Its name in the conditions index. */
  listed: string;
  /** Its name in a message to a developer. */
  called: string;
  /** The panel of its slider in the page. */
  panel: string;
  /** How far apart its snapshots are when none is missing. */
  step: Step;
  /** How many grids its file holds: the numbers at a sample. */
  numbers: number;
  /** Whose the data is, said in the corner note once the layer can be shown. */
  credit: string;
}

const TIMED_LAYERS: readonly TimedLayer[] = [
  {
    id: snowDepth.id,
    listed: "snow-depth",
    called: "snow depth",
    panel: "#time",
    step: DAILY,
    numbers: 1,
    // The data center asks to be named (ADR 006).
    credit: "Snow depth from SNODAS (NOHRSC, distributed by NSIDC), known to about a kilometer",
  },
  {
    id: wind.id,
    listed: "wind",
    called: "wind",
    panel: "#wind-time",
    step: HOURLY,
    // Its part to the east, its part to the north and the gust (ADR 029).
    numbers: 3,
    credit: "Wind from NOAA's HRRR model, in cells 3 km wide",
  },
];

/** Puts text in one of the page's corner notes, or hides the note if there is none. */
function showNote(selector: string, text: string): void {
  const note = document.querySelector<HTMLElement>(selector);
  if (!note || note.textContent === text) return;
  note.textContent = text;
  note.hidden = text === "";
}

async function start(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>("#view");
  if (!canvas) throw new Error("Missing #view canvas");

  const gpu = await initGpu(canvas);
  if (!gpu.ok) {
    showUnsupported(gpu.reason, gpu.detail);
    return;
  }

  const { device, context, format } = gpu;
  const targets = createCanvasTargets(device, context);
  // Every layer starts switched off. The switches on the page turn them on.
  const renderer = createTerrainRenderer(device, format, LAYERS);
  const maxSize = device.limits.maxTextureDimension2D;
  const sun = createDefaultSun();
  let terrain: Terrain | undefined;
  let camera: OrbitCamera | undefined;

  // A frame is drawn only when the size, the camera or the sun changes, or
  // a tile arrives. Two things go on by themselves, and frames follow one
  // another until they are done: a tile that arrived late is eased in over
  // a quarter of a second, and the normals on the edges of tiles that have
  // just arrived are measured again a few tiles a frame.
  let frameRequested = false;
  const requestFrame = () => {
    if (frameRequested || !terrain || !camera) return;
    frameRequested = true;
    requestAnimationFrame(() => {
      frameRequested = false;
      if (!terrain || !camera) return;
      resizeToDisplay(canvas, maxSize);
      // The camera may have been moved since the last frame, and finer
      // ground may have arrived under it.
      settleOnGround(camera, terrain.bounds, terrain.heightAt);
      const matrix = viewProjection(camera, canvas.width / canvas.height);
      const eye = cameraPosition(camera);
      const pixelsPerRadian = canvas.height / (2 * Math.tan(camera.fovY / 2));
      const { tiles, status, easing, mending } = terrain.frame({
        eye,
        viewProjection: matrix,
        pixelsPerRadian,
      });
      renderer.render(
        targets.current(),
        {
          viewProjection: matrix,
          sunDirection: sunDirection(sun),
          sunLight: sunLight(sun),
          eye,
          // The same distance selection goes by, so the ground changes
          // shape exactly where the tiles change.
          morph: { eye, fullDetailDistance: fullDetailDistance(pixelsPerRadian) },
        },
        tiles,
      );
      showNote("#status", status);
      if (easing || mending) requestFrame();
    });
  };

  // The runs layer's lines arrive after the first tiles, if they arrive.
  // Until then no tile has a picture of them.
  let strokes: Stroke[] | undefined;
  // The run or lift the reader has clicked, drawn with a bright color round it.
  let picked: Stroke | undefined;
  const paint = (tile: TerrainTile) => {
    if (!strokes) return;
    const { west, north, size, spacing } = tile.heightmap;
    const ground = { west, north, reach: (size - 1) * spacing };
    tile.paint(runs.id, runsPainter(strokes, ground, picked));
  };
  const pick = (stroke: Stroke | undefined) => {
    if (stroke === picked) return;
    picked = stroke;
    // Every tile's picture is made again. Only the ones in view are made now.
    terrain?.repaint();
    showNote("#picked", stroke ? describeStroke(stroke) : "");
  };

  terrain = await loadTerrain(renderer, requestFrame, paint);
  const loaded = terrain;
  camera = terrain.opening;

  new ResizeObserver(requestFrame).observe(canvas);
  attachOrbitControls(canvas, camera, requestFrame);
  const sunPanel = document.querySelector<HTMLElement>("#sun");
  if (sunPanel) attachSunControls(sunPanel, sun, requestFrame);
  const layersPanel = document.querySelector<HTMLElement>("#layers");
  // The sliders of the layers that change with time, each with its panel.
  // A layer is in `ready` once the conditions index has arrived and lists
  // a snapshot of it.
  const timePanels = new Map<string, HTMLElement>();
  for (const { id, panel } of TIMED_LAYERS) {
    const found = document.querySelector<HTMLElement>(panel);
    if (found) timePanels.set(id, found);
  }
  const ready = new Set<string>();
  // A layer's switch cannot be used until what it shows is here: the runs
  // layer's lines, and the snow's and the wind's lists of snapshots.
  const layersChanged = () => {
    // A run cannot stay picked while runs are not shown.
    if (renderer.layerStrength(runs.id) === 0) pick(undefined);
    // A slider is on the page while the layer it moves is.
    for (const [id, panel] of timePanels) {
      panel.hidden = !ready.has(id) || renderer.layerStrength(id) === 0;
    }
    requestFrame();
  };
  const layers = layersPanel
    ? attachLayerControls(layersPanel, renderer, layersChanged, [
        runs.id,
        ...TIMED_LAYERS.map(({ id }) => id),
      ])
    : undefined;
  // Whose data is on the page, said in the corner note as each part arrives.
  const credits: string[] = [];
  const credit = (text: string) => {
    credits.push(text);
    showNote("#caption", `${loaded.caption} ${credits.join(". ")}.`);
  };

  // A click picks the run or lift under it. A drag moves the camera, and
  // ends in a click the browser reports all the same, so a click counts
  // only if the pointer came up about where it went down.
  let pressedAt: { x: number; y: number } | undefined;
  canvas.addEventListener("pointerdown", (event) => {
    pressedAt = { x: event.clientX, y: event.clientY };
  });
  canvas.addEventListener("click", (event) => {
    if (!strokes || !camera || renderer.layerStrength(runs.id) === 0) return;
    if (!pressedAt) return;
    if (Math.hypot(event.clientX - pressedAt.x, event.clientY - pressedAt.y) > CLICK_SLACK) return;
    const box = canvas.getBoundingClientRect();
    pick(
      pickRun(
        strokes,
        camera,
        box,
        event.clientX - box.left,
        event.clientY - box.top,
        loaded.heightAt,
      ),
    );
  });
  requestFrame();
  loadRuns(loaded.worldOrigin)
    .then((file) => {
      strokes = file.strokes;
      loaded.repaint();
      layers?.setAvailable(runs.id, true);
      // The lines are OpenStreetMap's, and the page says so (ADR 017).
      credit(`Runs and lifts ${file.credit}`);
    })
    .catch((error: unknown) => {
      console.warn("Could not load the runs and lifts. The layer stays off.", error);
    });

  // The snow and the wind: the index of snapshots first, read once for
  // both, then only the grids a slider stops on (ADR 014). If the index
  // never arrives, or lists nothing of a layer, that layer's switch stays
  // unusable and the page is as it was without the layer.
  const connect = (layer: TimedLayer, index: ConditionsIndex) => {
    const panel = timePanels.get(layer.id);
    const snapshots = snapshotsOf(index, layer.listed);
    if (!panel || snapshots.length === 0) {
      console.warn(`The index lists no ${layer.called} snapshot. The layer stays off.`);
      return;
    }
    const grids = createGridCache(8, async (url: string): Promise<ConditionsGrid[]> => {
      const held = await fetchGrids(url);
      if (held.length !== layer.numbers) {
        throw new Error(
          `${url} holds ${held.length} grids, and ${layer.called} has ${layer.numbers}`,
        );
      }
      return held;
    });
    // The snapshot the slider is on now. A grid that arrives after the
    // slider has moved on is kept for later and not shown.
    let wanted: Snapshot | undefined;
    const time = attachTimeControls(
      panel,
      snapshots,
      (snapshot) => {
        wanted = snapshot;
        grids.get(gridUrl(CONDITIONS_URL, snapshot)).then(
          (held) => {
            const [first] = held;
            if (wanted !== snapshot || !first) return;
            renderer.setGrid(layer.id, {
              columns: first.columns,
              rows: first.rows,
              stored: held.map((grid) => grid.stored),
              ...placeInWorld(first, loaded.worldOrigin),
            });
            requestFrame();
          },
          (error: unknown) => {
            console.warn(`Could not load the ${layer.called} for ${snapshot.for}.`, error);
            if (wanted !== snapshot) return;
            // The moment before must not be left on screen under this one's time.
            renderer.setGrid(layer.id, undefined);
            time?.setTrouble("This snapshot could not be loaded.");
            requestFrame();
          },
        );
      },
      layer.step,
    );
    if (!time) {
      console.warn(`The page has no slider for the ${layer.called}. The layer stays off.`);
      return;
    }
    ready.add(layer.id);
    layers?.setAvailable(layer.id, true);
    credit(layer.credit);
  };
  if (loaded.mapped) {
    loadIndex(CONDITIONS_URL)
      .then((index) => {
        for (const layer of TIMED_LAYERS) connect(layer, index);
      })
      .catch((error: unknown) => {
        console.warn("Could not load the conditions index. Snow and wind stay off.", error);
      });
  }

  // WebGPU validation errors do not throw. Without a listener they can pass
  // unseen, so they are sent to the console where a developer will find them.
  device.addEventListener("uncapturederror", (event) => {
    console.error(`WebGPU error: ${event.error.message}`);
  });

  // A lost device (driver reset, tab backgrounded on mobile) is reported
  // instead of leaving a frozen canvas. Recovery comes with the real renderer.
  void device.lost.then((info) => {
    if (info.reason === "destroyed") return;
    showUnsupported("no-device", `The graphics device was lost: ${info.message}`);
  });

  showNote("#caption", terrain.caption);
  canvas.dataset.ready = "true";
}

start().catch((error: unknown) => {
  console.error(error);
  showUnsupported("no-device", String(error));
});
