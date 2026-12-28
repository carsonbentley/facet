// Tests where the app puts the sun for a date and a time: against NOAA's
// solar calculator, against the Naval Observatory's table of sunrise and
// sunset, and against the map grid the terrain is drawn on. The app's own
// code runs in headless Chrome. Run with `npm test`.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { callProbe, openHarness } from "./browser.mjs";
import { toUtm12 } from "./utm.mjs";

const DEGREES = Math.PI / 180;
const MINUTE = 60_000;
const ALTA = { latitude: 40.5884, longitude: -111.6386 };

// What NOAA's calculator gives for the middle of the box: its own code, run
// by test/noaa-reference.mjs on 2026-12-28. Morning, noon, evening and night,
// in every season; three with the sun within 2 degrees of the horizon, where
// the bending of the air matters most.
const NOAA_SUN = [
  ["2026-01-15T16:00Z", 129.8203, 10.4104],
  ["2026-02-10T22:30Z", 224.911, 22.5641],
  ["2026-03-01T07:00Z", 342.6889, -55.5434],
  ["2026-03-20T19:30Z", 178.434, 49.196],
  ["2026-04-05T13:00Z", 80.5019, -1.2331],
  ["2026-05-01T01:30Z", 282.4382, 8.7522],
  ["2026-06-21T12:00Z", 58.1914, 0.4284],
  ["2026-06-21T19:27Z", 178.7414, 72.5515],
  ["2026-07-04T23:00Z", 263.9628, 42.9448],
  ["2026-08-12T15:15Z", 95.3754, 29.0857],
  ["2026-09-22T00:45Z", 264.591, 6.9147],
  ["2026-10-31T18:00Z", 159.7017, 32.5024],
  ["2026-11-17T14:30Z", 117.0319, 1.7808],
  ["2026-12-21T19:25Z", 180.0041, 25.708],
  ["2026-12-21T23:45Z", 236.2901, 2.1809],
  ["2027-02-28T20:00Z", 186.8258, 41.0787],
];

// Sunrise and sunset at Alta. `noaa` is from the same run, in minutes after
// 00:00 UTC of the date. `table` is the U.S. Naval Observatory's "Sun and
// Moon Data for One Day" (https://aa.usno.navy.mil/data/RS_OneDay) for
// 40.5884 N, 111.6386 W, read on 2026-12-28, in Mountain Standard Time to
// the minute as the table prints it.
const ALTA_DAYS = [
  { date: [2026, 1, 15], noaa: [888.03, 1464.42], table: ["07:48", "12:36", "17:24"] },
  { date: [2026, 3, 20], noaa: [809.64, 1538.83], table: ["06:30", "12:34", "18:39"] },
  { date: [2026, 6, 21], noaa: [715.99, 1620.89], table: ["04:56", "12:28", "20:01"] },
  { date: [2026, 9, 22], noaa: [794.28, 1523.41], table: ["06:14", "12:19", "18:23"] },
  { date: [2026, 11, 1], noaa: [836.83, 1462.82], table: ["06:57", "12:10", "17:23"] },
  { date: [2026, 12, 21], noaa: [886.77, 1442.8], table: ["07:47", "12:25", "17:03"] },
];
const MST_HOURS = -7;

let harness;
before(async () => {
  harness = await openHarness();
});
after(async () => {
  await harness?.close();
});

const probe = (name, ...args) => callProbe(harness.page, name, ...args);
const ms = (utc) => Date.parse(utc.replace("Z", ":00Z"));

/** The smallest turn from one bearing to another, in degrees. */
const turn = (from, to) => ((((to - from) % 360) + 540) % 360) - 180;

test("the sun is where NOAA's calculator puts it, through the year", async () => {
  const suns = await probe(
    "sunsAt",
    NOAA_SUN.map(([utc]) => ms(utc)),
  );
  NOAA_SUN.forEach(([utc, azimuth, elevation], index) => {
    const { seen } = suns[index];
    // The issue asks for a tenth of a degree. The same arithmetic should
    // agree far closer; the table is printed to 0.0001 degrees.
    const off = [turn(azimuth, seen.azimuth / DEGREES), seen.elevation / DEGREES - elevation];
    assert.ok(
      Math.abs(off[0]) < 0.001 && Math.abs(off[1]) < 0.001,
      `${utc}: bearing off by ${off[0].toFixed(4)} and height by ${off[1].toFixed(4)} degrees`,
    );
  });
});

