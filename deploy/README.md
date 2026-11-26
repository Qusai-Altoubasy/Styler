# deploy

Compose files, the deploy script and backups.

| File | Purpose |
|---|---|
| `compose.dev.yaml` | Local development: PostgreSQL, MinIO (images) and the API with auto-reload. Run from the repository root with `docker compose --env-file deploy/.env.dev -f deploy/compose.dev.yaml up --build` |
| `.env.dev.example` | The variables `compose.dev.yaml` needs, with empty values. Committed |
| `.env.dev` | Your local values, copied from `.env.dev.example`. **Not committed** |
| `.env.prod.example` | **The one production file**: every account-, domain- and person-specific value. Committed with empty values |
| `.env.prod` | The real production values, made by `scripts/init-prod-env.sh`. **Not committed** |
| `compose.prod.yaml` | Production on the server: Caddy, the API and PostgreSQL |
| `Caddyfile` | Caddy on the server: checks CloudFront's secret header and keeps `/api/admin/*` to the admin domain |
| `scripts/` | Every script: deploys, backups, restores, the offline checks and the server's own scripts. **What each one does and how to run it: [`scripts/README.md`](scripts/README.md)** |

## Configuration values

The project is open source, so compose files hold **no values**: no user names, passwords, database names or URLs. Every value comes from an env file, and real env files never enter the repository. The file is used twice, which is why every command passes `--env-file deploy/.env.dev`:

- `env_file:` hands its variables to the containers (database credentials, `DATABASE_URL`).
- `--env-file` makes them available to compose itself for `${...}` in `compose.dev.yaml` (`HOST_UID` and `HOST_GID`). Without it compose stops with `set HOST_UID in deploy/.env.dev`.

 Each one has a committed `.example` with the same variables and empty values.

In production, the server's env file is written by `deploy-backend.sh` from `deploy/.env.prod` (see [Production](#production)), and `compose.prod.yaml` passes each service only the variables it needs.

## Containers and images

| Service | Container | Image |
|---|---|---|
| `db` | `styler-db` | `postgres:18.7-alpine3.24` |
| `minio` | `styler-minio` | `cgr.dev/chainguard/minio@sha256:18c8fa28…` (MinIO `RELEASE.2026-11-12T01-15-23Z`), local development only |
| `storage-init` | `styler-storage-init` | `styler-api:dev`, runs once and exits |
| `api` | `styler-api` | `styler-api:dev` (built from `backend/Dockerfile`, target `dev`) |

In production (`compose.prod.yaml`) the containers are `styler-db`, `styler-api` (`styler-api:<short commit hash>`, target `prod`) and `styler-caddy` (`caddy:2.11.9-alpine`).

### Base images

| Image | Base | Why |
|---|---|---|
| API | `python:3.14.10-slim-trixie` | glibc: every Python wheel is available, no builds from source. The prod image is a ~66 MB transfer per deploy |
| Database | `postgres:18.7-alpine3.24` | ~240 MB smaller on disk than the Debian image, with `pg_dump` included |
| Caddy (production) | `caddy:2.11.9-alpine` | small, nothing else needed |
| AWS CLI (backups on the server) | `amazon/aws-cli:2.42.1` | runs only for the upload, so nothing is installed on the server |
| MinIO (local only) | Chainguard's build of the upstream MinIO source, pinned by digest | MinIO no longer publishes its own image. Chainguard's free images only carry the `latest` tag, so the pin is the digest; the MinIO release it contains is noted next to it |

- **Every tag is pinned to an exact version**, so the local machine and the server always run the same images. A floating tag like `postgres:18` moves on its own between pulls. Versions are bumped on purpose, in a commit.
- **The database uses PostgreSQL's builtin locale provider** (`POSTGRES_INITDB_ARGS=--locale-provider=builtin --builtin-locale=C.UTF-8` in the env file). Sorting then comes from PostgreSQL itself, not from the OS's C library, so switching between glibc and musl, or an OS update, can never change sort order and break text indexes. Arabic names sort correctly with it. It only applies when the database is first created on an empty volume.

## Network and volume

The containers talk to each other over an **external** Docker network, and the database is stored on an **external** Docker volume:

| Name | Type | Used for |
|---|---|---|
| `styler-net` | network | all Styler containers; the API reaches PostgreSQL at the host name `db` (the service name) |
| `styler-db-data` | volume | PostgreSQL data (`/var/lib/postgresql`) |

Both are marked `external: true` in every compose file (dev and prod), so compose never creates or deletes them:

- `docker compose down` and even `docker compose down -v` leave the database untouched.
- Dev and prod use the same names, so the compose files look the same on both machines.
- If either one is missing, `docker compose up` stops with an error (`network styler-net declared as external, but could not be found`) instead of quietly starting with an empty database.

