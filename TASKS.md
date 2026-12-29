# Implementation Backlog

## Decided

- [x] Stack: Node.js 24 LTS + TypeScript + Fastify + SQLite (2026-12-19)
- [x] Ticketing system: in-house (Node.js / Next.js), owned by our team
- [x] PRTG version: PRTG 2025 is the approved baseline (2026-12-29); end-to-end tested: down creates a ticket, repeat-down comments, up resolves
- [x] Reliability: store-then-process (inbox + background worker with retries) instead of returning 502

## Open Decisions (blockers)

- [ ] Ticketing team agrees to API requirements R1-R6 (`docs/ticketing-adapter.md`); API details and test environment
- [ ] Ticket fields: priority, category, assignment group for switch outages
- [ ] Hosting location for the API (VM, container, which network)
- [ ] Keep PRTG email alerts on in parallel during pilot? (recommended: yes)
- [x] Placeholder names verified on PRTG 2025 (2026-12-29): a real alert (Simulate Error Status) passed validation and created a ticket; all 10 placeholders were substituted
- [ ] Confirm PRTG 2025 connects to the bridge over HTTPS before go-live

## M0 - Foundations

- [x] Project scaffold: `package.json`, TypeScript strict, ESLint, Prettier, Vitest, `.gitignore`, `.editorconfig`
- [x] Git repository and CI (GitHub Actions: lint, type check, format, test, `npm audit`)
- [x] Config loading and validation (`BRIDGE_*` env vars, fail fast)
- [x] Structured JSON logging with token redaction and request IDs
- [x] `GET /healthz` (liveness check is pluggable; database check is added in M1)
- [x] Graceful shutdown (stop accepting, then exit; closing the worker and DB is added when they exist)

## M1 - Core API

- [x] `POST /api/v1/prtg/alerts` accepting form-encoded and JSON (POST only; the GET / query-string fallback was removed, 2026-12-29)
- [x] Token validation (constant time, two tokens for rotation) + IP allowlist with trusted-proxy handling
- [x] Payload validation: lengths, digits-only IDs, unreplaced placeholder detection, body limit
- [x] SQLite migrations: `events` inbox and `alerts` state tables
- [x] Inbox insert with dedupe key; reply 202 with `event_id`

## M2 - Processing

- [x] `AlertProcessor` state machine (create / update / resolve / reopen / ignore); time comes from the event's receive time, so tests need no clock inside the processor (the worker uses the injected `Clock`)
- [x] Outbox worker: per-sensor ordering, leases, exponential backoff, `DEAD` after max attempts (started from `server.ts` in M3, once a real adapter exists)
- [x] `GET /healthz/queue`
- [x] Retention purge of processed events
- [x] Ops scripts: `events:requeue`, `events:discard` (run from `dist/`: `npm run build` first)
- [x] Ticket templates (title, description, comments) with escaping

## M3 - Ticketing adapter

- [x] `TicketAdapter` port + `FakeTicketAdapter` (port and fake were built in M2, which needs them)
- [x] `InHouseTicketAdapter` (create, comment, resolve, reopen, findOpen) with timeout and typed retryable errors. Built against the _proposed_ API contract in `docs/ticketing-adapter.md`; adjust when the ticketing team confirms their API
- [x] Dev-only mock ticketing server (`npm run mock:ticketing`, `tools/mock-ticketing/`) and worker started from `server.ts`

## M4 - Tests

- [ ] Unit tests: state machine (all transitions), worker and inbox cases
- [ ] API tests: auth, validation, duplicates, token never in logs
- [ ] Integration test against the ticketing test environment

## M5 - Deploy and PRTG setup

- [ ] Container image (non-root, read-only root file system, data volume)
- [ ] Deploy behind HTTPS reverse proxy (no query strings in access logs); firewall allows only the PRTG server
- [ ] Infrastructure creates notifications and triggers (`docs/prtg-setup.md`)
- [ ] Dependencies configured so downstream switches pause when the uplink is down
- [ ] PRTG HTTP sensors on `/healthz` and `/healthz/queue`

## M6 - Pilot

- [ ] Enable on 2-3 switches; deliberate outage test
- [ ] Verify create, repeat update, recovery resolve, flap reopen, ticketing-outage recovery
- [ ] Review noise and ticket quality for 2-4 weeks

## M7 - Phase 1 rollout

- [ ] Apply to all switches via group inheritance
- [ ] Decide next alert type (post-review)

## Later (not Phase 1)

- Reconciliation job (compare open tickets vs PRTG down sensors via PRTG API)
- Read-only status dashboard (Next.js, using the ticketing system's design system)
- Postgres + multiple instances for high availability
- Other sensor/device types
- Escalation and paging
