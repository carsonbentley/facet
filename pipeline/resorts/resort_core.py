"""The resort pipeline's arithmetic, with no network and no files in it.

Turns OpenStreetMap's answer into Facet's runs and lifts: picks out the
downhill runs and the lifts, puts their lines on the grid (UTM zone 12
north, ADR 009), and says which resort each belongs to.

Standard library only.
"""

from __future__ import annotations

import math

# NAD83's ellipsoid (GRS 80) and UTM zone 12.
A = 6378137.0
F = 1 / 298.257222101
K0 = 0.9996
CENTRAL_MERIDIAN = -111.0
FALSE_EASTING = 500000.0

# The lifts that carry people uphill. Stations, pylons and zip lines are not lifts.
LIFTS = {
    "cable_car",
    "gondola",
    "mixed_lift",
    "chair_lift",
    "drag_lift",
    "t-bar",
    "j-bar",
    "platter",
    "rope_tow",
    "magic_carpet",
}
# OpenStreetMap's piste:difficulty values, easiest first.
DIFFICULTIES = ("novice", "easy", "intermediate", "advanced", "expert", "freeride", "extreme")

# A run or lift outside every resort's outline belongs to the resort whose
# outline is within this many meters. Past that it belongs to none.
NEAR_METERS = 1500.0
# A resort with no outline in OpenStreetMap is known by one point, and gets
# what lies within this many meters of it and outside every outline.
PLACE_METERS = 2500.0


def to_grid(latitude: float, longitude: float) -> tuple[float, float]:
    """A latitude and longitude as easting and northing in UTM zone 12 north, in meters.

    Krüger's series to the sixth power of the third flattening, which is
    good to well under a millimeter inside the zone.
    """
    n = F / (2 - F)
    a = A / (1 + n) * (1 + n**2 / 4 + n**4 / 64)
    alpha = (
        n / 2 - 2 * n**2 / 3 + 5 * n**3 / 16,
        13 * n**2 / 48 - 3 * n**3 / 5,
        61 * n**3 / 240,
    )
    phi = math.radians(latitude)
    lam = math.radians(longitude - CENTRAL_MERIDIAN)
    e = 2 * math.sqrt(n) / (1 + n)
    t = math.sinh(math.atanh(math.sin(phi)) - e * math.atanh(e * math.sin(phi)))
    xi = math.atan2(t, math.cos(lam))
    eta = math.atanh(math.sin(lam) / math.sqrt(1 + t * t))
    easting = eta
    northing = xi
    for j, term in enumerate(alpha, start=1):
        easting += term * math.cos(2 * j * xi) * math.sinh(2 * j * eta)
        northing += term * math.sin(2 * j * xi) * math.cosh(2 * j * eta)
    return FALSE_EASTING + K0 * a * easting, K0 * a * northing


Point = tuple[float, float]


def line_of(element: dict) -> list[Point]:
    """A way's line on the grid, to the decimeter."""
    return [
        tuple(round(v, 1) for v in to_grid(p["lat"], p["lon"])) for p in element.get("geometry", [])
    ]


def length_of(line: list[Point]) -> float:
    return sum(math.dist(a, b) for a, b in zip(line, line[1:]))


def inside(point: Point, ring: list[Point]) -> bool:
    """Whether a point is inside a closed ring, by counting crossings."""
    x, y = point
    within = False
    for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
        if (y1 > y) != (y2 > y) and x < x1 + (y - y1) * (x2 - x1) / (y2 - y1):
            within = not within
    return within


def distance_to_ring(point: Point, ring: list[Point]) -> float:
    """How far a point is from a ring's edge."""
    x, y = point
    best = math.inf
    for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
        dx, dy = x2 - x1, y2 - y1
        along = (
            0.0
            if dx == dy == 0
            else max(0.0, min(1.0, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)))
        )
        best = min(best, math.hypot(x - x1 - along * dx, y - y1 - along * dy))
    return best


def middle_of(line: list[Point]) -> Point:
    """The point half-way along a line."""
    half = length_of(line) / 2
    for a, b in zip(line, line[1:]):
        step = math.dist(a, b)
        if step >= half and step > 0:
            share = half / step
            return (a[0] + share * (b[0] - a[0]), a[1] + share * (b[1] - a[1]))
        half -= step
    return line[0]


def kinds_of(tags: dict) -> set[str]:
    """A piste:type tag's values. Mappers join several with ';', and sometimes ',' or ':'."""
    text = tags.get("piste:type", "")
    for mark in ",:":
        text = text.replace(mark, ";")
    return {part.strip() for part in text.split(";") if part.strip()}


def slug(name: str) -> str:
    return "-".join("".join(c if c.isalnum() else " " for c in name.lower()).split())


