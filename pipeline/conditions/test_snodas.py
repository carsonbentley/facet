"""Tests for reading SNODAS and blending it. No network: the day is a stand-in file."""

from datetime import date, datetime, timezone

import numpy as np
import pytest

import fake_snodas
import snodas

HEADER = {
    "Minimum x-axis coordinate": "-112.0",
    "Maximum y-axis coordinate": "41.0",
    "X-axis resolution": "0.1",
    "Y-axis resolution": "0.1",
}


def test_the_address_of_a_day():
    assert snodas.url_of(date(2026, 12, 9)) == (
        "https://noaadata.apps.nsidc.org/NOAA/G02158/masked/2026/12_Dec/SNODAS_20261209.tar"
    )


def test_a_product_is_read_with_its_header(tmp_path):
    values = np.arange(6, dtype=np.int16).reshape(2, 3)
    tar = fake_snodas.write(tmp_path / "day.tar", date(2026, 12, 20), {"1036tS__": values})
    grid, header = snodas.read_product(tar, "1036tS__")
    assert grid.tolist() == [[0, 1, 2], [3, 4, 5]]
    assert snodas.time_of(header) == datetime(2026, 12, 20, 6, tzinfo=timezone.utc)


def test_a_file_without_the_product_or_that_is_not_a_tar_is_not_snodas(tmp_path):
    tar = fake_snodas.write(tmp_path / "day.tar", date(2026, 12, 20), {"1036tS__": fake_snodas.flat(1)})
    with pytest.raises(snodas.NotSnodas):
        snodas.read_product(tar, "1034tS__")
    (tmp_path / "page.tar").write_text("<html>Service unavailable</html>")
    with pytest.raises(snodas.NotSnodas):
        snodas.read_product(tmp_path / "page.tar", "1036tS__")


def test_a_place_is_counted_from_the_centres_of_the_cells():
    # The north-west cell's centre is half a cell in from the corner.
    row, column = snodas.position(HEADER, -111.95, 40.95)
    assert abs(row) < 1e-9 and abs(column) < 1e-9
    row, column = snodas.position(HEADER, -111.80, 40.75)
    assert abs(row - 2) < 1e-9 and abs(column - 1.5) < 1e-9


def test_blending_is_exact_at_a_centre_and_even_between_four():
    grid = np.array([[0, 100], [200, 300]], dtype=np.int16)
    at = snodas.blend(grid, np.array([0.0, 0.5, 0.0]), np.array([0.0, 0.5, 0.25]))
    assert at.tolist() == [0.0, 150.0, 25.0]


def test_a_cell_with_no_value_takes_no_part():
    grid = np.array([[snodas.SOURCE_NO_VALUE, 100], [200, 300]], dtype=np.int16)
    assert snodas.blend(grid, np.array([0.5]), np.array([0.5]))[0] == 200.0
    nothing = np.full((2, 2), snodas.SOURCE_NO_VALUE, dtype=np.int16)
    assert np.isnan(snodas.blend(nothing, np.array([0.5]), np.array([0.5]))[0])


def test_a_site_is_compared_with_the_one_cell_it_stands_in():
    grid = np.array([[1, 2, 3], [4, snodas.SOURCE_NO_VALUE, 6]], dtype=np.int16)
    assert snodas.cell_at(grid, HEADER, -111.71, 40.99) == 3
    assert snodas.cell_at(grid, HEADER, -111.99, 40.81) == 4
    assert snodas.cell_at(grid, HEADER, -111.85, 40.85) is None