## One-time setup on each machine

Run once on Qusai's machine before the first `docker compose up`. On the server, its first-boot script (`infrastructure/lib/server-init.sh`) creates the network, the volume and `/opt/styler`.

The env file (locally; on the server, `deploy-backend.sh` writes it):

```bash
cp deploy/.env.dev.example deploy/.env.dev
```

Then fill in the values (`HOST_UID` and `HOST_GID` are the output of `id -u` and `id -g`). The PostgreSQL user, password, database name and `POSTGRES_INITDB_ARGS` are applied only when the container first starts on an empty volume; changing them later does not change the existing database.

The network and the volume:

```bash
docker network create styler-net
```

```bash
docker volume create styler-db-data
```

Check they exist:

```bash
docker network ls --filter name=^styler-net$
```

```bash
docker volume ls --filter name=^styler-db-data$
```

Deleting the volume deletes the database. On the server, only do it after taking a `pg_dump` and on purpose.

## MinIO (local image storage)

In production, images live in an S3 bucket. Locally, MinIO stands in for it, on `127.0.0.1:9000` (S3 API) and `127.0.0.1:9001` (web console; log in with `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD`).

- **Two addresses.** The API reaches MinIO at `http://minio:9000` (`S3_ENDPOINT_URL`, the service name on `styler-net`). The manager's browser uploads to `http://127.0.0.1:9000` (`S3_PUBLIC_ENDPOINT_URL`), because it runs on your machine, outside Docker. In production both are empty and real S3 is used.
- **The bucket** is prepared by the `storage-init` service on every `up` (`scripts/init_dev_storage.py`, safe to run again): it creates `S3_BUCKET`, adds a rule deleting `tmp/` after one day, and makes `media/` readable without login so the frontend dev server can proxy `/media/*` to it. `tmp/` stays private. Its output: `docker logs styler-storage-init`.
- **Browser uploads (CORS)** are allowed from the origins in `MINIO_API_CORS_ALLOW_ORIGIN`, a server-wide MinIO setting (MinIO does not take per-bucket CORS). Add the dashboard's dev server address there (`http://localhost:5174,http://127.0.0.1:5174`), then recreate the container (`docker compose ... up -d minio`).
- **Data** is on the `styler-minio-data` volume, a normal volume managed by compose, not external: these are throwaway local images, so `docker compose down -v` may delete it, and the next `up` recreates an empty bucket. The tests use their own bucket (`TEST_S3_BUCKET`), which they create and empty.

After changing `.env.dev`, recreate the containers (`up -d`); `restart` does not re-read the env file.

## Production

One Lightsail server runs three containers with `compose.prod.yaml`: Caddy (port 443, the only open port), the API, and PostgreSQL. Two CloudFront distributions sit in front of it, and the apps and images are served from S3. The infrastructure and the day-one steps are in [`infrastructure/README.md`](../infrastructure/README.md).

### Settings: one file

Every production value is in `deploy/.env.prod`, made from the committed `.env.prod.example`:

```bash
deploy/scripts/init-prod-env.sh
```

It copies the example if `.env.prod` is missing. It also fills every empty secret with `openssl rand -hex 32`: the database password and the two CloudFront origin secrets. Running it again keeps existing values. You fill in section 1 by hand, and section 3 (the server's AWS key) after the first `cdk deploy`.

The server never gets this file as it is. `deploy-backend.sh` writes the release folder's `.env.prod` with only what the server needs: database settings, the S3 key and bucket names, the origin secrets and `origin.<domain>`. Bucket names come from the stacks' outputs. The file holds no account id, profile, SSH key path or email. `compose.prod.yaml` then gives each container only its own variables, so the API never sees the origin secrets and Caddy never sees the database password.

### On the server

Each backend deploy is a **release folder**, `/opt/styler/releases/<UTC time>-<commit hash>/`, with everything the server runs. Its files never change after the upload, and the next deploy goes into a new folder, so the running release's files are never touched.

| Path | What |
|---|---|
| `/opt/styler/releases/<release>/` | `.env.prod` (the server's settings), `release.env` (`API_IMAGE_TAG`, this release's image), `compose.prod.yaml`, `Caddyfile` and the `scripts/server/` scripts. Folder and files are private to `ubuntu` |
| `/opt/styler/current` | Link to the running release |
| `/opt/styler/previous` | Link to the release before it |
| `/opt/styler/dc` | Link to the running release's `dc`: `docker compose` with that release's files, e.g. `/opt/styler/dc ps` and `/opt/styler/dc logs -f api` |
| `/opt/styler/backup.sh` | Link to the running release's `backup.sh`: `pg_dump` to the backups bucket (the nightly cron uses this path) |
| `/opt/styler/restore-db.sh` | Link to the running release's `restore-db.sh`: the server half of `restore.sh server` |
| `/opt/styler/backups/` | The last 7 dumps of each kind, and `backup.log` |

The server keeps the running release and the one before it, and only the API images those two use. After a redeploy of the same commit (a settings change), both use one image, so only that image is kept.

Log in with `ssh -i ~/.ssh/styler ubuntu@origin.<domain>` (only from `ADMIN_IP`).

### Logs

The three containers log to the server's **journal** (Docker's `journald` driver), not into the container. Every release recreates the API and Caddy containers. A container's own log would go with it, but the journal keeps the logs of past releases, and of a failed release that was rolled back. The server's first-boot script caps the journal at **500 MB and 30 days**, kept across reboots.

