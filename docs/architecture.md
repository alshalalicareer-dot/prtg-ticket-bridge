# Architecture

## Overview

```
                    HTTPS (TLS)            local
PRTG server ──(HTTP Action)──> Reverse proxy ──> Ticket Bridge API ──┐
                                                                      │ 1. validate, authenticate
                                                                      │ 2. persist event (inbox)
                                                                      │ 3. reply 202 (milliseconds)
                                                                      ▼
                                                                   SQLite
                                                       (events inbox + per-sensor alert state)
                                                                      ▲
                                                                      │ 4. claim next event
                                                         Outbox worker (same process)
                                                                      │ 5. apply state machine
                                                                      ▼
                                                        In-house ticketing system API
```

The API never calls the ticketing system while PRTG is waiting. It stores the event durably and answers at once. A background worker does the ticketing calls and retries on failure. We do not rely on PRTG retrying a failed notification, so storing first is how we make sure no alert is lost.

## Components

| Component                 | Responsibility                                                             |
| ------------------------- | -------------------------------------------------------------------------- |
| PRTG notifications        | Fire HTTP calls on Down, repeat-Down and Up                                |
| Reverse proxy             | TLS termination, request size limit, access log **without query strings**  |
| HTTP layer (Fastify)      | Authenticate (token + IP allowlist), validate, persist event, reply 202    |
| Event inbox (SQLite)      | Durable queue of received events; deduplicates repeated deliveries         |
| Outbox worker             | Processes events in order, applies the state machine, retries with backoff |
| Alert processor (domain)  | Decides create / comment / resolve / reopen / ignore. No I/O of its own    |
| Alert repository (SQLite) | Remembers which sensor has which ticket and in which state                 |
| Ticket adapter            | Talks to the ticketing system; the only place with vendor-specific code    |

## Design principles

- **Ports and adapters.** The domain (`AlertProcessor`) depends only on interfaces: `TicketAdapter`, `AlertRepository`, `Clock`. SQLite, HTTP and the ticketing system are plug-in implementations. This keeps the core testable without I/O and lets any part be replaced without touching the logic (dependency inversion, open/closed).
- **Single responsibility per module.** Routing, auth, validation, persistence, state logic and vendor calls each live in their own module.
- **Injected clock.** The debounce window and timestamps use a `Clock` port, so tests control time.
- **Config is validated at startup.** A missing or invalid `BRIDGE_*` variable stops the process with a clear message; it never fails later at runtime.

## Request flow

1. Proxy terminates TLS and forwards to the app on localhost.
2. App checks the source IP against the allowlist (403) and the token (401).
3. App validates the payload (400 on error).
4. App inserts the event into the inbox. If an identical event is already there, nothing new is stored.
5. App replies `202 Accepted` with the `event_id`.
6. Worker picks up the event and runs the state machine (below).
7. On a ticketing failure the event is retried with exponential backoff; after the maximum attempts it is marked `DEAD` and the health endpoint reports it.

## State model (per sensor)

States: `NONE` (no row), `OPEN`, `RESOLVED`.

| Current state                                  | Event         | Action                          | New state |
| ---------------------------------------------- | ------------- | ------------------------------- | --------- |
| NONE                                           | down          | create ticket                   | OPEN      |
| RESOLVED, resolved **within** debounce window  | down          | reopen the same ticket          | OPEN      |
| RESOLVED, resolved **outside** debounce window | down          | create a new ticket             | OPEN      |
| OPEN                                           | down (repeat) | add comment, `repeat_count + 1` | OPEN      |
| OPEN                                           | up            | add recovery comment, resolve   | RESOLVED  |
| NONE / RESOLVED                                | up            | ignore (log only)               | unchanged |

## Reliability and ordering

- **Ordering.** Events for the same sensor are processed strictly in the order received. The worker never starts a sensor's later event while an earlier one is unfinished. This also removes the race where two simultaneous `down` deliveries could create two tickets.
- **Concurrency.** Phase 1 runs one worker that processes one event at a time. Switch outages are infrequent; even a 50-switch storm finishes in seconds.
- **Retries.** Exponential backoff (default 5 s doubling, capped at 5 min) up to `BRIDGE_WORKER_MAX_ATTEMPTS` (default 12; the waits add up to about 30 min). Then the event is `DEAD`. Events after a dead event for the same sensor continue, so one bad event never blocks a sensor forever.
- **Crash safety.** An event left `PROCESSING` by a crash is reclaimed after a lease timeout. Ticket creation is made safe to repeat by the ticketing system's external key (see `ticketing-adapter.md`), so a crash between "ticket created" and "state saved" never produces a duplicate.
- **Known limitation: two writes per event.** After the ticketing call, the worker saves the sensor state and then marks the event `DONE`. These are two separate SQLite writes, not one transaction. A crash between them makes the event run again: at worst one extra comment, or a `repeat_count` one too high. It can never create a second ticket, because ticket creation is guarded by the external key and `findOpen`. Accepted for Phase 1; a unit of work spanning both writes would remove it.
- **Single instance.** SQLite means one running copy of the service. This is a deliberate Phase 1 trade-off. High availability later means switching the repository and inbox to Postgres behind the same interfaces.

