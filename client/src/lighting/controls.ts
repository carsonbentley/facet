// The two sliders that move the sun by hand. They change the Sun object in
// place and ask for a new frame, the same way the camera controls do.

import type { Sun } from "./sun";

const DEGREES = Math.PI / 180;
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/** A bearing in whole degrees with its compass point, for example "315° NW". */
function describeBearing(degrees: number): string {
  return `${degrees}° ${COMPASS[Math.round(degrees / 45) % COMPASS.length]}`;
}

/**
 * Connects the sun sliders in `panel` to `sun` and shows the panel.
 * `onChange` is called after every change.
 */
export function attachSunControls(panel: HTMLElement, sun: Sun, onChange: () => void): void {
  const azimuth = panel.querySelector<HTMLInputElement>("#sun-azimuth");
  const elevation = panel.querySelector<HTMLInputElement>("#sun-elevation");
  const azimuthText = panel.querySelector<HTMLOutputElement>("#sun-azimuth-text");
  const elevationText = panel.querySelector<HTMLOutputElement>("#sun-elevation-text");
  if (!azimuth || !elevation || !azimuthText || !elevationText) return;

  azimuth.value = String(Math.round(sun.azimuth / DEGREES));
  elevation.value = String(Math.round(sun.elevation / DEGREES));

  const update = () => {
    sun.azimuth = azimuth.valueAsNumber * DEGREES;
    sun.elevation = elevation.valueAsNumber * DEGREES;
    azimuthText.value = describeBearing(azimuth.valueAsNumber);
    elevationText.value = `${elevation.valueAsNumber}°`;
    onChange();
  };
  azimuth.addEventListener("input", update);
  elevation.addEventListener("input", update);
  update();
  panel.hidden = false;
}
