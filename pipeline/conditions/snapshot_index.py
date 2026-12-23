"""The conditions index: the one file that says which snapshots there are (ADR 014).

`conditions/index.json`, in the format `facet-conditions-index/1`:

    {
      "format": "facet-conditions-index/1",
      "made": "2026-12-20T15:31:00Z",
      "layers": {
        "snow-depth": {
          "unit": "mm of snow",
          "snapshots": [
            { "for": "2026-12-20T06:00:00Z", "made": "2026-12-20T15:31:00Z",
              "newestInput": "2026-12-20T06:00:00Z", "folder": "snow-depth/2026/12/20/0600" }
          ]
        }
      }
    }

Snapshots are listed oldest first. A folder is counted from the index's own
folder. It is the only conditions file that is ever replaced, and it is
written last, so it never names a snapshot that is not there yet.

Moments are written as 2026-12-20T06:00:00Z, always in UTC and always in
that form, so two of them compare as text.

Standard library only.
"""

from __future__ import annotations

import copy
import json

FORMAT = "facet-conditions-index/1"


class IndexRefused(ValueError):
    """The index about to be written would lose something the last one had."""


def empty() -> dict:
    return {"format": FORMAT, "made": None, "layers": {}}


def read(text: str | None) -> dict:
    """The index from its text. No text is the first run: an index with nothing in it."""
    if text is None:
        return empty()
    index = json.loads(text)
    if index.get("format") != FORMAT:
        raise IndexRefused(f"the index is in the format {index.get('format')!r}, not {FORMAT}")
    return index


def has(index: dict, layer: str, moment: str) -> bool:
    return any(entry["for"] == moment for entry in index["layers"].get(layer, {}).get("snapshots", []))


def folder_for(index: dict, layer: str, moment: str) -> str:
    """Where a snapshot for `moment` goes: its own folder, or the next -r<n> if the index has one already."""
    base = f"{layer}/{moment[0:4]}/{moment[5:7]}/{moment[8:10]}/{moment[11:13]}00"
    for entry in index["layers"].get(layer, {}).get("snapshots", []):
        if entry["for"] == moment:
            last = entry["folder"]
            revision = int(last.rsplit("-r", 1)[1]) if "-r" in last.rsplit("/", 1)[1] else 1
            return f"{base}-r{revision + 1}"
    return base


def with_snapshot(index: dict, layer: str, unit: str, entry: dict) -> dict:
    """A copy of the index that also lists `entry`. An entry for the same moment is pointed at the new folder."""
    new = copy.deepcopy(index)
    listed = new["layers"].setdefault(layer, {"unit": unit, "snapshots": []})
    listed["snapshots"] = sorted(
        [old for old in listed["snapshots"] if old["for"] != entry["for"]] + [entry],
        key=lambda snapshot: snapshot["for"],
    )
    return new


def without_older(index: dict, layer: str, oldest: str) -> dict:
    """A copy of the index that no longer lists the snapshots of `layer` for moments before `oldest`.

    For a layer that is new every hour (ADR 029). Only the listing goes:
    the folders stay in the bucket until a person cleans up.
    """
    new = copy.deepcopy(index)
    listed = new["layers"].get(layer)
    if listed:
        listed["snapshots"] = [entry for entry in listed["snapshots"] if entry["for"] >= oldest]
    return new


def check(old: dict, new: dict, leaving: dict[str, str] | None = None) -> None:
    """Refuses an index that lists fewer moments than the last one did.

    The index is the one file whose loss takes every snapshot off the page,
    so a run may add to it and repoint an entry, and nothing else.
    Removing entries is a cleanup, done by a person.

    The one exception is named in `leaving`: for each layer in it, the
    moment before which its snapshots are expected to leave the listing.
    A snapshot from that moment on that has gone is still a loss.
    """
    for layer, listed in old["layers"].items():
        before = {entry["for"] for entry in listed["snapshots"]}
        after = {entry["for"] for entry in new["layers"].get(layer, {}).get("snapshots", [])}
        expected = (leaving or {}).get(layer)
        gone = sorted(moment for moment in before - after if expected is None or moment >= expected)
        if gone:
            raise IndexRefused(f"the new index would drop {len(gone)} snapshots of {layer}, the first for {gone[0]}")


def write(index: dict, made: str) -> str:
    return json.dumps({**index, "made": made}, indent=1) + "\n"
