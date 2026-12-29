# Project context for AI-assisted development

## What this is

PRTG Ticket Bridge: receives PRTG HTTP Action notifications and creates/updates/resolves tickets in our in-house ticketing system.

## Ground rules

- Keep it small. Phase 1 = switch ping-down only. Do not add features beyond `TASKS.md`.
- The endpoint must be **idempotent**: same alert delivered twice -> one ticket.
- Dedupe key is `sensor_id`. Never create a second open ticket for the same sensor.
- PRTG 2025 has no custom-header field (seen in testing); auth = token in the POST body. Don't rely on PRTG retrying. Log every request.
- **Store, then process.** The HTTP handler only validates, persists the event and replies 202. All ticketing calls happen in the background worker, with timeouts and retries. See `docs/architecture.md`.
- Never log the shared token or any credential. Never put them in stored payloads, error bodies or tickets.
- Ticketing system access goes through the `TicketAdapter` port in `docs/ticketing-adapter.md`. No ticketing-specific code outside `src/adapters/`.
- Treat all PRTG input as untrusted: validate strictly, escape before it reaches a ticket.

## Stack

Node.js 24 LTS, TypeScript (strict), Fastify, zod, better-sqlite3, pino, Vitest, ESLint + Prettier.

## Layout (planned)

```
src/
  server.ts                 entry point: build app, start worker, graceful shutdown
  app.ts                    Fastify factory (testable without listening)
  config.ts                 BRIDGE_* env, validated with zod, fail fast
  logger.ts                 pino options, redaction
  http/
    routes/alerts.ts        POST/GET /api/v1/prtg/alerts
    routes/health.ts        /healthz, /healthz/queue
    security.ts             token check (constant time), IP allowlist, trusted proxy
    schemas.ts              payload schemas
  domain/
    types.ts                AlertEvent, AlertState, Outcome
    dedupe.ts               inbox dedupe key
    alert-processor.ts      state machine; depends only on ports
    templates.ts            ticket title/description/comment text
  ports/
    ticket-adapter.ts       TicketAdapter interface + TicketingError
    alert-repository.ts
    event-inbox.ts
    clock.ts
  infra/
    db/connection.ts
    db/migrations/NNN_*.ts  SQL as TS modules (ships in the build, no copy step)
    db/sqlite-alert-repository.ts
    db/sqlite-event-inbox.ts
    worker.ts               outbox worker: ordering, leases, backoff
  adapters/
    in-house-ticket-adapter.ts
    fake-ticket-adapter.ts
  cli/                      ops scripts (requeue, discard)
tests/
  unit/  api/  integration/
```

## Conventions

- SOLID, ports and adapters: domain code imports no infrastructure. Wire dependencies in `server.ts` / `app.ts` (constructor injection, no global singletons).
- Strict TypeScript: no `any`, no non-null assertions without a comment. Explicit return types on exported functions.
- Config via environment variables only (`BRIDGE_` prefix).
- Structured JSON logs with `request_id` / `event_id`.
- Errors: typed error classes; HTTP responses never leak internals.
- Every change ships with tests; `npm run check` (lint + typecheck + test) must pass.
- Minimal dependencies; each new one needs a reason.
