#!/usr/bin/env python3
"""Whole-box build: the terrain pyramid for an area too big to hold in memory.

pyramid.py builds its area's mosaic in one piece, which works for tens of
square kilometers. The Wasatch box is 5,904. This command builds the same
pyramid a cell at a time:

  1. It divides the area into cells of 4,096 m, the ground under one level-3
     tile. Every tile of levels 0 to 3 lies inside one cell.
  2. For each cell, in parallel: build the mosaic (pipeline/mosaic), cut and
     compress the cell's tiles for levels 0 to 3, read each one back from
     disk and compare it with the mosaic, measure seams and overlaps, and
     keep every sixteenth sample for step 3. Then write the cell's record.
     A cell with a record is finished and is never built twice.
  3. When every cell has a record: lay the kept samples side by side into
     one 16 m grid of the whole area, cut levels 4 to 8 from it, add up the
     cells' measurements, hash every tile, and write the manifest and the
     report.

Stop it at any point and run the same command again: it carries on with the
cells that have no record. A cell that fails (a dropped connection, say) is
reported and the others go on. Run again to retry it.

Run from the repository root. With no arguments it builds the whole box,
about two hours on four processors:

    python -m venv .venv && .venv/bin/pip install -r pipeline/pyramid/requirements.txt
    .venv/bin/python pipeline/pyramid/box.py

Output:

    pipeline/pyramid/data/terrain/<version>/   manifest.json, report.json and the tiles
    pipeline/pyramid/data/work/<version>/      the cells' records (not published)

The tiles and the manifest's hash are byte for byte what pyramid.py writes
for the same area, which is how this command is checked: build a small area
both ways and compare.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from pathlib import Path

import numpy as np

import grid
from codec import ReliefTooLarge, encode_tile
from pyramid import COMPRESSIONS, check_tile, compress, expected_tile, write_manifest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "mosaic"))
import mosaic  # noqa: E402  (the mosaic stage, one folder over)
from core import (  # noqa: E402
    NO_SOURCE,
    fill_by_priority,
    merge_tallies,
    overlap_tallies,
    seam_steps,
    tally,
    tally_stats,
)

# The samples a cell keeps for the coarse levels: every 16th, which is level 4.
KEPT_LEVEL = grid.CELL_LEVEL + 1
KEPT_STRIDE = 1 << KEPT_LEVEL
ELEVATION_BAND = 250  # meters, for the overlap tallies
# Bump when a cell's record changes shape, so old records are not misread.
RECORD_FORMAT = 1

WHOLE_BOX = {
    "name": "wasatch",
    "title": "The Wasatch Range, Powder Mountain to Sundance, Utah",
    "west": grid.BOX_WEST,
    "south": grid.BOX_SOUTH,
    "east": grid.BOX_EAST,
    "north": grid.BOX_NORTH,
}


def write_whole(path: Path, data: bytes) -> None:
    """Writes a file so that it either exists whole or not at all."""
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_name(path.name + ".partial")
    partial.write_bytes(data)
    os.replace(partial, path)


def record_path(work: Path, cell: dict) -> Path:
    return work / "cells" / f"{cell['column']}_{cell['row']}.json"


def kept_path(work: Path, cell: dict) -> Path:
    return work / "cells" / f"{cell['column']}_{cell['row']}.npz"


def build_cell(cell: dict, out: Path, work: Path, compression: str, threads: int) -> dict:
    """Builds one cell: its mosaic, its tiles for levels 0 to CELL_LEVEL, its
    measurements. Writes the record last, and returns it."""
    started = time.monotonic()
    sources = mosaic.load_sources()
    priority = {project["project"]: project["priority"] for project in sources["projects"]}
    area = {edge: cell[edge] for edge in ("west", "south", "east", "north")}
    record = {
        "format": RECORD_FORMAT,
        "cell": [cell["column"], cell["row"]],
        "area": area,
        "tiles": [],
        "projects": {},
        "seams": [],
        "overlaps": [],
    }

    projects, layers, epsg, off_grid = mosaic.read_layers(area, sources, threads)
    record["leftOutOffGrid"] = off_grid
    if not layers:
        # Nothing was flown here. The cell is finished and has no tiles.
        samples = min(area["east"] - area["west"], grid.CELL_SIDE) * min(
            area["north"] - area["south"], grid.CELL_SIDE
        )
        record |= {
            "samples": samples,
            "uncoveredSamples": samples,
            "uncoveredBounds": area,
            "seconds": 0.0,
        }
        write_whole(record_path(work, cell), json.dumps(record).encode())
        return record
    read_seconds = time.monotonic() - started

    heights, provenance = fill_by_priority(layers)
    row0, column0 = grid.BOX_NORTH - area["north"], area["west"] - grid.BOX_WEST

    # Tiles. Each is written, then read back from disk and compared with the mosaic.
    worst = 0.0
    for level in range(grid.CELL_LEVEL + 1):
        step = grid.step_for(level)
        for column, row, tile in grid.cut_level(heights, row0, column0, level):
            try:
                packed = compress(encode_tile(tile, step), compression)
            except ReliefTooLarge as error:
                # ADR 010: stop, never clip a height.
                raise SystemExit(f"Tile {level}/{column}/{row}: {error}") from error
            path = out / str(level) / str(column) / f"{row}.bin"
            write_whole(path, packed)
            expected = expected_tile(heights, row0, column0, level, column, row)
            worst = max(worst, check_tile(path, compression, expected, step))
            record["tiles"].append([level, column, row, len(packed)])

    # Measurements. Counts leave out the row and column shared with the next
    # cell, so that cells add up to the area with no sample counted twice.
    # Seams are found on the whole piece, so a join that runs along a cell
    # line is seen. The few seam samples on a shared line are counted by
    # both cells: one seam sample in four thousand.
    own = (slice(0, grid.CELL_SIDE), slice(0, grid.CELL_SIDE))
    covered = provenance[own] != NO_SOURCE
    record["samples"] = int(covered.size)
    record["uncoveredSamples"] = int((~covered).sum())
    if record["uncoveredSamples"]:
        rows, columns = np.nonzero(~covered)
        record["uncoveredBounds"] = {
            "west": area["west"] + int(columns.min()),
            "east": area["west"] + int(columns.max()) + 1,
            "north": area["north"] - int(rows.min()),
            "south": area["north"] - int(rows.max()) - 1,
        }
    record["minHeight"] = round(float(np.nanmin(heights)), 2)
    record["maxHeight"] = round(float(np.nanmax(heights)), 2)
    record["worstError"] = worst
    for number, (project, layer) in enumerate(zip(projects, layers), start=1):
        record["projects"][project] = {
            "epsg": epsg[project],
            "hasData": int(np.isfinite(layer[own]).sum()),
            "supplies": int((provenance[own] == number).sum()),
        }
    for (low, high), (steps, unmeasured) in seam_steps(provenance, layers).items():
        record["seams"].append(
            {
                "projects": [projects[low - 1], projects[high - 1]],
                "unmeasured": unmeasured,
                "steps": tally(steps),
            }
        )
    for i in range(len(layers)):
        for j in range(i + 1, len(layers)):
            tallies = overlap_tallies(layers[i][own], layers[j][own], ELEVATION_BAND)
            if tallies is not None:
                record["overlaps"].append(
                    {"first": projects[i], "second": projects[j], "secondMinusFirst": tallies}
                )

    # What the coarse levels and the overview picture need from this cell.
    by_priority = np.zeros(len(projects) + 1, dtype=np.uint8)
    by_priority[1:] = [priority[project] for project in projects]
    kept = kept_path(work, cell)
    kept.parent.mkdir(parents=True, exist_ok=True)
    partial = kept.with_name(kept.name + ".partial.npz")
    np.savez_compressed(
        partial,
        heights=heights[::KEPT_STRIDE, ::KEPT_STRIDE],
        priority=by_priority[provenance[::KEPT_STRIDE, ::KEPT_STRIDE]],
    )
    os.replace(partial, kept)

    record["seconds"] = round(time.monotonic() - started, 1)
    record["readSeconds"] = round(read_seconds, 1)
    write_whole(record_path(work, cell), json.dumps(record).encode())
    return record


def finish(
    snapped: dict,
    cells: list[dict],
    out: Path,
    work: Path,
    name: str,
    title: str,
    version: str,
    compression: str,
) -> dict:
    """Step 3: the coarse levels, the manifest and the report, from the cells' records."""
    sources = mosaic.load_sources()
    records = [json.loads(record_path(work, cell).read_text()) for cell in cells]

    # One grid of the whole area at 16 m, from what each cell kept.
    row0, column0 = grid.BOX_NORTH - snapped["north"], snapped["west"] - grid.BOX_WEST
    rows = -(-(snapped["north"] - snapped["south"]) // KEPT_STRIDE)
    columns = -(-(snapped["east"] - snapped["west"]) // KEPT_STRIDE)
    heights = np.full((rows, columns), np.nan, dtype=np.float32)
    supplier = np.zeros((rows, columns), dtype=np.uint8)
    for cell, record in zip(cells, records):
        if not record["tiles"]:
            continue
        with np.load(kept_path(work, cell)) as kept:
            top = (grid.BOX_NORTH - cell["north"] - row0) // KEPT_STRIDE
            left = (cell["west"] - grid.BOX_WEST - column0) // KEPT_STRIDE
            piece = kept["heights"]
            heights[top : top + piece.shape[0], left : left + piece.shape[1]] = piece
            supplier[top : top + piece.shape[0], left : left + piece.shape[1]] = kept["priority"]
    np.savez_compressed(work / "overview.npz", heights=heights, priority=supplier)

    # Levels 4 to 8. To the 16 m grid, level 4 is every sample, level 5 every second.
    tiles: dict[int, list[tuple[int, int, int]]] = {
        level: [] for level in range(grid.TOP_LEVEL + 1)
    }
    for record in records:
        for level, column, row, size in record["tiles"]:
            tiles[level].append((row, column, size))
    worst = max((record.get("worstError", 0.0) for record in records), default=0.0)
    kept_row0, kept_column0 = row0 // KEPT_STRIDE, column0 // KEPT_STRIDE
    for level in range(KEPT_LEVEL, grid.TOP_LEVEL + 1):
        step, above = grid.step_for(level), level - KEPT_LEVEL
        for column, row, tile in grid.cut_level(heights, kept_row0, kept_column0, above):
            path = out / str(level) / str(column) / f"{row}.bin"
            packed = compress(encode_tile(tile, step), compression)
            write_whole(path, packed)
            expected = expected_tile(heights, kept_row0, kept_column0, above, column, row)
            worst = max(worst, check_tile(path, compression, expected, step))
            tiles[level].append((row, column, len(packed)))

    # One hash over every tile, in the order pyramid.py writes them: by level,
    # then north to south, then west to east. Reading each file for it also
    # proves that every tile a record names is on disk at the size recorded.
    digest = hashlib.sha256()
    levels = []
    for level in range(grid.TOP_LEVEL + 1):
        total = 0
        for row, column, size in sorted(tiles[level]):
            packed = (out / str(level) / str(column) / f"{row}.bin").read_bytes()
            if len(packed) != size:
                raise SystemExit(f"Tile {level}/{column}/{row} is not the size its cell recorded")
            digest.update(f"{level}/{column}/{row}\n".encode() + packed)
            total += size
        levels.append(
            {
                "level": level,
                "spacing": 1 << level,
                "step": grid.step_for(level),
                "tileCount": len(tiles[level]),
                "bytes": total,
                "tiles": [[column, row] for row, column, _ in sorted(tiles[level])],
            }
        )
        print(f"  level {level}: {len(tiles[level]):6d} tiles, {total / 1e6:9,.1f} MB")

    report = box_report(sources, snapped, records, levels, worst, digest.hexdigest())
    report["area"] = {"name": name, "title": title, **snapped}
    (out / "report.json").write_text(json.dumps(report, indent=2) + "\n")
    return write_manifest(
        out,
        version=version,
        compression=compression,
        built={"name": name, "title": title, **snapped},
        min_height=report["minHeight"],
        max_height=report["maxHeight"],
        sources=[
            {key: source[key] for key in ("project", "flown", "suppliesShare")}
            for source in report["sources"]
            if source["suppliesShare"] > 0
        ],
        tiles_sha256=digest.hexdigest(),
        levels=levels,
    )


def box_report(
    sources: dict, snapped: dict, records: list[dict], levels: list[dict], worst: float, sha: str
) -> dict:
    """Adds the cells' measurements up into one report for the whole area."""
    samples = sum(record["samples"] for record in records)
    flown = {project["project"]: project for project in sources["projects"]}

    supplied: dict[str, dict] = {}
    seams: dict[tuple[str, str], dict] = {}
    overlaps: dict[tuple[str, str], dict] = {}
    for record in records:
        for project, counts in record["projects"].items():
            entry = supplied.setdefault(project, {"epsg": set(), "hasData": 0, "supplies": 0})
            entry["epsg"].update(counts["epsg"])
            entry["hasData"] += counts["hasData"]
            entry["supplies"] += counts["supplies"]
        for seam in record["seams"]:
            entry = seams.setdefault(tuple(seam["projects"]), {"unmeasured": 0, "steps": None})
            entry["unmeasured"] += seam["unmeasured"]
            entry["steps"] = merge_tallies(entry["steps"], seam["steps"])
        for overlap in record["overlaps"]:
            entry = overlaps.setdefault(
                (overlap["first"], overlap["second"]), {"all": None, "byElevation": {}}
            )
            entry["all"] = merge_tallies(entry["all"], overlap["secondMinusFirst"]["all"])
            for low, band in overlap["secondMinusFirst"]["byElevation"].items():
                entry["byElevation"][low] = merge_tallies(entry["byElevation"].get(low), band)

    def in_order(pair: tuple[str, str]) -> tuple[int, int]:
        return flown[pair[0]]["priority"], flown[pair[1]]["priority"]

    return {
        "description": (
            "Written by pipeline/pyramid/box.py. Heights are meters, NAVD88. Counts are of"
            " 1 m samples, so a million of them is a square kilometer."
        ),
        "area": snapped,
        "crs": "EPSG:26912",
        "cells": len(records),
        "samples": samples,
        "minHeight": min(record["minHeight"] for record in records if record["tiles"]),
        "maxHeight": max(record["maxHeight"] for record in records if record["tiles"]),
        "uncoveredSamples": sum(record["uncoveredSamples"] for record in records),
        "uncovered": [
            {
                "cell": record["cell"],
                "samples": record["uncoveredSamples"],
                "within": record["uncoveredBounds"],
            }
            for record in records
            if record["uncoveredSamples"]
        ],
        "leftOutOffGrid": sorted({url for record in records for url in record["leftOutOffGrid"]}),
        "tiles": sum(level["tileCount"] for level in levels),
        "bytes": sum(level["bytes"] for level in levels),
        "levels": [
            {key: value for key, value in level.items() if key != "tiles"} for level in levels
        ],
        "tilesSha256": sha,
        "worstReadBackError": round(worst, 4),
        "sources": [
            {
                "project": project,
                "priority": flown[project]["priority"],
                "flown": flown[project]["flown"],
                "epsg": sorted(entry["epsg"]),
                "hasDataSamples": entry["hasData"],
                "suppliesSamples": entry["supplies"],
                "suppliesShare": round(entry["supplies"] / samples, 4),
            }
            for project, entry in sorted(
                supplied.items(), key=lambda item: flown[item[0]]["priority"]
            )
        ],
        "seams": [
            {
                "projects": list(pair),
                "seamSamples": (seams[pair]["steps"] or {"samples": 0})["samples"]
                + seams[pair]["unmeasured"],
                "unmeasured": seams[pair]["unmeasured"],
                "step": tally_stats(seams[pair]["steps"]),
            }
            for pair in sorted(seams, key=in_order)
        ],
        "overlaps": [
            {
                "first": pair[0],
                "second": pair[1],
                "secondMinusFirst": {
                    **tally_stats(overlaps[pair]["all"]),
                    "byElevation": [
                        {
                            "from": int(low),
                            "to": int(low) + ELEVATION_BAND,
                            "samples": band["samples"],
                            "median": tally_stats(band)["median"],
                        }
                        for low, band in sorted(
                            overlaps[pair]["byElevation"].items(), key=lambda item: int(item[0])
                        )
                        if band["samples"] >= 1000
                    ],
                },
            }
            for pair in sorted(overlaps, key=in_order)
        ],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    for edge in ("west", "south", "east", "north"):
        parser.add_argument(f"--{edge}", type=int, default=WHOLE_BOX[edge], help="UTM meters")
    parser.add_argument("--name", default=WHOLE_BOX["name"], help="names the area in the manifest")
    parser.add_argument("--title", default=WHOLE_BOX["title"], help="the place, in words")
    parser.add_argument("--version", default="wasatch-1", help="the version folder to write")
    parser.add_argument("--out", type=Path, default=HERE / "data", help="where terrain/ goes")
    parser.add_argument("--compression", choices=COMPRESSIONS, default="br")
    parser.add_argument(
        "--workers", type=int, default=os.cpu_count() or 1, help="cells built at once"
    )
    parser.add_argument(
        "--threads",
        type=int,
        default=3,
        help="files each worker reads at once. Workers times threads above 12 gets"
        " connections to the USGS bucket reset",
    )
    args = parser.parse_args()
    area = {edge: getattr(args, edge) for edge in ("west", "south", "east", "north")}
    snapped = grid.snap_to_tiles(area["west"], area["south"], area["east"], area["north"])
    cells = grid.cells(snapped)
    out, work = args.out / "terrain" / args.version, args.out / "work" / args.version

    # A build may only be resumed as the build it was started as.
    settings = {
        "recordFormat": RECORD_FORMAT,
        "area": snapped,
        "compression": args.compression,
        "sourcesSha256": hashlib.sha256(mosaic.SOURCES.read_bytes()).hexdigest(),
        "snowSha256": hashlib.sha256(
            mosaic.SNOW.read_bytes() + mosaic.SNOW_MARKS.read_bytes()
        ).hexdigest(),
    }
    settings_file = work / "build.json"
    if settings_file.exists():
        if json.loads(settings_file.read_text()) != settings:
            raise SystemExit(
                f"{work} was started with a different area, compression, source list or snow map."
                " Use another --version, or delete that folder and the tiles beside it."
            )
    else:
        write_whole(settings_file, json.dumps(settings, indent=2).encode())

    waiting = [cell for cell in cells if not record_path(work, cell).exists()]
    print(f"{len(cells)} cells, {len(cells) - len(waiting)} already built")
    failed = 0
    started = time.monotonic()
    with ProcessPoolExecutor(args.workers) as pool:
        jobs = {
            pool.submit(build_cell, cell, out, work, args.compression, args.threads): cell
            for cell in waiting
        }
        for done, job in enumerate(as_completed(jobs), start=1):
            cell = jobs[job]
            try:
                record = job.result()
            except (Exception, SystemExit) as error:  # one bad cell must not stop the rest
                failed += 1
                print(f"  cell {cell['column']},{cell['row']} FAILED: {error!r}", flush=True)
                continue
            left = (time.monotonic() - started) / done * (len(waiting) - done)
            print(
                f"  cell {cell['column']},{cell['row']}: {len(record['tiles'])} tiles in"
                f" {record['seconds']:.0f} s. {done}/{len(waiting)}, about"
                f" {left / 60:.0f} min left",
                flush=True,
            )
    if failed:
        raise SystemExit(f"{failed} cells failed. Run the same command again to retry them.")

    print("Every cell is built. Cutting the coarse levels and hashing every tile")
    manifest = finish(
        snapped, cells, out, work, args.name, args.title, args.version, args.compression
    )
    report = json.loads((out / "report.json").read_text())
    print(f"Wrote {out}")
    print(
        f"  {report['tiles']:,} tiles, {report['bytes'] / 1e9:.2f} GB, worst read-back error"
        f" {report['worstReadBackError'] * 100:.2f} cm, tiles sha256"
        f" {manifest['tilesSha256'][:16]}"
    )
    print(f"  {report['uncoveredSamples']:,} of {report['samples']:,} samples have no source")


if __name__ == "__main__":
    main()
