# ADR 014: The time model for conditions

- **Status:** Accepted
- **Date:** 2026-12-17
- **Needed by:** M6

## Context

Terrain does not change. Conditions do: M6 puts snow and wind on the map and a slider that moves through the hours ([roadmap](../roadmap.md)). Everything after it reads time the same way. The sun of M7 needs an exact moment. The score of M8 asks what has happened since the last storm. So how a moment of conditions is named, and how the page learns which moments exist, is decided once, here.

The forces:

- **There is no server to ask.** The page reads plain files ([ADR 003](003-static-hosting-scheduled-jobs.md)). It cannot ask "what is the newest hour"; something it can fetch has to say so.
- **Files that never change are cheap, and files that change are not.** A published file is sent with a year's cache lifetime, and the bucket is read through a Worker that answers 100,000 requests a day on the free plan ([the free-tier budget](../architecture/pipelines/free-tier-budget.md)). A file that is replaced in place can be cached for minutes only, and every visit pays for it again.
- **The job is not exact.** GitHub starts scheduled runs late and sometimes skips one ([ADR 024](024-weather-archive.md)). An hour may be missing, and a source may be down for a day. The page must show a gap as a gap.
- **Data is corrected later.** SNOTEL revises its hourly values, and a mistake in the pipeline will one day need an hour made again. A file that never changes cannot be fixed in place.
- **The mountains keep one clock and the files another.** A skier reads mountain time. Utah changes its clocks twice a year, so one local hour happens twice each November and one never happens each March.

What the files of one moment hold, a grid or a picture per tile, and how many days are kept, is a later record. This one is about time only.

## Options considered

1. **Snapshots that never change, named by their time in UTC, and one index file that lists them.** Each hour's conditions go into a folder of their own. A small index says which snapshots exist, and is the only file replaced in place. The page fetches the index, then only the snapshots the slider shows. Costs one short-lived request a visit and a rule that the index is written last.
2. **A "latest" folder, overwritten each hour.** The simplest thing to build, and the page needs no index. There is no past for the slider to move through, every file must be cached briefly, and a visitor can get half of one hour and half of the next while the job is uploading.
3. **Snapshots named by time, and no index.** The page works out the addresses from its own clock and tries them. Nothing is replaced in place at all. A missing hour costs a failed request each time, the page cannot tell "not made yet" from "never will be", it trusts the visitor's clock, and a corrected hour has nowhere to go.
4. **An index for each day.** A finished day's index never changes, and only today's is replaced. It grows without limit and stays cheap to read. A week on the slider is eight requests where option 1 makes one, and the page still needs to be told which days exist.

## Decision

Conditions are published as snapshots that never change, each named by the UTC time it is for, and one index file lists them.

**A snapshot** is everything the page needs to draw one layer at one moment. It lives in a folder of its own:

    conditions/<layer>/<year>/<month>/<day>/<hour>00/

in UTC, for example `conditions/snow-depth/2026/12/18/0300/`. The time is the moment the conditions are for, on the hour. It is not the moment the job ran. A snapshot's folder is written once and never changed.

**Three times are kept apart,** all written in UTC as `2026-12-18T03:00:00Z`:

- **For:** the moment the snapshot shows. This is its name and its place on the slider.
- **Made:** when the pipeline made it.
- **Newest input:** the time of the latest reading that went into it. A snapshot for 03:00 made from a station last heard at 01:10 says so, and the page can.

**The index** is `conditions/index.json`, in a format named `facet-conditions-index/1`. For each layer it lists the snapshots there are, oldest first, each with its three times and its folder. It is the only file of conditions that is replaced in place, through the upload guard's option for such files, and it is cached for five minutes.

**The index is written last.** A run uploads a snapshot's files and then the index that names it. The page can never be told of a snapshot that is half there, and a run that dies in the middle leaves files nobody is pointed at.

**A corrected snapshot is a new folder.** An hour that is made again goes to `<hour>00-r2/`, and the index's entry for that hour is pointed at it. The old folder stays until it is cleaned up. Nothing cached anywhere goes stale, because no address ever changes what it holds.

**A gap is not filled in.** An hour with no snapshot is absent from the index. The slider stops on the hours there are, shows the newest snapshot at or before the chosen moment, and says its time. Nothing is blended between two snapshots.

**The page shows mountain time and says so.** Files and addresses are UTC only. The page turns a time into `America/Denver` for the eye, whatever the visitor's own zone, since the question is always "what was it like up there at 6 this morning". The label carries the zone, MST or MDT, so the hour that happens twice in November reads as two different hours.

**A forecast is a snapshot too.** Its "for" time is ahead of its "made" time, and the index marks it as forecast. When a newer forecast for the same hour comes, the index is pointed at the newer folder, by the same rule as a correction. No forecast is built by this record; the model leaves room for one.

## Consequences

- **Almost everything is cached for good.** A visitor who moves the slider over a day fetches each snapshot once, ever. The cost against the Worker's 100,000 requests a day is the snapshots looked at, plus one index.
- **One request a visit cannot be cached long.** The index is fetched when the page opens and again when the page has been open past its five minutes and the slider is used. It is small: an entry is under 200 bytes, a week of one hourly layer is 168 of them, and it compresses well.
- **New conditions can be five minutes late to a visitor.** For hourly data that is nothing.
- **The index is a single point of failure.** If it is missing or broken the page has terrain and no conditions, and says so. The job checks the index it is about to write against the one it read: a new index that lists fewer snapshots than the last, without a cleanup having run, is refused.
- **The index must not grow without limit.** It lists what is kept, and how much is kept is decided with the files' format, by the storage budget. If the list passes about a megabyte, finished months move into index files of their own that never change, which is option 4 for the old part only. The format's number is there so that this can be done without breaking an old page.
- **Time is one thing everywhere.** The sun of M7 reads the same UTC moment the slider is on, and turns it into a direction with the grid's small turn from true north ([ADR 009](009-projection-and-grid.md)). The score of M8 walks back through the same index.
- **The Worker has to serve the folder.** It answers for terrain and for runs today. Opening `conditions/` is a change to the Worker, which is made with the free-tier budget's owner, as the runs folder was.
- **The weather archive is not this.** The archive of [ADR 024](024-weather-archive.md) keeps raw answers by the time they were pulled, for the pipeline. Snapshots are made from it, by the time they are for, for the page. A snapshot can always be made again from the archive, which is why a correction is cheap.
- **Reversing it is a change to the page and the job, not to the data.** Snapshots are plain folders named by time. Dropping the index for option 3, or splitting it as in option 4, leaves every snapshot where it is. Revisit if conditions ever come more often than hourly, or if the index's one request a visit shows up in the Worker's daily count.
