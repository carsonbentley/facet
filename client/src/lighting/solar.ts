// Where the sun stands for a date and a time. This is the arithmetic of
// NOAA's solar calculator (https://gml.noaa.gov/grad/solcalc/), which follows
// Jean Meeus, "Astronomical Algorithms", written out here so the client needs
// no library. docs/architecture/renderer/sun.md walks through it.
//
// Nothing in this file knows about the page or the GPU: a moment and a place
// go in, a bearing and a height above the horizon come out.

import type { Sun } from "./sun";

const DEGREES = Math.PI / 180;
const MS_PER_DAY = 86_400_000;
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_DAY = 1440;

/** A place on the earth, in degrees. North and east are positive. */
export interface Place {
  latitude: number;
  longitude: number;
}

/**
 * The middle of the box all published data covers (easting 442,000,
 * northing 4,526,500 in UTM 12N), about 13 km north of Salt Lake City's
 * airport. The page lights the whole box with the sun as it stands here.
 */
export const BOX_MIDDLE: Place = { latitude: 40.88753, longitude: -111.68847 };

/** The meridian UTM zone 12 is built around, where grid north is true north. */
export const UTM_12_MERIDIAN = -111;

/** A moment as a Date or as milliseconds since 1970, both in UTC. */
export type Moment = Date | number;

const milliseconds = (moment: Moment): number =>
  typeof moment === "number" ? moment : moment.getTime();

/** Centuries of 36,525 days since noon on 1 January 2000, the unit the formulas take. */
export function centuriesSince2000(moment: Moment): number {
  const julianDay = milliseconds(moment) / MS_PER_DAY + 2_440_587.5;
  return (julianDay - 2_451_545) / 36_525;
}

/** An angle in degrees brought into 0 to 360. */
const wrap360 = (degrees: number): number => ((degrees % 360) + 360) % 360;

/**
 * What the formulas need of the earth's orbit at one moment.
 * `t` is in centuries since 2000.
 */
function orbit(t: number) {
  // Where the sun would be along its yearly path if the earth's orbit were a
  // circle, and how far the earth is around its real, slightly oval orbit.
  const meanLongitude = wrap360(280.46646 + t * (36000.76983 + t * 0.0003032));
  const meanAnomaly = (357.52911 + t * (35999.05029 - t * 0.0001537)) * DEGREES;
  const eccentricity = 0.016708634 - t * (0.000042037 + t * 0.0000001267);

  // The oval orbit puts the sun up to 1.9 degrees ahead of or behind the
  // circle's position.
  const center =
    Math.sin(meanAnomaly) * (1.914602 - t * (0.004817 + t * 0.000014)) +
    Math.sin(2 * meanAnomaly) * (0.019993 - t * 0.000101) +
    Math.sin(3 * meanAnomaly) * 0.000289;

  // Two small corrections: the wobble of the earth's axis, which follows the
  // moon's orbit (the 125.04 term), and the 20 arc seconds the sun appears
  // shifted because its light takes 8 minutes to arrive.
  const wobble = (125.04 - 1934.136 * t) * DEGREES;
  const longitude = (meanLongitude + center - 0.00569 - 0.00478 * Math.sin(wobble)) * DEGREES;

  // The tilt of the earth's axis, 23.44 degrees and shrinking very slowly.
  const meanTilt = 23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60;
  const tilt = (meanTilt + 0.00256 * Math.cos(wobble)) * DEGREES;

  return { meanLongitude: meanLongitude * DEGREES, meanAnomaly, eccentricity, longitude, tilt };
}

/**
 * The latitude on earth the sun is straight above, in radians: 23.44 degrees
 * north in June, the same south in December.
 */
export function declination(moment: Moment): number {
  const { longitude, tilt } = orbit(centuriesSince2000(moment));
  return Math.asin(Math.sin(tilt) * Math.sin(longitude));
}

/**
 * How many minutes a sundial is ahead of a clock, between 16 minutes ahead
 * (early November) and 14 behind (mid February). Two things cause it: the
 * oval orbit and the tilted axis.
 */
