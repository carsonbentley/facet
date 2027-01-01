# The sun

Where the sun stands over the terrain for any date and time: its compass bearing and its height above the horizon. The code is `client/src/lighting/solar.ts`, about 200 lines with no library, and nothing in it knows about the page or the GPU. A moment and a place go in, two angles come out.

The page asks for it when "Light from the real sun" is switched on ([the light on the page](#the-light-on-the-page)). Under that light the ground also [casts shadows](shadows.md).

## Why it is written out and not a library

The whole calculation is a few dozen lines of school trigonometry once the formulas are known, and the formulas are public: they are the ones behind [NOAA's solar calculator](https://gml.noaa.gov/grad/solcalc/), taken from Jean Meeus's book "Astronomical Algorithms". A library would add a dependency to save those lines and would hide the one step that is particular to this project, the turn from true north onto the map grid. NOAA's page now says the calculator is no longer maintained, so the arithmetic is kept here, explained below, and checked against a second source that does not share it.

## From a moment to two angles

Every step takes the answer of the one before.

1. **The moment as one number.** A date and time in UTC become centuries since noon on 1 January 2000, which is what the formulas take. Time zones never enter: the page turns mountain time into UTC before it asks.
2. **Where the earth is on its orbit.** If the orbit were a circle the sun would move along its yearly path at an even rate. The orbit is slightly oval, so the sun runs up to 1.9 degrees ahead of or behind that even position. Two small corrections follow: the slow wobble of the earth's axis, and the 20 arc seconds the sun appears shifted because its light takes 8 minutes to arrive.
3. **Two numbers that sum up the day.** The **declination** is the latitude the sun is straight above: 23.44 degrees north in June, the same south in December. The **equation of time** is how many minutes a sundial is ahead of a clock: 16 minutes ahead in early November, 14 behind in mid February. It is why solar noon at Alta moves between 12:10 and 12:36 Mountain Standard Time through the year.
4. **Time by the sun at the place.** The clock in Greenwich, moved 4 minutes for each degree of longitude and by the equation of time, gives the time a sundial at the place would show. From that comes the **hour angle**: how far the earth has turned since the sun was due south, 15 degrees an hour.
5. **Height and bearing.** Latitude, declination and hour angle are three parts of one triangle on the sky, and two lines of spherical trigonometry give the sun's height above a level horizon and its bearing from true north.
6. **The air.** Air bends light downward, so the sun looks higher than it is: by half a degree at the horizon, where the bending is a full sun's width, and by a hundredth of a degree at 60 degrees up. The height returned has this added, because that is where the sun is seen and where its light comes from.
7. **Onto the grid.** See below.

Sunrise and sunset run the same steps backward: find the hour angle at which the middle of the sun is 0.833 degrees under the horizon (half the sun's width plus the bending of the air, so its upper edge is just showing), and turn that into a clock time. The answer depends on where the sun is at the answer's own moment, so it is worked out for noon and then once more for the moment found.

## True north and the grid's north

The sun's bearing comes out measured from true north, the direction of the pole. The terrain is not drawn that way up. Everything published is on the UTM zone 12 grid ([ADR 009](../../adr/009-projection-and-grid.md)), and the world's +Y axis is the grid's north ([coordinates](coordinates.md)). The grid's north lines are all parallel to the zone's middle meridian, 111 degrees west, while the earth's meridians lean together toward the pole. Away from that meridian the two norths differ by the **grid convergence**:

```
convergence = atan( tan(longitude − 111° W) × sin(latitude) )
```

At the middle of the box that is −0.45 degrees: the grid's north points 0.45 degrees west of true north. Over the box it runs from −0.26 degrees in the east to −0.65 in the west.

`sunOverBox` subtracts it, so a sun that is due south by the earth has a bearing of 180.45 degrees on the grid. Left out, every shadow on the page would be turned 0.45 degrees: the tip of a 2 km shadow would be drawn 16 m from where it falls.

## One sun for the whole box

A frame is lit with one sun direction, a single uniform. `sunOverBox` gives the sun as it stands at the middle of the box (40.8875 N, 111.6885 W, about 13 km north of the Salt Lake City airport). The box is 123 km from south to north, so the real sun differs a little from place to place. Measured every ten minutes of daylight through 2026:

| Place | Furthest the real sun is from the one used |
| --- | --- |
| Alta | 0.33 degrees |
| The four corners of the box | 0.76 degrees |

For shading a slope that is nothing: the brightness of a face changes by under 2% of full brightness for a degree. For a cast shadow it shows. With the sun 10 degrees up, a ridge 500 m above the valley throws a shadow 2.8 km long, and a third of a degree changes its length by 90 m. The times differ too: on 21 December the sun sets 6 minutes earlier at the north-east corner than at the south-west.

So the module takes any place. `sunAt` and `sunTimes` can be asked for a tile's own middle or a grid sample's own position, and the decision on how shadows are cast says which of them the shadow code uses ([ADR 015](../../adr/015-shadows-from-horizon-maps.md)): a frame keeps one sun, taken at the place the camera looks at once shadows are drawn, and the hours of sun take each place's own. The page does that now: under the real sun it asks `sunOnGrid` for the sun at the point the camera orbits ([cast shadows](shadows.md#one-sun-taken-where-the-camera-looks)). `sunOverBox` is still what the panel's line of words and the made-up test hills use.

## The light on the page

The light panel has one switch and, behind it, a date and a time of day. The code is `client/src/lighting/controls.ts` for the panel and `client/src/lighting/clock.ts` for the clock.

**Two lights, and the page opens with the one that is not the sun.** The map light comes from the north-west, halfway up the sky. The real sun is never there, but relief shaded from the upper left is what the eye reads most easily as raised ground, and it looks the same at any hour. Opened on the real sun, the page would be a dim, flat picture for anyone who came by after dark, which in December is most of the day. So the real sun is a switch, off to begin with. Switched on, it shows a date, a time slider that stops every 5 minutes, and a line that says where the sun is: "Sun 26° above the horizon, bearing 180° S. Level-ground sunrise 7:47 AM, sunset 5:02 PM." The date and the time start at the moment the page was opened.

**The clock is the Wasatch's, wherever the reader is.** A date and a time are read as mountain time, as the snow and wind sliders show theirs ([ADR 014](../../adr/014-time-model.md)), and turned into the UTC moment the sun module takes. When the clocks change is taken from the browser's own time zone tables through `Intl.DateTimeFormat`, with no rule for daylight time written in the code to go out of date. The clock asks what the wall shows at a guessed moment and moves the guess by the difference, twice. Two hours of the year are odd, both at night with the sun down: the hour that happens twice in November is taken the first time round, and the hour that never happens in March is taken as the hour before it.

**The words and the light use different norths.** The line of words gives the sun's bearing from true north, as a compass or any other sun table has it. The light itself is the same sun turned about 0.45 degrees onto the grid, and goes into the same uniform the map light uses.

**Under the horizon the sun is put out.** The shader lights a face by how squarely it faces the sun. A sun 6 degrees under the horizon is still above the plane of a west-facing slope steeper than 6 degrees, so that slope would be lit from below all through dusk. A second number beside the sun direction says how much of its light the sun gives: the share of its width that is above a level horizon, 1 by day and 0 by night. In between are the 3 or 4 minutes the sun takes to cross the horizon, so the light comes and goes without a jump, and it begins at the sunrise the panel names. With the sun out, the sky lights the ground alone: every slope by how much of the sky it sees, whichever way it faces.

What this does not do yet: the sun does not redden or dim as it gets low, and the sky gives the same light at midnight as at noon. Both are looks. A ridge between the sun and a slope now [casts its shadow](shadows.md).

## What it does not know

- **Mountains.** Sunrise and sunset are for a level horizon. In Little Cottonwood Canyon the sun clears the ridge long after the time given. The [shadows on the page](shadows.md) know it; the panel's sunrise and sunset still do not.
- **Thin air.** The bending of the air is for ordinary air at sea level. At 2,600 m the air is a quarter thinner and bends light a quarter less, which lowers the sun at the horizon by 0.15 degrees and changes nothing that can be seen once it is a few degrees up.
- **Years far from now.** The formulas hold to about a hundredth of a degree between 1800 and 2100.

## How it is checked

`client/test/sun.test.mjs` runs the app's code in headless Chrome, as every client test does, against three things that do not depend on it.

- **NOAA's calculator.** Sixteen moments through the year at the middle of the box, morning, noon, evening and night, three of them with the sun within 2 degrees of the horizon. The numbers come from NOAA's own script, run by `client/test/noaa-reference.mjs`. The app agrees to a thousandth of a degree in bearing and height.
- **A published table.** Sunrise, solar noon and sunset at Alta on six dates from the U.S. Naval Observatory's ["Sun and Moon Data for One Day"](https://aa.usno.navy.mil/data/RS_OneDay), which uses its own arithmetic. All eighteen times agree with the table to the minute it is printed to.
- **The map.** A small conversion from latitude and longitude to grid meters, written for the tests (`client/test/utm.mjs`), walks a short way toward true north and measures which way that goes on the grid. This checks the size of the convergence and, more to the point, its sign, at the middle of the box, its four corners and on both sides of the zone's meridian. The same conversion checks that the latitude and longitude held as the middle of the box are its middle.

`client/test/light.test.mjs` works the panel itself, taken from the page's own HTML, the way a person would.

- **The clock.** Dates in winter and in summer, and both nights the clocks change, each against the UTC moment it should be and read back again.
- **The switch.** The page opens on the map light at two in the morning as at noon. Switched on for 12:25 PM on 21 December, the sun in the frame is NOAA's sun for that moment, turned onto the grid.
- **A day.** The time dragged through 21 December and 21 June in half-hour stops: the light is in the east before solar noon and the west after, moves clockwise all day, and is up for 9.5 hours of stops in December and 15.5 in June. Noon in June is 46.9 degrees higher than noon in December, twice the lean of the earth's axis.
- **Frames.** The test hills are drawn at mid morning, mid afternoon and half an hour after sunset on 21 December. Every compared pixel is the color the shading model gives; the east flank of the big hill is the brighter one in the morning and the west in the afternoon; and at dusk each flank is as bright as it was in the hill's own shade. Without the number that puts the sun out, the dusk frame fails by 10 steps of brightness on the west-facing ground.

| Date at Alta | Sunrise | Solar noon | Sunset | Sun's height at noon |
| --- | --- | --- | --- | --- |
| 15 January 2026 | 7:48 | 12:36 | 5:24 | 28.4° |
| 20 March 2026 | 6:30 | 12:34 | 6:39 | 49.5° |
| 21 June 2026 | 4:56 | 12:28 | 8:01 | 72.9° |
| 22 September 2026 | 6:14 | 12:19 | 6:23 | 49.5° |
| 1 November 2026 | 6:57 | 12:10 | 5:23 | 34.8° |
| 21 December 2026 | 7:47 | 12:25 | 5:03 | 26.0° |

Times are Mountain Standard Time all year, as the table prints them; add an hour for the clock in summer.
