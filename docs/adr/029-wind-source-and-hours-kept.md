# ADR 029: Where wind comes from, and how many hours of it are kept

- **Status:** Accepted
- **Date:** 2026-12-22
- **Needed by:** M6

## Context

Snow reaches the map once a day ([ADR 006](006-snow-model.md)). Wind is the first layer that is new every hour, and three things about it were left open by the records before this one.

- **Where it comes from.** There are two candidates. One is HRRR, NOAA's hourly weather model, whose files stay in a public archive. The other is the hundred stations the weather archive already pulls ([ADR 024](024-weather-archive.md)), blended into a field.
- **What a wind snapshot holds.** [ADR 028](028-conditions-snapshot-format.md) settled the grid, 97 by 247 samples 500 m apart, and a file that holds one number for each sample. Wind is a speed, a direction and a gust.
- **How many hours are kept.** ADR 028 found that hourly wind kept for good would pass the ceiling of 30,000 files for all conditions in its second winter, and left the rule to this record. No scheduled job deletes anything; that is a rule of [the free-tier budget](../architecture/pipelines/free-tier-budget.md).

What the wind is for decides how good it must be. The map shows it as a layer in M6. The powder score of M8 asks how hard it blew since the last snowfall, and the wind-loading layer of M9 asks from which side. Both look back days, not months. The modelled snowpack of M11 reads the model's own files for the whole season and needs nothing from this layer.

Everything below was [measured on 72 real hours](../benchmarks/wind-source.md), 2026-12-19 to 12-21, the last of them a windy day.

## Options considered

Where the wind comes from:

1. **The model, as it is.** HRRR's wind 10 m above the ground and its gust, from the analysis of each hour's run. It covers every sample of the box every hour, with direction and gust. Its cells are 3 km wide: 656 in the box. Against 58 stations it read about right on high open ground as a group, 3 to 6 m/s too low on the three summits, and 5 to 9 m/s too high in trees and on canyon floors.
2. **The stations, blended.** Real readings. 58 stations gave wind and 7 of them stand at or above 3,000 m, nearly all at resorts and roads. Each high station guessed from the others came out 3.4 m/s too low, since a summit's neighbours are the base areas below it. Away from the resorts there is nothing to blend. Most of these stations reach the weather service through MesoWest, which stops showing current data after 2026-12-31, and nobody has said whether they keep flowing.
3. **The model, bent to fit the stations.** Each hour's model field shifted until it agrees with the stations. Seven high stations would set the correction for every ridge in 5,900 square kilometres, and the map would show a number that neither NOAA nor a mast stands behind. ADR 006 refused the same thing for snow.
4. **The model's wind 80 m above the ground,** on the thought that a ridge stands above the model's smoothed ground. Measured: 4.5 m/s too high at the high stations.

What a snapshot holds:

1. **Two parts and the gust, in one file.** The wind's part to the east and its part to the north on the terrain's grid, and the gust. 17 kB an hour. The page blends parts between samples as it blends snow, and works out speed and direction afterwards.
2. **Speed, direction in degrees and gust.** What a person reads. 20 kB, and wrong on the page: a sample at 350 degrees blended with one at 10 gives 180, a north wind drawn as a south wind. 25,965 pairs of neighbouring samples in the 72 hours lay either side of north.
3. **A layer for each number,** as snow has, each with its own folder and description. The same bytes in three times the files: 52,560 a year.

How many hours are kept:

1. **Every hour, for good.** 17,520 files and 147 MB a year. With the snow layers beside it the file ceiling is reached in eighteen months, and then every conditions layer stops.
2. **A month of hours, and nothing older.** Old wind can always be made again from NOAA's archive. The page could not say how windy a day in November was without fetching the model again.
3. **A month of hours, then one hour a day.** ADR 028's leaning. One hour says little about a day: the gust that stripped a ridge at 3 in the morning is not in the snapshot for noon.
4. **A month of hours, and a snapshot for each day that is kept for good.** The day's mean wind, mean speed and strongest gust, 21 to 23 kB a day and 8 MB a year.

## Decision

Wind on the map is the HRRR model's, as it is (option 1), labelled as a model's wind. A snapshot holds the wind's two parts and the gust in one file. Every hour of the last 30 days is listed, and every day has a summary that is kept for good.

**The source.** For each hour the job reads the analysis of that hour's HRRR run from NOAA's archive, `noaa-hrrr-bdp-pds`, the same place ADR 024 leaves the model's files. It reads the file's index and fetches three fields by their byte ranges: the wind 10 m above the ground, east and north, and the gust at the surface. That is 6 MB of a 150 MB file. An hour's file is in the archive 50 to 55 minutes after the hour.

**The model's wind is turned onto the terrain's grid.** HRRR gives wind along its own grid, whose north is 8.4 degrees from the terrain grid's in the middle of the box. The job turns each wind before it blends the four model cells around a sample. On the page "to the north" then means up the terrain's grid, like everything else ([ADR 009](009-projection-and-grid.md)).

**Nothing is corrected.** The map says what this is: a model's wind for cells 3 km wide, so a summit blows harder than shown and the trees are calmer. The stations are drawn as points with their own readings when the layer for station points exists ([issue 146](https://github.com/carsonbentley/facet/issues/146) builds the first, for snow). Once a day the job writes the model's difference from every station that reported into that day's summary, as ADR 006 does for snow.

