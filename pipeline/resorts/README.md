# Resort pipeline

Pulls every resort's runs and lifts from OpenStreetMap and puts them on the terrain's grid. The write-up, with the counts, is [docs/architecture/pipelines/resort-runs.md](../../docs/architecture/pipelines/resort-runs.md). How OpenStreetMap's data is kept apart from Facet's own is [ADR 017](../../docs/adr/017-openstreetmap-data-kept-apart.md).

| File | What it is |
| --- | --- |
| `resort_core.py` | The arithmetic: which ways are runs and lifts, their lines in grid meters, and which resort each belongs to. No network and no files |
| `runs.py` | The command. Asks OpenStreetMap, builds, and writes the two files below |
| `test_resort_core.py` | Tests for the arithmetic. They run in CI |
| `results/runs-report.json` | Counts and lengths for each resort. Holds none of OpenStreetMap's lines |

## Run it

```sh
python pipeline/resorts/runs.py
python pipeline/resorts/runs.py --osm saved-answer.json   # build from a saved answer
python -m pytest pipeline/resorts
```

Standard library only. It writes `pipeline/resorts/data/runs.json`, about 1 MB, which is OpenStreetMap's data under the ODbL and is not kept in the repository.

To publish the file for the page, start the "Publish runs and lifts" workflow (`.github/workflows/publish-resorts.yml`). It is a dry run unless told to upload.

Runs and lifts © OpenStreetMap contributors.
