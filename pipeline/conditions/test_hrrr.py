"""Tests for the model wind reader. No network and no GRIB library: the model's fields are arrays made here."""

import math
from datetime import datetime, timezone

import numpy as np
import pytest

import hrrr

# The grid of a real HRRR file, read from the hour of 2026-12-23 17:00 UTC.
KEYS = {
    "gridType": "lambert",
    "Nx": 1799,
    "Ny": 1059,
    "DxInMetres": 3000.0,
    "DyInMetres": 3000.0,
    "latitudeOfFirstGridPointInDegrees": 21.138123,
    "longitudeOfFirstGridPointInDegrees": 237.280472,
    "LaDInDegrees": 38.5,
    "LoVInDegrees": 262.5,
    "Latin1InDegrees": 38.5,
    "Latin2InDegrees": 38.5,
    "jScansPositively": 1,
    "uvRelativeToGrid": 1,
}
WHEN = datetime(2026, 12, 23, 17, tzinfo=timezone.utc)
URL = "https://noaa-hrrr-bdp-pds.s3.amazonaws.com/hrrr.20261223/conus/hrrr.t17z.wrfsfcf00.grib2"

# Lines of that hour's real index.
INDEX = """1:0:d=2026122317:REFC:entire atmosphere:anl:
9:4736461:d=2026122317:GUST:surface:anl:
10:6103415:d=2026122317:UGRD:250 mb:anl:
77:47727610:d=2026122317:UGRD:10 m above ground:anl:
78:50109225:d=2026122317:VGRD:10 m above ground:anl:
79:52490840:d=2026122317:WIND:10 m above ground:0-0 day max fcst:
170:153739609:d=2026122317:SBT114:top of atmosphere:anl:
"""


def flat(value: float) -> np.ndarray:
    return np.full((KEYS["Ny"], KEYS["Nx"]), value)


def hour(u=3.0, v=4.0, gust=9.0) -> hrrr.Hour:
    return hrrr.Hour(flat(u), flat(v), flat(gust), dict(KEYS), URL)


def test_an_hour_is_one_file_named_by_its_day_and_hour():
    assert hrrr.url_of(WHEN) == URL
    assert hrrr.url_of(datetime(2027, 1, 2, 3, tzinfo=timezone.utc)).endswith("hrrr.20270102/conus/hrrr.t03z.wrfsfcf00.grib2")


def test_the_index_says_which_bytes_hold_each_field():
    assert hrrr.ranges(INDEX) == {
        "gust": (4736461, 6103414),
        "u": (47727610, 50109224),
        "v": (50109225, 52490839),
    }


def test_the_wind_at_the_hour_is_taken_and_not_another_under_the_same_name():
    twice = INDEX.replace(
        "79:52490840:d=2026122317:WIND:10 m above ground:0-0 day max fcst:",
        "79:52490840:d=2026122317:UGRD:10 m above ground:0-1 hour max fcst:",
    )
    assert hrrr.ranges(twice)["u"] == (47727610, 50109224)


def test_a_field_that_is_last_in_the_file_runs_to_its_end():
    assert hrrr.ranges("1:0:d=2026122317:UGRD:10 m above ground:anl:\n2:5:d=2026122317:VGRD:10 m above ground:anl:\n3:9:d=2026122317:GUST:surface:anl:\n")["gust"] == (9, -1)


def test_an_index_without_a_wanted_field_is_refused():
    with pytest.raises(ValueError, match="gust"):
        hrrr.ranges(INDEX.replace("GUST:surface", "GUST:2 m above ground"))
    with pytest.raises(ValueError):
        hrrr.ranges("<html>Service unavailable</html>")


# From pyproj, EPSG:4326 to the model's cone on its round Earth, on 2026-12-23.
@pytest.mark.parametrize(
    "longitude, latitude, x, y",
    [
        (-97.5, 38.5, 0.0, 0.0),
        (-111.65, 40.6, -1190793.710427368, 325286.721298767),
        (237.280472, 21.138123, -2697520.142521936, -1587306.1525566636),
    ],
)
def test_the_models_map_agrees_with_a_map_library(longitude, latitude, x, y):
    got_x, got_y = hrrr.ModelGrid(KEYS).project(longitude, latitude)
    assert got_x == pytest.approx(x, abs=1e-3) and got_y == pytest.approx(y, abs=1e-3)


