"""Makes the conditions fixture of the client tests with the pipeline's own packing.

    python client/test/fixtures/conditions/make.py

Three days of a made-up snow depth on a grid of 17 columns by 42 rows,
samples 3 km apart from edge to edge of the box, with
the 20th left out so that the index has a gap, and one sample with no
value. The grids are written as the page receives them from the Worker:
FCG1 bytes with brotli already taken off. The values are
(row * 17 + column) * 5 plus the day of the month, which
test/conditions.test.mjs knows.
"""

import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[3] / "pipeline" / "conditions"))

from snapshot_grid import NO_VALUE, pack  # noqa: E402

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

index = {
    "format": "facet-conditions-index/1",
    "made": "2026-12-21T15:30:00Z",
    "layers": {"snow-depth": {"unit": "mm of snow", "snapshots": snapshots}},
}
(HERE / "index.json").write_text(json.dumps(index, indent=1) + "\n")
