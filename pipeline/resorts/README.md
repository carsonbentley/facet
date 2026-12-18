# Resort pipeline

Pulls every resort's runs and lifts from OpenStreetMap and puts them on the terrain's grid. The write-up, with the counts, is [docs/architecture/pipelines/resort-runs.md](../../docs/architecture/pipelines/resort-runs.md). How OpenStreetMap's data is kept apart from Facet's own is [ADR 017](../../docs/adr/017-openstreetmap-data-kept-apart.md).

| File | What it is |
| --- | --- |
| `resort_core.py` | The arithmetic: which ways are runs and lifts, their lines in grid meters, and which resort each belongs to. No network and no files |
| `runs.py` | The command. Asks OpenStreetMap, builds, and writes the two files below |
| `run_stats.py` | What the terrain says about a run: fall, pitch, slope, aspect, whole and in 100 m pieces. No files |
| `terrain.py` | The height of the ground at a place, read from a published tile pyramid |
| `stats.py` | The command that measures every run and lift and writes the measurements into the runs file |
| `test_*.py` | Tests for all of the above. They run in CI |
| `results/runs-report.json` | Counts and lengths for each resort. Holds none of OpenStreetMap's lines |

## Run it

```sh
python pipeline/resorts/runs.py
python pipeline/resorts/runs.py --osm saved-answer.json   # build from a saved answer
python pipeline/resorts/stats.py --terrain client/public/tiles/alta-dev/   # measure against a pyramid
python -m pytest pipeline/resorts
```

`runs.py` is standard library only. `stats.py` needs `pipeline/resorts/requirements.txt`. `runs.py` writes `pipeline/resorts/data/runs.json`, about 1 MB, which is OpenStreetMap's data under the ODbL and is not kept in the repository.

To publish the file for the page, start the "Publish runs and lifts" workflow (`.github/workflows/publish-resorts.yml`). It is a dry run unless told to upload.

Runs and lifts © OpenStreetMap contributors.
