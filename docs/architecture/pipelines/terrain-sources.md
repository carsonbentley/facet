# Terrain sources: the Wasatch box and its lidar

What ground Facet covers, and which survey supplies each part of it. The stage that uses it is the [terrain mosaic](terrain-mosaic.md). This is the first input to the terrain pipeline ([ADR 005](../../adr/005-terrain-source-and-pipeline.md)): the mosaic stage reads the source list described here to know what to download.

- **Surveyed on:** 2026-12-16
- **Script:** [`pipeline/sources/survey_lidar.py`](../../../pipeline/sources/survey_lidar.py)
- **Source list:** [`pipeline/sources/wasatch.json`](../../../pipeline/sources/wasatch.json), written by the script

## The box

Facet covers every Wasatch ski resort, from Powder Mountain in the north to Sundance in the south. Carson set that scope on 2026-12-16. The box is a rectangle on the project grid, NAD83 / UTM zone 12 north ([ADR 009](../../adr/009-projection-and-grid.md)):

| Edge | UTM meters | Roughly |
| --- | --- | --- |
| West | 418,000 E | 111.98° W |
| East | 466,000 E | 111.42° W |
| South | 4,465,000 N | 40.34° N |
| North | 4,588,000 N | 41.44° N |

That is 48 km by 123 km, 5,904 square kilometers. It holds Powder Mountain, Nordic Valley, Snowbasin, Woodward Park City, Park City Mountain, Deer Valley, Solitude, Brighton, Alta, Snowbird and Sundance, with the crest of the range and its west face above the Ogden and Salt Lake valleys. The script checks that every resort is inside.

Two things are left out on purpose. Beaver Mountain and Cherry Peak are in the Bear River Range north of Logan, which is a different range. And a rectangle takes in ground nobody skis, such as valley floor on the west side and around Heber. It stays, because a rectangle is what a tile pyramid is cut from, and flat ground compresses to very little.

At about 0.45 MB per square kilometer for the finest level ([ADR 010](../../adr/010-tile-addressing-and-encoding.md)), the box comes to roughly 2.7 GB at 1 m and about 4 GB with the coarser levels. That is an estimate from four sample tiles near Alta, and the pipeline will report the real figure.

## How coverage was measured

USGS publishes 1 m elevation models in 10 km cells, one file per cell per lidar project. The box touches 78 cells. The script lists every project in the USGS bucket (979 of them), keeps the files named for those cells, and finds 350 files from 15 projects.

A file's existence says little. The file the M1 tile came from covers 38% of its cell. So the script opens every file and reads where it really has heights, on a grid of one sample every 40 m. It reads the files' built-in overviews, which costs a few megabytes per file instead of a hundred.

Reading overviews had a trap of its own. In the projects from 2018 and earlier, the coarsest overview is empty even where the file is full of data, and a first pass that trusted it reported 1,017 square kilometers of gaps that do not exist. The script now reads a finer overview, and where a file still looks empty it reads 25 spots at full resolution and stops if any of them has data.

## What covers the box

Where projects overlap, the newest wins. Each 40 m square goes to the first project in this order that has data there.

| Order | Project | Flown | Covers (km²) | Supplies (km²) |
| --- | --- | --- | --- | --- |
| 1 | UT_2023SaltLakeCo_C24 | Oct to Nov 2023 | 711 | 711 |
| 2 | NV_USFSR4_D23 | Jul to Sep 2023 | 834 | 727 |
| 3 | UT_StatewideNCentral_2020_A20 | Apr to Aug 2020 | 2,285 | 2,275 |
| 4 | UT_FEMA_FS_FlamingGorge_2020_B20 | Aug to Nov 2020 | 879 | 869 |
| 5 | UT_FEMAHQ_2018_D18 | Apr to Oct 2018 | 521 | 293 |
| 6 | UT_Central_QL1_B1_2018 | Aug 2018 | 459 | 33 |
| 7 | UT_Central_QL1_B2_2018 | Jun to Sep 2018 | 23 | 16 |
| 8 | UT_Northern_QL1_2018 | Apr to Aug 2018 | 214 | 206 |
| 9 | UT_GreatSaltLakeQL1_2016 | Sep to Nov 2016 | 123 | 122 |
| 10 | UT_GreatSaltLakeQL2_2016 | Sep to Nov 2016 | 92 | 0 |
| 11 | UT_BearLake_Cache_2016 | Sep 2016 to Oct 2017 | 209 | 201 |
| 12 | UT_Wasatch_L5_2014 | Oct 2013 to May 2014 | 43 | 10 |
| 13 | UT_Wasatch_L4_2013 | Oct 2013 to Mar 2014 | 788 | 82 |
| 14 | UT_Wasatch_L3_2013 | Nov to Dec 2013 | 283 | 198 |
| 15 | UT_Area1WasatchFault_2013 | Oct to Nov 2013 | 177 | 160 |

