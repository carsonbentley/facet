// Pointer input for the orbit camera: drag to orbit, wheel or pinch to zoom.
// Works the same for mouse, pen and touch through pointer events.

import { orbit, zoom, type OrbitCamera } from "./orbit";

/** Radians of orbit per CSS pixel of drag. */
const ORBIT_SPEED = 0.005;
/** Zoom per wheel "pixel": one notch (about 100) changes the distance by about 10%. */
const WHEEL_SPEED = 0.001;

interface Point {
  x: number;
  y: number;
}

/**
 * Listens for input on the canvas, updates the camera in place and calls
 * `onChange` whenever the view needs to be redrawn. Returns a function that
 * removes the listeners.
 */
export function attachOrbitControls(
  canvas: HTMLCanvasElement,
  camera: OrbitCamera,
  onChange: () => void,
): () => void {
  const pointers = new Map<number, Point>();
  const listeners = new AbortController();
  const options = { signal: listeners.signal };

  const pinchSpan = (): number => {
    const [a, b] = [...pointers.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };

  canvas.addEventListener(
    "pointerdown",
    (event) => {
      canvas.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    },
    options,
  );

  canvas.addEventListener(
    "pointermove",
    (event) => {
      const previous = pointers.get(event.pointerId);
      if (!previous) return;
      const spanBefore = pinchSpan();
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

      if (pointers.size === 1) {
        // The scene follows the pointer: dragging right swings the camera
        // clockwise (seen from above), dragging down lifts it.
        const dx = event.clientX - previous.x;
        const dy = event.clientY - previous.y;
        orbit(camera, dx * ORBIT_SPEED, dy * ORBIT_SPEED);
        onChange();
      } else if (pointers.size === 2) {
        const spanAfter = pinchSpan();
        if (spanBefore > 0 && spanAfter > 0) {
          // Fingers moving apart bring the camera closer.
          zoom(camera, spanBefore / spanAfter);
          onChange();
        }
      }
    },
    options,
  );

  const release = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
  };
  canvas.addEventListener("pointerup", release, options);
  canvas.addEventListener("pointercancel", release, options);

  canvas.addEventListener(
    "wheel",
    (event) => {
      // Keeps the page from scrolling or zooming while the map is under the pointer.
      event.preventDefault();
      // Lines and pages are scaled to roughly match pixel-mode wheels.
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : 40;
      zoom(camera, Math.exp(event.deltaY * unit * WHEEL_SPEED));
      onChange();
    },
    { signal: listeners.signal, passive: false },
  );

  return () => listeners.abort();
}
