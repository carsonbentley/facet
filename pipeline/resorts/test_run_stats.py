"""Tests for the measuring of runs, on slopes whose answers are known. No files."""

import math
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

import run_stats as stats  # noqa: E402


def plane(degrees, faces):
    """Ground that is one flat slope: `degrees` steep, facing the compass bearing `faces`."""
    rise = math.tan(math.radians(degrees))
    east, north = math.sin(math.radians(faces)), math.cos(math.radians(faces))
    return lambda x, y: 3000.0 - rise * (x * east + y * north)


def test_places_are_evenly_spaced_and_include_both_ends():
    places = stats.walk([(0, 0), (30, 0), (30, 45)])
    assert places[0] == (0, 0, 0)
    assert places[-1] == pytest.approx((30, 45, 75))
    gaps = {round(b[2] - a[2], 6) for a, b in zip(places, places[1:])}
    assert gaps == {9.375}
    assert (30, pytest.approx(7.5), pytest.approx(37.5)) in [tuple(place) for place in places]


def test_a_run_straight_down_a_slope_has_the_slopes_own_pitch():
    # 30 degrees, facing north-east. The run goes north-east for 400 m on the map.
    ground = plane(30, 45)
    end = 400 / math.sqrt(2)
    whole = stats.run_stats({"osm": 7, "area": False, "line": [(0, 0), (end, end)]}, ground)
    assert whole["length"] == 400
    assert whole["fall"] == round(400 * math.tan(math.radians(30)))
    assert whole["top"] == 3000 and whole["bottom"] == 3000 - whole["fall"]
    assert whole["pitch"] == 30.0
    assert whole["slope"] == 30.0 and whole["steepest"] == 30.0
    assert whole["aspect"] == "NE"


def test_a_track_across_a_slope_is_gentle_on_steep_ground():
    # The ground faces north at 35 degrees. The track drops across it to the east.
    ground = plane(35, 0)
    whole = stats.run_stats({"osm": 8, "area": False, "line": [(0, 0), (500, 50)]}, ground)
    assert whole["slope"] == 35.0
    assert whole["pitch"] == pytest.approx(math.degrees(math.atan2(35, 502.5)), abs=0.1)
    assert whole["aspect"] == "N"


@pytest.mark.parametrize(
    "faces, sector",
    [(0, "N"), (90, "E"), (135, "SE"), (180, "S"), (247.4, "SW"), (247.6, "W"), (338, "N")],
)
def test_the_way_a_slope_faces_is_one_of_eight(faces, sector):
    end = (300 * math.sin(math.radians(faces)), 300 * math.cos(math.radians(faces)))
    whole = stats.run_stats({"osm": 1, "area": False, "line": [(0, 0), end]}, plane(20, faces))
    assert whole["aspect"] == sector


def test_a_run_drawn_uphill_is_measured_from_its_top():
    ground = plane(20, 180)
    down = stats.run_stats({"osm": 3, "area": False, "line": [(0, 0), (0, -350)]}, ground)
    up = stats.run_stats({"osm": 3, "area": False, "line": [(0, -350), (0, 0)]}, ground)
    assert up == down
    assert down["fall"] > 0
    assert [piece["from"] for piece in down["pieces"]] == [0, 90, 180, 260]
    assert [piece["id"] for piece in down["pieces"]] == ["3/0", "3/1", "3/2", "3/3"]
    # The pieces join end to end and their falls add up to the run's.
    assert sum(piece["fall"] for piece in down["pieces"]) == pytest.approx(down["fall"], abs=2)
    assert down["pieces"][0]["top"] == down["top"]
    assert down["pieces"][-1]["bottom"] == down["bottom"]


def test_a_run_that_steepens_has_pieces_that_say_so():
    # Gentle for the first 200 m going south, then twice as steep.
    def ground(x, y):
        return 3000 + 0.2 * y if y > -200 else 2960 + 0.5 * (y + 200)

    whole = stats.run_stats({"osm": 4, "area": False, "line": [(0, 0), (0, -400)]}, ground)
    pitches = [piece["pitch"] for piece in whole["pieces"]]
    gentle, steep = math.degrees(math.atan(0.2)), math.degrees(math.atan(0.5))
    assert pitches == pytest.approx([gentle, gentle, steep, steep], abs=0.1)
    assert whole["steepest"] == pytest.approx(steep, abs=0.1)
    assert whole["slope"] < whole["steepest"]


def test_flat_ground_faces_no_way():
    whole = stats.run_stats({"osm": 5, "area": False, "line": [(0, 0), (300, 0)]}, plane(2, 90))
    assert whole["aspect"] is None


def test_ground_that_is_not_there():
    def half(x, y):
        return 3000 - 0.3 * x if x < 100 else None

    def most(x, y):
        return 3000 - 0.3 * x if x < 450 else None

    run = {"osm": 6, "area": False, "line": [(0, 0), (500, 0)]}
    # A fifth of the run on known ground is not enough to speak for it.
    assert stats.run_stats(run, half) is None
    # Nine tenths is, and the pieces off the ground are left out.
    whole = stats.run_stats(run, most)
    assert whole["fall"] == round(0.3 * 440)
    assert [piece["id"] for piece in whole["pieces"]] == ["6/0", "6/1", "6/2", "6/3"]
    # An open slope is an outline, not a way down.
    assert stats.run_stats({**run, "area": True}, plane(20, 0)) is None


def test_a_lift_is_measured_between_its_ends():
    # The ground faces north, so a lift that goes south goes up.
    ground = plane(25, 0)
    lift = {"osm": 9, "line": [(0, 0), (0, -300), (0, -600)]}
    assert stats.lift_stats(lift, ground) == {
        "length": 600,
        "top": 3000 + round(600 * math.tan(math.radians(25))),
        "bottom": 3000,
        "rise": round(600 * math.tan(math.radians(25))),
    }
    assert stats.lift_stats(lift, lambda x, y: None if y < -500 else 3000.0) is None