"Flown" is the first and last flight day of the whole project, from the metadata USGS publishes beside each file. "Covers" is how much of the box the project has data for. "Supplies" is how much it ends up providing once newer projects have taken their share.

- **The box is covered.** All but 0.6 of 5,904 square kilometers has a source.
- **Five projects from 2018 to 2023 supply 83% of it.** The two 2023 surveys supply 24% between them: Salt Lake County's side of the range, and the high ground from Alta south to Sundance. The two 2020 surveys supply 53%, most of the ground north of the Cottonwood canyons.
- **The 2013 and 2014 surveys still supply 450 square kilometers**, nearly all of it along the foot of the range, where they were flown to map the Wasatch fault.

## Named gap

One gap remains: 0.6 square kilometers of scattered slivers along the north edge of cell `x43y449`, between 430,960 and 440,000 E and 4,488,480 and 4,490,000 N (near 40.55° N, 111.76° W, on the ridge between Little Cottonwood Canyon and Utah County). It sits where the 2023 Salt Lake County survey stops at the county line and the neighboring surveys do not quite reach it. The mosaic stage (issue #46) has to decide what goes there: a UGRC product if one covers it, or the national 10 m model for those slivers, marked as such in the manifest.

That was the gap as seen at one sample every 40 m. The [whole-box build](terrain-box.md#the-gap-is-smaller-than-surveyed-and-is-somewhere-else) read every sample and found one rectangle of 0.32 square kilometers on the valley floor near Draper, between 430,962 and 431,777 E and 4,488,479 and 4,488,886 N. The bounds above are the 40 m estimate and the place named is wrong: the gap is not on the ridge.

## Open questions for the mosaic stage

Snow and seams were answered for the whole box by the [whole-box build](terrain-box.md#snow), and the 2020 survey's flights were dated swath by swath on the [flight dates page](terrain-flight-dates.md): over the box it flew from May 29 to July 23, not from April 27. The questions as they stood:

- **Snow.** A flight over snow measures the snow, not the ground. The flight windows above are for whole projects, so they cannot say when a given hillside was flown. Two are a concern: the 2020 statewide survey began on April 27, when the high ground still holds snow, and it supplies 39% of the box; and the 2013 to 2014 surveys ran through winter, though over low ground. Where a suspect project overlaps a summer one, the mosaic stage should compare them and report the difference.
- **Seams.** Fifteen projects mean many joins. ADR 005 accepts a step of a few centimeters to decimeters at a seam, but it has to be measured and reported, not assumed.
- **UGRC.** ADR 005 names Utah's own lidar products as the second source. This survey did not read them, because 3DEP alone covers the box. Several of the projects above are the same flights UGRC distributes, some at 0.5 m. They are worth a look only for the named gap or if a seam or snow problem needs a better source. The snow problem did: two state surveys that USGS has no 1 m files for, from 2006 and 2011, cover ground the 2020 survey flew over snow ([older surveys under the snow](terrain-snow-sources.md)).
- **Datums.** Some files are tagged NAD83 and some NAD83(2011). The difference is centimeters and is handled in the mosaic stage, as ADR 009 says.

## Run it again

```sh
python -m venv .venv
.venv/bin/pip install -r pipeline/sources/requirements.txt
.venv/bin/python pipeline/sources/survey_lidar.py
```

It takes about a minute. A project that touches the box and is not in the script's priority list stops it, so a newly published survey gets a deliberate place in the order instead of a silent one.
