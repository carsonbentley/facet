# Mosaic stage

The first stage of the terrain pipeline: one elevation grid for an area, built from the lidar sources the [survey](../sources/wasatch.json) found. How it works and what it measured are in [the mosaic page](../../docs/architecture/pipelines/terrain-mosaic.md).

| File | What it is |
| --- | --- |
| `mosaic.py` | The command. Reads the area from each source, fills it newest first, measures seams and overlaps |
| `core.py` | The arithmetic, with no file reading in it |
| `test_core.py` | Tests for the arithmetic. They run in CI |
| `preview.py` | Draws a mosaic as a shaded picture tinted by source |
| [`results/alta-seam.json`](results/alta-seam.json) | The report from the test area |
| `data/` | Output folders. Ignored by git |

## Run it

From the repository root:

```sh
python -m venv .venv
.venv/bin/pip install -r pipeline/mosaic/requirements.txt
.venv/bin/python pipeline/mosaic/mosaic.py
.venv/bin/python -m pytest pipeline/mosaic
```

With no arguments it builds the test area, a 4 km square at Alta, in a few seconds. It needs a network connection, because it reads the USGS files directly. Name another area with `--west`, `--south`, `--east` and `--north` in UTM meters and `--name` for its folder.