def test_the_box_lies_where_it_was_measured_in_the_models_grid():
    grid = hrrr.ModelGrid(KEYS)
    assert grid.row.shape == grid.column.shape == (247, 97)
    # The north-west sample and the south-east one, as the benchmark of ADR 029 found them.
    assert (grid.row[0, 0], grid.column[0, 0]) == pytest.approx((669.7365, 497.8975), abs=1e-3)
    assert (grid.row[-1, -1], grid.column[-1, -1]) == pytest.approx((626.7413, 507.7139), abs=1e-3)


def test_the_terrains_north_is_about_eight_degrees_from_the_models():
    grid = hrrr.ModelGrid(KEYS)
    turn = np.degrees(np.arctan2(grid.north_x, grid.north_y))
    assert turn[123, 48] == pytest.approx(8.38, abs=0.01)
    assert 8.0 < turn.min() < turn.max() < 8.8


def test_turning_keeps_the_speed_and_changes_the_direction():
    east, north, gust = hrrr.on_the_box(hour(u=3.0, v=4.0, gust=9.0))
    assert np.allclose(np.hypot(east, north), 5.0)
    assert np.allclose(gust, 9.0)
    # A wind up the model's grid blows to the north and a little to the west on the terrain's.
    east, north, _ = hrrr.on_the_box(hour(u=0.0, v=10.0))
    angle = math.radians(8.38)
    assert east[123, 48] == pytest.approx(-10 * math.sin(angle), abs=0.01)
    assert north[123, 48] == pytest.approx(10 * math.cos(angle), abs=0.01)


def test_a_sample_reads_between_the_four_cells_around_it():
    rows, columns = np.mgrid[0 : KEYS["Ny"], 0 : KEYS["Nx"]]
    grid = hrrr.ModelGrid(KEYS)
    # A field that is its own row, or its own column, reads back as the sample's place.
    assert np.allclose(grid.blend(rows.astype(float)), grid.row)
    assert np.allclose(grid.blend(columns.astype(float)), grid.column)


def test_a_grid_that_is_not_the_models_or_does_not_hold_the_box_is_refused():
    with pytest.raises(ValueError):
        hrrr.ModelGrid({**KEYS, "gridType": "regular_ll"})
    with pytest.raises(ValueError):
        hrrr.ModelGrid({**KEYS, "jScansPositively": 0})
    with pytest.raises(ValueError, match="not inside"):
        hrrr.ModelGrid({**KEYS, "Ny": 600})


class Archive:
    """The archive with one hour in it, handing out bytes that say which range was asked for."""

    def __init__(self, index=INDEX, lacks=()):
        self.index, self.lacks, self.asked = index, lacks, []

    def __call__(self, url, span):
        self.asked.append((url, span))
        if url.endswith(".idx"):
            return None if "idx" in self.lacks else self.index.encode()
        return None if "body" in self.lacks else repr(span).encode()


def decoder(keys=KEYS):
    values = {b"(4736461, 6103414)": 9.0, b"(47727610, 50109224)": 3.0, b"(50109225, 52490839)": 4.0}
    return lambda message: (flat(values[message]), dict(keys))


def test_an_hour_is_read_as_its_index_and_three_ranges_of_the_file():
    archive = Archive()
    got = hrrr.read_hour(WHEN, get=archive, decode=decoder())
    assert archive.asked[0] == (URL + ".idx", None)
    assert sorted(archive.asked[1:]) == [
        (URL, (4736461, 6103414)),
        (URL, (47727610, 50109224)),
        (URL, (50109225, 52490839)),
    ]
    assert (got.u[0, 0], got.v[0, 0], got.gust[0, 0]) == (3.0, 4.0, 9.0)
    assert got.url == URL and got.fetched_bytes == sum(len(repr(span)) for _, span in archive.asked[1:])


def test_an_hour_not_in_the_archive_yet_is_none():
    assert hrrr.read_hour(WHEN, get=Archive(lacks=("idx",)), decode=decoder()) is None
    assert hrrr.read_hour(WHEN, get=Archive(lacks=("body",)), decode=decoder()) is None


def test_wind_given_by_the_compass_is_refused_and_not_turned_wrongly():
    with pytest.raises(ValueError, match="along its own grid"):
        hrrr.read_hour(WHEN, get=Archive(), decode=decoder({**KEYS, "uvRelativeToGrid": 0}))