**The layer and its file.** The layer is `wind`, a snapshot for every hour, in `conditions/wind/<year>/<month>/<day>/<hour>00/` as [ADR 014](014-time-model.md) lays down. Its `grid.bin` is a second version of ADR 028's format that holds several grids:

    bytes 0-3   the ASCII letters FCG2
    bytes 4-5   columns: uint16, little-endian
    bytes 6-7   rows: uint16, little-endian
    bytes 8-9   grids: uint16, little-endian

Then each grid in turn, packed exactly as the one grid of an `FCG1` file is, and the whole file compressed with brotli. For `wind` there are three, in this order:

| Grid | A stored unit is | Stored as |
| --- | --- | --- |
| The wind's part to the east | 0.1 m/s | the number plus 30,000 |
| The wind's part to the north | 0.1 m/s | the number plus 30,000 |
| Gust | 0.1 m/s | the number |

The model's own files step by a sixteenth of a metre a second, so a tenth loses nothing. 65,535 means no value, as before. `snapshot.json` is ADR 028's, with the model run it was made from. The snow layers keep `FCG1`.

**The index lists 30 days of hours.** When the job adds an hour to `conditions/index.json` it leaves out the hours of `wind` that are more than 30 days old. Their folders stay where they are. That is 720 hours on the slider, which covers the days the score and the wind-loading layer look back over.

**A summary of each day is kept for good.** The layer is `wind-day`, a snapshot for 06:00 UTC that covers the 24 hours before it. Those are the same 24 hours as that day's new snow from SNODAS, so the score can set a day's snowfall beside the wind that moved it. It is an `FCG2` file of four grids: the mean wind's part to the east and to the north, the mean speed, and the strongest gust. The job makes it when the 24 hours are all published, or after a further day if some never came, from the hours it has, and says in `snapshot.json` how many.

**Cleaning up is by hand, and the job says when.** Hours that have left the index are deleted by a person with the cleanup script of [issue 144](https://github.com/carsonbentley/facet/issues/144), which already has to wait a day after a folder leaves the index. The job writes a warning into its run summary when `conditions/` passes half of its ceiling of 500 MB and 30,000 files. Left alone, that is after about nine months.

**A late or missing hour is a gap.** A run publishes every hour since the last one it published, up to two days back, so a run that GitHub starts late catches up. An hour whose file is not in the archive is tried again by later runs for those two days and then left out. The run never fails for it (ADR 019).

The source, the three grids, the 30 days and the daily summary were chosen when this record was written, on the measurements above. Carson asked on 2026-12-17 that the project never pass the free plan.

## Consequences

- **The wind covers the backcountry.** Every sample has a wind every hour, with a direction, including the ranges where no mast stands. That is what the wind-loading layer of M9 needs.
- **It is not the wind at a spot, and the page must say so.** The legend names the model and its 3 km. Someone who reads 8 m/s on Mount Baldy should expect 12. The station points beside it are the correction, shown and not applied.
- **The page gets a second kind of grid file.** The tile code that reads `FCG1` learns `FCG2`: the same unpacking, run once for each grid. The layer contract's grid for the whole box becomes a texture with more than one number at a sample. That is the wind layer's issue.
- **One request for an hour.** A visitor who drags the slider across a day of wind fetches 24 files, 0.4 MB, once.
- **The job needs a reader for the model's files.** HRRR's gust is packed in a way only a full GRIB library reads; its 10 m wind happens to be packed simply. The job uses ecCodes, ECMWF's library, under the Apache license, a 9 MB install. The tests hand the job arrays and do not need it, so the pipeline's checks stay as they are.
- **The job downloads 143 MB a day from NOAA,** on GitHub's runners, at no cost to anyone's allowance. It uploads 0.4 MB.
- **The index's safety check changes.** ADR 014 has the job refuse a new index that lists fewer snapshots than the last. Hours of `wind` leaving at 30 days are now expected, and the check has to tell those from a loss.
- **Files pile up until someone cleans.** 48 a day. Cleaned twice a year, `conditions/` holds about 10,000 wind files at its fullest and the summaries and snow add 2,900 a year. If nobody ever cleans, the ceiling stops the job, and the snow layers with it, after about eighteen months. The warning at half comes nine months before that.
- **The cleanup script was built on 2026-12-25** ([issue 144](https://github.com/carsonbentley/facet/issues/144)). [How it is used](../../pipeline/conditions/README.md#cleaning-up). It works out when an hour left the index from the times in the index itself, since the bucket keeps no old index. Its first listing of the real bucket found nothing out of the index: the oldest hour of wind reaches 30 days on 2027-01-20.
- **Old hours can be had again.** NOAA's archive holds every run of the model, back past the start of this season. An hour that was cleaned up can be made again by the same job, which is why deleting it is safe.
- **The newest wind is often a few hours old.** GitHub starts this repository's hourly jobs every few hours. The page shows each snapshot's time, as ADR 014 asks.
- **The model may be replaced.** NOAA put its successor, RRFS, into operation on 2026-11-03 ([service change notice 26-48](https://www.weather.gov/media/notification/pdf_2026/scn26-048_Updated_RRFS_and_REFS_Implementation.aaf.pdf)) and has not announced an end for HRRR, which was still publishing every hour on 2026-12-22. If HRRR stops, a snapshot's description already names its source, and the change is a new reader in the job, not a new file for the page.
- **No forecast yet.** Each HRRR run also looks 18 hours ahead. ADR 014 has room for forecast snapshots, and this record builds none.
- **Reversing it is cheap.** The source is one function in the job. A blend of stations, or a corrected field, would be published in the same file under the same layer name with a different source in its description. Revisit if the stations are still flowing in January and a finer wind model for the box looks worth running, if the daily check shows the model drifting from the ridges, or if cleaning by hand turns into a chore.
