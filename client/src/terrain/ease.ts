// Easing a late tile in over time.
//
// Far ground is drawn in the shape of coarser levels by its distance from
// the camera alone, so a tile swapped at the distance selection asks for
// changes nothing on screen (see terrain.wgsl). A finer tile that arrives
// late, with the camera already close, would show its own samples at once.
// Instead it starts in the shape of the tile it replaces and is let down to
// its own over a few frames. Once it is there, the picture is again the
// one the camera's place alone decides.
//
// See docs/architecture/renderer/streaming.md, "A tile that arrives late".

/**
 * Milliseconds a tile takes to change from the shape of the level above
 * to its own. Fifteen frames at 60 a second: long enough that the ground
 * is seen to sharpen and not to jump, short enough to be over before the
 * eye has settled on the spot.
 */
export const EASE_MS = 250;

/**
 * How many levels coarser than its own samples a tile is still drawn,
 * `elapsedMs` after it went on screen `start` levels coarser. A whole
 * number is that level's shape, and the part after the point is how far
 * the shape has changed into the next coarser one, as with distance.
 *
 * The last level takes `easeMs`, at an even pace. A tile that starts more
 * than one level up, because the tile it replaced was itself still being
 * eased in, comes down faster the higher it is: each `easeMs` divides its
 * height by e. A page that opens eight levels above what its view needs is
 * therefore sharp three `easeMs` after its last tile, not eight.
 */
export function coarsenessAfter(start: number, elapsedMs: number, easeMs: number): number {
  if (!(start > 0)) return 0;
  if (!(easeMs > 0)) return 0;
  const elapsed = Math.max(elapsedMs, 0) / easeMs;
  // The time it takes to come down to one level.
  const fast = start > 1 ? Math.log(start) : 0;
  if (elapsed < fast) return start * Math.exp(-elapsed);
  return Math.max(Math.min(start, 1) - (elapsed - fast), 0);
}