def resorts_of(elements: list[dict]) -> list[dict]:
    """The resorts: every named winter-sports area drawn as one closed way."""
    resorts = []
    for element in elements:
        tags = element.get("tags", {})
        if element["type"] != "way" or tags.get("landuse") != "winter_sports" or "name" not in tags:
            continue
        ring = line_of(element)
        if len(ring) >= 4 and ring[0] == ring[-1]:
            resorts.append(
                {
                    "id": slug(tags["name"]),
                    "name": tags["name"],
                    "osm": element["id"],
                    "outline": ring[:-1],
                }
            )
    return sorted(resorts, key=lambda resort: resort["id"])


def resort_for(line: list[Point], resorts: list[dict]) -> str | None:
    """The resort a line belongs to: the one its middle is inside, or the nearest one close by."""
    middle = middle_of(line)
    for resort in resorts:
        if inside(middle, resort["outline"]):
            return resort["id"]
    near = min(
        ((distance_to_ring(middle, resort["outline"]), resort["id"]) for resort in resorts),
        default=(math.inf, None),
    )
    return near[1] if near[0] <= NEAR_METERS else None


def run_of(element: dict) -> dict | None:
    """A downhill run from a way, or None if the way is not one."""
    tags = element.get("tags", {})
    if element["type"] != "way" or "downhill" not in kinds_of(tags):
        return None
    line = line_of(element)
    if len(line) < 2:
        return None
    difficulty = tags.get("piste:difficulty")
    return {
        "osm": element["id"],
        "name": tags.get("piste:name") or tags.get("name"),
        "difficulty": difficulty if difficulty in DIFFICULTIES else None,
        # A wide run or a bowl drawn as its outline, not as a line down it.
        "area": tags.get("area") == "yes" and line[0] == line[-1],
        "line": line,
    }


def lift_of(element: dict) -> dict | None:
    """A lift from a way, or None if the way is not one."""
    tags = element.get("tags", {})
    if element["type"] != "way" or tags.get("aerialway") not in LIFTS:
        return None
    line = line_of(element)
    if len(line) < 2:
        return None
    return {"osm": element["id"], "name": tags.get("name"), "kind": tags["aerialway"], "line": line}


def build(elements: list[dict], places: dict[str, Point] | None = None) -> dict:
    """Every resort with its runs and lifts, and what belonged to none.

    `places` names resorts by one point each. One that no outline covers
    becomes a resort without an outline.
    """
    resorts = resorts_of(elements)
    by_id = {resort["id"]: {**resort, "runs": [], "lifts": []} for resort in resorts}
    points = {}
    for name, point in sorted((places or {}).items()):
        covered = any(
            inside(point, resort["outline"])
            or distance_to_ring(point, resort["outline"]) <= NEAR_METERS
            for resort in resorts
        )
        if not covered:
            points[slug(name)] = point
            by_id[slug(name)] = {
                "id": slug(name),
                "name": name,
                "osm": None,
                "outline": None,
                "runs": [],
                "lifts": [],
            }
    stray = {"runs": [], "lifts": []}
    for element in sorted(elements, key=lambda e: (e["type"], e["id"])):
        for kind, made in (("runs", run_of(element)), ("lifts", lift_of(element))):
            if made is None:
                continue
            home = resort_for(made["line"], resorts)
            if home is None:
                middle = middle_of(made["line"])
                near = min(
                    ((math.dist(middle, point), name) for name, point in points.items()),
                    default=(math.inf, None),
                )
                home = near[1] if near[0] <= PLACE_METERS else None
            (by_id[home] if home else stray)[kind].append(made)
    return {"resorts": [by_id[key] for key in sorted(by_id)], "outside": stray}


def report(built: dict) -> dict:
    """Counts and lengths for each resort: the facts, with none of OpenStreetMap's lines."""

    def count(group: dict) -> dict:
        runs = group["runs"]
        by_difficulty = {
            name: sum(1 for run in runs if run["difficulty"] == name)
            for name in (*DIFFICULTIES, None)
            if any(run["difficulty"] == name for run in runs)
        }
        return {
            "runs": len(runs),
            "runsNamed": sum(1 for run in runs if run["name"]),
            "runAreas": sum(1 for run in runs if run["area"]),
            "runKm": round(
                sum(length_of(run["line"]) for run in runs if not run["area"]) / 1000, 1
            ),
            "byDifficulty": {str(name or "unrated"): n for name, n in by_difficulty.items()},
            "lifts": len(group["lifts"]),
            "liftKm": round(sum(length_of(lift["line"]) for lift in group["lifts"]) / 1000, 1),
        }

    return {
        "resorts": {resort["name"]: count(resort) for resort in built["resorts"]},
        "outside": count(built["outside"]),
    }
