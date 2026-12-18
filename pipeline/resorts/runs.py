"""Pulls every resort's runs and lifts from OpenStreetMap and puts them on the grid.

Asks OpenStreetMap for the pistes, lifts and resort outlines inside the box
of the terrain build, and writes two files:

    pipeline/resorts/data/runs.json            every resort's runs and lifts, as lines in grid meters
    pipeline/resorts/results/runs-report.json  counts and lengths for each resort

    python pipeline/resorts/runs.py
    python pipeline/resorts/runs.py --osm saved-answer.json     # build from a saved answer

runs.json is OpenStreetMap's data and carries its licence (ODbL) and its
credit. It is not kept in the repository. The report holds counts only.

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import resort_core as core  # noqa: E402

HERE = Path(__file__).parent
BOX = json.loads((HERE.parent / "sources" / "wasatch.json").read_text())

# Public servers of the Overpass API, tried in turn. Each holds the same data.
SERVERS = (
    "https://overpass-api.de/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
)
USER_AGENT = "facet-resort-pipeline"
# The box in latitude and longitude, a little wide: south, west, north, east.
AROUND = (40.32, -111.99, 41.45, -111.39)
QUERY = """[out:json][timeout:180][bbox:{},{},{},{}];
(
  way["piste:type"];
  way["aerialway"];
  way["landuse"="winter_sports"];
);
out body geom;
"""
FORMAT = "facet-resorts/1"
LICENCE = "Open Database License (ODbL) 1.0, https://opendatacommons.org/licenses/odbl/1-0/"
CREDIT = "© OpenStreetMap contributors, https://www.openstreetmap.org/copyright"


def ask() -> dict:
    """OpenStreetMap's answer, from the first server that gives one."""
    body = urllib.parse.urlencode({"data": QUERY.format(*AROUND)}).encode()
    for server in SERVERS:
        try:
            request = urllib.request.Request(server, data=body, headers={"User-Agent": USER_AGENT})
            answer = json.load(urllib.request.urlopen(request, timeout=240))
            if answer.get("elements"):
                return answer
            print(f"{server} answered with nothing", file=sys.stderr)
        except (OSError, ValueError) as error:
            print(f"{server}: {error}", file=sys.stderr)
        time.sleep(5)
    raise SystemExit(
        "No Overpass server answered. Try again later, or pass a saved answer with --osm."
    )


def in_box(line: list) -> bool:
    box = BOX["box"]
    x, y = core.middle_of(line)
    return box["west"] <= x <= box["east"] and box["south"] <= y <= box["north"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--osm", type=Path, help="a saved Overpass answer to build from")
    parser.add_argument("--out", type=Path, default=HERE / "data" / "runs.json")
    parser.add_argument("--report", type=Path, default=HERE / "results" / "runs-report.json")
    args = parser.parse_args()

    answer = json.loads(args.osm.read_text()) if args.osm else ask()
    places = {name: (place["easting"], place["northing"]) for name, place in BOX["resorts"].items()}
    built = core.build(answer["elements"], places)
    # The question is asked a little wide of the box. What fell outside is dropped.
    for group in (*built["resorts"], built["outside"]):
        for kind in ("runs", "lifts"):
            group[kind] = [item for item in group[kind] if in_box(item["line"])]
    built["resorts"] = [resort for resort in built["resorts"] if resort["runs"] or resort["lifts"]]

    asked = answer.get("osm3s", {}).get("timestamp_osm_base")
    head = {
        "format": FORMAT,
        "crs": BOX["crs"],
        "units": "m",
        "osmDataAsOf": asked,
        "licence": LICENCE,
        "credit": CREDIT,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps({**head, **built}, separators=(",", ":"), ensure_ascii=False) + "\n"
    )
    report = {
        "what": "Counts of the runs and lifts in pipeline/resorts/data/runs.json. Written by runs.py.",
        "osmDataAsOf": asked,
        "credit": CREDIT,
        **core.report(built),
    }
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
    for name, counts in report["resorts"].items():
        print(f"{name}: {counts['runs']} runs ({counts['runKm']} km), {counts['lifts']} lifts")
    print(f"In no resort: {report['outside']['runs']} runs, {report['outside']['lifts']} lifts")
    print(f"{args.out}: {args.out.stat().st_size / 1e6:.2f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
