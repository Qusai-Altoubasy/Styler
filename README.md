# Styler

An online store for a Jordanian business: a bilingual (Arabic / English) **customer storefront** and a separate **manager dashboard**, backed by a FastAPI service and PostgreSQL, with the AWS infrastructure defined as code and a scripted production deploy with backups and rollback.

![Python](https://img.shields.io/badge/Python-3.14-3776AB?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-async-009688?logo=fastapi&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-4169E1?logo=postgresql&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![AWS CDK](https://img.shields.io/badge/AWS-CDK-FF9900?logo=amazonaws&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)

---

## What it does

**Storefront** (main domain)
- Browse categories and products, with filters and search.
- Product pages with price tiers and colors; fixed-price and "on quote" products.
- Cart with delivery cost by governorate, and a checkout that sends the order to the store over WhatsApp.
- Arabic (RTL) and English (LTR), light and dark themes.

**Manager dashboard** (`admin.<domain>`)
- Manage categories, products, price tiers, colors and images (uploaded straight to S3).
- Follow and update orders.
- Store settings, and a password-protected session (argon2 hash, HttpOnly cookie, revocable sessions).

The two apps are fully separate: customers never download the dashboard code, and the manager's session is never sent with storefront requests.

---

## Architecture

```text
            Customer                         Manager
               │                                │
   CloudFront (<domain>)            CloudFront (admin.<domain>)
     │ /*  → S3 storefront            │ /*  → S3 admin
     │ /media/* → S3 images           │ /media/* → S3 images
     │ /api/*  ──┐                    │ /api/admin/* ──┐
               └──────────┬───────────────────────────┘
                          ▼   (secret origin header per distribution)
                Lightsail server: Caddy ─► FastAPI ─► PostgreSQL
                                     nightly backups ─► S3
```

- **Backend:** Python 3.14, FastAPI, SQLAlchemy 2.1 (async, asyncpg), Alembic migrations, Pydantic v2. Feature-based layout (catalog, orders, settings, auth), one model file per table, pure functions for pricing and order rules.
- **Frontend:** Vite, React 19, TypeScript (strict), React Router, TanStack Query, i18next, pnpm workspaces. API types are generated from the backend's OpenAPI schema.
- **Infrastructure:** AWS CDK (TypeScript), two stacks: S3 buckets, a Lightsail server and its firewall, an IAM user, a cost budget with alerts, an ACM certificate and two CloudFront distributions.
- **Deploy:** Docker multi-stage images (non-root prod image), Docker Compose, Caddy. Scripted releases with migrations, health check and automatic rollback; nightly and pre-deploy database backups to S3, with local and server restores.

---

## Engineering highlights

- **Security by design:** each CloudFront distribution sends its own secret header, and Caddy only lets the admin API through with the admin secret; the API origin policy is an allow-list; rate limiting on login; input validation on every free-text, phone, money and id field.
- **Safe releases:** each backend release lives in its own folder, so a rollback restores its image, settings and Caddyfile; a failed migration or health check leaves the running release in place. This was tested on a stand-in server (failed first release, broken image, failed migration, identical redeploy, restore).
- **Reproducible environments:** every image tag is pinned to an exact version; dev and prod share the same compose layout, external network and volume.
- **Quality checks:** pytest, ruff and mypy (strict) on the backend; vitest, eslint and tsc on the frontend; offline tests for the CDK stacks and the deploy setup.
- **Cost control:** a monthly budget on the project's tagged resources only, emailing an alert when the actual or forecast cost goes over it.

---

## Repository layout

| Folder | Contents |
|---|---|
| [`backend/`](backend/README.md) | FastAPI service, models, migrations, tests |
| [`frontend/`](frontend/README.md) | `storefront/`, `admin/` and `shared/` React apps |
| [`infrastructure/`](infrastructure/README.md) | AWS CDK stacks |
| [`deploy/`](deploy/README.md) | Compose files, Caddyfile, deploy / backup / restore scripts |
| `docs/` | Build plan and brand assets |
| `mvp/` | The first clickable prototype of the storefront |

---

## Run it locally

Only Docker and Node (for the frontend) are needed. One-time setup is described in [`deploy/README.md`](deploy/README.md#one-time-setup-on-each-machine).

```bash
# API on :8000, PostgreSQL on :5432, MinIO (local S3) on :9000
docker compose --env-file deploy/.env.dev -f deploy/compose.dev.yaml up --build

cd frontend && corepack pnpm install
corepack pnpm --dir storefront dev   # http://localhost:5173
corepack pnpm --dir admin dev        # http://localhost:5174
```

---

## Status

Backend, storefront, dashboard, infrastructure code and deploy scripts are complete and checked locally and offline. The production AWS deployment is waiting for the store's AWS account and domain.

## Author

**Qusai Altoubasy** — [LinkedIn](https://www.linkedin.com/in/qusai-altoubasy-b69413242) · [GitHub](https://github.com/Qusai-Altoubasy)
