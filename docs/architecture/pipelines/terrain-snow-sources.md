# Older surveys under the snow

The 2020 statewide survey flew about 8 square kilometers of the Wasatch box while late snow lay on them ([flight dates](terrain-flight-dates.md)). The terrain holds the snow surface there. Carson's decision on 2026-12-17: where an older survey measured the same ground bare, use it; where none did, the late snow stays and is marked. This page finds those older surveys, measures them, and says which one replaces which snow.

- **Code:** [`pipeline/sources/snow_sources.py`](../../../pipeline/sources/snow_sources.py)
- **Results:** [`snow-sources-2020.json`](../../../pipeline/sources/snow-sources-2020.json) and the map [`snow-2020.png`](../../../pipeline/sources/snow-2020.png), made on 2026-12-17. Every number on this page is in the first.

## The answer

- **Older surveys cover 4.58 of the 8.12 square kilometers.** The flight dates page said no other survey covers this ground. That was true of the 1 m files USGS publishes. Utah publishes two older surveys of its own that USGS never made 1 m files from, flown in 2011 and in 2006, and they reach most of the snow north of Farmington Canyon.
- **4.03 square kilometers are replaced, and 4.42 stay as snow.** 3.70 of the replaced ground is snow the satellite mapped and 0.33 is snow just past its line. Willard Peak and Ben Lomond come from the 2011 survey, Mount Ogden above Snowbasin and part of the Thurston Peak stretch from the 2006 survey. Most of the Thurston and Francis Peak stretch has no older survey at all.
- **The 2006 survey was flown over a winter, and in the Sessions Mountains it was on deeper snow than the 2020 survey.** It is not used there.
- **The snow was about 30 to 55 cm deep at the median, with drifts over 2.5 m.** This is the first measurement of the ground flown from May 29 to June 2. Until now depth had been measured on two slopes in Mill Creek, flown on June 3.

| Stretch of the crest | Snow under the 2020 flight | Replaced, with the ground past the snow line | From | Stays as snow |
| --- | --- | --- | --- | --- |
| Willard Peak and Ben Lomond | 2.20 km² | 2.32 km² | Utah 2011, and USGS 2018 on 0.16 km² | 0.02 km² |
| Mount Ogden, above Snowbasin | 0.85 km² | 0.98 km² | Utah 2006 | none |
| Weber Canyon to Bountiful Peak (Thurston and Francis Peaks) | 3.82 km² | 0.72 km² | Utah 2006 | 3.16 km² |
| Sessions Mountains | 1.05 km² | none | | 1.05 km² |
| Mill Creek and south | 0.19 km² | 0.01 km² | USGS 2018 | 0.18 km² |
| All | 8.12 km² | 4.03 km² | | 4.42 km² |

## The surveys

| Survey | Flown | Spacing | Published by | Covers of the snow |
| --- | --- | --- | --- | --- |
| Utah 2011, Ogden Valley | September 23, 2011, in one day | 1 m | Utah (UGRC) | 2.18 km² |
| Utah 2006, Wasatch Front | October 14, 2006 to May 15, 2007 | 2 m | Utah (UGRC) | 2.39 km² |
| `UT_Northern_QL1_2018` | April 25 to August 3, 2018 | 1 m | USGS, already in the source list | 0.16 km² |
| `UT_Central_QL1_B1_2018` | August 10 to 25, 2018 | 1 m | USGS, already in the source list | 0.01 km² |

The two USGS projects are in [`wasatch.json`](../../../pipeline/sources/wasatch.json) already. The mosaic ranks the 2020 survey above them because it is newer, so on this ground they lost to it.

The two state surveys are found through the state's [lidar index](https://gis.utah.gov/products/sgid/elevation/lidar/), which lists every tile with the folder it is downloaded from. Both are on the project's grid, NAD83 UTM zone 12 north, with tile corners on whole meters, so the 2011 files drop onto the 1 m grid sample for sample. The 2006 files hold one height for every 2 m square.

