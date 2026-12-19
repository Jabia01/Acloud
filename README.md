# Acloud

Acloud is a privacy-focused cloud backup service for iPhone photos and videos,
launching first in Nigeria with pricing in naira. Customer-data protection and
prevention of data loss take priority over feature delivery.

The product today is a closed, invite-only beta running on staging. See
[launch readiness](docs/guide/launch-readiness.md) for what remains before a
public launch.

## How it fits together

```text
iPhone app (SwiftUI) ──bearer token──┐
                                     ├──> NestJS API ──> PostgreSQL (Supabase)
Browser ──> Next.js web (Vercel) ────┘        │
              server-side proxy,              ├──> Backblaze B2 (private, versioned)
              HttpOnly cookies                ├──> Resend (email)
                                              └──> Paystack (billing, webhooks)
               Durable worker (Railway) runs scheduled and queued jobs.
```

Uploads go straight from the device to private object storage through short-lived
signed URLs. An asset becomes PROTECTED only after the server re-reads the object
and confirms its size and SHA-256. UPLOADED never means PROTECTED, and the app
never deletes originals from the device automatically.

## Repository layout

```text
apps/
  api/          NestJS 11 API, durable job worker, SQL migrations (001-018)
  web/          Next.js 16 customer site, Paystack checkout, staff console at /admin
  ios/          SwiftUI app (XcodeGen project.yml) and local Swift packages
packages/shared TypeScript contracts shared by API and web
infrastructure/
  docker/       Local Compose: PostgreSQL, MinIO, Mailpit, optional API
  railway/      API and worker image, start wrapper, env template
  vercel/       Web deployment notes and env template
  backup/       Encrypted staging database backup tooling
  release/      Database roles and grants
scripts/        Migrations, worker runner, live validators, release checks
docs/guide/     Current developer documentation (start here)
docs/           Earlier ticket-by-ticket notes, kept as historical detail
```

## Quick start

Requires Node.js 24 and npm 11, and Docker with Compose v2. The iOS app needs
macOS, Xcode and XcodeGen.

```sh
cp .env.example .env            # first time only; never overwrite an existing .env
npm ci
npm run build --workspace @backup/shared
npm run storage:configure
npm run services:up             # PostgreSQL, MinIO and Mailpit
npm run db:migrate

npm run dev:api                 # http://localhost:3001
npm run dev:web                 # http://localhost:3000 (second terminal)
```

Local email lands in Mailpit at http://localhost:8025. Never run
`docker compose down -v`; it deletes the local database volume. Use
`npm run services:down` instead.

Full setup, Windows notes and troubleshooting are in
[local development](docs/guide/local-development.md).

## Tests

```sh
npm test                  # unit tests across root, shared, API and web
npm run build             # shared, API and web builds
npm run test:integration  # needs local PostgreSQL; never point at production
npm run test:uploads      # needs local MinIO
npm run security:scan     # run before committing
```

Swift package tests run with `swift test` in each `apps/ios/Packages/*` folder on
macOS. See [local development](docs/guide/local-development.md) for what CI runs.

## Documentation

| Guide | Covers |
| --- | --- |
| [Architecture](docs/guide/architecture.md) | Components, request paths, modules, worker, security model |
| [Data model](docs/guide/data-model.md) | Every table, state machines, migrations, DB roles |
| [API reference](docs/guide/api-reference.md) | Every endpoint, auth, guards and rate limits |
| [Upload and verification](docs/guide/upload-and-verification.md) | Backup, verification, quotas, thumbnails, restore |
| [Billing](docs/guide/billing.md) | Paystack, plans, entitlements, renewals, downgrades |
| [Data lifecycle and privacy](docs/guide/data-lifecycle-and-privacy.md) | Deletion, exports, retention, private beta |
| [Web app](docs/guide/web-app.md) | Pages, proxy routes, staff console |
| [iOS app](docs/guide/ios-app.md) | App, Swift packages, TestFlight |
| [Configuration](docs/guide/configuration.md) | Every environment variable |
| [Deployment](docs/guide/deployment.md) | Railway, Vercel, Supabase, B2, Resend, Paystack |
| [Operations runbook](docs/guide/operations-runbook.md) | Monitoring, backups, incidents |
| [Launch readiness](docs/guide/launch-readiness.md) | What must be built before going live |

## Rules

Read [AGENTS.md](AGENTS.md) before changing anything. In short: never mark media
PROTECTED without server verification, never delete device originals
automatically, keep storage private, enforce quotas and payment state on the
server, never commit secrets, and add a new migration rather than editing an
applied one.
