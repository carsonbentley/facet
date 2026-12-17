"""The arithmetic of the mosaic stage, kept apart from file reading so it can be tested.

A "layer" is one lidar project's heights over the area being built, as a
float32 array with NaN where the project has no data. Layers are passed in
priority order, best first.
"""

from __future__ import annotations

import numpy as np

NO_SOURCE = 0  # provenance value for a sample no project covers


def fill_by_priority(layers: list[np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
    """Builds the mosaic: every sample comes from the first layer that has it.

    Nothing is blended (ADR 005). Returns the heights, NaN where no layer has
    data, and the provenance: for each sample, 1 for the first layer, 2 for
    the second and so on, or NO_SOURCE.
    """
    if not layers:
        raise ValueError("fill_by_priority needs at least one layer")
    if len(layers) > 255:
        raise ValueError("provenance is stored in one byte, so at most 255 layers")
    heights = np.full(layers[0].shape, np.nan, dtype=np.float32)
    provenance = np.full(layers[0].shape, NO_SOURCE, dtype=np.uint8)
    for number, layer in enumerate(layers, start=1):
        if layer.shape != heights.shape:
            raise ValueError("every layer must have the same shape")
        take = (provenance == NO_SOURCE) & np.isfinite(layer)
        heights[take] = layer[take]
        provenance[take] = number
    return heights, provenance


def finer(heights: np.ndarray, factor: int) -> np.ndarray:
    """Heights on a grid `factor` times coarser, filled in to the fine grid.

    A coarse value is the height at the middle of its square. Each fine
    sample is weighed between the four coarse middles around it, so a plane
    comes back as the same plane. Toward a square with no data, and past the
    outer middles, the nearest square's own height is used. Fine samples
    inside a square with no data get none.
    """
    if factor == 1:
        return heights.astype(np.float32)
    rows, columns = heights.shape
    known = np.isfinite(heights)

    def along(count: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        # Where each fine sample's middle falls between coarse middles.
        at = (np.arange(count * factor) + 0.5) / factor - 0.5
        low = np.clip(np.floor(at).astype(int), 0, count - 1)
        high = np.clip(low + 1, 0, count - 1)
        return low, high, np.clip(at - low, 0.0, 1.0)

    r0, r1, rw = along(rows)
    c0, c1, cw = along(columns)
    own = np.repeat(np.repeat(heights, factor, 0), factor, 1).astype(np.float64)
    total = np.zeros(own.shape)
    weight = np.zeros(own.shape)
    for r, wr in ((r0, 1 - rw), (r1, rw)):
        for c, wc in ((c0, 1 - cw), (c1, cw)):
            w = wr[:, None] * wc[None, :] * known[np.ix_(r, c)]
            total += w * np.nan_to_num(heights[np.ix_(r, c)].astype(np.float64))
            weight += w
    with np.errstate(invalid="ignore", divide="ignore"):
        filled = np.where(weight > 0, total / weight, own)
    return np.where(np.isfinite(own), filled, np.nan).astype(np.float32)


def in_place_of(
    layers: list[np.ndarray], target: int, replacement: np.ndarray, marked: np.ndarray
) -> np.ndarray:
    """A layer that stands in for layer `target` on marked samples.

    Some ground one survey supplies is known to be wrong in it: flown over
    snow, say. Where such ground is marked and another survey has it, the
    other survey's heights are returned, to be put ahead of every layer.
    Everywhere else the result is NaN. That includes marked samples a
    better layer than `target` already supplies, so the replacement never
    reaches ground it was not judged for.
    """
    _, provenance = fill_by_priority(layers)
    take = marked & np.isfinite(replacement) & (provenance == target + 1)
    return np.where(take, replacement, np.nan).astype(np.float32)


def difference_stats(differences: np.ndarray) -> dict | None:
    """Summary of a set of height differences in meters, or None if there are none."""
    differences = differences[np.isfinite(differences)].astype(np.float64)
    if differences.size == 0:
        return None
    size = np.abs(differences)
    return {
        "samples": int(differences.size),
        "median": round(float(np.median(differences)), 3),
        "mean": round(float(differences.mean()), 3),
        "rms": round(float(np.sqrt((differences**2).mean())), 3),
        "p95Abs": round(float(np.percentile(size, 95)), 3),
        "maxAbs": round(float(size.max()), 3),
    }


# A tally is a count of height differences per centimeter. Unlike a median,
# two tallies can be added, which is how an area too big for one piece gets
# one set of statistics: each piece tallies its own differences and the
# tallies are summed (pipeline/pyramid/box.py).
TALLY_BIN = 0.01  # meters
TALLY_LIMIT = 20.0  # differences beyond this are counted in the end bins
TALLY_BINS = 2 * round(TALLY_LIMIT / TALLY_BIN) + 1


def tally(differences: np.ndarray) -> dict | None:
    """Counts a set of height differences per centimeter, or None if there are none.

    The sum, the sum of squares and the largest size are kept exactly, so the
    mean, the rms and the maximum of a merged tally are exact. Its median and
    95% figure are right to the centimeter.
    """
    differences = differences[np.isfinite(differences)].astype(np.float64)
    if differences.size == 0:
        return None
    middle = TALLY_BINS // 2
    bins = np.clip(np.rint(differences / TALLY_BIN).astype(np.int64) + middle, 0, TALLY_BINS - 1)
    counts = np.bincount(bins, minlength=TALLY_BINS)
    filled = np.nonzero(counts)[0]
    first, last = int(filled[0]), int(filled[-1])
    return {
        "samples": int(differences.size),
        "sum": float(differences.sum()),
        "sumSquares": float((differences**2).sum()),
        "maxAbs": float(np.abs(differences).max()),
        "firstBin": first,
        "counts": counts[first : last + 1].tolist(),
    }


def merge_tallies(first: dict | None, second: dict | None) -> dict | None:
    """The tally of both sets of differences together."""
    if first is None or second is None:
        return first or second
    start = min(first["firstBin"], second["firstBin"])
    end = max(t["firstBin"] + len(t["counts"]) for t in (first, second))
    counts = np.zeros(end - start, dtype=np.int64)
    for t in (first, second):
        offset = t["firstBin"] - start
        counts[offset : offset + len(t["counts"])] += np.asarray(t["counts"], dtype=np.int64)
    return {
        "samples": first["samples"] + second["samples"],
        "sum": first["sum"] + second["sum"],
        "sumSquares": first["sumSquares"] + second["sumSquares"],
        "maxAbs": max(first["maxAbs"], second["maxAbs"]),
        "firstBin": start,
        "counts": counts.tolist(),
    }


def tally_stats(t: dict | None) -> dict | None:
    """The same summary as difference_stats, from a tally."""
    if t is None:
        return None
    counts = np.zeros(TALLY_BINS, dtype=np.int64)
    counts[t["firstBin"] : t["firstBin"] + len(t["counts"])] = t["counts"]
    middle = TALLY_BINS // 2
    values = (np.arange(TALLY_BINS) - middle) * TALLY_BIN
    samples = t["samples"]

    def at_share(counts: np.ndarray, values: np.ndarray, share: float) -> float:
        """The value below which `share` of the samples fall."""
        index = int(np.searchsorted(np.cumsum(counts), share * samples, side="left"))
        return float(values[min(index, len(values) - 1)])

    # Fold the two signs together to count by size.
    by_size = counts[middle:].copy()
    by_size[1:] += counts[:middle][::-1]
    return {
        "samples": samples,
        "median": round(at_share(counts, values, 0.5), 3),
        "mean": round(t["sum"] / samples, 3),
        "rms": round(float(np.sqrt(t["sumSquares"] / samples)), 3),
        "p95Abs": round(at_share(by_size, values[middle:], 0.95), 3),
        "maxAbs": round(t["maxAbs"], 3),
    }


def overlap_tallies(first: np.ndarray, second: np.ndarray, band: float = 250.0) -> dict | None:
    """Tallies of second minus first where both have data: all of it, and per elevation band.

    Returns {"all": tally, "byElevation": {"2750": tally, ...}} keyed by the
    band's lower edge in meters, or None where the layers do not overlap.
    """
    both = np.isfinite(first) & np.isfinite(second)
    if not both.any():
        return None
    differences = (second - first)[both]
    floor = (np.floor(first[both] / band) * band).astype(np.int64)
    return {
        "all": tally(differences),
        "byElevation": {
            str(int(low)): tally(differences[floor == low]) for low in np.unique(floor)
        },
    }


def overlap_report(first: np.ndarray, second: np.ndarray, band: float = 250.0) -> dict | None:
    """How two layers disagree where both have data: second minus first.

    The median is the offset between the two surveys. It is also given per
    elevation band, because snow under one of the flights shows up as an
    offset that grows with height, where a datum difference does not.
    """
    both = np.isfinite(first) & np.isfinite(second)
    if not both.any():
        return None
    differences = (second - first)[both]
    report = difference_stats(differences)
    elevation = first[both]
    bands = []
    for low in np.arange(np.floor(elevation.min() / band) * band, elevation.max() + band, band):
        here = (elevation >= low) & (elevation < low + band)
        if here.sum() >= 1000:
            bands.append(
                {
                    "from": int(low),
                    "to": int(low + band),
                    "samples": int(here.sum()),
                    "median": round(float(np.median(differences[here])), 3),
                }
            )
    report["byElevation"] = bands
    return report


def seam_steps(
    provenance: np.ndarray, layers: list[np.ndarray]
) -> dict[tuple[int, int], tuple[np.ndarray, int]]:
    """The step in the ground at every join between two projects.

    Returns, for each pair of layer numbers that meet, the measured steps in
    meters and the count of seam samples where the step could not be measured.

    A seam is a pair of neighboring samples that came from different layers.
    The step there is what the height would change by if the other project
    had supplied the sample: the difference between the two layers at a
    spot both cover. Where the projects only touch and neither covers the
    other's side, the step cannot be measured and is counted as such.
    """
    pairs: dict[tuple[int, int], list[np.ndarray]] = {}
    unmeasured: dict[tuple[int, int], int] = {}

    def collect(here: np.ndarray, there: np.ndarray, here_at, there_at) -> None:
        """`here` and `there` are provenance for neighboring samples, as flat views."""
        seam = (here != there) & (here != NO_SOURCE) & (there != NO_SOURCE)
        codes = np.unique(here[seam].astype(np.int32) * 256 + there[seam])
        for a, b in ((int(code) // 256, int(code) % 256) for code in codes):
            low, high = min(a, b), max(a, b)
            chosen = seam & (here == a) & (there == b)
            better, worse = layers[low - 1], layers[high - 1]
            # Try the spot on each side of the seam, and use the first where both have data.
            step = (worse[here_at] - better[here_at])[chosen]
            other = (worse[there_at] - better[there_at])[chosen]
            step = np.where(np.isfinite(step), step, other)
            pairs.setdefault((low, high), []).append(step[np.isfinite(step)])
            unmeasured[(low, high)] = unmeasured.get((low, high), 0) + int(
                (~np.isfinite(step)).sum()
            )

    left = (slice(None), slice(None, -1))
    right = (slice(None), slice(1, None))
    up = (slice(None, -1), slice(None))
    down = (slice(1, None), slice(None))
    collect(provenance[left], provenance[right], left, right)
    collect(provenance[up], provenance[down], up, down)

    return {
        pair: (np.concatenate(steps), unmeasured[pair]) for pair, steps in sorted(pairs.items())
    }


def seam_report(provenance: np.ndarray, layers: list[np.ndarray]) -> list[dict]:
    """Summarizes seam_steps: one entry per pair of projects that meet."""
    return [
        {
            "between": [low, high],
            "seamSamples": int(steps.size) + unmeasured,
            "unmeasured": unmeasured,
            "step": difference_stats(steps),
        }
        for (low, high), (steps, unmeasured) in seam_steps(provenance, layers).items()
    ]
