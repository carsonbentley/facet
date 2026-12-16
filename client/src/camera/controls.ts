// Input for the orbit camera, through pointer events so mouse, pen and
// touch work the same way.
//
//   Orbit: drag with the main button, or with one finger.
//   Pan:   drag with the second button or with Shift held, drag two
//          fingers together, or press the arrow keys or W A S D.
//   Zoom:  wheel, or pinch.

import { orbit, pan, zoom, type OrbitCamera } from "./orbit";

/** Radians of orbit per CSS pixel of drag. */
const ORBIT_SPEED = 0.005;
/** Zoom per wheel "pixel": one notch (about 100) changes the distance by about 10%. */
const WHEEL_SPEED = 0.001;

/** Pixels of pan per key press. */
const KEY_STEP = 80;

/** The drag each pan key stands for, in pixels: the ground moves the way the key points away from. */
const PAN_KEYS: Record<string, readonly [number, number]> = {
  ArrowLeft: [1, 0],
  ArrowRight: [-1, 0],
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
  a: [1, 0],
  d: [-1, 0],
  w: [0, 1],
  s: [0, -1],
};

interface Point {
  x: number;
  y: number;
  /** Whether this pointer pans on its own: the second mouse button, or Shift held. */
  pans: boolean;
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
  /** The camera works in the canvas's CSS pixels, as pointer positions do. */
  const viewHeight = () => Math.max(canvas.clientHeight, 1);

  canvas.addEventListener(
    "pointerdown",
    (event) => {
      // Capture keeps the drag alive when the pointer leaves the canvas. A
      // pointer that cannot be captured still drags inside it.
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        // Nothing to do.
      }
      const pans = event.button === 2 || event.shiftKey;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, pans });
    },
    options,
  );

  canvas.addEventListener(
    "pointermove",
    (event) => {
      const previous = pointers.get(event.pointerId);
      if (!previous) return;
      const spanBefore = pinchSpan();
      pointers.set(event.pointerId, { ...previous, x: event.clientX, y: event.clientY });
      const dx = event.clientX - previous.x;
      const dy = event.clientY - previous.y;

      if (pointers.size === 1) {
        if (previous.pans) {
          pan(camera, dx, dy, viewHeight());
        } else {
          // The scene follows the pointer: dragging right swings the camera
          // clockwise (seen from above), dragging down lifts it.
          orbit(camera, dx * ORBIT_SPEED, dy * ORBIT_SPEED);
        }
        onChange();
      } else if (pointers.size === 2) {
        // Two fingers do two things at once. Their midpoint drags the
        // ground, and each finger moves the midpoint by half its own move.
        pan(camera, dx / 2, dy / 2, viewHeight());
        const spanAfter = pinchSpan();
        if (spanBefore > 0 && spanAfter > 0) {
          // Fingers moving apart bring the camera closer.
          zoom(camera, spanBefore / spanAfter);
        }
        onChange();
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

  // The second button pans, so it must not open the browser's menu.
  canvas.addEventListener("contextmenu", (event) => event.preventDefault(), options);

  window.addEventListener(
    "keydown",
    (event) => {
      const step = PAN_KEYS[event.key];
      // Keys typed into a control, such as a sun slider, belong to it.
      if (!step || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.target instanceof HTMLInputElement) return;
      event.preventDefault();
      pan(camera, step[0] * KEY_STEP, step[1] * KEY_STEP, viewHeight());
      onChange();
    },
    options,
  );

  return () => listeners.abort();
}
