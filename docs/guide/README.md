# Acloud developer guide

These guides describe the system as it is on `main` (December 2026). They are
written from the code and cite file paths; where something could not be
confirmed it is marked "unverified". Each guide ends with a "Known gaps before
launch" section, and [launch-readiness.md](launch-readiness.md) collects them.

The other files in `docs/` were written ticket by ticket during earlier
development. They are kept as historical detail; where they disagree with these
guides, the code and these guides win.

| Guide | Read it when you need to |
| --- | --- |
| [architecture.md](architecture.md) | Understand the components, request paths, API modules, worker and security model |
| [data-model.md](data-model.md) | Find a table, column, state machine, DB role or how migrations run |
| [api-reference.md](api-reference.md) | Call or change an API endpoint, guard or rate limit |
| [upload-and-verification.md](upload-and-verification.md) | Work on backup, verification, quotas, thumbnails or restore |
| [billing.md](billing.md) | Work on Paystack, plans, entitlements, renewals or downgrades |
| [data-lifecycle-and-privacy.md](data-lifecycle-and-privacy.md) | Work on account deletion, exports, retention or the private beta |
| [web-app.md](web-app.md) | Work on the Next.js site, proxy routes or the staff console |
| [ios-app.md](ios-app.md) | Work on the iPhone app and its Swift packages |
| [local-development.md](local-development.md) | Set up a machine, run services and tests, understand CI |
| [configuration.md](configuration.md) | Look up any environment variable |
| [deployment.md](deployment.md) | Deploy to Railway, Vercel, Supabase and Backblaze B2 |
| [operations-runbook.md](operations-runbook.md) | Monitor, back up, restore and respond to incidents |
| [launch-readiness.md](launch-readiness.md) | See what must be built before going live |

The rules in [AGENTS.md](../../AGENTS.md) apply to every change.