export function equationOfTime(moment: Moment): number {
  const { meanLongitude, meanAnomaly, eccentricity, tilt } = orbit(centuriesSince2000(moment));
  const y = Math.tan(tilt / 2) ** 2;
  const radians =
    y * Math.sin(2 * meanLongitude) -
    2 * eccentricity * Math.sin(meanAnomaly) +
    4 * eccentricity * y * Math.sin(meanAnomaly) * Math.cos(2 * meanLongitude) -
    0.5 * y * y * Math.sin(4 * meanLongitude) -
    1.25 * eccentricity * eccentricity * Math.sin(2 * meanAnomaly);
  return (radians / DEGREES) * 4;
}

/**
 * How much higher the air makes the sun look, in radians, for a height above
 * the horizon in radians worked out as if there were no air. About half a
 * degree at the horizon, a hundredth of a degree at 60 degrees up. For
 * ordinary air at sea level; the thinner air of the mountains bends light a
 * quarter less, a difference of 0.15 degrees at the horizon.
 */
export function refraction(elevation: number): number {
  const degrees = elevation / DEGREES;
  if (degrees > 85) return 0;
  const slope = Math.tan(elevation);
  let arcSeconds: number;
  if (degrees > 5) {
    arcSeconds = 58.1 / slope - 0.07 / slope ** 3 + 0.000086 / slope ** 5;
  } else if (degrees > -0.575) {
    arcSeconds =
      1735 + degrees * (-518.2 + degrees * (103.4 + degrees * (-12.79 + degrees * 0.711)));
  } else {
    arcSeconds = -20.774 / slope;
  }
  return (arcSeconds / 3600) * DEGREES;
}

/**
 * Where the sun appears from a place at a moment: its bearing clockwise from
 * true north and its height above a level horizon, with the bending of the
 * air counted in. The height is below zero at night.
 */