test("sunrise and sunset at Alta match NOAA and a published table", async () => {
  const times = await probe(
    "sunTimesFor",
    ALTA_DAYS.map((day) => day.date),
    ALTA,
  );
  ALTA_DAYS.forEach(({ date, noaa, table }, index) => {
    const midnight = Date.UTC(date[0], date[1] - 1, date[2]);
    const { rise, noon, set } = times[index];

    // NOAA, printed to a hundredth of a minute.
    assert.ok(Math.abs((rise - midnight) / MINUTE - noaa[0]) < 0.01, `${date}: sunrise by NOAA`);
    assert.ok(Math.abs((set - midnight) / MINUTE - noaa[1]) < 0.01, `${date}: sunset by NOAA`);

    // The table, which is from other arithmetic (the Naval Observatory's
    // own) and printed to the minute: half a minute of rounding and a
    // quarter of a minute between the two methods.
    [rise, noon, set].forEach((moment, which) => {
      const [hours, minutes] = table[which].split(":").map(Number);
      const printed = midnight + ((hours - MST_HOURS) * 60 + minutes) * MINUTE;
      const off = (moment - printed) / MINUTE;
      assert.ok(
        Math.abs(off) < 0.75,
        `${date} ${["sunrise", "noon", "sunset"][which]}: ${off.toFixed(2)} minutes from the table`,
      );
    });

    // The sunset of a date in Utah is on the next date in UTC.
    assert.ok(set - midnight > 24 * 60 * MINUTE, `${date}: sunset falls on the next UTC date`);
  });
});

test("at solar noon the sun is due south and at its highest", async () => {
  const days = ALTA_DAYS.map((day) => day.date);
  const times = await probe("sunTimesFor", days, ALTA);
  for (const [index, { noon, rise, set }] of times.entries()) {
    const [before, at, after] = await probe(
      "sunsAt",
      [noon - 5 * MINUTE, noon, noon + 5 * MINUTE],
      ALTA,
    );
    const south = turn(180, at.seen.azimuth / DEGREES);
    assert.ok(
      Math.abs(south) < 0.01,
      `${days[index]}: ${south.toFixed(4)} degrees off south at noon`,
    );
    assert.ok(at.seen.elevation > before.seen.elevation, `${days[index]}: still climbing at noon`);
    assert.ok(
      at.seen.elevation > after.seen.elevation,
      `${days[index]}: already higher after noon`,
    );

    // At sunrise and sunset the middle of the sun is 0.833 degrees under a
    // level horizon with no air: its upper edge shows because the air lifts
    // it. With the air counted in, that is 50 arc minutes less the lift.
    const [atRise, atSet] = await probe("sunsAt", [rise, set], ALTA);
    for (const edge of [atRise, atSet]) {
      const height = edge.seen.elevation / DEGREES;
      assert.ok(
        height > -0.5 && height < -0.1,
        `${days[index]}: ${height.toFixed(3)} at the horizon`,
      );
    }
    assert.ok(atRise.seen.azimuth < Math.PI, `${days[index]}: the sun rises in the east`);
    assert.ok(atSet.seen.azimuth > Math.PI, `${days[index]}: the sun sets in the west`);
  }
});

test("the seasons and the sundial's lead come out as the almanac has them", async () => {
  const [june, december, november, february] = await probe("sunsAt", [
    ms("2026-06-21T08:25Z"),
    ms("2026-12-21T20:50Z"),
    ms("2026-11-03T12:00Z"),
    ms("2026-02-11T12:00Z"),
  ]);
  assert.ok(Math.abs(june.declination / DEGREES - 23.437) < 0.005, "June solstice");
  assert.ok(Math.abs(december.declination / DEGREES + 23.437) < 0.005, "December solstice");
  // The sundial is furthest ahead of the clock in early November and
  // furthest behind in mid February.
  assert.ok(Math.abs(november.equationOfTime - 16.45) < 0.1, `${november.equationOfTime} minutes`);
  assert.ok(Math.abs(february.equationOfTime + 14.2) < 0.1, `${february.equationOfTime} minutes`);
});

test("a day with no sunrise has none, and still has a noon", async () => {
  const far = { latitude: 80, longitude: 0 };
  const [winter, summer] = await probe(
    "sunTimesFor",
    [
      [2026, 12, 21],
      [2026, 6, 21],
    ],
    far,
  );
  for (const day of [winter, summer]) {
    assert.equal(day.rise, null);
    assert.equal(day.set, null);
    assert.ok(Number.isFinite(day.noon));
  }
  const [dark, light] = await probe("sunsAt", [winter.noon, summer.noon], far);
  assert.ok(dark.seen.elevation < 0, "the polar night's noon is dark");
  assert.ok(light.seen.elevation > 0, "the polar day's noon is light");
});

