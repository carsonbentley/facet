# Publish stage

The only code that writes to the storage host ([ADR 018](../../docs/adr/018-storage-and-compute-host.md)), and the code that watches what the host has been asked to do. Reading goes through [the tile Worker](../../worker/README.md). Cloudflare R2 has no spending cap, so the cap is here. The reasoning and the numbers are in [the free-tier budget page](../../docs/architecture/pipelines/free-tier-budget.md).

| File | What it is |
| --- | --- |
| `budget.py` | The free allowance, Facet's lower caps, and the arithmetic that decides whether an upload may start. No network in it |
| `publish.py` | The upload command. Lists the bucket, sends only the files that changed, and refuses before the first file if a cap would be passed |
| `usage.py` | The monitor. Reads the account's real usage from Cloudflare and, past four fifths of an allowance, takes the tile Worker off its public address |
| `test_publish.py` | Tests for all three, against a bucket that is a dictionary. They run in CI |

## Run it

```sh
.venv/bin/pip install -r pipeline/publish/requirements.txt
.venv/bin/python pipeline/publish/publish.py data/terrain/wasatch-1 \
    --prefix terrain/wasatch-1 --content-encoding br --dry-run
.venv/bin/python -m pytest pipeline/publish
```

`--ceiling 500 30000` also holds the prefix's top folder to 500 MB and 30,000 files, which is how `conditions/` is kept small. Past half of either it still uploads, and puts a warning on the run's page in GitHub and in its summary. `--mutable index.json` names a file that is replaced in place: it gets five minutes of cache and is sent last.

`--dry-run` says what would be uploaded and what it would cost, and uploads nothing but the ledger. Take it off to upload. The command reads `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` from the environment.

Do not upload any other way. `aws s3 sync`, `rclone` and the dashboard's upload button all work, and none of them checks a cap or writes to the ledger.
