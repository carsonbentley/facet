"""Measures every run and lift of the runs file against the terrain, and writes the measurements into it.

    python pipeline/resorts/stats.py --terrain https://facet-tiles.carsonbentley7.workers.dev/terrain/wasatch-2/
    python pipeline/resorts/stats.py --terrain client/public/tiles/alta-dev/     # a folder: the Alta test area only

Each run gets `stats`: its length, top, bottom and fall in meters, its
pitch, the slope of the ground under it and of its steepest tenth in
degrees, the way it faces, and the same for each piece of about 100 m from
the top down (run_stats.py). Each lift gets its length, top, bottom and
rise. A run or lift that is not on the terrain's ground gets none, and so
does an open slope. The counts go to results/stats-report.json.

Reads about a hundred terrain tiles for the whole box, once each.

Needs numpy, and brotli for terrain read from the storage host.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import run_stats  # noqa: E402
from terrain import Terrain  # noqa: E402

HERE = Path(__file__).parent


def measure_all(built: dict, ground) -> dict:
    """Adds `stats` to every run and lift it can, in place, and returns the counts for the report."""
    counts = {"resorts": {}, "outside": None}
    places = [(resort["name"], resort) for resort in built["resorts"]] + [(None, built["outside"])]
    for name, place in places:
        measured = {"runs": 0, "runsNotMeasured": 0, "lifts": 0, "liftsNotMeasured": 0, "pieces": 0}
        tops, bottoms = [], []
        for run in place["runs"]:
            run.pop("stats", None)
            if run.get("area"):
                continue
            stats = run_stats.run_stats(run, ground)
            if stats is None:
                measured["runsNotMeasured"] += 1
                continue
            run["stats"] = stats
            measured["runs"] += 1
            measured["pieces"] += len(stats["pieces"])
            tops.append(stats["top"])
            bottoms.append(stats["bottom"])
        for lift in place["lifts"]:
            lift.pop("stats", None)
            stats = run_stats.lift_stats(lift, ground)
            if stats is None:
                measured["liftsNotMeasured"] += 1
                continue
            lift["stats"] = stats
            measured["lifts"] += 1
            tops.append(stats["top"])
            bottoms.append(stats["bottom"])
        if tops:
            measured.update(top=max(tops), bottom=min(bottoms), vertical=max(tops) - min(bottoms))
        if name is None:
            counts["outside"] = measured
        else:
            counts["resorts"][name] = measured
    return counts


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--terrain", required=True, help="the pyramid's folder or URL")
    parser.add_argument("--level", type=int, default=2, help="the pyramid level to read: 2 is 4 m")
    parser.add_argument("--runs", type=Path, default=HERE / "data" / "runs.json")
    parser.add_argument(
        "--out", type=Path, help="where to write the file. The runs file itself when left out"
    )
    parser.add_argument("--report", type=Path, default=HERE / "results" / "stats-report.json")
    args = parser.parse_args()

    built = json.loads(args.runs.read_text())
    ground = Terrain(args.terrain, args.level)
    counts = measure_all(built, ground.height)
    built["terrain"] = {"version": ground.manifest.get("version"), "level": args.level}

    out = args.out or args.runs
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(built, separators=(",", ":"), ensure_ascii=False) + "\n")
    report = {
        "what": "How many runs and lifts of the runs file were measured against the terrain. Written by stats.py.",
        "terrain": built["terrain"],
        "tilesRead": ground.fetched,
        **counts,
    }
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    for name, measured in counts["resorts"].items():
        if measured["runs"] or measured["lifts"]:
            print(
                f"{name}: {measured['runs']} runs and {measured['lifts']} lifts measured, "
                f"{measured.get('bottom')} m to {measured.get('top')} m"
            )
    print(f"{ground.fetched} terrain tiles read. {out}: {out.stat().st_size / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
