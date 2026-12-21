# Conditions job

Makes the snow the page draws: one small grid for the whole box for each layer and day, and the index that lists them. What the snow is and where it comes from is in [ADR 006](../../docs/adr/006-snow-model.md), how a moment is named and listed in [ADR 014](../../docs/adr/014-time-model.md), and what the files hold in [ADR 028](../../docs/adr/028-conditions-snapshot-format.md).

| File | What it is |
| --- | --- |
| `conditions.py` | The job. Looks in the index for the last seven days, fetches the SNODAS file of each day it lacks, and writes that day's folders and the new index |
| `snodas.py` | Reads a day of SNODAS and blends it onto the snapshot grid. The three layers and their units are listed here |
| `snapshot_grid.py` | The grid, 97 by 247 samples 500 m apart, and the `grid.bin` file: the terrain tile's packing under a header of its own |
| `snapshot_index.py` | The index: adding a snapshot, pointing an entry at a correction, and refusing an index that would drop one |
| `site_check.py` | The day's comparison of the depth grid with each SNOTEL site |
| `fake_snodas.py`, `test_*.py` | A stand-in SNODAS day and the tests, with no network. They run in CI |

The job is [`.github/workflows/conditions.yml`](../../.github/workflows/conditions.yml), asked for four times a day. SNODAS posts a day at about 14:00 UTC, for 06:00 UTC that morning. The first run after that makes the day and hands the folder to [the upload guard](../publish/README.md), which adds it to the bucket under `conditions/`. The later runs find the day in the index, fetch nothing and upload nothing.

The page reads these files in `client/src/conditions/`: the index once, then the grid of each day the time slider stops on ([the snow depth layer](../../docs/architecture/renderer/layers.md#the-snow-depth-layer)).

## Run it

```sh
pip install -r pipeline/conditions/requirements.txt
python pipeline/conditions/conditions.py --out conditions                    # the last seven days, from an empty index
python pipeline/conditions/conditions.py --out conditions --day 2026-12-19   # one day
python -m pytest pipeline/conditions
```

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
```

Only the folders made by this run are there, beside an index that lists every snapshot there has ever been. The sizes are those of 2026-12-20.

- **`grid.bin`** is all the page needs to draw a layer. Eight bytes of header (`FCG1`, columns, rows), then the samples packed as a terrain tile's are, then brotli. 65,535 means no value, which here is Utah Lake and Farmington Bay.
- **`snapshot.json`** says what the grid is: its three times, its place and spacing, its unit, its least and greatest value, the SNODAS file it came from and how the data center asks to be cited. For snow depth it also holds `siteCheck`: for every SNOTEL site, the depth of the cell the site stands in and the depth the site itself read at that hour.
- **`index.json`** lists each layer's snapshots oldest first, each with its three times and its folder, counted from the index's own folder.

## What it does when something is wrong

- **A day SNODAS has not posted, or a file that will not read, is a gap.** The run says so and goes on. The next run looks at the same seven days and tries again. A gap older than a week is filled by naming the days.
- **SNOTEL not answering does not hold a snapshot back.** The depth snapshot goes out without its site check.
- **An index that would list fewer snapshots than the last is never written.** The run fails instead, loudly. Losing the index would take every snapshot off the page.
- **A day made again is a correction.** `--day 2026-12-19 --remake` writes `0600-r2/` and points the index's entry at it. The old folder is left where it is.
- **The folder has a ceiling.** The upload is refused if `conditions/` would pass 500 MB or 30,000 files. At 26 to 44 kB a day that is more than ten years away.

A run that publishes a day costs about fifty of the month's million free write operations, most of them the guard's listing of the bucket. A run with nothing new costs one read.
