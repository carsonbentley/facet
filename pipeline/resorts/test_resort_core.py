"""Tests for the resort pipeline's arithmetic. No network and no files but the box."""

import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import resort_core as core  # noqa: E402

# Latitude and longitude with their UTM 12N meters, worked out with PROJ (EPSG:26912).
KNOWN = (
    ((40.5884, -111.6386), (445959.877, 4493263.136)),
    ((41.38, -111.78), (434778.749, 4581235.543)),
    ((40.39, -111.58), (450774.046, 4471206.318)),
)


def way(number, tags, points):
    """An Overpass way whose points are given in grid meters near Alta, turned back to degrees."""
    geometry = [to_degrees(x, y) for x, y in points]
    return {"type": "way", "id": number, "tags": tags, "geometry": geometry}


def to_degrees(x, y):
    """Grid meters to latitude and longitude, by walking to_grid's answer in."""
    lat, lon = 40.6, -111.6
    for _ in range(8):
        e, n = core.to_grid(lat, lon)
        lat += (y - n) / 111_000
        lon += (x - e) / (111_320 * math.cos(math.radians(lat)))
    return {"lat": lat, "lon": lon}


SQUARE = [
    (445000, 4493000),
    (447000, 4493000),
    (447000, 4495000),
    (445000, 4495000),
    (445000, 4493000),
]
RESORT = way(1, {"landuse": "winter_sports", "name": "Test Hill"}, SQUARE)


def test_the_grid_is_proj_to_the_millimeter():
    for (latitude, longitude), (easting, northing) in KNOWN:
        e, n = core.to_grid(latitude, longitude)
        assert abs(e - easting) < 0.001 and abs(n - northing) < 0.001


def test_a_run_keeps_its_piste_name_its_difficulty_and_its_line_in_meters():
    element = way(
        7,
        {
            "piste:type": "downhill",
            "piste:difficulty": "advanced",
            "piste:name": "High Rustler",
            "name": "Some Road",
        },
        [(446000, 4494000), (446000, 4493700), (446100, 4493500)],
    )
    run = core.run_of(element)
    assert run["osm"] == 7
    assert run["name"] == "High Rustler"
    assert run["difficulty"] == "advanced"
    assert run["area"] is False
    assert run["line"] == [(446000.0, 4494000.0), (446000.0, 4493700.0), (446100.0, 4493500.0)]
    assert abs(core.length_of(run["line"]) - (300 + math.hypot(100, 200))) < 0.01


def test_only_downhill_runs_and_real_lifts_are_kept():
    line = [(446000, 4494000), (446000, 4493700)]
    assert core.run_of(way(1, {"piste:type": "nordic"}, line)) is None
    assert core.run_of(way(2, {"piste:type": "downhill;skitour"}, line)) is not None
    assert (
        core.run_of(way(3, {"piste:type": "downhill", "piste:difficulty": "purple"}, line))[
            "difficulty"
        ]
        is None
    )
    assert (
        core.lift_of(way(4, {"aerialway": "chair_lift", "name": "Collins"}, line))["kind"]
        == "chair_lift"
    )
    for not_a_lift in ("station", "pylon", "zip_line"):
        assert core.lift_of(way(5, {"aerialway": not_a_lift}, line)) is None


def test_a_bowl_drawn_as_its_outline_is_marked_as_an_area():
    ring = [(446000, 4494000), (446200, 4494000), (446200, 4493800), (446000, 4494000)]
    assert core.run_of(way(1, {"piste:type": "downhill", "area": "yes"}, ring))["area"] is True
    assert core.run_of(way(2, {"piste:type": "downhill"}, ring))["area"] is False


def test_a_run_belongs_to_the_resort_its_middle_is_inside():
    inside = way(10, {"piste:type": "downhill"}, [(446000, 4494000), (446000, 4493500)])
    # Starts inside and runs far out: its middle is outside but close by.
    edge = way(11, {"piste:type": "downhill"}, [(446900, 4494000), (448900, 4494000)])
    far = way(12, {"piste:type": "downhill"}, [(450000, 4494000), (450500, 4494000)])
    lift = way(13, {"aerialway": "gondola"}, [(445500, 4493500), (446500, 4494500)])
    built = core.build([far, lift, edge, inside, RESORT])
    (resort,) = built["resorts"]
    assert resort["id"] == "test-hill" and resort["name"] == "Test Hill"
    assert [run["osm"] for run in resort["runs"]] == [10, 11]
    assert [item["osm"] for item in resort["lifts"]] == [13]
    assert [run["osm"] for run in built["outside"]["runs"]] == [12]


def test_a_resort_with_no_outline_is_known_by_its_point():
    run = way(20, {"piste:type": "downhill"}, [(452000, 4499000), (452000, 4498600)])
    too_far = way(21, {"piste:type": "downhill"}, [(456000, 4499000), (456000, 4498600)])
    places = {"Point Hill": (452300.0, 4498500.0), "Test Hill": (446000.0, 4494000.0)}
    built = core.build([run, too_far, RESORT], places)
    # Test Hill has an outline, so its point adds nothing.
    assert [resort["id"] for resort in built["resorts"]] == ["point-hill", "test-hill"]
    point_hill = built["resorts"][0]
    assert point_hill["outline"] is None
    assert [item["osm"] for item in point_hill["runs"]] == [20]
    assert [item["osm"] for item in built["outside"]["runs"]] == [21]


def test_the_report_counts_and_holds_no_lines():
    runs = [
        way(
            30,
            {"piste:type": "downhill", "piste:difficulty": "easy", "name": "A"},
            [(446000, 4494000), (446000, 4493000)],
        ),
        way(31, {"piste:type": "downhill"}, [(446100, 4494000), (446100, 4493500)]),
    ]
    lift = way(32, {"aerialway": "chair_lift"}, [(446000, 4493000), (446000, 4494000)])
    report = core.report(core.build([*runs, lift, RESORT]))
    assert report["resorts"]["Test Hill"] == {
        "runs": 2,
        "runsNamed": 1,
        "runAreas": 0,
        "runKm": 1.5,
        "byDifficulty": {"easy": 1, "unrated": 1},
        "lifts": 1,
        "liftKm": 1.0,
    }
    assert "line" not in str(report)


def test_the_same_answer_builds_the_same_file_whatever_order_it_came_in():
    elements = [
        RESORT,
        way(41, {"piste:type": "downhill"}, [(446000, 4494000), (446000, 4493500)]),
        way(40, {"piste:type": "downhill"}, [(446300, 4494000), (446300, 4493500)]),
    ]
    assert core.build(elements) == core.build(elements[::-1])
