# deploy/scripts

Every script that builds, ships, backs up or checks Styler. Run them from the repository root; each one finds its own way around, so the folder you run them from does not matter.

The production values come from one file, `deploy/.env.prod` (see [`../README.md`](../README.md)). Values that only exist after `cdk deploy`, such as bucket names, the server's IP and distribution ids, are read from the stacks' outputs, so nothing is copied by hand.

| Script | Runs on | When |
|---|---|---|
| [`init-prod-env.sh`](#init-prod-envsh) | Your machine | Once, before anything else |
| [`deploy-backend.sh`](#deploy-backendsh) | Your machine, then the server | Every backend release |
| [`deploy-frontend.sh`](#deploy-frontendsh) | Your machine | Every storefront or dashboard release |
| [`restore.sh`](#restoresh) | Your machine, then the server | Listing or restoring backups |
| [`check.sh`](#checksh) | Your machine | Before every commit that touches `deploy/` or `infrastructure/` |
| [`init_dev_storage.py`](#init_dev_storagepy) | Local Docker | On every local `docker compose up` |
| [`lib/common.sh`](#libcommonsh) | Not run | Helpers the other scripts load |
| [`server/release.sh`](#serverreleasesh) | The server | Called by `deploy-backend.sh` |
| [`server/backup.sh`](#serverbackupsh) | The server | Every night, and before every release and restore |
| [`server/restore-db.sh`](#serverrestore-dbsh) | The server | Called by `restore.sh server` |
| [`server/dc`](#serverdc) | The server | Your own `docker compose` commands |

Two more scripts live with the infrastructure code, because CDK uses them:

| Script | What |
|---|---|
| [`infrastructure/cdk.sh`](../../infrastructure/cdk.sh) | Runs the CDK CLI with the AWS profile and settings from `deploy/.env.prod` |
| [`infrastructure/lib/server-init.sh`](../../infrastructure/lib/server-init.sh) | The server's first-boot script, run once by Lightsail |

---

## On your machine

### `init-prod-env.sh`

Creates `deploy/.env.prod` from `deploy/.env.prod.example`, private to you (mode 600). Then it fills every empty generated secret: the database password and the two CloudFront origin secrets. Last, it lists the values you still have to fill in by hand.

```bash
deploy/scripts/init-prod-env.sh
```

- **Safe to run again:** an existing file is never overwritten, and a secret that already has a value is kept.
- **To replace a leaked origin secret:** empty it in `.env.prod`, run the script, then run `infrastructure/cdk.sh deploy Styler-CloudFront` and `deploy/scripts/deploy-backend.sh`.
- **Never empty `POSTGRES_PASSWORD` after the first deploy.** PostgreSQL takes it only when the database is created, so a new one would lock the API out.

### `deploy-backend.sh`

Releases the API.

1. **Checks first.** It stops if anything under `backend/` or `deploy/` is uncommitted, so a release is always a commit.
2. **Builds** the `linux/amd64` image `styler-api:<short commit hash>`.
3. **Sends it** to the server over SSH. This is skipped when the server already has it.
4. **Sends a new release folder** with the server's settings, the compose file, the Caddyfile and the `server/` scripts.
5. **Runs [`server/release.sh`](#serverreleasesh)** from that folder.

```bash
deploy/scripts/deploy-backend.sh
```

```bash
deploy/scripts/deploy-backend.sh --force
```

- **Without `--force`:** a release that is identical to the running one (same commit, same settings) changes nothing.
- **With `--force`:** it releases anyway. Use it to run the migrations again after a server restore.

### `deploy-frontend.sh`

Builds one app and uploads it to its bucket.

- **`assets/`** (hashed file names) are cached for a year. They are uploaded first, and old ones are never deleted, so a page opened before the release keeps working.
- **Everything else** (`index.html`, icons, the manifest) is revalidated on every visit.
- **Last,** it clears the distribution's CloudFront cache.

It refuses to run with uncommitted changes under `frontend/`.

```bash
deploy/scripts/deploy-frontend.sh storefront
```

```bash
deploy/scripts/deploy-frontend.sh admin
```

- **After a change in `frontend/shared`:** release both apps.
- **When a change spans both sides:** release the backend first.

### `restore.sh`

Lists and restores backups from the backups bucket, using your own AWS credentials. The server's key can only add backups, not read them.

```bash
deploy/scripts/restore.sh list
```

The backups in the bucket, grouped by label (`nightly/`, `pre-deploy/`, `pre-restore/`), oldest first in each.

```bash
deploy/scripts/restore.sh local
```

The newest nightly backup, restored into a scratch database `<POSTGRES_DB>_restore` in the local dev PostgreSQL. Your dev database is not touched. Use it to try a risky migration on real data, and to prove the backups work.

```bash
deploy/scripts/restore.sh drop-local
```

Deletes that scratch database. **It holds customer data: run this after every test.** It needs no AWS session.

```bash
deploy/scripts/restore.sh server
```

**Replaces the production database.**

1. It asks you to type the domain.
2. It takes a `pre-restore` backup.
3. It restores through [`server/restore-db.sh`](#serverrestore-dbsh).

Afterwards, run `deploy/scripts/deploy-backend.sh --force` to bring the schema up to date.

`local` and `server` also take one backup's key, for example:

```bash
deploy/scripts/restore.sh local nightly/styler-2027-01-31T003000Z.dump
```

### `check.sh`

Checks the whole production setup offline: no AWS account, domain or server is needed. It only needs Docker and corepack.

```bash
deploy/scripts/check.sh
```

1. **shellcheck** on every script, in Docker.
2. **The server settings:** `SERVER_ENV_KEYS` in `lib/common.sh` matches, in both directions, what `compose.prod.yaml` and the server scripts use.
3. **`compose.prod.yaml`** with `.env.prod.example`.
4. **The Caddyfile.** First `caddy validate`, then a real Caddy in front of a dummy API, with 14 requests that must pass or be refused. These cover a missing or wrong secret, the storefront's secret on `/api/admin/*` (case and encoding tricks included), and empty secrets failing closed.
5. **CDK:** typecheck, the unit tests, and `cdk synth` with placeholder values.

### `init_dev_storage.py`

Local development only. The `storage-init` service in `compose.dev.yaml` runs it on every `up`. It creates the MinIO bucket and deletes `tmp/` after one day. It also makes `media/` readable, so the frontend dev server can proxy `/media/*`. You never run it yourself. Its output:

```bash
docker logs styler-storage-init
```

### `lib/common.sh`

Not run on its own: every script above loads it. It holds:
- **The production paths and stack names.**
- **`SERVER_ENV_KEYS`:** the one list of settings the server gets.
- **`GENERATED_SECRETS`:** the secrets that `init-prod-env.sh` generates.
- **Helpers:** they read `.env.prod` as data and never run it, check values, refuse uncommitted changes, read stack outputs and run SSH on the server.

---

## On the server

`deploy-backend.sh` puts these in every release folder, `/opt/styler/releases/<UTC time>-<commit hash>/`. Each one works from the folder it is in. `/opt/styler/dc`, `/opt/styler/backup.sh` and `/opt/styler/restore-db.sh` are links into the running release (`/opt/styler/current`). Log in first:

```bash
ssh -i ~/.ssh/styler ubuntu@origin.<domain>
```

### `server/release.sh`

The server half of a backend release. `deploy-backend.sh` runs it; you do not.

1. **An identical release stops here:** if its files match the running release's, nothing changes (unless `--force`).
2. **Database and backup:** it starts the database and takes a `pre-deploy` backup.
3. **Migration:** it runs `alembic upgrade head` as its own step. **If that fails, it stops and the running release is untouched.**
4. **Start and check:** it starts the new API and Caddy, and waits up to 90 seconds for `/health`. **If that fails, the running release starts again with its own image, settings and Caddyfile.** The database stays on the new migration.
5. **Once healthy:** it moves `current` and `previous`, installs the nightly backup cron, and deletes every other release folder and the images they used.

### `server/backup.sh`

`pg_dump` of the database, uploaded to `s3://<backups bucket>/<label>/styler-<UTC time>.dump`. The bucket deletes backups after 30 days, and the last 7 of each label stay in `/opt/styler/backups/`.

Cron runs `nightly` at 00:30 UTC (03:30 in Jordan). `release.sh` runs `pre-deploy`, and `restore.sh server` runs `pre-restore`. To take one by hand, before risky manual work:

```bash
/opt/styler/backup.sh manual
```

The nightly log:

```bash
tail /opt/styler/backups/backup.log
```

No alert is sent if a nightly backup fails, so check `deploy/scripts/restore.sh list` now and then.

### `server/restore-db.sh`

The server half of `restore.sh server`, which runs it with the backup on its input; you do not.

1. **Restore aside:** it restores into a fresh `<POSTGRES_DB>_incoming` database while the API keeps running. If that fails, the live database is not touched.
2. **Swap:** it stops the API and swaps the two databases by renaming them in one transaction, then starts the API again.
3. **Keep the old one:** the replaced database stays as `<POSTGRES_DB>_before_restore_<time>`. Drop it once the restore is checked:

```bash
docker exec styler-db dropdb -U <POSTGRES_USER> <POSTGRES_DB>_before_restore_<time>
```

### `server/dc`

`docker compose` with the running release's compose file, settings and image tag.

```bash
/opt/styler/dc ps
```

The three containers and their health.

```bash
/opt/styler/dc logs -f api
```

The API's log, live (`Ctrl+C` to stop). This shows the running container only.

```bash
journalctl CONTAINER_NAME=styler-api --since yesterday
```

The API's log across releases, including one that was rolled back. The containers log to the server's journal, which keeps 500 MB and 30 days (see "Logs" in [`../README.md`](../README.md#logs)).

```bash
/opt/styler/dc logs --tail 100 caddy
```

Caddy's recent log, for example for its certificate.

```bash
/opt/styler/dc exec -it api python -m cli.set_password
```

Sets a new dashboard password when the manager forgets it.

```bash
/opt/styler/dc exec db psql -U <POSTGRES_USER> -d <POSTGRES_DB>
```

A SQL prompt on the production database.

```bash
/opt/styler/dc restart api
```

Restarts the API only.

Avoid three things:
- **`dc down`:** it stops the whole site. The database survives, because its volume is external.
- **Running another release's `dc up`:** it starts that release without moving `current`.
- **Editing files inside a release folder:** release a commit instead.
