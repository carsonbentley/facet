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

/** The colors a layer draws, each beside what it means. */
function legendOf(layer: Layer): HTMLUListElement {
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
  return list;
}

/**
 * Fills `panel` with a switch for each of the renderer's layers and shows
 * it. A layer's legend is shown while the layer is on. Each switch works
 * alone: any of the layers can be on together. `onChange` is called after
 * every change. With no layers the panel stays hidden.
 */
export function attachLayerControls(
  panel: HTMLElement,
  renderer: LayerSwitches,
  onChange: () => void,
): void {
  if (renderer.layers.length === 0) return;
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
  }
  panel.hidden = false;
}