The dates are from each survey's own report: the 2011 [completion report](https://storage.googleapis.com/state-of-utah-sgid-downloads/lidar/ugs-2011/UGS-2011_CompletionReports.zip) gives the one flight day, and the 2006 [contractor's report](https://rockyweb.usgs.gov/vdelivery/Datasets/Staged/Elevation/metadata/legacy/UT_SALTLAKE_2X0M_2006/) gives only the first and last day of seven months of flying. A third state survey, Ogden FEMA 2011, lies on the valley side and reaches none of the snow. The 1.25 m part of the 2006 survey has three tiles that touch it. Its grid does not divide the 1 m grid, so it was not measured.

## How they were measured

**On bare ground beside the snow.** Within 200 m of the snow, on squares the satellite saw as bare in the scene before the flight, two surveys measured the same ground years apart. The middle of the difference is the offset between them. Its spread is the most that can be asked of the older survey as a replacement, because it also holds the 2020 survey's own error and nine or fourteen years of change.

**On the snow.** With the offset taken off, how far the 2020 surface stands above the older survey is the depth of the snow on the day of the 2020 flight.

Both are measured sample for sample on the older survey's grid. For the 2 m survey the 2020 heights are averaged over each 2 m square first.

| Survey and stretch | Offset | Bare ground, middle half | Bare ground, nine in ten | Snow depth, median | Upper quarter over | Deepest twentieth over | Older survey stands 25 cm above the 2020 snow on |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Utah 2011, Willard Peak | -0.25 m | -0.13 to +0.09 m | -0.45 to +0.47 m | 0.32 m | 0.77 m | 1.64 m | 2% |
| USGS 2018, Willard Peak | +0.01 m | -0.07 to +0.06 m | -0.22 to +0.49 m | 0.39 m | 0.86 m | 1.79 m | 1% |
| Utah 2006, Mount Ogden | -0.20 m | -0.09 to +0.09 m | -0.30 to +0.44 m | 0.56 m | 1.19 m | 2.76 m | 2% |
| Utah 2006, Thurston Peak stretch | -0.16 m | -0.09 to +0.09 m | -0.30 to +0.31 m | 0.37 m | 0.98 m | 2.65 m | 6% |
| Utah 2006, Sessions Mountains | -0.33 m | -0.19 to +0.19 m | -0.46 to +0.47 m | -0.22 m | 0.11 m | 1.01 m | 47% |
| Utah 2006, Mill Creek | +0.15 m | -0.19 to +0.13 m | -0.78 to +0.38 m | 0.10 m | 0.29 m | 1.41 m | 9% |
| USGS 2018, Mill Creek | -0.03 m | -0.11 to +0.07 m | -0.41 to +0.18 m | 0.97 m | 2.14 m | 3.96 m | 5% |

- **The offsets are the surveys' height references.** The 2011 survey used the 2009 model of sea level and the 2006 survey the 2003 model, where the 2020 survey uses a later one. A quarter of a meter between them is what that costs here. The offset is measured for each stretch and taken off before anything is compared or replaced.
- **On bare ground the older surveys agree with the 2020 survey to about 10 cm** for half the samples and 30 to 45 cm for nine in ten. That includes steep ground, where a height read a meter to one side is already decimeters off.
- **On the snow the 2020 surface stands well above them.** Half a meter at the median on Mount Ogden, which was flown on May 31, and a third of a meter at Willard Peak, flown on May 29. A quarter of the snow was deeper than 0.8 to 1.2 m.
- **The last column is the test for snow under the older survey.** Bare ground cannot stand above a snow surface. Where the older survey does, on more than the few percent that noise explains, it was on snow itself, and deeper snow than June 2020. In the Sessions Mountains the 2006 survey does so on 47% of the snow.

## The rule

An older survey replaces the 2020 survey on a stretch of snow when both hold:

1. **It was not on snow itself.** Under a tenth of its samples stand more than 25 cm above the 2020 snow surface.
2. **It is worth it.** At the median the 2020 surface stands at least 25 cm above it. Below that, the replacement would trade the snow for the older survey's own error and gain nothing.

Where two surveys pass for the same square, the newer one is used.

3. **A replacement grows a little past the satellite's snow line.** The line is drawn in 20 m squares and the snow does not stop at it. A replacement takes in a neighboring square, up to three squares out, when the 2020 survey flew it in the same days and stands more than 25 cm above the older survey there at the median. That adds 0.33 square kilometers.

That takes Willard Peak from the 2011 and 2018 surveys, Mount Ogden and the Thurston Peak stretch from the 2006 survey, and a hundredth of a square kilometer in Mill Creek from the 2018 survey. It leaves out the 2006 survey in the Sessions Mountains, by the first test, and in Mill Creek, by the second.

## What a replacement costs

- **Mount Ogden and the Thurston Peak stretch lose detail.** The 2006 survey has one height every 2 m. Replaced ground there is a 2 m surface filled in to 1 m, so a feature narrower than a few meters is softer than on the ground around it. Against that, the snow it replaces was over half a meter deep on half of Mount Ogden.
- **The 2006 survey cannot be shown to have been bare, only to have been lower.** Its report gives no day for any one hillside. The test shows it stood below the 2020 snow surface almost everywhere on these two stretches. If a little early snow lay under it, it was less than the snow it replaces.
- **The edge of a replacement is a join between two surveys.** The offset is taken off, so the step at the edge is the depth of the snow there. [In the terrain](#in-the-terrain) gives the measured step.
- **Willard Peak loses nothing in spacing.** The 2011 survey is 1 m, flown bare in one day in September.

## The map

[`snow-2020.png`](../../../pipeline/sources/snow-2020.png) is the whole box at 20 m a pixel, 2,400 by 6,150 pixels, with its top left corner at 418,000 E and 4,588,000 N. A pixel is 0 where there was no snow under the 2020 flight, 1 where the snow stays in the terrain, and from 2 up the number of the replacement listed in the results file. It is the mark the issue asked for: anything that reads fine detail off the terrain can look up whether a square holds snow, and the mosaic stage reads the same file to know where to replace.

## What this does not prove

- **The snow under trees and in thin strips** is undercounted by the satellite, as the [flight dates page](terrain-flight-dates.md#what-this-does-not-prove) says. Only mapped snow is replaced.
- **The Thurston and Francis Peak stretch is mostly untouched.** 3.16 of its 3.82 square kilometers have no older survey. Nothing can be done for them until that ground is flown again.
- **Depth is 2020 minus an older survey, not a second flight of the same summer.** The spread on bare ground, a few decimeters for nine samples in ten, is the limit on what one sample shows. The medians are over hundreds of thousands of samples and are good to a few centimeters.

## In the terrain

The [mosaic stage](terrain-mosaic.md) reads the map and the results file. Where a square is marked with a replacement and the 2020 survey would have supplied the sample, the older survey supplies it, with the stretch's offset added so it sits at the 2020 survey's level. Nothing else changes: a sample that another survey supplied, or that lies on an unmarked square, is the same as before. The whole-box build goes through the same code, and its record of how the tiles were built now includes the checksum of these two files.

![The same 700 m of hillside below Willard Peak, before and after](willard-snow-replaced.jpg)

*700 m of hillside below Willard Peak in shaded relief, lit from the north-west. Left, the 2020 survey: the snow is the smooth sheet across the middle and the left. Right, the same ground with the 2011 survey in its place: the boulder field and the trail's switchbacks were under the snow.*

Two 2 km squares were built to check it, one at the thickest replacement below Willard Peak and one on Mount Ogden.

| | Willard Peak, from the 2011 survey | Mount Ogden, from the 2006 survey |
| --- | --- | --- |
| Samples replaced | 1,527,200 | 670,000 |
| Samples changed outside the marked squares | 0 | 0 |
| The ground drops by, at the median | 0.38 m | 0.52 m |
| The ground drops by, for one sample in twenty | over 1.7 m | over 2.5 m |
| Step at the edge, at the median | 0.07 m | 0.10 m |
| Step at the edge, for one sample in twenty | over 1.4 m | over 1.5 m |

- **The median step at the edge is under the 13 cm of the box's main join** between two surveys ([mosaic stage](terrain-mosaic.md#seams)).
- **One edge sample in eight steps by more than 80 cm.** The map is drawn in 20 m squares and a drift does not end on the side of a square. Where a square is mostly bare it stays with the 2020 survey, and the drift in its corner is cut off there. Growing the replacement further does not help: with a limit of forty squares in place of three the figures above did not move. A finer map would, and it would have to come from the two surveys themselves, because the satellite has nothing finer. That is not done. In the picture the cuts are the few short straight edges on the right.
- **The 2006 ground is filled in from 2 m to 1 m** by weighing the four heights around each sample by distance. A sample beside ground the 2006 survey lacks takes the heights it has.

The tiles are rebuilt when they are published ([issue 48](https://github.com/carsonbentley/facet/issues/48)). Until then the tiles on the page are the Alta test area, which has no snow-flown ground.

## Run it again

```sh
python -m venv .venv
.venv/bin/pip install -r pipeline/sources/requirements.txt
.venv/bin/python pipeline/sources/flight_dates.py
.venv/bin/python pipeline/sources/snow_sources.py
```

The second script downloads about 300 MB of state tiles and reads the 2020 survey beside them. It takes about ten minutes.

To build a square of terrain with the replacements in it, run the mosaic stage on any area that holds marked squares:

```sh
.venv/bin/pip install -r pipeline/mosaic/requirements.txt
.venv/bin/python pipeline/mosaic/mosaic.py --help
```