The running containers, as before:

```bash
/opt/styler/dc logs -f api
```

Everything a container name ever logged, across releases:

```bash
journalctl CONTAINER_NAME=styler-api --since yesterday
```

```bash
journalctl CONTAINER_NAME=styler-api --since "2027-01-31 18:00" --until "2027-01-31 19:00"
```

```bash
journalctl CONTAINER_NAME=styler-api -p err --since -7d
```

Use `styler-caddy` or `styler-db` for the others, and add `-f` to follow. Times are the server's (UTC).

What is in them:
- **API:** one line per request (method, path, status) and the app's warnings and errors. No customer names or phone numbers, and the address is Caddy's, not the customer's.
- **Caddy:** start-up, its certificate and errors. Request logging is off.
- **PostgreSQL:** start-up and errors.

CloudFront and S3 access logs are off. The nightly backups have their own log, `/opt/styler/backups/backup.log`.

### Deploying the backend

```bash
deploy/scripts/deploy-backend.sh
```

1. It refuses uncommitted or untracked changes under `backend/` and `deploy/`, so a deploy is always a commit.
2. It builds the `prod` image with `--platform linux/amd64` and tags it `styler-api:<short commit hash>`. This is the same hash the storefront shows under its footer.
3. It sends the image with `docker save | gzip | ssh docker load`. This is skipped if the image is already there.
4. It sends a new release folder with the server's settings, the compose file, the Caddyfile and the `scripts/server/` scripts, as one archive over SSH.
5. It runs that folder's `release.sh` on the server:
   - **If every file is the same as the running release's** (same commit, same settings), it deletes the new folder and stops: nothing restarts, no backup is taken, and `previous` keeps pointing at a real earlier release. `deploy/scripts/deploy-backend.sh --force` releases it anyway.
   - It starts the database and takes a `pg_dump` (`backup.sh pre-deploy`), kept locally and uploaded to S3.
   - It runs `alembic upgrade head` as its own step in the new image. **If the migration fails, the script stops and the running release is untouched**, files included.
   - It starts the new API and Caddy from the new folder, then waits up to 90 seconds for the API's `/health` (the compose healthcheck, inside the server, not through Caddy).
   - **If the API is not healthy, it starts the running release again, with its own image, settings and Caddyfile**, and exits with an error. The database stays on the new migration, which is why migrations must be backward compatible (expand/contract).
   - Once the new API is healthy, it points `current` at the new folder and `previous` at the old one. Until then neither link moves, so a failure needs nothing undone. A failed release folder is deleted.
   - It installs the nightly backup cron (idempotent).
   - It deletes every release folder except `current` and `previous`, and every `styler-api` image they do not use.

Caddy is recreated on every release, since its Caddyfile now comes from a new folder. That is a second or two without the API, as with the API's own restart. The database is not recreated.

This was tried on a stand-in server (Docker in Docker): a failed first release, two good releases with different settings and Caddyfiles, a broken image, a redeploy of the same commit with new settings, the same commit with settings that break it, a failed migration, an identical redeploy (skipped, then forced), and a restore. Every failure left the running release's image, settings and Caddyfile in place, and the database container was never recreated.

### Deploying the frontends

Each app separately:

```bash
deploy/scripts/deploy-frontend.sh storefront
```

```bash
deploy/scripts/deploy-frontend.sh admin
```

The script refuses uncommitted changes under `frontend/`, builds the app, uploads it, and clears CloudFront's cache (`/*`). Files under `assets/` have hashed names and are cached for a year. Everything else (`index.html`, the manifest, icons) is served with `no-cache`. Old assets are kept, so a page that was already open keeps working.

### The first deploy

After step 8 of the infrastructure steps (DNS records in place):

0. Check that the server's first-boot script finished. The last line must be `styler-init: done`:

   ```bash
   ssh -i ~/.ssh/styler ubuntu@origin.<domain> tail -3 /var/log/styler-init.log
   ```

   If it stopped earlier, read the log. The fix is to run the remaining steps of `infrastructure/lib/server-init.sh` by hand, not to replace the server.
