# Benchmark: where wind comes from, and how big an hour of it is

Wind is the first conditions layer that is new every hour. Two things had to be measured before its record could be written: whether a weather model or the stations in the box should be the wind on the map, and how big an hour of wind is on the conditions grid. The decision this led to is [ADR 029](../adr/029-wind-source-and-hours-kept.md).

- **Measured on:** 2026-12-22
- **Data:** the 72 hours of 2026-12-19, 12-20 and 12-21 (UTC). The first was calm, with a mean wind over the box of 3.4 m/s. The last was a windy day, with a mean of 7.8 m/s and a strongest gust in the model of 33 m/s (73 mph).
- **The model:** the analysis of each hour's run of HRRR, NOAA's hourly weather model for the lower 48 states, read from [NOAA's public archive](https://registry.opendata.aws/noaa-hrrr-pds/).
- **The stations:** the hundred the [weather archive](../adr/024-weather-archive.md) pulls, asked of the National Weather Service API for the same hours.
- **Script:** [`pipeline/bench/bench_wind.py`](../../pipeline/bench/bench_wind.py)
- **Full tables:** [sizes, and the model against every station](../../pipeline/bench/results/wind.md), written by the script

## The short version

1. **An hour of wind for the whole box is 17 kB.** The wind as two parts, to the east and to the north, and the gust, three grids of 97 by 247 samples in one file. A day is 0.4 MB and a year 147 MB.
2. **Neither source is the wind at a given spot.** The model's cells are 3 km wide. It reads about right on high open ground taken together, 3 to 6 m/s too low on the highest peaks, and 5 to 9 m/s too high in the trees and on canyon floors.
3. **The stations cannot be made into a field.** 58 of them gave wind, 7 at or above 3,000 m, nearly all at resorts and roads. Guessing each high station from the others reads 3.4 m/s too low, because most of the others stand in shelter.
4. **Two parts blend, a compass direction does not.** Blending stored degrees between two samples that lie either side of north points the wind backwards. Stored as two parts the same wind is also a sixth smaller.
5. **The count of files is the limit, not their size.** An hour as one grid file and one description is 17,520 files a year, against a ceiling of 30,000 for all conditions.

## What was measured

For each hour the script reads the model's index file, which says where each of the file's 170 fields starts, and fetches only the wind 10 m above the ground, the wind 80 m above the ground and the gust. The whole file is 150 MB. The three fields the map needs are 6.0 MB of it.

The model works on its own map, a cone that touches the Earth at 38.5 degrees north, in cells 3 km wide. 656 of them have their centre in the box, where SNODAS has 9,095. Its wind is given along its own grid, and in the middle of the box that grid's north is 8.4 degrees from the terrain grid's. The script turns each wind onto the terrain's grid ([ADR 009](../adr/009-projection-and-grid.md)) and blends the four model cells around each sample of the conditions grid ([ADR 028](../adr/028-conditions-snapshot-format.md)).

A stored unit is a tenth of a metre a second. The model's own files step by a sixteenth, so nothing is lost. A part of the wind can be negative, so it is stored with 30,000 added.

## An hour, in bytes

Least, mean and most over the 72 hours. Every row but the last is packed as a terrain tile is and then compressed with brotli.

| What is written | Least | Mean | Most |
| --- | ---: | ---: | ---: |
| The part to the east, alone | 4,748 | 5,603 | 6,203 |
| The part to the north, alone | 4,821 | 5,554 | 6,243 |
| Gust, alone | 4,765 | 5,650 | 6,177 |
| **East, north and gust in one file** | **14,308** | **16,735** | **17,758** |
| East, north and gust as three files | 14,383 | 16,807 | 17,835 |
| Speed, direction in degrees and gust in one file | 15,254 | 20,194 | 23,716 |
| Three grids as plain numbers | 143,754 | 143,754 | 143,754 |

- **One file or three is the same number of bytes.** What differs is the count: three files an hour, each with a description beside it, is 52,560 files a year.
- **Direction in degrees is the costly part.** It is 8.4 kB on average where a part of the wind is 5.6 kB, because it jumps from 359 to 0 wherever the wind crosses north.
- **A windy hour is no bigger than a calm one.** The windy day's hours are a little smaller than the calm day's. Wind over a 3 km model is smooth whatever its strength.

**Blending directions.** The page blends between samples, as it does for snow. Of 3.4 million pairs of neighbouring samples in the 72 hours, 25,965 lie either side of north. Blending their stored degrees as numbers gives a wind up to 180 degrees wrong: 350 and 10 make 180, a north wind drawn as a south wind. Two parts have no such seam, and the page works out speed and direction after blending.

**A day in one snapshot.** The mean wind as two parts, the mean speed and the strongest gust of a day, four grids in one file, are 21 to 23 kB. A year of those is 8 MB.

## The model against the stations

100 stations were asked and 58 gave wind in these three days. A pair is one station and one hour, with a reading taken within twenty minutes of the hour: 3,227 pairs. Speeds in metres a second.

| Stations | Pairs | Station mean | Model at 10 m | Bias | Mean error | Model at 80 m | Bias |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| All | 3,227 | 4.91 | 7.66 | +2.75 | 4.11 | 11.56 | +6.65 |
| At or above 3,000 m (7 stations) | 372 | 8.42 | 8.51 | +0.09 | 2.84 | 12.90 | +4.48 |
| Below 3,000 m (51 stations) | 2,855 | 4.45 | 7.55 | +3.10 | 4.28 | 11.38 | +6.93 |

The groups hide what the single stations show:

| Station | Elevation, m | Where it stands | Station mean | Model at 10 m | Bias |
| --- | ---: | --- | ---: | ---: | ---: |
| Alta, Mount Baldy | 3,373 | A summit | 12.7 | 8.3 | -4.4 |
| Snowbird, Hidden Peak | 3,353 | A summit | 12.9 | 9.5 | -3.4 |
| Snowbasin, Mount Ogden | 2,917 | A summit | 13.2 | 7.3 | -5.9 |
| Cardiff Peak | 3,066 | A ridge | 6.4 | 8.1 | +1.7 |
| Park City, Jupiter | 3,053 | A ridge | 7.9 | 9.0 | +1.1 |
| Alta, Collins | 2,945 | In the trees, mid-mountain | 0.9 | 7.2 | +6.3 |
| Deer Valley, Ontario | 2,774 | In the trees | 1.2 | 10.6 | +9.4 |
| Elberts, Little Cottonwood | 2,316 | A canyon floor | 0.4 | 6.3 | +6.0 |

- **The model does not know the peak or the tree.** A cell 3 km wide holds a summit, the bowl below it and the forest below that, and has one wind for all of them. Summits blow 3 to 6 m/s harder than it says, sheltered places 5 to 9 m/s less.
- **On open ridges it is close,** within 2 m/s on average, and it rises and falls with the station (Cardiff Peak and Jupiter follow the model hour by hour; Mount Baldy and Hidden Peak do not).
- **The wind 80 m up is not a better ridge wind.** It reads 4.5 m/s too high at the high stations as a group. It was tried because a ridge stands above the model's smoothed ground.
- **Gusts at the high stations** average 15.2 m/s where the model says 13.6: 1.6 too low, with a mean error of 3.8. Over all stations the model's gust is 2.4 too high.
- **Direction** is 20 degrees from the high stations on average and 32 degrees from all of them, counting only hours when the station read 3 m/s or more. Wind in a canyon follows the canyon.

Published studies find the same shape: HRRR's near-surface wind is good over flat, open ground and worst over forested hills and mountains ([Liu and others, Journal of Applied Meteorology and Climatology, 2025](https://www.pnnl.gov/publications/benchmarking-near-surface-winds-hrrr-analyses-using-multisource-observations-over)).

## The stations blended, tested on each other

The other candidate is a field made from the stations alone. To test it without building it, each station was left out in turn and its speed guessed from the others that hour, nearer ones counting more.

| Stations | Pairs | Bias | Mean error |
| --- | ---: | ---: | ---: |
| All | 3,227 | -0.16 | 3.00 |
| At or above 3,000 m | 372 | -3.37 | 3.62 |
| Below 3,000 m | 2,855 | +0.26 | 2.92 |

- **Over all stations the blend beats the model,** 3.0 against 4.1. Most stations stand in shelter near other stations in shelter, and guess each other well.
- **On high ground it is worse than the model,** 3.4 m/s too low. A summit's nearest neighbours are the base-area masts below it.
- **Away from the resorts there is nothing to blend.** The 58 stations stand at the resorts, along the canyon roads and on a few passes. The box is 5,900 square kilometres. Most of the backcountry is tens of kilometres from the nearest mast, and a blend there would show a base area's wind on a ridge.

So the stations are right where they stand and say little about anywhere else, and the model is roughly right about open high ground everywhere and wrong about any one spot.

## A year

| | An hour | A day | A year |
| --- | ---: | ---: | ---: |
| Wind, one grid file | 17 kB | 0.40 MB | 147 MB |
| Files, a grid and a description | 2 | 48 | 17,520 |
| Fetched from NOAA by the job | 6.0 MB | 143 MB | |
| The ceiling for all conditions (ADR 028) | | | 500 MB and 30,000 files |

Kept for good, hourly wind would reach the file ceiling in under two years, with the snow layers' 2,190 files a year beside it, and the storage ceiling in a little over three.

## When an hour is ready

The model's file for an hour is in NOAA's archive 50 to 55 minutes after the hour (seen on 2026-12-22: the 17:00 UTC index at 17:50, the 18:00 file at 18:53). GitHub starts this repository's "hourly" jobs only every few hours ([the weather archive's notes](../../pipeline/weather/README.md)), so the newest wind on the page will often be two to six hours old.

## What this does not measure

- **Three days in December.** A summer afternoon of valley winds, or a storm from the east, may give other biases. The script runs on any days in the last week, and the wind job's own daily check against the stations will keep the comparison going.
- **A station is not the truth for a kilometre around it.** A mast in a clearing reads its clearing.
- **Nothing was drawn.** How arrows or streaks look on the terrain is for the layer's own issue.
