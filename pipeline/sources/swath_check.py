#!/usr/bin/env python3
"""Check the flight days against the point clouds, and measure snow where a spot was flown twice.

flight_dates.py takes the day each part of the box was flown from the
contractor's swath outlines. This script checks that against the survey's
own point cloud, one 1 km tile at a time, and uses the same points to
measure how deep the snow was.

1. Every point carries the time it was measured and the number of the swath
   it belongs to. For each swath in the tile, the script checks that the
   contractor's record has it and that the points' times fall inside the
   record's start and end. It then lists the days the tile's ground points
   were measured on, beside the days the swath outlines give for the tile.
2. Where ground points from an early flight and from a July flight fall in
   the same 2 m square, the early ones are compared with the July ones.
   Squares the satellite saw as snow on June 1 are reported apart from
   squares it saw as bare. The bare squares are the control: they should
   differ by nothing. On the snow squares the difference is the snow depth
   on the day of the early flight.

Run flight_dates.py first, then name tiles as USGS does (12TVL4203 is the
square kilometer whose south-west corner is 442,000 E and 4,503,000 N):

    .venv/bin/python pipeline/sources/swath_check.py 12TVL4203

A tile is 70 to 270 MB and the USGS server sends about 0.1 MB a second, so
each one takes 10 to 45 minutes to download. They are kept in
pipeline/sources/data/. Results are added to swath-check-2020.json.
"""

from __future__ import annotations

import argparse
import json
import subprocess
from pathlib import Path

import laspy
import numpy as np

from flight_dates import (
    DATA,
    FINE,
    HERE,
    SURVEY,
    WORK_UNIT,
    flown_by_day,
    local_day,
    read_swaths,
)

TILES_URL = (
    "https://rockyweb.usgs.gov/vdelivery/Datasets/Staged/Elevation/LPC/Projects/"
    f"{SURVEY}/{WORK_UNIT}/LAZ/USGS_LPC_{SURVEY}_"
)
GROUND = 2  # the class of a point the contractor judged to be bare earth
SQUARE = 2  # meters, the squares in which two flights are compared
ENOUGH = 3  # ground points a flight needs in a square for its height to count
SNOW_SCENE = "20200601"
RESULT = HERE / "swath-check-2020.json"


def corner(tile: str) -> tuple[int, int]:
    """The south-west corner of a tile, from its name."""
    if not (len(tile) == 9 and tile.startswith("12TV") and tile[4] in "KL"):
        raise SystemExit(f"{tile} is not a tile of the box (12TVK.... or 12TVL....)")
    north = {"K": 4_400_000, "L": 4_500_000}[tile[4]]
    return 400_000 + int(tile[5:7]) * 1000, north + int(tile[7:9]) * 1000


def download(tile: str) -> Path:
    path = DATA / f"{tile}.laz"
    if not path.exists():
        part = path.with_suffix(".part")
        # curl resumes a broken download, which this server needs.
        subprocess.run(
            [
                "curl",
                "-sS",
                "--fail",
                "--retry",
                "8",
                "-C",
                "-",
                "-o",
                str(part),
                f"{TILES_URL}{tile}.laz",
            ],
            check=True,
        )
        part.rename(path)
    return path


