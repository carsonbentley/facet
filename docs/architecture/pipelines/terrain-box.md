# Whole-box build: the pyramid for the entire range

The third step of the terrain pipeline ([ADR 005](../../adr/005-terrain-source-and-pipeline.md)). The [mosaic](terrain-mosaic.md) and [pyramid](terrain-pyramid.md) stages build any rectangle, in memory, and were proven on 21 square kilometers at Alta. This is the same pyramid for the whole Wasatch box, 5,904 square kilometers, built a piece at a time by a job that can be stopped and picked up again.

- **Code:** [`pipeline/pyramid/box.py`](../../../pipeline/pyramid/box.py)
- **Result:** [`pipeline/pyramid/results/wasatch-1/`](../../../pipeline/pyramid/results/wasatch-1/report.json), built on 2026-12-16. `manifest.json` lists every tile and `report.json` holds every measurement on this page.
- **The tiles themselves** are 3.3 GB and are not in the repository. They go to the storage host in issue #48. Until then, one command rebuilds them, and the hash in the manifest proves the rebuild is the same.

![The whole box as shaded relief, tinted by the year each part was flown](wasatch-box.jpg)

The box from Powder Mountain (top) to Sundance (bottom), one pixel per 64 m. Tan is ground flown in 2023, blue in 2020, green in 2018, violet in 2016 and pink in 2013 to 2014. The small red rectangle left of center, near the bottom of the Salt Lake valley, is the one place no survey covers.

## How it works

The 1 m mosaic of the box is 5.9 billion samples, 24 GB as numbers in memory, before the copies each overlapping survey adds. It is never built in one place.

1. **Divide the box into cells.** A cell is the ground under one level 3 tile: 4,096 m on a side, 8 by 8 of the finest tiles. The box is 12 cells wide and 31 tall, 372 in all. The size is chosen so that every tile of levels 0 to 3 lies inside exactly one cell.
2. **Build each cell on its own.** A worker builds the cell's mosaic, with the one extra row and column of samples it shares with its neighbors. It cuts and compresses the cell's 85 tiles for levels 0 to 3, reads each one back from disk and compares it with the mosaic, and measures the cell's seams and overlaps. Four workers run at once.
3. **Keep every sixteenth sample.** Before a cell's mosaic is thrown away, the worker keeps the samples level 4 needs, 257 by 257 of them, and which survey supplied each.
4. **Write the cell's record.** The record lists the cell's tiles and measurements. It is written last, whole or not at all. A cell with a record is finished.
5. **Finish from the records.** When all 372 exist, the kept samples are laid side by side into one 16 m grid of the whole box, which is 92 MB. Levels 4 to 8 are cut from that grid, the cells' measurements are added up, every tile is read once more to hash it, and the manifest and report are written.

Coarser levels keep every second sample and filter nothing ([ADR 010](../../adr/010-tile-addressing-and-encoding.md)). That rule is what makes step 3 possible: the samples level 4 needs are a subset of level 0, so a cell can hand them on without knowing anything about its neighbors.

## Stopping and resuming

The whole build is about six processor-hours. On the four processors of the machine that ran it, that was 89 minutes. A job that long gets interrupted, so:

- **Run the same command again and it carries on.** It skips every cell that has a record and builds the rest. A cell that was half done is built again from the start, and its tiles are overwritten with the same bytes.
- **One failed cell does not stop the others.** A dropped connection fails that cell only. The run reports it at the end, and the next run retries it.
- **A build can only be resumed as itself.** The area, the compression and a hash of the source list are written down when a build starts. A later run with different settings refuses to add to it.
- **Dropped connections are retried.** The build makes tens of thousands of requests to the USGS bucket. Each read is tried five times with a growing wait. Four workers each read three files at once, because more than about twelve connections gets some of them reset.

This was tested on the Alta area by stopping a build part-way, and by deleting one cell's record from a finished build. Both times the next run built only what was missing and ended with the same hash.

## How it is checked

