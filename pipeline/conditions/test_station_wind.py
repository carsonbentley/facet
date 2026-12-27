"""Tests for the day's check of the model's wind against the stations. No network."""

import io
import json
import urllib.error
from datetime import datetime, timedelta, timezone

import numpy as np

import snapshot_grid as grid
import station_wind

SIX = datetime(2026, 12, 26, 6, tzinfo=timezone.utc)
SHAPE = (247, 97)
# Mount Baldy, as the service places it, and somewhere in Nevada.
BALDY = (-111.64, 40.57)
ELSEWHERE = (-115.0, 40.57)
STATIONS = [
    {"id": "AMB", "name": "Alta - Mt Baldy", "elevation": 3373, "provider": "MesoWest"},
    {"id": "CLN", "name": "Alta - Collins", "elevation": 2945, "provider": "MesoWest"},
]


def flat(value: float) -> np.ndarray:
    return np.full(SHAPE, value)


def model(*speeds: float, gust: float = 12.0) -> dict:
    """Hours ending at six, the newest last: a wind to the north-east of each speed in turn."""
    count = len(speeds)
    return {
        SIX - timedelta(hours=count - 1 - n): [flat(speed * 0.6), flat(speed * 0.8), flat(gust)]
        for n, speed in enumerate(speeds)
    }


def reading(when: datetime, speed, gust=None, place=BALDY, unit="wmoUnit:km_h-1") -> dict:
    return {
        "geometry": {"type": "Point", "coordinates": list(place)},
        "properties": {
            "timestamp": when.strftime("%Y-%m-%dT%H:%M:%S+00:00"),
            "windSpeed": {"unitCode": unit, "value": speed},
            "windGust": {"unitCode": unit, "value": gust},
        },
    }


def answer(*features) -> str:
    return json.dumps({"type": "FeatureCollection", "features": list(features)})


class Service:
    """The weather service: an answer for each station, counting what it is asked."""

    def __init__(self, answers: dict):
        self.answers, self.asked = answers, []

    def __call__(self, url: str) -> str:
        station = url.split("/stations/")[1].split("/")[0]
        self.asked.append(url)
        given = self.answers.get(station, answer())
        if isinstance(given, Exception):
            raise given
        return given


def check(stations, hours, service, said=None):
    say = said.append if said is not None else (lambda *_: None)
    return station_wind.compare(stations, hours, service, say, sleep=lambda _: None)


def test_one_request_a_station_covers_the_day_and_half_an_hour_each_side():
    hours = model(*[5.0] * 24)
    service = Service({})
    check(STATIONS, hours, service)
    assert service.asked == [
        f"https://api.weather.gov/stations/{station}/observations"
        "?start=2026-12-25T06:30:00Z&end=2026-12-26T06:30:00Z&limit=500"
        for station in ("AMB", "CLN")
    ]


def test_speeds_are_read_in_metres_a_second_whatever_the_service_counts_in():
    read = station_wind.readings(
        answer(
            reading(SIX, 36.0, 72.0),
            reading(SIX, 7.0, unit="wmoUnit:m_s-1"),
            reading(SIX, None),
            reading(SIX, 10.0, unit="wmoUnit:furlong_fortnight-1"),
        )
    )
    assert [(r["speed"], r["gust"]) for r in read] == [(10.0, 20.0), (7.0, None)]
    assert read[0]["when"] == SIX and (read[0]["longitude"], read[0]["latitude"]) == BALDY


def test_an_hour_takes_the_reading_nearest_it_within_half_an_hour():
    read = station_wind.readings(
        answer(
            reading(SIX - timedelta(minutes=20), 10.0),
            reading(SIX + timedelta(minutes=5), 20.0),
            reading(SIX - timedelta(minutes=31), 30.0),
            reading(SIX - timedelta(hours=2, minutes=31), 40.0),
        )
    )
    hours = [SIX - timedelta(hours=back) for back in (2, 1, 0)]
    paired = station_wind.by_hour(read, hours)
    assert sorted(paired) == hours[1:]
    assert round(paired[SIX]["speed"] * 3.6) == 20
    assert round(paired[SIX - timedelta(hours=1)]["speed"] * 3.6) == 30


