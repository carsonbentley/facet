# Horizon bake

Works out how high the skyline stands around every place of the terrain and writes it as one file for each terrain tile from level 2 up. The page reads the files to draw ground in the shade of other ground, and the scoring job will sum them into hours of sun. The decision is [ADR 015](../../docs/adr/015-shadows-from-horizon-maps.md). How the bake works, the file's bytes and what the first bake measured are in [the horizons page](../../docs/architecture/pipelines/horizons.md).

| File | What it is |
| --- | --- |
| `walk.py` | The walk from a place toward a direction that finds the skyline, over a ladder of terrain levels. Compiled by numba when it is installed, plain Python when it is not |
| `horizon_file.py` | The FHZ1 file: its header, its packing and its decoder, with no file reading in it |
| `bake.py` | The command. Reads a published terrain's 4 m level, walks from every place 16 m apart, cuts and compresses a file for every tile, reads each back, and writes the manifest and the report |
| `test_*.py` | Tests for all three, on small made-up ground. They run in CI without numba |
| [`results/wasatch-2-1/`](results/wasatch-2-1/manifest.json) | The manifest and the report of the first bake of the whole range. The files are 0.28 GB and are not in the repository |
| `data/` | Output. Ignored by git |

## Run it

From the repository root:

```sh
python -m venv .venv
.venv/bin/pip install -r pipeline/horizons/requirements.txt
.venv/bin/python pipeline/horizons/bake.py --version alta-test --terrain client/public/tiles/alta-dev/
.venv/bin/python -m pytest pipeline/horizons
```

That bakes the Alta test area served with the page, 18 files, in a few seconds. For the whole range, name the published terrain:

```sh
.venv/bin/python pipeline/horizons/bake.py --version wasatch-2-1 \
    --terrain https://facet-tiles.carsonbentley7.workers.dev/terrain/wasatch-2/
```

It reads 1,464 terrain tiles through the tile Worker, which is 1,464 of the 100,000 requests a day the free plan answers, and takes about 23 minutes on four processors and 4.5 GB of memory. Do not point it at a finer level to see what happens: level 0 is 22,654 requests.

## Publishing

Only the "Publish horizons" workflow uploads, through [`pipeline/publish/publish.py`](../publish/README.md). Start it by hand from the Actions tab. It is a dry run unless "Upload for real" is ticked. A new terrain version, or a change to the walk or the file, needs a new version name: published files never change.