- **Against the stage it replaces.** For the same area, `box.py` and `pyramid.py` must write the same files. On the Alta test area, which falls across four cells, all 124 tiles are byte for byte identical and the manifests carry the same hash (`f1a1a38c…`, checked again after the snow replacements went in). The in-memory stage is small enough to read in one sitting, so it is the reference, and the cell-by-cell stage is checked against it.
- **Every tile, against the mosaic.** As in the pyramid stage, each tile is read back from disk, decoded and compared with the ground it was cut from. The worst sample in 30,308 tiles is 2.51 cm off, which is half of the coarse levels' 5 cm step plus what a 32-bit number can hold at 3,000 m.
- **Every tile is on disk.** The final hash reads all 30,308 files, and stops if one is missing or not the size its cell recorded.
- **The arithmetic, in CI.** A test cuts a made-up mosaic that straddles four cells both ways, in one piece and cell by cell with kept samples, and requires the same tiles at all nine levels. Another checks that the 372 cells hold every sample of the box exactly once. A third checks that statistics added up from pieces match statistics of the whole. Removing the shared edge from a cell on purpose made two of these fail.

## What was built

| Level | Spacing | Height step | Tiles | Size |
| --- | --- | --- | --- | --- |
| 0 | 1 m | 2 cm | 22,654 | 2,245 MB |
| 1 | 2 m | 2 cm | 5,687 | 788 MB |
| 2 | 4 m | 5 cm | 1,464 | 185 MB |
| 3 | 8 m | 5 cm | 372 | 58 MB |
| 4 | 16 m | 5 cm | 96 | 18 MB |
| 5 | 32 m | 5 cm | 24 | 5.6 MB |
| 6 | 64 m | 5 cm | 8 | 1.6 MB |
| 7 | 128 m | 5 cm | 2 | 0.5 MB |
| 8 | 256 m | 5 cm | 1 | 0.1 MB |
| All | | | 30,308 | 3.30 GB |

- **Size.** Level 0 comes to 0.38 MB per square kilometer, less than the 0.48 measured at Alta, because much of the box is valley floor, which compresses well. The coarser levels add 47%. The estimate before the build was about 4 GB.
- **Heights** run from 1,278 m at the shore of the Great Salt Lake to 3,582 m on Mount Timpanogos.
- **The manifest** is 558 kB, or 78 kB once a web server compresses it. It names all 30,308 tiles, so the client still never asks for a tile that does not exist.
- **The hash** over every tile is `4c98a00e…`. A rebuild that ends with the same hash wrote the same 3.3 GB.

## What supplies the ground

All fifteen surveys in the [source list](terrain-sources.md) were read. Each 1 m sample comes from the newest survey that has it.

| Survey | Flown | Supplies (km²) | Share |
| --- | --- | --- | --- |
| UT_2023SaltLakeCo_C24 | Oct to Nov 2023 | 710 | 12.0% |
| NV_USFSR4_D23 | Jul to Sep 2023 | 726 | 12.3% |
| UT_StatewideNCentral_2020_A20 | Apr to Aug 2020 | 2,274 | 38.5% |
| UT_FEMA_FS_FlamingGorge_2020_B20 | Aug to Nov 2020 | 869 | 14.7% |
| UT_FEMAHQ_2018_D18 | Apr to Oct 2018 | 293 | 5.0% |
| UT_Central_QL1_B1_2018 | Aug 2018 | 33 | 0.6% |
| UT_Central_QL1_B2_2018 | Jun to Sep 2018 | 17 | 0.3% |
| UT_Northern_QL1_2018 | Apr to Aug 2018 | 206 | 3.5% |
| UT_GreatSaltLakeQL1_2016 | Sep to Nov 2016 | 122 | 2.1% |
| UT_GreatSaltLakeQL2_2016 | Sep to Nov 2016 | 0.2 | under 0.1% |
| UT_BearLake_Cache_2016 | Sep 2016 to Oct 2017 | 202 | 3.4% |
| UT_Wasatch_L5_2014 | Oct 2013 to May 2014 | 10 | 0.2% |
| UT_Wasatch_L4_2013 | Oct 2013 to Mar 2014 | 82 | 1.4% |
| UT_Wasatch_L3_2013 | Nov to Dec 2013 | 198 | 3.4% |
| UT_Area1WasatchFault_2013 | Oct to Nov 2013 | 161 | 2.7% |

