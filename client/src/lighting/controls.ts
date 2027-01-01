// The light panel. A switch chooses between two lights: the map maker's
// light from the north-west, which the page opens with, and the real sun
// for a date and a time of day in mountain time. The controls change the
// Sun object in place and ask for a new frame, the same way the camera
// controls do.

import {
  mountainClock,
  mountainHour,
  mountainMoment,
  mountainWallTime,
  snapMinutes,
} from "./clock";
import { BOX_MIDDLE, sunAt, sunOverBox, sunTimes } from "./solar";
import { createDefaultSun, type Sun } from "./sun";

const DEGREES = Math.PI / 180;
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
/** The time slider stops every so many minutes. */
export const TIME_STEP_MINUTES = 5;

/** A bearing in whole degrees with its compass point, for example "315° NW". */
function describeBearing(degrees: number): string {
  const whole = Math.round(degrees) % 360;
  return `${whole}° ${COMPASS[Math.round(whole / 45) % COMPASS.length]}`;
}

/**
 * Where the sun is at a moment, in words: seen from the middle of the box,
 * with its bearing from true north, as a compass or another sun table has
 * it. The grid's north, which the light on the page goes by, is 0.45
 * degrees off and is nobody's idea of north.
 */
export function describeSun(moment: number): string {
  const seen = sunAt(moment, BOX_MIDDLE);
  const height = Math.round(seen.elevation / DEGREES);
  // "0° above" would read as up for a sun whose middle is a hair under.
  if (seen.elevation <= 0) return "The sun is down. Only the sky lights the ground.";
  return `Sun ${height}° above the horizon, bearing ${describeBearing(seen.azimuth / DEGREES)}.`;
}

/** Sunrise and sunset on a level horizon for a calendar date in the box, in words. */
export function describeDay(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  if (year === undefined || month === undefined || day === undefined) return "";
  const { rise, set } = sunTimes(year, month, day, BOX_MIDDLE);
  if (rise === null || set === null) return "";
  return `Level-ground sunrise ${mountainHour(rise)}, sunset ${mountainHour(set)}.`;
}

/** Which light the panel is on: the real sun at `moment` (milliseconds since 1970), or the map light. */
export interface Light {
  real: boolean;
  moment: number;
}

/**
 * Connects the light controls in `panel` to `sun` and shows the panel.
 * `onChange` is called after every change, with the light the panel is on. The date and the time start at
 * `now` (milliseconds since 1970) as the Wasatch's clock shows it, and the
 * switch starts on the map light, so the page opens looking the same at
 * any hour of the day or night.
 */
export function attachSunControls(
  panel: HTMLElement,
  sun: Sun,
  onChange: (light: Light) => void,
  now: number = Date.now(),
): void {
  const real = panel.querySelector<HTMLInputElement>("#sun-real");
  const when = panel.querySelector<HTMLElement>("#sun-when");
  const date = panel.querySelector<HTMLInputElement>("#sun-date");
  const time = panel.querySelector<HTMLInputElement>("#sun-time");
  const timeText = panel.querySelector<HTMLOutputElement>("#sun-time-text");
  const note = panel.querySelector<HTMLElement>("#sun-note");
  if (!real || !when || !date || !time || !timeText || !note) return;

  const start = mountainWallTime(now);
  date.value = start.date;
  time.min = "0";
  time.max = String(24 * 60 - TIME_STEP_MINUTES);
  time.step = String(TIME_STEP_MINUTES);
  time.value = String(snapMinutes(start.minutes, TIME_STEP_MINUTES));
  real.checked = false;

  // The last moment the date field held a date. A date field can be
  // emptied; the light then stays where it was until a date is back.
  let moment = mountainMoment(date.value, time.valueAsNumber) ?? now;

  const update = () => {
    when.hidden = !real.checked;
    if (real.checked) {
      const asked = mountainMoment(date.value, time.valueAsNumber);
      if (asked !== null) moment = asked;
      Object.assign(sun, sunOverBox(moment));
      timeText.value = mountainClock(moment);
      // A screen reader says the time and not "750".
      time.setAttribute("aria-valuetext", timeText.value);
      note.textContent =
        asked === null
          ? "Choose a date."
          : [describeSun(moment), describeDay(date.value)].filter((line) => line !== "").join(" ");
    } else {
      Object.assign(sun, createDefaultSun());
    }
    onChange({ real: real.checked, moment });
  };
  real.addEventListener("change", update);
  date.addEventListener("input", update);
  time.addEventListener("input", update);
  update();
  panel.hidden = false;
}
