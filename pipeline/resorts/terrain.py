"""The height of the ground at a place, read from a published terrain pyramid.

    ground = Terrain("client/public/tiles/alta-dev/")                                  # a folder
    ground = Terrain("https://facet-tiles.carsonbentley7.workers.dev/terrain/wasatch-2/")  # the Worker
    ground.height(445959.9, 4493263.1)

Tiles of one level are read as they are needed and kept. The level is 2 by
default, samples 4 m apart: fine enough to measure a ski run, and 16 times
fewer tiles to fetch than the finest level. Every fetch through the Worker
counts against its free allowance of requests a day
(docs/architecture/pipelines/free-tier-budget.md), so a level is not made
finer without a reason.

Needs numpy, and brotli for tiles that were compressed with it.
"""

from __future__ import annotations

import gzip
import json
import math
import sys
import urllib.error
import urllib.request
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent.parent / "pyramid"))

import codec  # noqa: E402

USER_AGENT = "facet-resort-pipeline"
FORMAT = "facet-terrain/1"


def unpacked(data: bytes) -> bytes:
    """A tile's bytes with whatever compression the host left on them taken off."""
    if data[:4] == codec.MAGIC:
        return data
    if data[:2] == b"\x1f\x8b":
        return gzip.decompress(data)
    import brotli

    return brotli.decompress(data)


class Terrain:
    def __init__(self, base: str, level: int = 2):
        self.base = base if base.endswith("/") else base + "/"
        self.manifest = json.loads(self.read("manifest.json"))
        if self.manifest["format"] != FORMAT:
            raise ValueError(f"{base} is {self.manifest['format']}, and this reads {FORMAT}")
        self.level = level
        self.spacing = 2.0**level
        self.cells = self.manifest["tileSamples"] - 1
        self.origin = self.manifest["origin"]
        listed = next(entry for entry in self.manifest["levels"] if entry["level"] == level)
        self.listed = {tuple(tile) for tile in listed["tiles"]}
        self.tiles: dict[tuple[int, int], np.ndarray | None] = {}
        self.fetched = 0

    def read(self, path: str) -> bytes:
        if "://" not in self.base:
            return (Path(self.base) / path).read_bytes()
        request = urllib.request.Request(self.base + path, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(request, timeout=60) as answer:
            return answer.read()

    def tile(self, column: int, row: int) -> np.ndarray | None:
        """A tile's heights in meters, NaN where it has none. None for a tile that was never built."""
        key = (column, row)
        if key not in self.tiles:
            heights = None
            if key in self.listed:
                path = (
                    self.manifest["tilePath"]
                    .replace("{level}", str(self.level))
                    .replace("{column}", str(column))
                    .replace("{row}", str(row))
                )
                heights = codec.decode_tile(unpacked(self.read(path)))
                self.fetched += 1
            self.tiles[key] = heights
        return self.tiles[key]

    def sample(self, column: int, row: int) -> float | None:
        """The height of one sample of the level's grid, counted from the pyramid's origin."""
        heights = self.tile(column // self.cells, row // self.cells)
        if heights is None:
            return None
        height = float(heights[row % self.cells, column % self.cells])
        return None if math.isnan(height) else height

    def height(self, x: float, y: float) -> float | None:
        """The ground's height at a place on the map, between the four samples round it.

        None where any of the four is missing: off the built ground, or on
        ground the surveys have no data for.
        """
        east = (x - self.origin["easting"]) / self.spacing
        south = (self.origin["northing"] - y) / self.spacing
        column, row = math.floor(east), math.floor(south)
        corners = [
            self.sample(column, row),
            self.sample(column + 1, row),
            self.sample(column, row + 1),
            self.sample(column + 1, row + 1),
        ]
        if any(corner is None for corner in corners):
            return None
        fx, fy = east - column, south - row
        north_west, north_east, south_west, south_east = corners
        top = north_west + (north_east - north_west) * fx
        bottom = south_west + (south_east - south_west) * fx
        return top + (bottom - top) * fy
