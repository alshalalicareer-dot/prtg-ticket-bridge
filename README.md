# PRTG Ticket Bridge

A small service that turns PRTG alerts into tracked tickets in our in-house ticketing system.

- **Device goes down** -> open a ticket
- **Repeat alert while still down** -> update the same ticket
- **Device recovers** -> resolve the ticket
- **Device flaps (down again shortly after recovery)** -> reopen the same ticket

## Phase 1 scope

- Ping-down alerts only
- Network switches only
- One ticket per PRTG sensor (deduplicated by `sensor_id`)
- Infrastructure configures the PRTG notifications (see `docs/prtg-setup.md`)

Out of scope for Phase 1: other sensor types, other device classes, escalation/paging, SLA timers, two-way sync, a web dashboard.

## Environment constraints

- PRTG version: **PRTG 2025** (approved baseline; Execute HTTP Action notification, no custom-header field seen in testing)
- Auth therefore uses a shared token in the POST body + IP allowlist + HTTPS
- We do not rely on PRTG retrying, so the bridge stores every alert first and does the ticketing work in the background with its own retries

## Development notes

- Run `npm run check` and `npm test` from **PowerShell**, not Git Bash. Under Git Bash Vitest fails with "Vitest failed to find the current suite" (the drive-letter path is loaded twice).

## Stack

| Concern         | Choice                                         |
| --------------- | ---------------------------------------------- |
| Runtime         | Node.js 24 LTS, TypeScript (strict)            |
| HTTP            | Fastify                                        |
| Validation      | zod                                            |
| Storage         | SQLite (better-sqlite3), versioned migrations  |
| Logging         | pino (JSON, secrets redacted)                  |
| Tests / quality | Vitest, ESLint, Prettier                       |
| Deployment      | Behind an HTTPS reverse proxy; single instance |

Same language and tooling as the ticketing system. Next.js is reserved for a possible later dashboard.

## Documents

| File                        | Purpose                                                                      |
| --------------------------- | ---------------------------------------------------------------------------- |
| `docs/GETTING-STARTED.md`   | Clone, build and try it locally and with a real PRTG server                  |
| `docs/architecture.md`      | Components, data flow, state model, reliability, security, data model        |
| `docs/api-spec.md`          | Endpoint contract, fields, responses, errors                                 |
| `docs/openapi.yaml`         | The same contract as OpenAPI 3, for tools and the ticketing team             |
| `postman/`                  | Postman collection, environment and README for end-to-end testing locally    |
| `docs/prtg-setup.md`        | Notification and trigger configuration for Infrastructure                    |
| `docs/ticketing-adapter.md` | Interface to the ticketing system, requirements on its API, ticket templates |
| `docs/test-plan.md`         | Test cases, pilot plan, acceptance criteria                                  |
| `docs/runbook.md`           | Deploy, monitor, troubleshoot, rollback                                      |
| `TASKS.md`                  | Implementation backlog by milestone                                          |
| `CLAUDE.md`                 | Context and conventions for AI-assisted development                          |

## Open decisions

See "Open Decisions" in `TASKS.md`.
