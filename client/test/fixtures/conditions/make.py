"""Makes the conditions fixture of the client tests with the pipeline's own packing.

    python client/test/fixtures/conditions/make.py

Three days of a made-up snow depth on a grid of 17 columns by 42 rows,
samples 3 km apart from edge to edge of the box, with
the 20th left out so that the index has a gap, and one sample with no
value. The grids are written as the page receives them from the Worker:
FCG1 bytes with brotli already taken off. The values are
(row * 17 + column) * 5 plus the day of the month, which
test/conditions.test.mjs knows.

And three hours of a made-up wind on the same grid, with two hours left
out between the second and the third. Each is an FCG2 file of three
grids: the part to the east, 30,000 + (column - 8) * 10, the part to the
north, 30,000 - (row - 20) * 5, and the gust, row * 17 + column plus the
hour, which test/wind.test.mjs knows.
"""

import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[3] / "pipeline" / "conditions"))

from snapshot_grid import NO_VALUE, pack, pack_many  # noqa: E402

COLUMNS, ROWS = 17, 42
DAYS = [18, 19, 21]

snapshots = []
for day in DAYS:
    stored = (np.arange(ROWS * COLUMNS, dtype=np.uint16).reshape(ROWS, COLUMNS) * 5 + day).astype(
        np.uint16
    )
    stored[3, 2] = NO_VALUE
    folder = f"snow-depth/2026/12/{day}/0600"
    (HERE / folder).mkdir(parents=True, exist_ok=True)
    (HERE / folder / "grid.bin").write_bytes(pack(stored))
    moment = f"2026-12-{day}T06:00:00Z"
    snapshots.append(
        {"for": moment, "made": "2026-12-21T15:30:00Z", "newestInput": moment, "folder": folder}
    )

HOURS = [15, 16, 19]
row, column = np.mgrid[0:ROWS, 0:COLUMNS]
hours = []
for hour in HOURS:
    grids = [
        (30_000 + (column - 8) * 10).astype(np.uint16),
        (30_000 - (row - 20) * 5).astype(np.uint16),
        (row * COLUMNS + column + hour).astype(np.uint16),
    ]
    folder = f"wind/2026/12/21/{hour}00"
    (HERE / folder).mkdir(parents=True, exist_ok=True)
    (HERE / folder / "grid.bin").write_bytes(pack_many(grids))
    moment = f"2026-12-21T{hour}:00:00Z"
    hours.append(
        {"for": moment, "made": "2026-12-21T20:30:00Z", "newestInput": moment, "folder": folder}
    )

index = {
    "format": "facet-conditions-index/1",
    "made": "2026-12-21T20:30:00Z",
    "layers": {
        "snow-depth": {"unit": "mm of snow", "snapshots": snapshots},
        "wind": {"unit": "0.1 m/s, parts stored plus 30,000", "snapshots": hours},
    },
}
(HERE / "index.json").write_text(json.dumps(index, indent=1) + "\n")
