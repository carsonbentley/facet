# Conditions job

Makes the snow and the wind the page draws: one small grid for the whole box for each layer and moment, and the index that lists them. Snow is new once a day and wind every hour, and each day's wind gets a summary that is kept for good. What the snow is and where it comes from is in [ADR 006](../../docs/adr/006-snow-model.md), the same for wind in [ADR 029](../../docs/adr/029-wind-source-and-hours-kept.md), how a moment is named and listed in [ADR 014](../../docs/adr/014-time-model.md), and what the files hold in [ADR 028](../../docs/adr/028-conditions-snapshot-format.md).

| File | What it is |
| --- | --- |
| `conditions.py` | The job. Looks in the index for the last seven days of snow and the last 48 hours of wind, makes what it lacks, and writes those folders and the new index |
| `snodas.py` | Reads a day of SNODAS and blends it onto the snapshot grid. The three snow layers and their units are listed here |
| `hrrr.py` | Reads an hour of the HRRR model's wind from NOAA's archive, three fields by their byte ranges, and turns it onto the terrain's grid |
| `wind.py` | The hourly wind: which hours a run looks at, the three grids of a snapshot and its description, and the 30 days the index lists |
| `wind_day.py` | The summary of a day's wind: which days are due, the four grids worked out from the 24 published hours, and its description |
| `station_wind.py` | The day's comparison of the model's wind with each weather service station, written into the summary |
| `snapshot_grid.py` | The grid, 97 by 247 samples 500 m apart, and the `grid.bin` file in its two versions: one grid (`FCG1`) or several (`FCG2`), each packed as a terrain tile is |
| `snapshot_index.py` | The index: adding a snapshot, pointing an entry at a correction, letting old hours leave, and refusing an index that would drop anything else |
| `site_check.py` | The day's comparison of the depth grid with each SNOTEL site |
| `cleanup.py` | Not part of the job. Lists the folders the index does not name, and deletes them only when a person asks ([Cleaning up](#cleaning-up)) |
| `fake_snodas.py`, `test_*.py` | A stand-in SNODAS day and the tests, with no network and no GRIB library. They run in CI |

The job is [`.github/workflows/conditions.yml`](../../.github/workflows/conditions.yml), asked for every hour. GitHub starts it every few hours in practice, which is why each run catches up.

- **Snow.** SNODAS posts a day at about 14:00 UTC, for 06:00 UTC that morning. The first run after that makes the day. The later runs find the day in the index and fetch nothing.
- **Wind.** The HRRR model's run for an hour is in NOAA's archive 50 to 55 minutes after it. A run makes every hour of the last 48 that the index does not list, so the newest wind is as old as the last run plus about an hour.
- **The day's wind.** The hours leave the index after 30 days, so each day gets a summary that stays: the layer `wind-day`, for 06:00 UTC, made from the 24 hourly snapshots that end with that hour. Those are the same 24 hours as the day's new snow. The run that publishes the 06:00 hour, usually between 07:00 and 10:00 UTC, makes it. It reads the day's hours back from the bucket as they were published, 24 reads, and does not fetch the model again, so the summary is the mean of exactly what the slider showed. Then it asks the weather service for each station's day and writes the model's difference from every one into the summary.

What a run made goes to [the upload guard](../publish/README.md), which adds it to the bucket under `conditions/`. A run that made nothing uploads nothing.

The page reads these files in `client/src/conditions/`: the index once, then the grid of each day the time slider stops on ([the snow depth layer](../../docs/architecture/renderer/layers.md#the-snow-depth-layer)).

## Run it

```sh
pip install -r pipeline/conditions/requirements.txt
python pipeline/conditions/conditions.py --out conditions                    # seven days of snow and 48 hours of wind, from an empty index
python pipeline/conditions/conditions.py --out conditions --no-wind          # the snow alone
python pipeline/conditions/conditions.py --out conditions --day 2026-12-19   # one day of snow, and no wind
python pipeline/conditions/conditions.py --out conditions --since 2026-10-01 --most 10   # fill in: the ten oldest days the index lacks
python -m pytest pipeline/conditions
```

From an empty index that is seven downloads of 17 MB and 48 hours of 6 MB each, about a minute for the wind. Reading the model's files needs ecCodes, ECMWF's GRIB library, which `pip` installs with its Python package. The tests do not need it.

This only writes files on your machine. Uploading is the guard's job, and the workflow's. `--from-bucket` reads the index the bucket holds now and needs the bucket's keys; `--index` reads one from a file.

## What a run writes

```
conditions/
  index.json
  snow-depth/2026/12/20/0600/grid.bin        15.8 kB
  snow-depth/2026/12/20/0600/snapshot.json
  snow-water/2026/12/20/0600/grid.bin        10.5 kB
  snow-water/2026/12/20/0600/snapshot.json
  new-snow/2026/12/20/0600/grid.bin          28 bytes on a day with no snowfall
  new-snow/2026/12/20/0600/snapshot.json
  wind/2026/12/23/1700/grid.bin              16.0 kB
  wind/2026/12/23/1700/snapshot.json
  wind/2026/12/23/1800/grid.bin              15.5 kB
  wind/2026/12/23/1800/snapshot.json
  wind-day/2026/12/24/0600/grid.bin          20.9 kB
  wind-day/2026/12/24/0600/snapshot.json     15.9 kB, most of it the stations
```

Only the folders made by this run are there, beside an index that lists every snow snapshot and every day's summary of the wind there has ever been, and the last 30 days of hours of wind. The sizes are those of 2026-12-20 for snow, 2026-12-23 for wind and 2026-12-24 for its summary.

- **`grid.bin`** is all the page needs to draw a layer. Eight bytes of header (`FCG1`, columns, rows), then the samples packed as a terrain tile's are, then brotli. 65,535 means no value, which here is Utah Lake and Farmington Bay.
- **A wind `grid.bin`** holds three grids in one file: the wind's part to the east, its part to the north, and the gust, in tenths of a metre a second. Ten bytes of header (`FCG2`, columns, rows, how many grids), then each grid packed as the one above, then brotli. A part can be negative, so it is stored with 30,000 added: 29,950 is 5 m/s to the west. East and north are those of the terrain's grid, not the compass's or the model's. The page blends the parts between samples and works out speed and direction afterwards.
- **A `wind-day` `grid.bin`** is the same kind of file with four grids: the mean wind's part to the east and to the north, the mean speed, and the strongest gust. The mean of the parts is where the air went over the day, and the mean speed is how hard it blew. A wind that blew as hard from the west as from the east has no mean part and a great mean speed, which is why both are there. Its `snapshot.json` says under `hours` how many of the 24 went in and which did not, and holds `stationCheck`: for every weather service station, how many hours it reported, its mean speed over those hours, the model's mean speed at the same hours at the sample nearest the station, and each one's strongest gust of the day. A station that gave no wind is listed with nothing beside it.
- **`snapshot.json`** says what the grid is: its three times, its place and spacing, its unit, its least and greatest value, the SNODAS file it came from and how the data center asks to be cited. For snow depth it also holds `siteCheck`: for every SNOTEL site, the depth of the cell the site stands in and the depth the site itself read at that hour. For wind it names the model run, and under `grids` gives each grid's name, what was added to it, and its least and greatest value with that taken off again.
- **`index.json`** lists each layer's snapshots oldest first, each with its three times and its folder, counted from the index's own folder.

## What it does when something is wrong

- **A day SNODAS has not posted, or a file that will not read, is a gap.** The run says so and goes on. The next run looks at the same seven days and tries again. A gap older than a week is filled by naming the days.
- **A long gap is filled in a few days at a time.** `--since 2026-10-01` walks every day from that one to today, makes the oldest ten the index lacks, and says how many are left. The same command again goes on from there, so nobody keeps a list of days. A day SNODAS does not have is passed over and does not count against the ten. It makes no wind. In the workflow it is the `since` input of a run started by hand, with `most` for how many days, 30 at the most. The season from 2026-10-01 to the job's first day, 74 days, was made this way on 2026-12-24 in eight uploads.
- **An hour of wind the archive does not hold, or cannot give, is a gap too.** Every run tries it again for two days. After that it is left out, and the slider steps over it. Nothing the model's reader does can hold the snow back: the wind is made after the snow, and any failure in an hour is that hour's alone.
- **A day's summary waits for its hours, but not for ever.** It is made when the index lists all 24. If some never came, it is made a day after its moment from the hours there are, and says how many. A day with no hour gets none. Any day with an hour still in the index is looked at, so a week of missed runs mends itself, three summaries a run, oldest first. A summary is made once: an hour that turns up later does not change it.
- **The stations are a note on the summary, and cannot hold it up.** Each station is one request, about a second, and a station the weather service has nothing for is passed over. After five stations in a row without an answer, or six minutes, the rest are not asked. A summary with no station to compare goes out without the check, as a day of snow does without SNOTEL. `--no-stations` leaves the asking out.
- **Hours of wind leave the index after 30 days.** Only the listing goes. The folders stay in the bucket until a person removes them with [the cleanup script](#cleaning-up), and an hour that was removed can be made again from NOAA's archive.
- **SNOTEL not answering does not hold a snapshot back.** The service is asked three times, since it answers with an error now and then. After that the depth snapshot goes out without its site check, and it is not made again.
- **An index that would list fewer snapshots than the last is never written.** The run fails instead, loudly. Losing the index would take every snapshot off the page. Hours of wind that have reached 30 days are the one thing allowed to go, and a newer hour that is missing still stops the run.
- **A day made again is a correction.** `--day 2026-12-19 --remake` writes `0600-r2/` and points the index's entry at it. The old folder is left where it is.
- **The folder has a ceiling, and a warning at half of it.** The upload is refused if `conditions/` would pass 500 MB or 30,000 files. Snow alone would take more than ten years to get there. Wind adds 48 files a day, so if nobody ever cleans up, the file ceiling is about eighteen months away. Past 15,000 files or 250 MB the guard puts a warning on every run's page in GitHub, which is about nine months before the ceiling.

## Cleaning up

The job only ever adds. Three things are left behind under `conditions/`, and `cleanup.py` lists them:

| The listing says | What it is | When it left the index |
| --- | --- | --- |
| replaced by a correction | The first folder of a day or hour that was made again. The index points at `…-r2/` | When the correction was made: the `made` time of the entry that took its place |
| older than the index lists | An hour of wind past the 30 days | With the first index written after the hour turned 30 days old |
| never named by the index | What a run leaves when it dies before it sends the index. A run that is uploading right now looks the same | Never in it. The listing gives the time its newest file was written |

The bucket keeps no old copies of the index, so "when" is worked out from the index as it is now. A run stamps what it makes and the index it writes with the same time, so every `made` time in the index is a moment at which an index was certainly written. For each folder the script finds the first of those moments at which the folder was already out. The folder cannot have left later than that, so the wait below is never cut short.

It runs as the workflow [`conditions-cleanup.yml`](../../.github/workflows/conditions-cleanup.yml), because the bucket's keys are only in the repository's secrets. In GitHub: Actions, "Conditions cleanup", "Run workflow".

- **Left as it is, the run lists and deletes nothing.** The run's page shows the count and the size, and its log has a line for each folder, saying whether it could be deleted yet.
- **To delete, type the word `delete` into the form.** Only folders that have been out of the index for a day go. A page reads the index once when it opens, so a page left open overnight still holds yesterday's, and must not be pointed at a file that has gone.
- **Folders the index never named need the second box ticked as well,** and go only once their newest file is a day old. They are the one kind the script cannot date, so they are never taken along by default.
- **No schedule starts it.** A pull request that changes the script starts a run that lists. A pull request has no form, so it cannot ask for a delete.

What it will not do, whatever it is asked:

- **Touch anything outside `conditions/`.** It lists that one folder, and refuses to go on if the listing answers with a key from anywhere else. Before the first file is deleted every key is checked again: it must be a file inside a folder under `conditions/`, and inside the folder it was listed with.
- **Touch the index, or a folder the index names.**
- **Go on without a good index.** With no index, one that will not read, or one that lists nothing, every folder would look unlisted. It stops.
- **Delete when the index names a folder the listing did not find.** Then one of the two is wrong, and a listing cut short is exactly what would make a full folder look like litter.
- **Write.** It puts no file in the bucket, not even a line in the upload guard's ledger. A listing costs one listing request for each thousand files and one read. Deleting is free on R2.

If a delete stops half-way, it says at which file. Starting it again deletes the rest.

Run on 2026-12-25 against the real bucket, listing only: 701 files and 3.3 MB under `conditions/`, 350 folders, every one named by the index. There was nothing to clean up, and nothing has been deleted yet. The first hours of wind reach 30 days on 2027-01-20.

A run that publishes costs about forty of the month's million free write operations for the guard's listing of the bucket and its ledger, and one more for each file. If GitHub started every hourly run, that would be about 35,000 a month. A run with nothing new costs one read.
