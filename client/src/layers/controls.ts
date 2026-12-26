// The page's switches for the layers, and the legend of each layer that is
// on. Both are made from the list of layers the renderer was given, so a
// new layer gets its switch and its legend without a change here or in the
// page.

import type { Layer } from "./layer";

/** The part of the terrain renderer the switches use. */
export interface LayerSwitches {
  readonly layers: readonly Layer[];
  setLayer(id: string, strength: number): void;
  layerStrength(id: string): number;
}

/** The colors a layer draws, each beside what it means, and under them the layer's note if it has one. */
function legendOf(layer: Layer): HTMLElement {
  const list = document.createElement("ul");
  list.className = "legend";
  for (const { color, label } of layer.legend) {
    const entry = document.createElement("li");
    const swatch = document.createElement("span");
    swatch.className = "swatch";
    swatch.style.background = color;
    entry.append(swatch, label);
    list.append(entry);
  }
  if (layer.note) {
    const note = document.createElement("li");
    note.className = "legend-note";
    note.textContent = layer.note;
    list.append(note);
  }
  return list;
}

/** What the page can do to the switches after they are made. */
export interface LayerPanel {
  /**
   * Says whether a layer has what it shows. A layer that has not is
   * switched off and its switch cannot be used: the runs layer until its
   * file of lines has arrived, and for good if it never does.
   */
  setAvailable(id: string, available: boolean): void;
}

/**
 * Fills `panel` with a switch for each of the renderer's layers and shows
 * it. A layer's legend is shown while the layer is on. Each switch works
 * alone: any of the layers can be on together. `onChange` is called after
 * every change. With no layers the panel stays hidden. The layers named
 * in `waiting` start as not available.
 */
export function attachLayerControls(
  panel: HTMLElement,
  renderer: LayerSwitches,
  onChange: () => void,
  waiting: readonly string[] = [],
): LayerPanel {
  const boxes = new Map<string, { box: HTMLInputElement; legend: HTMLElement }>();
  const setAvailable = (id: string, available: boolean) => {
    const found = boxes.get(id);
    if (!found) return;
    found.box.disabled = !available;
    if (available || !found.box.checked) return;
    found.box.checked = false;
    found.legend.hidden = true;
    renderer.setLayer(id, 0);
    onChange();
  };
  if (renderer.layers.length === 0) return { setAvailable };
  for (const layer of renderer.layers) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.dataset.layer = layer.id;
    box.checked = renderer.layerStrength(layer.id) > 0;
    const label = document.createElement("label");
    label.append(box, layer.title);
    const legend = legendOf(layer);
    legend.hidden = !box.checked;
    box.addEventListener("change", () => {
      renderer.setLayer(layer.id, box.checked ? 1 : 0);
      legend.hidden = !box.checked;
      onChange();
    });
    panel.append(label, legend);
    boxes.set(layer.id, { box, legend });
    if (waiting.includes(layer.id)) setAvailable(layer.id, false);
  }
  panel.hidden = false;
  return { setAvailable };
}
