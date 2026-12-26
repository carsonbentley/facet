// A time slider: one stop for each snapshot there is, oldest on the
// left. It never stops between two snapshots and nothing is blended
// between them (ADR 014). The text beside it says the moment in mountain
// time, and a line under it says when days, or for the wind hours, are
// missing before that moment. Each layer that changes with time has a
// slider of its own: the snow's stops are days and the wind's are hours.

import { DAILY, missingBefore, mountainTime, type Snapshot, type Step } from "./snapshots";

export interface TimeControls {
  /** The snapshot the slider is on. */
  readonly current: Snapshot;
  /**
   * Says something about the snapshot being shown under the slider, such
   * as that it could not be loaded, or nothing with "". Moving the slider
   * takes it away.
   */
  setTrouble(text: string): void;
}

/**
 * Connects the slider in `panel` to `snapshots`, oldest first and at
 * least one, and starts on the newest. The panel holds one slider, one
 * `output` for the moment and one `p` for the line under them. `onPick`
 * is called with the snapshot the slider is on, once now and after every
 * move. `step` says how far apart the snapshots are when none is missing.
 * The panel is not shown: whoever owns the layer shows it while the layer
 * is on.
 */
export function attachTimeControls(
  panel: HTMLElement,
  snapshots: readonly Snapshot[],
  onPick: (snapshot: Snapshot) => void,
  step: Step = DAILY,
): TimeControls | undefined {
  const slider = panel.querySelector<HTMLInputElement>("input[type=range]");
  const text = panel.querySelector<HTMLOutputElement>("output");
  const note = panel.querySelector<HTMLElement>("p");
  const newest = snapshots[snapshots.length - 1];
  if (!slider || !text || !note || !newest) return undefined;

  slider.min = "0";
  slider.max = String(snapshots.length - 1);
  slider.step = "1";
  slider.value = slider.max;
  // One snapshot leaves nothing to move between.
  slider.disabled = snapshots.length === 1;

  let current = newest;
  let trouble = "";
  const say = () => {
    const missing = missingBefore(snapshots, slider.valueAsNumber, step);
    const gap =
      missing === 0
        ? ""
        : `No snapshot for the ${missing === 1 ? step.one : `${missing} ${step.many}`} before this one.`;
    const lines = [trouble, gap].filter((line) => line !== "").join(" ");
    note.textContent = lines;
    note.hidden = lines === "";
  };
  const update = () => {
    current = snapshots[slider.valueAsNumber] ?? newest;
    text.value = mountainTime(current.for);
    // A screen reader says the moment and not "3".
    slider.setAttribute("aria-valuetext", text.value);
    trouble = "";
    say();
    onPick(current);
  };
  slider.addEventListener("input", update);
  update();
  return {
    get current() {
      return current;
    },
    setTrouble(what) {
      trouble = what;
      say();
    },
  };
}
