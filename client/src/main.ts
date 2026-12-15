import { attachOrbitControls } from "./camera/controls";
import { viewProjection } from "./camera/orbit";
import { initGpu } from "./gpu/device";
import { createCanvasTargets } from "./gpu/targets";
import { attachSunControls } from "./lighting/controls";
import { createDefaultSun, sunDirection } from "./lighting/sun";
import { createSyntheticHeightmap, type Heightmap } from "./terrain/heightmap";
import { createTerrainRenderer } from "./terrain/renderer";
import { loadTile } from "./terrain/tile";
import { defaultViewOf } from "./terrain/view";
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

/** The one real tile of milestone M1. BASE_URL is "/" in dev and "/facet/" when deployed. */
const TILE_URL = `${import.meta.env.BASE_URL}tiles/m1-baldy/`;

interface Terrain {
  heightmap: Heightmap;
  /** Shown in the corner: what is on screen and whose data it is. */
  caption: string;
}

/**
 * The real tile if it loads, the stand-in hills if it does not. Terrain data
 * is the one thing fetched at startup, and a failed download should leave a
 * working page rather than a blank one. The caption says which of the two is
 * on screen, so made-up hills are never mistaken for a real place.
 */
async function loadTerrain(): Promise<Terrain> {
  try {
    const { heightmap, manifest } = await loadTile(TILE_URL);
    const { product, license } = manifest.source;
    return { heightmap, caption: `${manifest.description} Data: ${product}. ${license}` };
  } catch (error) {
    console.warn("Could not load the terrain tile, showing stand-in hills instead.", error);
    return {
      heightmap: createSyntheticHeightmap(),
      caption: "Stand-in hills, not a real place. The terrain tile could not be loaded.",
    };
  }
}

function showCaption(text: string): void {
  const caption = document.querySelector<HTMLElement>("#caption");
  if (!caption) return;
  caption.textContent = text;
  caption.hidden = false;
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
  const { heightmap, caption } = await loadTerrain();
  const renderer = createTerrainRenderer(device, format, heightmap);
  const maxSize = device.limits.maxTextureDimension2D;
  const camera = defaultViewOf(heightmap);
  const sun = createDefaultSun();

  // Nothing animates on its own, so a frame is drawn only when the size,
  // the camera or the sun changes.
  let frameRequested = false;
  const requestFrame = () => {
    if (frameRequested) return;
    frameRequested = true;
    requestAnimationFrame(() => {
      frameRequested = false;
      resizeToDisplay(canvas, maxSize);
      renderer.render(targets.current(), {
        viewProjection: viewProjection(camera, canvas.width / canvas.height),
        sunDirection: sunDirection(sun),
      });
    });
  };

  new ResizeObserver(requestFrame).observe(canvas);
  attachOrbitControls(canvas, camera, requestFrame);
  const sunPanel = document.querySelector<HTMLElement>("#sun");
  if (sunPanel) attachSunControls(sunPanel, sun, requestFrame);
  requestFrame();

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

  showCaption(caption);
  canvas.dataset.ready = "true";
}

start().catch((error: unknown) => {
  console.error(error);
  showUnsupported("no-device", String(error));
});
