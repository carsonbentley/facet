"""Makes stations.json: the stations the weather archive pulls (ADR 024).

Asks the National Weather Service for every station in Utah and the snow
survey for every active SNOTEL site in Utah, and keeps the ones inside the
box of the terrain build. Weather stations below 7,000 ft are left out:
the valley floor has hundreds, and the archive is for the mountains.

    .venv/bin/python pipeline/weather/stations.py

Needs rasterio (pipeline/pyramid/requirements.txt) to turn latitude and
longitude into the grid's meters. Run it again when stations come or go.
"""

from __future__ import annotations

import json
import sys
import time
import urllib.request
from datetime import date
from pathlib import Path

from rasterio.warp import transform

HERE = Path(__file__).parent
BOX = json.loads((HERE.parent / "sources" / "wasatch.json").read_text())
LOWEST_METERS = 7000 * 0.3048
USER_AGENT = "facet-weather-archive"
NWS = "https://api.weather.gov/stations?state=UT&limit=500"
SNOTEL = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/stations?stationTriplets=*:UT:SNTL&activeOnly=true"


def get(url: str):
    for attempt in range(4):
        try:
            request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            return json.load(urllib.request.urlopen(request, timeout=60))
        except OSError as error:
            print(f"{error}, trying again", file=sys.stderr)
            time.sleep(3)
    raise SystemExit(f"No answer from {url}")


def inside(box: dict, longitude: float, latitude: float) -> bool:
    (x,), (y,) = transform("EPSG:4326", box["crs"], [longitude], [latitude])
    return box["west"] <= x <= box["east"] and box["south"] <= y <= box["north"]


def main() -> int:
    box = {"crs": BOX["crs"], **BOX["box"]}
    nws = []
    url = NWS
    while url:
        page = get(url)
        if not page.get("features"):
            break
        for feature in page["features"]:
            station = feature["properties"]
            elevation = station["elevation"]["value"]
            if elevation is None or elevation < LOWEST_METERS:
                continue
            if inside(box, *feature["geometry"]["coordinates"]):
                nws.append(
                    {
                        "id": station["stationIdentifier"],
                        "name": station["name"],
                        "elevation": round(elevation),
                        "provider": station.get("provider", ""),
                    }
                )
        url = page.get("pagination", {}).get("next")
    snotel = [
        {
            "triplet": site["stationTriplet"],
            "name": site["name"],
            "elevation": round(site["elevation"] * 0.3048),
            # Where the site stands, for the conditions job's daily check
            # of the snow grid against it (ADR 006).
            "latitude": site["latitude"],
            "longitude": site["longitude"],
        }
        for site in get(SNOTEL)
        if inside(box, site["longitude"], site["latitude"])
    ]
    stations = {
        "what": "The stations the weather archive pulls (ADR 024). Made by stations.py; run it again to bring the list up to date.",
        "box": box,
        "nwsLowestMeters": round(LOWEST_METERS, 1),
        "surveyed": date.today().isoformat(),
        "nws": sorted(nws, key=lambda station: station["id"]),
        "snotel": sorted(snotel, key=lambda site: site["name"]),
    }
    (HERE / "stations.json").write_text(json.dumps(stations, indent=2) + "\n")
    print(f"{len(nws)} weather stations and {len(snotel)} SNOTEL sites in the box.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
