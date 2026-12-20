# Weather archive

The hourly pull of station data, kept as it was received ([ADR 024](../../docs/adr/024-weather-archive.md)). The National Weather Service keeps seven days of observations, so a reading this job never saved is gone.

| File | What it is |
| --- | --- |
| `archive.py` | One pull: asks each source for the last three hours and writes one file a source. Standard library only |
| `stations.json` | The stations pulled: 100 weather service stations in the box above 7,000 ft, and 23 SNOTEL sites with where each stands. The conditions job reads the sites from here for its daily check |
| `stations.py` | Makes `stations.json` from the two services' own station lists. Run it again when stations come or go |
| `test_archive.py` | Tests for the pull, with no network. They run in CI |

The job is [`.github/workflows/weather-archive.yml`](../../.github/workflows/weather-archive.yml), asked for every hour. GitHub starts it far less often than that in this repository: three times in the first 15 hours it was watched, on 2026-12-18. So each run asks for everything since the last run that succeeded, and two hours more, up to the seven days the weather service keeps. No reading is lost to a late run; the files are just fewer and larger. It pulls, then hands the folder to [the upload guard](../publish/README.md), which adds it to the bucket under `weather/` and counts it against the free-tier budget.

## Run it

```sh
python pipeline/weather/archive.py --out archive
python pipeline/weather/archive.py --out archive --hours 168   # everything the weather service still has
python -m pytest pipeline/weather
```

This only writes files on your machine. Uploading is the guard's job, and the workflow's.

## A file

`<source>/<year>/<month>/<day>/<hour><minute>.json.xz`, in UTC. Unpacked it is

```json
{
  "source": "nws",
  "pulled": "2026-12-18T00:43:00Z",
  "since": "2026-12-17T21:43:00Z",
  "requests": [
    { "url": "https://api.weather.gov/stations/AMB/observations?start=…", "status": 200, "body": "{ the answer, as text }" },
    { "url": "https://api.weather.gov/stations/SOL/observations?start=…", "status": 503, "error": "Service Unavailable" }
  ]
}
```

- **The body is the answer's text, not a parsed copy,** so nothing a parser would drop is lost.
- **A failure is written down.** A server that is busy or broken is asked three times. What it said last is in the file, and the run goes on to the next station.
- **Pulls overlap.** Each asks for at least three hours, and for two hours more than the gap since the last one, so a reader keeps one of each station and time.
- **A file is never rewritten.** A second pull in the same minute writes nothing.

Measured on 2026-12-17: 79 of the 100 weather stations returned readings, 224 an hour between them. A three-hour pull is 2.7 MB unpacked and 37 kB as xz, which is about 320 MB a year.