test("the air lifts the sun half a degree at the horizon and hardly at all high up", async () => {
  const heights = [0, 5, 45, 86, 90, -0.575, -5];
  const nudge = 1e-6;
  const { refraction } = await probe(
    "solarFacts",
    [...heights, 5 + nudge, -0.575 + nudge].map((degrees) => degrees * DEGREES),
  );
  const lift = refraction.map((radians) => radians / DEGREES);
  assert.ok(Math.abs(lift[0] - 1735 / 3600) < 1e-9, `${lift[0]} at the horizon`);
  assert.ok(Math.abs(lift[2] - 0.0161) < 0.0002, `${lift[2]} at 45 degrees`);
  assert.equal(lift[3], 0);
  assert.equal(lift[4], 0);
  assert.ok(lift[6] > 0 && lift[6] < 0.1, `${lift[6]} below the horizon`);
  // The three formulas meet where one hands over to the next.
  assert.ok(Math.abs(lift[1] - lift[7]) < 0.001, "no step at 5 degrees");
  assert.ok(Math.abs(lift[5] - lift[8]) < 0.001, "no step at -0.575 degrees");
  // Lower sun, more lift.
  assert.ok(lift[0] > lift[1] && lift[1] > lift[2]);
});

test("the place the app calls the middle of the box is its middle", async () => {
  const { middle, box } = await probe("solarFacts");
  const { easting, northing } = toUtm12(middle);
  // The latitude and longitude are held to five places, about a meter.
  assert.ok(Math.abs(easting - (box.west + box.east) / 2) < 2, `easting ${easting}`);
  assert.ok(Math.abs(northing - (box.south + box.north) / 2) < 2, `northing ${northing}`);
});

test("the turn between true north and the grid's north is the map's own", async () => {
  const places = [
    { latitude: 40.33151, longitude: -111.96532 },
    { latitude: 41.44286, longitude: -111.40701 },
    { latitude: 41.43939, longitude: -111.98155 },
    { latitude: 40.33485, longitude: -111.40028 },
    { latitude: 40.6, longitude: -111 },
    { latitude: 40.6, longitude: -110.2 },
  ];
  const { middle, convergence, convergenceAt } = await probe("solarFacts", [], places);

  /** The bearing on the grid of a short walk toward true north from `place`, in degrees. */
  const northOnGrid = (place) => {
    const from = toUtm12(place);
    const to = toUtm12({ ...place, latitude: place.latitude + 0.001 });
    return Math.atan2(to.easting - from.easting, to.northing - from.northing) / DEGREES;
  };

  // West of the zone's meridian, true north leans east on the grid, so the
  // grid's north points west of true north: a turn below zero.
  assert.ok(Math.abs(convergence / DEGREES + 0.4507) < 0.0005, `${convergence / DEGREES} degrees`);
  [middle, ...places].forEach((place, index) => {
    const held = (index === 0 ? convergence : convergenceAt[index - 1]) / DEGREES;
    assert.ok(
      Math.abs(held + northOnGrid(place)) < 0.002,
      `${JSON.stringify(place)}: ${held} against ${-northOnGrid(place)} from the map`,
    );
  });
  assert.equal(convergenceAt[4], 0, "none on the zone's own meridian");
  assert.ok(convergenceAt[5] > 0, "and the other way east of it");
});

test("the sun over the box is in the terrain's axes, turned onto the grid", async () => {
  const moments = NOAA_SUN.map(([utc]) => ms(utc));
  const suns = await probe("sunsAt", moments);
  suns.forEach(({ seen, overBox, direction }, index) => {
    const turned = turn(seen.azimuth / DEGREES, overBox.azimuth / DEGREES);
    assert.ok(
      Math.abs(turned - 0.4507) < 0.0005,
      `${NOAA_SUN[index][0]}: turned ${turned} degrees`,
    );
    assert.equal(overBox.elevation, seen.elevation);
    assert.ok(overBox.azimuth >= 0 && overBox.azimuth < 2 * Math.PI);

    const [x, y, z] = direction;
    assert.ok(Math.abs(Math.hypot(x, y, z) - 1) < 1e-12, "a unit vector");
    assert.ok(Math.abs(z - Math.sin(seen.elevation)) < 1e-12, "up by the sun's height");
  });

  // Solar noon at the middle of the box on the shortest day. The sun is due
  // south by the earth. On the grid that is a hair west of south, because
  // the grid's north leans west here: 8 m west for each km south.
  const { middle } = await probe("solarFacts");
  const [{ noon }] = await probe("sunTimesFor", [[2026, 12, 21]], middle);
  const [{ direction }, morning, evening] = await probe("sunsAt", [
    noon,
    noon - 180 * MINUTE,
    noon + 180 * MINUTE,
  ]);
  assert.ok(direction[1] < 0, "the noon sun is to the south");
  assert.ok(
    Math.abs(direction[0] / direction[1] - Math.tan(0.4507 * DEGREES)) < 1e-4,
    `east over north is ${direction[0] / direction[1]}`,
  );
  assert.ok(morning.direction[0] > 0.5, "the morning sun is to the east (+X)");
  assert.ok(evening.direction[0] < -0.5, "the evening sun is to the west (-X)");
});
