"""Tests for the skyline walk, on small made-up ground.

They run in plain Python when numba is not installed, which is how CI runs
them, so the ground is small and the places are few.
"""

import math

import numpy as np
import pytest

from walk import ANGLE_STEP, BEARING_STEP, FIRST_BEARING, Ladder, bearings, skylines

SIDE = 801  # samples 1 m apart
CLIFF = 500  # the column where the ground steps up
HEIGHT = 60.0


def mesa() -> np.ndarray:
    """Level ground, with a tableland 60 m higher over everything east of one line."""
    ground = np.zeros((SIDE, SIDE), dtype=np.float32)
    ground[:, CLIFF:] = HEIGHT
    return ground


def direction(bearing: float) -> int:
    return round((bearing - FIRST_BEARING) / BEARING_STEP)


def degrees(stored) -> float:
    return float(stored) * ANGLE_STEP


def test_the_directions_are_the_23_the_decision_names():
    found = bearings()
    assert len(found) == 23
    assert found[0] == 56.25 and found[-1] == 303.75
    assert found[direction(90)] == 90 and found[direction(180)] == 180


@pytest.mark.parametrize("away", [40, 100, 300])
def test_a_cliff_due_east_stands_as_high_as_arithmetic_says(away):
    # Standing `away` meters west of the cliff, its top is HEIGHT above and
    # `away` meters off: the skyline is the angle whose tangent is their ratio.
    ladder = Ladder().add(mesa(), 1)
    found = skylines(ladder, [CLIFF - away], [400], [0.0])[0]
    expected = math.degrees(math.atan(HEIGHT / away))
    # The walk's steps are up to a sixty-fourth of the distance, so it can
    # first meet the top that much further on, and a byte rounds by half a step.
    lowest = math.degrees(math.atan(HEIGHT / (away * (1 + 1 / 64) + 1))) - ANGLE_STEP / 2
    assert lowest <= degrees(found[direction(90)]) <= expected + ANGLE_STEP / 2


def test_looking_along_a_slant_the_cliff_is_further_and_so_lower():
    # At an angle to the cliff's line the walk reaches it after away / cos(angle).
    ladder = Ladder().add(mesa(), 1)
    away = 100
    found = skylines(ladder, [CLIFF - away], [400], [0.0])[0]
    for bearing in (56.25, 67.5, 123.75):
        reach = away / math.cos(math.radians(bearing - 90))
        expected = math.degrees(math.atan(HEIGHT / reach))
        assert degrees(found[direction(bearing)]) == pytest.approx(expected, abs=1.0)
    assert found[direction(56.25)] < found[direction(67.5)] < found[direction(90)]


def test_south_is_down_the_rows():
    # A tableland over the southern part of the ground: rows count south, so
    # it is the later rows. A place north of it has it due south and to the
    # south-east and south-west, and level ground toward the north-east.
    ground = np.zeros((SIDE, SIDE), dtype=np.float32)
    ground[CLIFF:, :] = HEIGHT
    found = skylines(Ladder().add(ground, 1), [400], [CLIFF - 100], [0.0])[0]
    expected = math.degrees(math.atan(HEIGHT / 100))
    assert degrees(found[direction(180)]) == pytest.approx(expected, abs=1.0)
    assert found[direction(123.75)] > 0 and found[direction(236.25)] > 0
    assert found[direction(56.25)] == 0 and found[direction(303.75)] == 0


def test_with_its_back_to_the_cliff_a_place_sees_a_level_skyline():
    ladder = Ladder().add(mesa(), 1)
    found = skylines(ladder, [CLIFF - 100], [400], [0.0])[0]
    for bearing in (191.25, 225, 270, 303.75):
        assert found[direction(bearing)] == 0


def test_from_the_top_nothing_stands_above_level():
    ladder = Ladder().add(mesa(), 1)
    found = skylines(ladder, [CLIFF + 100], [400], [HEIGHT])[0]
    assert not found.any()


def test_a_place_with_no_ground_gets_a_level_skyline():
    ladder = Ladder().add(mesa(), 1)
    found = skylines(ladder, [CLIFF - 100], [400], [math.nan])[0]
    assert not found.any()


