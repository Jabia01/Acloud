# Claude Code instructions

The repository-wide engineering and data-safety rules live in AGENTS.md and
apply to every change. They are imported here so Claude Code loads them
automatically; edit AGENTS.md, not this file, when the rules change.

@AGENTS.md

## Quick reference

- Node.js 24 LTS and npm 11 (see `engines` in package.json). Docker is needed
  for local PostgreSQL, MinIO storage and Mailpit.
- First-time setup: `cp .env.example .env`, `npm ci`,
  `npm run build --workspace @backup/shared`, `npm run storage:configure`,
  `npm run services:up`, `npm run db:migrate`. Never overwrite an existing .env.
- Run: `npm run dev:api` (port 3001) and `npm run dev:web` (port 3000).
- Unit tests: `npm test`. Build: `npm run build`. Integration tests need real
  PostgreSQL (`npm run test:integration`); never point tests at production.
- Before committing: `npm run security:scan`.
- Migrations are forward-only SQL in apps/api/migrations. Never edit an applied
  migration; add a new numbered file.
- Never run `docker compose down -v`; it destroys the local database volume.
- The iOS app (apps/ios) needs macOS, Xcode and XcodeGen; it cannot be built in
  Linux environments. Record Swift checks that could not run as unvalidated.
- apps/web uses Next.js 16; read apps/web/AGENTS.md before changing web code.