## Deduplication

1. **Inbox level.** Key = `sha256(sensor_id | event | event_time)`. A redelivery with the same key is accepted (202) but stored once and processed once. Applied only when `event_time` is present.
2. **State level.** Without `event_time`, the state machine still guarantees one open ticket per sensor: a second `down` becomes a comment, a second `up` is ignored.
3. **Ticketing level.** The ticketing system rejects a second open ticket with the same external key.

## Security

| Control            | Detail                                                                                                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transport          | HTTPS at the reverse proxy. Before go-live, confirm that PRTG 2025 connects to the bridge over HTTPS.                                                                                                                                    |
| Authentication     | Shared token in the POST body only (the query string is not read). Compared in constant time against SHA-256 hashes. Two tokens may be valid at once to allow rotation without downtime.                                                 |
| Source restriction | IP allowlist (PRTG server only) at the firewall **and** in the app. The client IP is taken from `X-Forwarded-For` only when the direct peer is the trusted proxy; otherwise the socket address is used, so the header cannot be spoofed. |
| Input handling     | Strict schema, field length limits, 16 KB body limit, unknown `event` rejected. PRTG text is treated as untrusted and escaped before it goes into a ticket.                                                                              |
| Secrets            | Token never logged (logger redaction + proxy logs without query strings). Ticketing credentials come from environment variables only.                                                                                                    |
| Least privilege    | Ticketing service account can only create, comment, resolve and reopen in one queue. Process runs as a non-root user; container file system is read-only except the data volume.                                                         |
| Supply chain       | Committed lockfile, pinned versions, `npm audit` in CI, minimal dependencies.                                                                                                                                                            |
| Errors             | Responses never contain stack traces or internal details.                                                                                                                                                                                |

## Data model

Table `events` (inbox):

| Column          | Type        | Notes                                                       |
| --------------- | ----------- | ----------------------------------------------------------- |
| id              | TEXT PK     | UUID, returned to the caller as `event_id`                  |
| dedupe_key      | TEXT UNIQUE | nullable; see Deduplication                                 |
| sensor_id       | TEXT        | indexed with `received_at`                                  |
| event           | TEXT        | `down` / `up`                                               |
| payload         | TEXT        | validated payload as JSON, token removed                    |
| received_at     | DATETIME    |                                                             |
| status          | TEXT        | `PENDING` / `PROCESSING` / `DONE` / `DEAD`                  |
| attempts        | INTEGER     |                                                             |
| next_attempt_at | DATETIME    | backoff schedule                                            |
| locked_until    | DATETIME    | lease for crash recovery                                    |
| outcome         | TEXT        | `created` / `updated` / `resolved` / `reopened` / `ignored` |
| ticket_id       | TEXT        | nullable                                                    |
| last_error      | TEXT        | nullable, no secrets                                        |

Table `alerts` (state per sensor):

| Column       | Type     | Notes                       |
| ------------ | -------- | --------------------------- |
| sensor_id    | TEXT PK  | PRTG sensor ID              |
| device_id    | TEXT     |                             |
| device_name  | TEXT     |                             |
| host         | TEXT     |                             |
| ticket_id    | TEXT     | from ticketing system       |
| state        | TEXT     | `OPEN` / `RESOLVED`         |
| first_seen   | DATETIME | start of the current outage |
| last_seen    | DATETIME |                             |
| resolved_at  | DATETIME | nullable                    |
| repeat_count | INTEGER  |                             |

Schema changes go through numbered migration files applied at startup. Rows in `events` with status `DONE` are purged after `BRIDGE_EVENT_RETENTION_DAYS` (default 30).

## Non-functional targets

- API responds in under 200 ms (well within the 5 s requirement)
- Ticket created within 2 minutes of outage start (including PRTG's 60 s Down delay)
- Zero duplicate tickets for the same outage
- Zero lost alerts while the bridge is up; ticketing outages up to ~30 min are absorbed by retries
