# Flight dates: when the 2020 survey flew, and what was on the ground

A lidar flight over snow measures the snow. The 2020 statewide survey (`UT_StatewideNCentral_2020_A20`) supplies 38.5% of the Wasatch box, and its metadata gives one date range for the whole project, starting on April 27. The [whole-box build](terrain-box.md#snow) found no snow wherever that survey overlaps another, but could test only 3 of the 68 square kilometers it supplies above 2,750 m. This page dates every part of it and checks each flight day for snow.

- **Code:** [`pipeline/sources/flight_dates.py`](../../../pipeline/sources/flight_dates.py) and [`swath_check.py`](../../../pipeline/sources/swath_check.py)
- **Results:** [`flight-dates-2020.json`](../../../pipeline/sources/flight-dates-2020.json) and [`swath-check-2020.json`](../../../pipeline/sources/swath-check-2020.json), made on 2026-12-17. Every number on this page is in one of them.

![The box as shaded relief, with the 2020 survey's ground tinted by when it was flown and snow in red](flight-days-2020.jpg)

The ground the 2020 survey supplies, tinted by when it was first flown: blue from May 29 to June 5, green from June 12 to 14, tan from July 19 to 23. Red is ground that showed snow in the satellite scene nearest the flight. Gray comes from other surveys.

## The answer

- **Nothing in the box was flown in April.** The project has four work units and the box lies entirely in the second. Its flights over the box ran on twelve days from May 29 to July 23, 2020.
- **The highest ground was flown last, and was bare.** Of the 68 square kilometers the survey supplies above 2,750 m, 57 were first flown on July 19 and 20. So was everything above 3,000 m. That includes the north side of Big Cottonwood Canyon (Kessler Peak, Mount Raymond, Gobblers Knob, Reynolds Peak) and the Park City ridgeline from Ninety-Nine 90 north.
- **The June 12 to 14 flights were over bare ground.** The satellite found under 0.05 square kilometers of snow beneath them.
- **The first six days, May 29 to June 5, caught the end of the melt.** About 8 square kilometers were flown with snow still on them (between 3 and 9, depending on which satellite scene is believed). That is 0.4% of what the survey supplies. Nearly all of it is on north and east faces between 2,500 and 2,850 m, on the crest of the range from the Sessions Mountains north to Willard Peak.
- **Snowbasin is the one resort touched.** Mount Ogden was flown on May 31, with about 0.9 square kilometers of snow left on its north and east side.
- **Where the snow could be measured it was thin, with drifts.** Two snowy slopes were flown on June 3 and again in July. At the median the June surface stood 9 and 24 cm above the July ground. A fifth to a third of each slope stood more than 0.5 m above it, and 1 to 3% more than 2 m.

So the high ground the [issue](https://github.com/carsonbentley/facet/issues/69) worried about is bare. The snow is lower and further north than expected, it is small, and it is now mapped. What to do about those 8 square kilometers is issue #71: [older surveys under the snow](terrain-snow-sources.md) finds bare-ground surveys for 3.7 of them and marks the rest.

## How the flights were dated

The metadata beside each elevation file and each point-cloud tile carries the same range for all of work unit 2: April 29 to July 23. That cannot date a hillside.

The contractor delivered the outline of every swath, which is one pass of the aircraft, with the GPS time it started and ended. USGS publishes that file with the survey's [spatial metadata](https://rockyweb.usgs.gov/vdelivery/Datasets/Staged/Elevation/metadata/UT_StatewideNCentral_2020_A20/UT_StatewideNCentral_2_2020/spatial_metadata/contractor_provided/). Work unit 2 has 265 swaths. The script lays them over the ground the 2020 survey supplies, on a 20 m grid, and gives each square the days of the swaths it lies in. All 2,275 square kilometers lie inside at least one swath. Days are Utah days: a pass at 01:00 UTC belongs to the evening before.

| Day | Swaths | Ground supplied | Above 2,500 m | Above 2,750 m | Highest | Snow in the scene before | Snow in the scene after |
| --- | --- | --- | --- | --- | --- | --- | --- |
| May 29 | 9 | 29 km² | 7.5 km² | 1.2 km² | 2,971 m | 2.20 km² (May 27) | 0.88 km² (Jun 1) |
| May 31 | 9 | 98 km² | 5.4 km² | 0.7 km² | 2,905 m | 1.01 km² (May 27) | 0.36 km² (Jun 1) |
| June 1 | 3 | 63 km² | 6.7 km² | 0.4 km² | 2,850 m | 0.66 km² (Jun 1) | 0.66 km² (Jun 1) |
| June 2 | 33 | 363 km² | 33.0 km² | 4.9 km² | 2,956 m | 3.75 km² (Jun 1) | 1.07 km² (Jun 11) |
| June 3 | 13 | 320 km² | 28.8 km² | 1.2 km² | 2,961 m | 1.38 km² (Jun 1) | 0.22 km² (Jun 11) |
| June 5 | 14 | 296 km² | 9.1 km² | 0.6 km² | 2,834 m | 0.03 km² (Jun 1) | 0.01 km² (Jun 11) |
| June 12 | 14 | 446 km² | 10.0 km² | 0.0 km² | 2,793 m | 0.00 km² (Jun 11) | 0.00 km² (Jun 21) |
| June 13 | 6 | 183 km² | 8.5 km² | 0.4 km² | 2,825 m | 0.01 km² (Jun 11) | 0.00 km² (Jun 21) |
| June 14 | 16 | 447 km² | 17.4 km² | 1.5 km² | 2,917 m | 0.04 km² (Jun 11) | 0.00 km² (Jun 21) |
| July 19 | 20 | 126 km² | 90.4 km² | 42.2 km² | 3,426 m | 0.43 km² (Jul 6) | 0.03 km² (Jul 21) |
| July 20 | 12 | 84 km² | 36.0 km² | 18.3 km² | 3,444 m | 0.15 km² (Jul 6) | 0.01 km² (Jul 21) |
| July 23 | 10 | 61 km² | 1.5 km² | 0.0 km² | 2,708 m | 0.00 km² (Jul 21) | |

The days add up to more than 2,275 because swaths overlap: 237 square kilometers were flown on more than one day.

## How snow was looked for

**From above.** Sentinel-2 passes over the box every two or three days. Six passes in the flight period were clear: May 27, June 1, June 11, June 21, July 6 and July 21. A 20 m pixel counts as snow by the usual rule: a normalized difference snow index over 0.4, and bright in the near infrared. Each flight day is compared with the last clear scene on or before it and the first on or after. Apart from one storm, described below, the snow only shrinks from late May, so the earlier scene is the most snow there can have been under the flight and the later one is the least. The single figure used on this page comes from whichever of the two scenes is closer in time.

**From the ground.** Snow depth at the start of each flight day, at nine SNOTEL stations in and beside the box:

| Station | Elevation | May 29 | May 31 | June 2 | June 3 | June 5 | June 12 | July 19 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Thaynes Canyon | 2,822 m | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Snowbird | 2,795 m | 53 cm | 33 cm | 10 cm | 5 cm | 0 | 0 | 0 |
| Mill-D North | 2,725 m | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Monte Cristo | 2,722 m | 15 cm | 0 | 0 | 0 | 0 | 0 | 0 |
| Brighton | 2,679 m | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Parleys Upper | 2,539 m | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Lookout Peak | 2,484 m | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Farmington | 2,414 m | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| Ben Lomond Peak | 2,344 m | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

The two agree. By May 29 every station but two had melted out, most of them in the two weeks before. Snowbird, the one high station on a shaded slope, lost its last half meter during the first week of flights. A storm on June 6 to 9 put snow back on most stations, 25 cm at Snowbird and a few centimeters lower down. It was gone from every station by the morning of June 12, the day the second block of flights began, and the June 11 scene already shows less snow than June 1.

## Where the snow was

By height, in square kilometers of ground the 2020 survey supplies:

| Elevation | Supplied | First flown May 29 to June 5 | June 12 to 14 | July 19 to 23 | Snow under the flight | At least | At most |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,250 to 2,000 m | 1,060 | 557.3 | 491.4 | 11.5 | 0.00 | 0.00 | 0.00 |
| 2,000 to 2,250 m | 638 | 302.1 | 316.0 | 20.0 | 0.02 | 0.02 | 0.02 |
| 2,250 to 2,500 m | 350 | 159.9 | 153.7 | 36.3 | 0.26 | 0.09 | 0.28 |
| 2,500 to 2,750 m | 159 | 75.5 | 29.6 | 53.5 | 5.97 | 2.10 | 6.55 |
| 2,750 to 3,000 m | 53 | 8.9 | 1.9 | 42.5 | 1.85 | 0.80 | 1.97 |
| 3,000 to 3,250 m | 13 | 0.0 | 0.0 | 13.1 | 0.02 | 0.02 | 0.41 |
| 3,250 to 3,500 m | 2 | 0.0 | 0.0 | 1.6 | 0.00 | 0.00 | 0.05 |
| All | 2,275 | 1,104 | 993 | 179 | 8.12 | 3.05 | 9.27 |

Snow is not counted below 2,000 m, where open water can pass the snow rule and no station had snow. Of the snowy ground, 84% faces north, north-east or east, and 90% of it lies between 2,524 and 2,833 m.

By stretch of the crest, north to south:

| Stretch | Snowy ground flown, mainly | Snow under the flight |
| --- | --- | --- |
| Willard Peak and Ben Lomond, north of North Ogden Pass | May 29, June 2 | 2.20 km² |
| North Ogden Pass to Ogden Canyon | May 31, June 1 | 0.00 km² |
| Mount Ogden, from Ogden Canyon to Weber Canyon | May 31 to June 2 | 0.85 km² |
| Weber Canyon to Bountiful Peak, by Thurston and Francis Peaks | June 1 to 3 | 3.82 km² |
| Sessions Mountains, Bountiful Peak to City Creek | June 2 to 5 | 1.05 km² |
| Mill Creek, the Cottonwoods and south | June 3, July 19 and 20 | 0.19 km² |

And at named summits. The last column is the snow within 750 m of each.

| Summit | Height | Flown | Snow nearby |
| --- | --- | --- | --- |
| Willard Peak | 2,971 m | May 29 | 0.83 km² |
| Mount Ogden, above Snowbasin | 2,905 m | May 31 | 0.25 km² |
| Thurston Peak | 2,956 m | June 2 | 0.47 km² |
| Francis Peak | 2,901 m | June 2 | 0.37 km² |
| Bountiful Peak | 2,816 m | June 2 | 0.17 km² |
| Grandview Peak | 2,859 m | June 3 | 0.12 km² |
| Murdock Peak, Park City ridgeline | 2,917 m | June 14 and July 19 | 0.00 km² |
| Ninety-Nine 90, Park City ridgeline | 3,043 m | July 19 | 0.00 km² |
| Gobblers Knob | 3,112 m | July 19 | 0.03 km² |
| Mount Raymond | 3,111 m | July 19 | 0.00 km² |
| Reynolds Peak | 2,867 m | July 19 | 0.00 km² |
| Kessler Peak | 3,157 m | July 19 | 0.00 km² |

**The July figures are remnants.** The July 6 scene shows 0.6 square kilometers of snow under the July 19 and 20 swaths, in the highest north-facing bowls. By July 21 it shows 0.04. Whatever was left on the day of the flight was a few patches.

**The other resorts are not affected.** Within 2 km of each resort's base:

- **Brighton, Sundance, Park City Mountain, Deer Valley and Powder Mountain** have no ground from the 2020 statewide survey. Other surveys supply them.
- **Alta, Snowbird and Solitude** are mostly on the 2023 Forest Service survey. The 2020 survey supplies the north wall of Little Cottonwood Canyon and the ridge above Solitude, flown on July 19.
- **Woodward Park City** was flown on June 12 to 14.
- **Nordic Valley** was flown on May 31 to June 2, but it tops out near 2,000 m, far below that week's snow.
- **Snowbasin** was flown on the same three days. Its base and lower mountain were bare. The snow was on the upper north and east faces of Mount Ogden.

## How deep it was

A satellite says where snow was, not how thick. The point cloud can say, where the same ground was flown once with snow and once without. Every lidar point carries the time it was measured, so the early points and the July points can be told apart inside one tile.

Two tiles in Mill Creek Canyon have such ground: slopes that showed snow on June 1, were flown on June 3, and were flown again on July 19 or 20. In each 2 m square where both flights left at least three ground points, the middle height of the June points is compared with the middle height of the July points. Squares the satellite saw as bare on June 1 are the control.

| Tile | Flights | Ground on June 1 | Compared | June above July, median | Over 0.5 m | Over 1 m | Over 2 m |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `12TVL4203`, north side of Gobblers Knob, 2,680 to 2,920 m | June 3 and July 19 | Snow | 0.057 km² | +0.09 m | 22% | 8% | 1.1% |
| | | Bare | 0.614 km² | -0.03 m | 2.8% | 0.5% | 0.0% |
| `12TVL3802`, Mill Creek side of the divide north-west of Mount Raymond, 2,640 to 2,900 m | June 3 and July 20 | Snow | 0.023 km² | +0.24 m | 33% | 13% | 2.5% |
| | | Bare | 0.606 km² | -0.02 m | 4.0% | 0.8% | 0.1% |

- **Two days after the satellite saw snow, half of it was nearly gone.** The median is 9 cm on one slope and 24 cm on the other.
- **The rest was drifts.** A fifth to a third of the squares stood more than 0.5 m above the July ground, about a tenth more than 1 m, and 1 to 3% more than 2 m. The deepest 1% are over 2.0 m and 2.8 m.
- **The control is flat.** Bare squares differ by 2 to 3 cm at the median. Their spread, about 0.35 m either way for 90% of squares, is what comparing two sets of points on a steep slope costs, and it sets the limit on what a single square can show.
- **By June 14 it was gone.** The first tile was also flown that day. On the squares that had snow on June 1, the June 14 points sit 0 cm above the July points at the median.

The stations give the scale for the earlier days: Snowbird's shaded site at 2,795 m held 53 cm on May 29 and 10 cm on June 2. Willard Peak, flown on May 29, will have had more than the slopes measured here. None of that ground was flown a second time, so its depth cannot be measured this way.

**What it does to the terrain.** Late snow is smooth and thin over most of its area, so slope angle and aspect at the scale of a ski run are hardly changed. The error is in height, of the order of decimeters with drifts of a meter or two, and at the edge of a drift the surface has a step the ground does not. That matters for anything read off a few meters of terrain, such as a cornice line or a gully wall.

## How this is checked

- **The swath records against the points.** `swath_check.py` reads whole point-cloud tiles. For every swath in a tile it checks that the contractor's record exists and that the points' own times fall between the record's start and end. Four tiles were read: the two measured above, one at the summit of Mount Ogden (`12TVL2661`) and one on low ground flown in mid June (`12TVL5509`). They hold 140 million points in 22 swaths, flown on six different days. Every swath agreed with its record, and in every tile the days in the points were exactly the days the outlines give for that square kilometer. The summit of Mount Ogden was flown on May 31 and June 1, as mapped.
- **Every square is in a swath.** The script stops if any ground the survey supplies lies outside all 265 outlines. None does.
- **The heights are the source survey's.** The script rebuilds the 40 m picture of which survey supplies what, and gets the same 2,275 square kilometers and the same 68.0 above 2,750 m as the [source list](terrain-sources.md) and the whole-box build.
- **The control squares.** Where the satellite saw bare ground, the early and July points agree to 3 cm at the median. The method does not invent snow.

## What this does not prove

- **Snow under trees.** A satellite cannot see snow beneath conifers, and lidar does reach the ground there. Shaded forest holds snow longest. The 8 square kilometers are the open snow, and the true figure is somewhat higher. The stations sit in forest clearings and had melted out, which limits how much higher.
- **Twenty meters is coarse.** A pixel half covered in snow may count either way. Thin strips along a ridge, which is where cornice remnants lie, are undercounted.
- **A scene is not the flight day.** The scenes are up to four days from the flights of the first week, and the snow line was moving. That is the reason for the range of 3 to 9.
- **Outlines are drawn a little wide.** A swath's outline can reach past its last points, so the edge of a flight day on the map is good to a few hundred meters, not to a meter.
- **Depth was measured in two places only.** Both are in Mill Creek, flown on June 3. For May 29 to June 2 and the crest north of City Creek, the depth has since been measured against older surveys: about 30 to 55 cm at the median ([older surveys under the snow](terrain-snow-sources.md#how-they-were-measured)).

## Run it again

```sh
python -m venv .venv
.venv/bin/pip install -r pipeline/sources/requirements.txt
.venv/bin/python pipeline/sources/flight_dates.py --picture flight-days.jpg
.venv/bin/python pipeline/sources/swath_check.py 12TVL4203 12TVL3802 12TVL2661 12TVL5509
```

The first script downloads about 150 MB and takes a few minutes. The second needs whole point-cloud tiles, 70 to 270 MB each, from a USGS server that sends about 0.1 MB a second per connection, so allow up to 45 minutes a tile.