def test_the_nearest_sample_is_found_and_a_place_outside_the_box_has_none():
    samples = station_wind.Samples()
    row, column = samples.nearest(*BALDY)
    east, north = grid.samples()
    longitude, latitude = grid.to_lonlat(east[row, column], north[row, column])
    assert abs(longitude - BALDY[0]) < 0.004 and abs(latitude - BALDY[1]) < 0.003
    assert samples.nearest(*ELSEWHERE) is None
    # A corner of the box is a sample of its own.
    corner = grid.to_lonlat(grid.BOX_WEST, grid.BOX_NORTH)
    assert samples.nearest(float(corner[0]), float(corner[1])) == (0, 0)


def test_a_station_is_set_beside_the_model_at_the_hours_it_reported():
    # The model blew 4, 6 and 8 m/s. The station reported at the last two hours only.
    hours = model(4.0, 6.0, 8.0, gust=15.0)
    service = Service(
        {
            "AMB": answer(
                reading(SIX - timedelta(hours=1), 36.0, 54.0),
                reading(SIX, 72.0, 90.0),
            )
        }
    )
    said = []
    result = check(STATIONS, hours, service, said)
    assert result["asked"] == 2 and result["compared"] == 1 and result["unit"] == "m/s"
    assert result["stations"] == [
        {
            "id": "AMB",
            "name": "Alta - Mt Baldy",
            "elevation": 3373,
            "hours": 2,
            "station": 15.0,
            "model": 7.0,
            "stationGust": 25.0,
            "modelGust": 15.0,
        },
        # Collins gave no wind: listed, with nothing beside it.
        {"id": "CLN", "name": "Alta - Collins", "elevation": 2945},
    ]
    assert result["meanDifference"] == 8.0 and result["meanModelLessStation"] == -8.0
    assert said == []


def test_the_model_is_read_where_the_station_stands():
    hours = model(5.0)
    row, column = station_wind.Samples().nearest(*BALDY)
    hours[SIX][0][row, column], hours[SIX][1][row, column] = 0.0, 11.0
    result = check(STATIONS[:1], hours, Service({"AMB": answer(reading(SIX, 36.0))}))
    assert result["stations"][0]["model"] == 11.0 and result["meanModelLessStation"] == 1.0


def test_a_station_outside_the_box_or_at_no_hour_of_the_day_is_not_compared():
    hours = model(5.0, 5.0)
    service = Service(
        {
            "AMB": answer(reading(SIX, 36.0, place=ELSEWHERE)),
            "CLN": answer(reading(SIX - timedelta(hours=5), 36.0)),
        }
    )
    said = []
    assert check(STATIONS, hours, service, said) is None
    assert "without the station check" in said[-1]


def test_a_station_the_service_fails_for_is_passed_over():
    gone = urllib.error.HTTPError("u", 404, "Not Found", None, io.BytesIO())
    service = Service({"AMB": gone, "CLN": answer(reading(SIX, 18.0))})
    result = check(STATIONS, model(5.0), service)
    assert result["compared"] == 1 and result["stations"][1]["station"] == 5.0
    assert "hours" not in result["stations"][0]

    broken = Service({"AMB": answer(reading(SIX, 18.0)), "CLN": "<html>Bad gateway</html>"})
    assert check(STATIONS, model(5.0), broken)["compared"] == 1


def test_a_service_that_has_stopped_answering_is_not_asked_a_hundred_times():
    many = [{"id": f"S{n:02}", "name": f"Station {n}", "elevation": 2500} for n in range(40)]
    down = urllib.error.HTTPError("u", 503, "Service Unavailable", None, io.BytesIO())
    answers = {station["id"]: down for station in many}
    answers["S00"] = answer(reading(SIX, 18.0))
    service = Service(answers)
    said = []
    result = check(many, model(5.0), service, said)
    assert len(service.asked) == 1 + station_wind.GIVE_UP_AFTER
    assert result["asked"] == 6 and result["compared"] == 1 and len(result["stations"]) == 40
    assert "6 of 40 stations were asked" in said[0]


def test_the_check_stops_asking_when_it_has_taken_too_long():
    many = [{"id": f"S{n:02}", "name": f"Station {n}", "elevation": 2500} for n in range(10)]
    service = Service({station["id"]: answer(reading(SIX, 18.0)) for station in many})
    ticks = iter(range(0, 10_000, 100))
    result = station_wind.compare(many, model(5.0), service, lambda *_: None, sleep=lambda _: None, clock=lambda: next(ticks))
    # The clock is read once at the start and once a station: 100 s each, and 360 s is the most.
    assert len(service.asked) == 3 and result["compared"] == 3


def test_no_hours_no_check():
    assert check(STATIONS, {}, Service({})) is None