def check(tile: str, box: dict, outlines: dict[str, np.ndarray]) -> dict:
    west, south = corner(tile)
    cloud = laspy.read(download(tile))
    when = np.asarray(cloud.gps_time) - 1e9  # the files hold GPS time less a billion
    swath = np.asarray(cloud.point_source_id)
    ground = np.asarray(cloud.classification) == GROUND
    x, y, z = np.asarray(cloud.x), np.asarray(cloud.y), np.asarray(cloud.z)

    # 1. The swaths and their days.
    records = {int(record["PointSrcId"]): record for record in read_swaths().records()}
    swaths, day_of = [], np.empty(len(when), dtype="U10")
    for number in np.unique(swath):
        mine = swath == number
        first, last = float(when[mine].min()) + 1e9, float(when[mine].max()) + 1e9
        record = records.get(int(number))
        # Start and end are whole seconds in the record.
        agrees = (
            record is not None and record["StartGPS"] - 1 <= first and last <= record["EndGPS"] + 1
        )
        day = local_day(first)
        if local_day(last) != day:
            raise SystemExit(f"{tile}: swath {number} runs past midnight")
        day_of[mine] = day
        swaths.append(
            {
                "swath": int(number),
                "day": day,
                "points": int(mine.sum()),
                "groundPoints": int((mine & ground).sum()),
                "agreesWithRecord": bool(agrees),
            }
        )
    days = sorted({entry["day"] for entry in swaths if entry["groundPoints"]})

    # The days the swath outlines give for this square kilometer.
    rows = slice((box["north"] - south - 1000) // FINE, (box["north"] - south) // FINE)
    columns = slice((west - box["west"]) // FINE, (west + 1000 - box["west"]) // FINE)
    outlined = sorted(day for day, mask in outlines.items() if mask[rows, columns].any())

    result = {
        "tile": tile,
        "west": west,
        "south": south,
        "points": len(when),
        "swaths": swaths,
        "daysInPoints": days,
        "daysFromOutlines": outlined,
        "allSwathsAgree": all(entry["agreesWithRecord"] for entry in swaths),
        # An outline is drawn a little generously, so it may name a day whose
        # swath only grazes the tile. It must never miss a day that is there.
        "outlinesMissNoDay": set(days) <= set(outlined),
    }

    # 2. Early flight against July flight, square by square.
    early = [day for day in days if day < "2020-07-01"]
    late = [day for day in days if day >= "2020-07-01"]
    if early and late:
        side = 1000 // SQUARE
        cell = (np.clip(((south + 1000 - y) // SQUARE).astype(int), 0, side - 1)) * side + np.clip(
            ((x - west) // SQUARE).astype(int), 0, side - 1
        )

        def surface(chosen: np.ndarray) -> np.ndarray:
            """The middle height of the chosen ground points in each square with enough."""
            keep = chosen & ground
            order = np.lexsort((z[keep], cell[keep]))
            cells, heights = cell[keep][order], z[keep][order]
            start = np.flatnonzero(np.r_[True, cells[1:] != cells[:-1]])
            count = np.diff(np.r_[start, len(cells)])
            out = np.full(side * side, np.nan)
            enough = count >= ENOUGH
            out[cells[start[enough]]] = heights[start[enough] + count[enough] // 2]
            return out.reshape(side, side)

        scene = np.load(DATA / f"sentinel2-{SNOW_SCENE}.npz")
        grow = FINE // SQUARE
        snow = np.repeat(np.repeat(scene["snow"][rows, columns], grow, 0), grow, 1)
        hidden = np.repeat(np.repeat(scene["hidden"][rows, columns], grow, 0), grow, 1)
        july = surface(np.isin(day_of, late))

        def summary(difference: np.ndarray, where: np.ndarray) -> dict | None:
            values = difference[where & ~np.isnan(difference)]
            if values.size < 100:
                return None
            low, quarter, middle, three_quarters, high = np.percentile(values, [5, 25, 50, 75, 95])
            return {
                "squareKm": round(values.size * SQUARE * SQUARE / 1e6, 4),
                "median": round(float(middle), 2),
                "quartiles": [round(float(quarter), 2), round(float(three_quarters), 2)],
                "from5to95": [round(float(low), 2), round(float(high), 2)],
                "higherByHalfMeter": round(float((values > 0.5).mean()), 3),
                "higherBy1Meter": round(float((values > 1).mean()), 3),
                "higherBy2Meters": round(float((values > 2).mean()), 3),
                "highest1Percent": round(float(np.percentile(values, 99)), 2),
            }

        result["twice"] = []
        for day in early:
            difference = surface(day_of == day) - july
            result["twice"].append(
                {
                    "earlyDay": day,
                    "julyDays": late,
                    "earlyMinusJulyMeters": {
                        "snowOnJune1": summary(difference, snow),
                        "bareOnJune1": summary(difference, ~snow & ~hidden),
                    },
                }
            )
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("tiles", nargs="+", help="tile names, such as 12TVL4203")
    arguments = parser.parse_args()

    box = json.loads((HERE / "wasatch.json").read_text())["box"]
    outlines, _ = flown_by_day(box)
    results = json.loads(RESULT.read_text())["tiles"] if RESULT.exists() else []
    for tile in arguments.tiles:
        entry = check(tile, box, outlines)
        results = [old for old in results if old["tile"] != tile] + [entry]
        print(
            f"{tile}: points on {entry['daysInPoints']}, outlines say {entry['daysFromOutlines']},"
            f" swath records agree: {entry['allSwathsAgree']}"
        )
        for twice in entry.get("twice", []):
            for name, found in twice["earlyMinusJulyMeters"].items():
                if found:
                    print(
                        f"  {twice['earlyDay']} {name}: {found['squareKm']} km2, minus July"
                        f" {found['median']:+.2f} m (5% to 95%: {found['from5to95']},"
                        f" over 1 m: {found['higherBy1Meter']:.1%})"
                    )
    RESULT.write_text(
        json.dumps(
            {
                "description": (
                    f"The flight days of {SURVEY} checked against its point clouds, and the"
                    " early flights compared with the July flights where both measured the"
                    " same ground. Written by pipeline/sources/swath_check.py."
                ),
                "tiles": sorted(results, key=lambda entry: entry["tile"]),
            },
            indent=2,
        )
        + "\n"
    )


if __name__ == "__main__":
    main()