export function sunAt(moment: Moment, place: Place): Sun {
  const ms = milliseconds(moment);
  const dec = declination(ms);
  const latitude = place.latitude * DEGREES;

  // Time by the sun at this place, in minutes since its midnight: the clock
  // in Greenwich, moved 4 minutes for each degree of longitude and by the
  // sundial's lead over the clock.
  const utcMinutes = (((ms % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY) / MS_PER_MINUTE;
  const solarMinutes = utcMinutes + equationOfTime(ms) + 4 * place.longitude;
  // The angle the earth has turned since the sun was due south: 15 degrees
  // an hour, below zero in the morning.
  const hourAngle = (wrap360(solarMinutes / 4) - 180) * DEGREES;

  const sinElevation =
    Math.sin(latitude) * Math.sin(dec) + Math.cos(latitude) * Math.cos(dec) * Math.cos(hourAngle);
  const airless = Math.asin(Math.min(1, Math.max(-1, sinElevation)));

  const south = Math.atan2(
    Math.sin(hourAngle),
    Math.cos(hourAngle) * Math.sin(latitude) - Math.tan(dec) * Math.cos(latitude),
  );
  const azimuth = wrap360(south / DEGREES + 180) * DEGREES;

  return { azimuth, elevation: airless + refraction(airless) };
}

/**
 * The angle from true north to the map grid's north at a place, in radians,
 * positive when grid north points east of true north. Zero on the zone's
 * middle meridian and growing away from it, because the grid's north lines
 * are parallel while the earth's meridians lean together toward the pole.
 * The usual one-line formula, good to a few thousandths of a degree inside
 * a UTM zone.
 */
export function gridConvergence(place: Place, meridian = UTM_12_MERIDIAN): number {
  return Math.atan(
    Math.tan((place.longitude - meridian) * DEGREES) * Math.sin(place.latitude * DEGREES),
  );
}

/**
 * The sun for the whole box at a moment, in the terrain's own axes: its
 * bearing is measured from the grid's north (world +Y), not true north, so
 * `sunDirection` turns it straight into the vector the shader takes.
 */
export function sunOverBox(moment: Moment): Sun {
  const sun = sunAt(moment, BOX_MIDDLE);
  const azimuth = sun.azimuth - gridConvergence(BOX_MIDDLE);
  return { azimuth: wrap360(azimuth / DEGREES) * DEGREES, elevation: sun.elevation };
}

/** The sun at a moment as it stands at `place`, with its bearing measured from the grid's north there. */
export function sunOnGrid(moment: Moment, place: Place): Sun {
  const sun = sunAt(moment, place);
  const azimuth = sun.azimuth - gridConvergence(place);
  return { azimuth: wrap360(azimuth / DEGREES) * DEGREES, elevation: sun.elevation };
}

/** The middle of the box on the map grid, in meters (UTM 12N). */
const BOX_MIDDLE_ON_GRID = { easting: 442_000, northing: 4_526_500 };
/** Meters to a degree of latitude at the middle of the box. */
const METERS_PER_DEGREE_NORTH = 111_045;
/** Meters on the ground for each meter on the grid, which UTM draws a little small near its meridian. */
const GROUND_PER_GRID = 1 / 0.99964;

/**
 * The latitude and longitude of a point of the map grid in or near the
 * box, for asking where the sun stands there. It is the flat map of a
 * small piece of the earth round the middle of the box, turned by the
 * grid's lean there, and not the full conversion: inside the box it is
 * within 150 m, which moves the sun by a thousandth of a degree.
 */
export function placeOnGrid(easting: number, northing: number): Place {
  const east = (easting - BOX_MIDDLE_ON_GRID.easting) * GROUND_PER_GRID;
  const north = (northing - BOX_MIDDLE_ON_GRID.northing) * GROUND_PER_GRID;
  // Grid north leans from true north by the convergence: turn back onto the earth's own east and north.
  const lean = gridConvergence(BOX_MIDDLE);
  const trueEast = east * Math.cos(lean) + north * Math.sin(lean);
  const trueNorth = north * Math.cos(lean) - east * Math.sin(lean);
  const latitude = BOX_MIDDLE.latitude + trueNorth / METERS_PER_DEGREE_NORTH;
  const metersPerDegreeEast =
    111_413 * Math.cos(((BOX_MIDDLE.latitude + latitude) / 2) * DEGREES) -
    94 * Math.cos(3 * BOX_MIDDLE.latitude * DEGREES);
  return { latitude, longitude: BOX_MIDDLE.longitude + trueEast / metersPerDegreeEast };
}

/** A day's three moments of the sun at a place, in milliseconds since 1970. */
export interface SunTimes {
  /** The sun's upper edge clears a level horizon. Null if it does not that day. */
  rise: number | null;
  /** The sun is due south and highest. */
  noon: number;
  /** The sun's upper edge goes below a level horizon. Null if it does not that day. */
  set: number | null;
}

/**
 * At sunrise and sunset the sun's middle is this far below the horizon: 16
 * arc minutes for half its width, 34 for the bending of the air.
 */
const RISE_SET_ZENITH = 90.833 * DEGREES;

/**
 * Sunrise, solar noon and sunset for a calendar date at a place. The date is
 * the one on the place's own calendar; in Utah the sunset it returns falls
 * on the next day in UTC. A level horizon is assumed: in a canyon the sun
 * comes later and goes sooner, which is what cast shadows are for.
 */
export function sunTimes(year: number, month: number, day: number, place: Place): SunTimes {
  const midnight = Date.UTC(year, month - 1, day);
  const latitude = place.latitude * DEGREES;

  /** Minutes after `midnight`, for the sun's hour angle `angle(dec)` in degrees. */
  const minutesAt = (angle: (dec: number) => number): number => {
    // The answer depends on where the sun is at the answer's own moment, so
    // work it out for noon first and then once more for the moment found.
    let minutes = MINUTES_PER_DAY / 2 - 4 * place.longitude;
    for (let pass = 0; pass < 2; pass++) {
      const moment = midnight + minutes * MS_PER_MINUTE;
      const hourAngle = angle(declination(moment));
      minutes = MINUTES_PER_DAY / 2 + 4 * (hourAngle - place.longitude) - equationOfTime(moment);
    }
    return minutes;
  };

  /** The hour angle at which the sun is at the rise and set height, in degrees. */
  const halfDay = (dec: number): number => {
    const cos =
      Math.cos(RISE_SET_ZENITH) / (Math.cos(latitude) * Math.cos(dec)) -
      Math.tan(latitude) * Math.tan(dec);
    return Math.acos(cos) / DEGREES;
  };

  const at = (minutes: number): number | null =>
    Number.isNaN(minutes) ? null : midnight + minutes * MS_PER_MINUTE;

  return {
    rise: at(minutesAt((dec) => -halfDay(dec))),
    noon: midnight + minutesAt(() => 0) * MS_PER_MINUTE,
    set: at(minutesAt((dec) => halfDay(dec))),
  };
}