1. Deploy the backend:

   ```bash
   deploy/scripts/deploy-backend.sh
   ```

   Caddy gets its Let's Encrypt certificate for `origin.<domain>` on first start, through the TLS-ALPN challenge on port 443 (port 80 is closed). See it with `/opt/styler/dc logs caddy`.
2. Set the manager's password on the server:

   ```bash
   ssh -t -i ~/.ssh/styler ubuntu@origin.<domain> /opt/styler/dc exec -it api python -m cli.set_password
   ```
3. Deploy the storefront:

   ```bash
   deploy/scripts/deploy-frontend.sh storefront
   ```
4. Deploy the dashboard:

   ```bash
   deploy/scripts/deploy-frontend.sh admin
   ```
5. Run the checks at the end of `infrastructure/README.md`. Then run phase 6's "done when":
   - Deploy a deliberately broken version and confirm the rollback.
   - Restore a backup (below).

### Backups

- **Nightly**, from cron at 00:30 UTC (03:30 in Jordan): `backup.sh nightly`. It writes `s3://<backups bucket>/nightly/styler-<UTC time>.dump` (`pg_dump` custom format, compressed).
- **Before every migration**: `backup.sh pre-deploy`. **Before a restore**: `backup.sh pre-restore`.
- The bucket deletes files after 30 days. The server keeps the last 7 of each kind in `/opt/styler/backups/`.
- The server's key can only add files. Listing, downloading and restoring use your own AWS profile.
- No alert is sent if the nightly backup fails. Check `deploy/scripts/restore.sh list` now and then, or `/opt/styler/backups/backup.log`.

### Restoring

```bash
deploy/scripts/restore.sh list
```

```bash
deploy/scripts/restore.sh local
```

```bash
deploy/scripts/restore.sh drop-local
```

- `local [KEY]` restores the newest nightly backup, or `KEY`, into a scratch database `<POSTGRES_DB>_restore` in the local dev PostgreSQL. Use it to test a risky migration on real data (run `alembic upgrade head` with `DATABASE_URL` pointing at the scratch database; the script prints the command), and to prove the backups work. **The copy holds customer data**: drop it with `drop-local` when done, and never copy it anywhere else.
- `server [KEY]` replaces the production database. It asks you to type the domain first, and takes a `pre-restore` backup. It then restores the dump into a fresh database while the API keeps running. Next it stops the API and swaps the two databases by renaming them in one transaction, and starts the API again. This works even when the live schema is newer than the backup (restoring a `pre-deploy` dump after a bad migration). `pg_restore --clean` was tried on that case and fails: it only drops what is in the dump, so new tables and foreign keys block it. The replaced database stays on the server as `<POSTGRES_DB>_before_restore_<time>`. Drop it once the restore is checked:

  ```bash
  ssh -i ~/.ssh/styler ubuntu@origin.<domain> docker exec styler-db dropdb -U <POSTGRES_USER> <name>
  ```

  **After a server restore, bring the schema up to date.** The database now has the backup's schema, while the running API is the latest release. If migrations ran after that backup was taken, the API may need tables or columns the backup does not have. Run the migrations again:

  ```bash
  deploy/scripts/deploy-backend.sh --force
  ```

  `--force` is needed because nothing changed in the release itself. Without it the deploy stops before `alembic upgrade head`. If no migration ran since the backup, this changes nothing.

### The database from your machine

Port 5432 is closed and not published. The container's address on `styler-net` is reachable from the server itself, so tunnel to it. First read the address:

```bash
ssh -i ~/.ssh/styler ubuntu@origin.<domain> "docker inspect -f '{{(index .NetworkSettings.Networks \"styler-net\").IPAddress}}' styler-db"
```

Then open the tunnel and connect a client to `127.0.0.1:15432`:

```bash
ssh -i ~/.ssh/styler -N -L 15432:<that address>:5432 ubuntu@origin.<domain>
```

Or, simpler, a `psql` inside the container:

```bash
ssh -t -i ~/.ssh/styler ubuntu@origin.<domain> /opt/styler/dc exec db psql -U <POSTGRES_USER> -d <POSTGRES_DB>
```

### Offline checks

```bash
deploy/scripts/check.sh
```

It needs Docker only, with no account, domain or server:

- shellcheck on every script.
- `compose.prod.yaml` with `.env.prod.example`.
- `caddy validate`.
- A real Caddy with dummy secrets in front of a dummy API, checking who gets through:
  - no secret, a wrong one, or an empty one: 403;
  - the storefront secret on `/api/admin/*` (in any case or encoding): 403;
  - the secret is removed before the API;
  - `CloudFront-Viewer-Address` is passed on.
- The CDK tests and `cdk synth` with placeholder values.