These agree with what the source survey predicted from one sample every 40 m, to within a square kilometer or two per survey. The Flown column is each project's whole range. Over the box, the 2020 statewide survey flew from May 29 to July 23 ([flight dates](terrain-flight-dates.md)).

## Three things the full build found

Running every file at full resolution turned up what a test area could not.

### The 2013 files do not say exactly one meter

The mosaic stage refused any file whose pixel was not exactly 1 m. Thirty-eight files from the 2013 and 2014 surveys give theirs as 1.00000001 m or closer. Across a file's 10,012 samples that adds up to a tenth of a millimeter, which is nothing. But the first cell of the first run stopped on it. The rule is now stated the way it was meant: a file is on the grid if nothing in it is more than a millimeter from where the grid puts it.

### One file really is off the grid

`USGS_one_meter_x43y449_UT_Wasatch_L4_2013.tif` has its samples 14 cm east and 23 cm north of the grid every other file shares. Placing it would mean shifting it by a quarter of a meter or resampling it, and the mosaic stage does neither silently ([ADR 009](../../adr/009-projection-and-grid.md)). The file is left out, and the report names it under `leftOutOffGrid`.

It costs next to nothing. That survey ranks thirteenth of fifteen, and the ground this file holds is held by other surveys too. Of the samples the box has no data for, the file would have filled one.

### The gap is smaller than surveyed, and is somewhere else

The source survey named one gap: 0.6 square kilometers of slivers along the north edge of cell `x43y449`, measured at 40 m. At 1 m it is 0.32 square kilometers (323,484 samples), and it is one clean rectangle of 815 by 407 m, between 430,962 and 431,777 E and 4,488,479 and 4,488,886 N. That is on the valley floor at about 1,510 m, near Draper, where the 2023 Salt Lake County survey has a hole and nothing older reaches. It is not on the ridge above Little Cottonwood Canyon, as the survey page guessed from its bounds.

It comes through as no data. Fifteen tiles across the nine levels hold some of it. Each marks those samples as missing, and the read-back check confirmed that every tile is missing exactly the samples the mosaic is. Nothing else in the box is uncovered.

## Seams

Thirty-five pairs of surveys meet somewhere in the box, along 697,000 seam samples. The step at a seam is measured where both surveys have data, which was possible for 96% of them. The ten longest joins:

| Join | Seam samples | Median step | 95% within |
| --- | --- | --- | --- |
| 2018 Northern and 2013 Wasatch Fault | 67,185 | -0.01 m | 0.59 m |
| 2020 statewide and 2018 Northern | 61,273 | -0.07 m | 0.52 m |
| 2023 Forest Service and 2018 FEMA | 56,865 | +0.12 m | 4.58 m |
| 2020 statewide and 2020 FEMA/Forest Service | 49,714 | -0.09 m | 0.32 m |
| 2023 Salt Lake County and 2020 statewide | 44,796 | +0.22 m | 0.64 m |
| 2020 statewide and 2013 Wasatch Fault | 44,080 | -0.23 m | 0.62 m |
| 2020 statewide and 2016 Bear Lake/Cache | 37,573 | -0.07 m | 3.53 m |
| 2023 Forest Service and 2020 statewide | 33,554 | +0.04 m | 0.98 m |
| 2020 FEMA/Forest Service and 2016 Bear Lake/Cache | 31,646 | +0.04 m | 0.20 m |
| 2023 Forest Service and 2013 Wasatch L3 | 25,128 | +0.09 m | 1.52 m |