def test_a_skyline_too_steep_for_a_byte_is_stored_as_the_most_a_byte_holds():
    # Two meters from a 60 m wall the top is 88 degrees up, and a byte ends at 75.
    ladder = Ladder().add(mesa(), 1)
    found = skylines(ladder, [CLIFF - 2], [400], [0.0])[0]
    assert found[direction(90)] == 255


def test_a_hole_in_the_ground_does_not_end_the_walk():
    ground = mesa()
    ground[:, 440:460] = np.nan  # a strip with no data between the place and the cliff
    ladder = Ladder().add(ground, 1)
    whole = skylines(Ladder().add(mesa(), 1), [CLIFF - 100], [400], [0.0])[0]
    holed = skylines(ladder, [CLIFF - 100], [400], [0.0])[0]
    assert holed[direction(90)] == whole[direction(90)]


def test_stopping_early_changes_nothing():
    # The walk stops once no ground could stand above what it has found.
    # Told that the highest ground is far higher, it walks on to the edge
    # and must find the same skylines.
    ground = mesa()
    ground[300:340, 200:260] = 25.0  # a second, lower block to the west
    xs, ys, heights = [350, 420, 150], [400, 320, 320], [0.0, 0.0, 0.0]
    early = skylines(Ladder().add(ground, 1), xs, ys, heights)
    late = skylines(Ladder().add(ground, 1), xs, ys, heights, highest=1e9)
    assert np.array_equal(early, late)
    assert early.any()


def test_coarse_levels_far_away_find_the_same_cliff():
    # The second level holds every eighth sample. The walk reads it once its
    # steps are 8 m long, which is from 512 m out, so a place 600 m from the
    # cliff sees the cliff through the coarse level alone.
    wide = np.zeros((1601, 1601), dtype=np.float32)
    wide[:, 1200:] = HEIGHT
    fine_only = skylines(Ladder().add(wide, 1), [600], [800], [0.0])[0]
    with_coarse = skylines(Ladder().add(wide, 1).add(wide[::8, ::8], 8), [600], [800], [0.0])[0]
    expected = math.degrees(math.atan(HEIGHT / 600))
    assert degrees(with_coarse[direction(90)]) == pytest.approx(expected, abs=2 * ANGLE_STEP)
    assert abs(int(with_coarse[direction(90)]) - int(fine_only[direction(90)])) <= 1


def test_the_walk_reads_the_coarse_level_only_once_its_steps_are_that_long():
    # Two levels that disagree: the fine one is level ground everywhere and
    # the coarse one, samples 8 m apart, has the cliff. Steps reach 8 m at
    # 512 m out. A place 600 m from the cliff reads the coarse level by the
    # time it gets there and sees it. A place 100 m from it never leaves the
    # fine level on the way and sees level ground.
    wide = np.zeros((1601, 1601), dtype=np.float32)
    cliff = wide.copy()
    cliff[:, 1200:] = HEIGHT
    ladder = Ladder().add(wide, 1).add(cliff[::8, ::8], 8)
    found = skylines(ladder, [600, 1100], [800, 800], [0.0, 0.0])
    assert found[0, direction(90)] > 0
    assert found[1, direction(90)] == 0


def test_a_fine_level_that_covers_part_of_the_ground_hands_over_to_the_coarse_one():
    # The fine level stops 50 m short of the cliff. Beyond it only the
    # coarse level knows the ground, and the cliff must still be found.
    ground = mesa()
    fine = ground[:, : CLIFF - 50]
    ladder = Ladder().add(fine, 1).add(ground[::4, ::4], 4)
    found = skylines(ladder, [CLIFF - 100], [400], [0.0])[0]
    expected = math.degrees(math.atan(HEIGHT / 100))
    assert degrees(found[direction(90)]) == pytest.approx(expected, abs=1.0)


def test_levels_go_in_finest_first():
    with pytest.raises(ValueError):
        Ladder().add(mesa()[::4, ::4], 4).add(mesa(), 1)
