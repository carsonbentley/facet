// Prints the numbers sun.test.mjs holds as NOAA's, by running NOAA's own
// code. Not part of `npm test`: run it by hand to remake or extend the table.
//
//   curl -o /tmp/main.js https://gml.noaa.gov/grad/solcalc/main.js
//   node test/noaa-reference.mjs /tmp/main.js
//
// main.js is the script behind https://gml.noaa.gov/grad/solcalc/. Its
// arithmetic sits between `calcTimeJulianCent` and `calcJDofNextPrevRiseSet`
// and touches nothing of the page, so that part runs here as it is, called
// the way the page's `calculate()` calls it with the time zone set to UTC.

import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(process.argv[2], "utf8");
const start = source.indexOf("function calcTimeJulianCent");
const end = source.indexOf("function calcJDofNextPrevRiseSet");
if (start < 0 || end < 0) throw new Error("This does not look like NOAA's main.js");
const noaa = createContext({ Math, isNaN, parseFloat });
runInContext(source.slice(start, end), noaa);

const MIDDLE = [40.88753, -111.68847];
const ALTA = [40.5884, -111.6386];

/** Moments in UTC: year, month, day, hour, minute. */
const MOMENTS = [
  [2026, 1, 15, 16, 0],
  [2026, 2, 10, 22, 30],
  [2026, 3, 1, 7, 0],
  [2026, 3, 20, 19, 30],
  [2026, 4, 5, 13, 0],
  [2026, 5, 1, 1, 30],
  [2026, 6, 21, 12, 0],
  [2026, 6, 21, 19, 27],
  [2026, 7, 4, 23, 0],
  [2026, 8, 12, 15, 15],
  [2026, 9, 22, 0, 45],
  [2026, 10, 31, 18, 0],
  [2026, 11, 17, 14, 30],
  [2026, 12, 21, 19, 25],
  [2026, 12, 21, 23, 45],
  [2027, 2, 28, 20, 0],
];
const DAYS = [
  [2026, 1, 15],
  [2026, 3, 20],
  [2026, 6, 21],
  [2026, 9, 22],
  [2026, 11, 1],
  [2026, 12, 21],
];

console.log("// utc, azimuth, elevation (degrees), at the middle of the box");
for (const [year, month, day, hour, minute] of MOMENTS) {
  const minutes = hour * 60 + minute;
  const t = noaa.calcTimeJulianCent(noaa.getJD(year, month, day) + minutes / 1440);
  const { azimuth, elevation } = noaa.calcAzEl(t, minutes, ...MIDDLE, 0);
  const utc = new Date(Date.UTC(year, month - 1, day, hour, minute)).toISOString().slice(0, 16);
  console.log(`  ["${utc}Z", ${azimuth.toFixed(4)}, ${elevation.toFixed(4)}],`);
}

console.log("// date, sunrise, sunset: minutes after 00:00 UTC of the date, at Alta");
for (const [year, month, day] of DAYS) {
  const jd = noaa.getJD(year, month, day);
  const rise = noaa.calcSunriseSet(1, jd, ...ALTA, 0);
  const set = noaa.calcSunriseSet(0, jd, ...ALTA, 0);
  const minutes = (found) => (found.timelocal + 1440 * (found.jday - jd)).toFixed(2);
  console.log(`  [[${year}, ${month}, ${day}], ${minutes(rise)}, ${minutes(set)}],`);
}