- **Every median step is under 30 cm**, and most are under 10. That is the range ADR 005 accepted. The largest, 29 cm, is between two 2018 surveys on 12,000 seam samples.
- **The 2023 Forest Service and 2020 statewide join is the one that could not be measured well.** The two were cut to fit each other, so 80% of that seam has no spot both cover. This is the join through Alta, where a third survey put it at about a decimeter ([mosaic page](terrain-mosaic.md#seams)).
- **Wide spreads are real changes, not bad data.** Where 5% of a seam differs by meters, the report's overlap figures point at water and earthworks. These are in the next section.

## Where surveys disagree by meters

Forty-two pairs of surveys overlap. Most agree to within a few centimeters at the median. Four overlaps do not, and each has a cause that is not an error:

- **Pineview Reservoir.** The 2020 statewide survey sits 3.53 m above the 2016 survey on 0.3 square kilometers at 1,490 m. Lidar does not see through water, so a survey records the lake at the level it stood on the day. The reservoir was fuller in 2020.
- **Utah Lake.** The 2013 survey sits 0.5 to 0.95 m above the 2016 survey on 17 square kilometers at 1,367 m, the north end of the lake. The mosaic shows the 2016 level, because that survey is newer.
- **Deer Creek Reservoir.** The 2018 and 2023 surveys differ by 2.7 to 4.6 m at 1,646 m.
- **Point of the Mountain.** The 2013 and 2023 surveys differ by more than 10 m on 5% of their overlap there. Those are the gravel pits, dug between the flights. Newest-first means the mosaic shows the pit as it was in 2023.

A lake level is a fact about a day, not about the ground. Nothing here needs fixing, but a later water layer should not take a shoreline from this data without knowing which survey drew it.

## Snow

A flight over snow measures the snow. The [source survey](terrain-sources.md#open-questions-for-the-mosaic-stage) flagged two cases, and the whole-box build can now answer both as far as the data allows.

The test is the one the [mosaic stage](terrain-mosaic.md#snow) used at Alta: where a suspect survey overlaps a summer or autumn one, compare them by elevation. Snow shows as the suspect survey sitting higher by decimeters to meters, and by more the higher the ground.

**The 2013 to 2014 winter surveys: not a concern.** They ran from October to May, but they supply the foot of the range. Of the 451 square kilometers they supply, 12 are above 2,000 m and none above 2,500 m. Against the 2023 surveys they differ by 2 to 12 cm with no trend upward.

**The 2020 statewide survey: no snow wherever it can be tested.** It began on April 27 and supplies 38.5% of the box, including 68 square kilometers above 2,750 m. Its overlaps, as the other survey minus the 2020 survey:

| Elevation | Aug 2018 (QL1 B1) | Apr to Aug 2018 (Northern) | Oct to Nov 2023 (Salt Lake County) | Aug to Nov 2020 (FEMA/Forest Service) |
| --- | --- | --- | --- | --- |
| 1,500 to 1,750 m | | -0.10 m | -0.23 m | -0.09 m |
| 1,750 to 2,000 m | -0.01 m | -0.09 m | -0.22 m | -0.09 m |
| 2,000 to 2,250 m | -0.01 m | -0.07 m | -0.25 m | -0.10 m |
| 2,250 to 2,500 m | 0.00 m | -0.01 m | -0.19 m | -0.09 m |
| 2,500 to 2,750 m | -0.02 m | -0.02 m | -0.22 m | -0.09 m |
| 2,750 to 3,000 m | -0.02 m | -0.05 m | -0.15 m | |
| 3,000 to 3,250 m | -0.01 m | | | |
| 3,250 to 3,500 m | +0.01 m | | | |
| Overlap | 6.7 km² | 5.2 km² | 8.3 km² | 8.6 km² |

- **No column grows with height.** Each is flat from bottom to top. Snow cannot do that: it would be absent at 1,500 m and deep at 3,000 m.
- **The 2020 survey sits about 22 cm above the 2023 Salt Lake County survey at every elevation.** A constant offset is most likely a difference in how the two were tied to the vertical datum. It is not something lying on the ground. It is the largest such offset in the box, and it is the 22 cm seam in the table above.
- **Against the August 2018 survey the two agree to 2 cm**, from 1,750 m to 3,500 m.

**What this could not test.** The 2020 survey overlaps other surveys on 44 square kilometers, 2% of what it supplies, and nearly all of that is along its edges. Above 2,750 m the overlap is 3 square kilometers out of 68, nearly all of it near Alta and Brighton. The high ground it supplies alone has no second survey to test against.

**The flight dates answer it: the high ground is bare, and 8 square kilometers further north are not.** The [flight dates page](terrain-flight-dates.md) dates every swath of the survey from the contractor's records and checks each flight day against satellite scenes and snow stations. In short:

- **Nothing in the box was flown before May 29.** The April start belongs to other parts of the project. The box was flown on twelve days: May 29 to June 5, June 12 to 14 and July 19 to 23, 2020.
- **Of the 68 square kilometers above 2,750 m, 57 were first flown on July 19 and 20**, and so was everything above 3,000 m. That covers the north side of Big Cottonwood Canyon and the Park City ridgeline. They were bare, apart from at most a few remnant patches.
- **About 8 square kilometers were flown over the last of the snow** in the first week (between 3 and 9, depending on the satellite scene). They are north and east faces at 2,500 to 2,850 m on the crest from the Sessions Mountains to Willard Peak, with 0.85 of them on Mount Ogden above Snowbasin. No other resort is touched.
- **Where it could be measured, the snow was thin with drifts.** On two slopes flown on June 3 and again in July, the June surface stood 9 and 24 cm above the July ground at the median, more than 0.5 m above it on a fifth to a third of each slope, and more than 2 m on 1 to 3%.

The overlap test above missed this because none of that ground overlaps another survey. What to do with those 8 square kilometers is issue #71.

## What is not done here

- **The 8 square kilometers flown over late snow** are found and mapped ([flight dates](terrain-flight-dates.md)) and are still in these tiles. Older surveys that Utah publishes cover 4.6 of them, and the build now replaces 4.0 square kilometers, with the snow just past the satellite's line counted in ([older surveys under the snow](terrain-snow-sources.md#in-the-terrain)). The tiles measured on this page were built before that. The next build, when the tiles are published, has the replacements in it and a new hash.
- **Filling the gap.** One rectangle of valley floor near Draper has no data. It is far from any ski terrain. The choices are to leave it, or to fill it from the national 10 m model and say so in the manifest.
- **The 22 cm offset** between the 2020 statewide and 2023 Salt Lake County surveys is measured and left alone. ADR 005 says seams are smoothed only if they show. Whether this one shows in shaded relief has to be looked at on the real page once the tiles are published.

## Run it again

```sh
python -m venv .venv
.venv/bin/pip install -r pipeline/pyramid/requirements.txt
.venv/bin/python pipeline/pyramid/box.py
.venv/bin/python pipeline/pyramid/box_preview.py pipeline/pyramid/data/work/wasatch-1 box.jpg
```

It needs about 4 GB of disk, 1 to 2 GB of memory per worker and a network connection. `--workers` sets how many cells are built at once. Name a smaller area with `--west`, `--south`, `--east` and `--north`, and a different version folder with `--version`.

## Publishing it

The tiles are built on the machine that uploads them, because no thread or laptop has to hold 3.3 GB that way. That machine is a GitHub Actions runner, in the workflow [`publish-terrain.yml`](../../../.github/workflows/publish-terrain.yml):

1. It is started by hand with a version name. A push never starts it.
2. It runs `box.py` for that version, up to three times, since the build picks up where a dropped connection left it.
3. It keeps the manifest and the report as an artifact of the run, so they can be committed beside the results of earlier builds.
4. It hands the folder to [`publish.py`](../../../pipeline/publish/README.md), the only code that writes to the bucket. By default that is a dry run, which lists the bucket and says what the upload would cost. With "upload" ticked it uploads.

The upload refuses before its first file if it would pass a cap of the [free-tier budget](free-tier-budget.md). The page reads the tiles back through the tile Worker, at `/terrain/<version>/`.

**What is published.** Version `wasatch-2`, built on December 17, 2026 and uploaded in the first hours of December 18: 30,308 tiles and 3.30 GB, the same counts as the table above. It is the first build with the [older surveys under the late snow](terrain-snow-sources.md#in-the-terrain) in it, so its tiles hash differently (`99dfe52b…`). Its manifest and report are in [`pipeline/pyramid/results/wasatch-2/`](../../../pipeline/pyramid/results/wasatch-2/report.json). A dry run came first and built the same hash. The build took 113 minutes on the GitHub runner, and the upload cost about 60,600 write operations of the million a month the free plan gives. [The page streams it](../renderer/streaming.md#where-the-tiles-come-from).
