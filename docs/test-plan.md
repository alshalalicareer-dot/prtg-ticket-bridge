# Test Plan

Tools: Vitest for unit, API and integration tests. API tests use Fastify's `inject()` (no network). Time-based cases use a fake `Clock`.

Coverage gate in CI: 90 % lines on `src/domain` and `src/http`.

## Unit tests: state machine

| #   | Scenario                                    | Expected                                     |
| --- | ------------------------------------------- | -------------------------------------------- |
| 1   | down, no ticket                             | `created`                                    |
| 2   | down again while open                       | `updated`, `repeat_count + 1`, no new ticket |
| 3   | up, open ticket                             | `resolved`                                   |
| 4   | up, no ticket                               | `ignored`                                    |
| 5   | down after resolve, outside debounce window | new ticket, `created`                        |
| 6   | down after resolve, inside debounce window  | same ticket, `reopened`                      |
| 7   | up when already resolved                    | `ignored`                                    |

## Unit tests: worker and inbox

| #   | Scenario                                                | Expected                                                                                   |
| --- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 8   | ticketing fails with a retryable error                  | event stays `PENDING`, `attempts + 1`, `next_attempt_at` pushed out, alert state unchanged |
| 9   | ticketing fails with a non-retryable error              | event `DEAD` at once                                                                       |
| 10  | retries exhausted                                       | event `DEAD`; later events for the same sensor still run                                   |
| 11  | two events for one sensor                               | processed in received order; the second waits for the first                                |
| 12  | event left `PROCESSING` past its lease                  | reclaimed and processed once                                                               |
| 13  | crash after ticket created, before state saved          | retry returns the same ticket (adapter R2), no duplicate                                   |
| 14  | lost state file, sensor has an open ticket in ticketing | `findOpen` rebuilds the mapping; `updated`, not `created`                                  |

## API tests

- Missing token -> 401; wrong token -> 401; second (rotation) token -> 202
- Token comparison is constant time (unit test on the comparison helper)
- Disallowed source IP -> 403
- Spoofed `X-Forwarded-For` from an untrusted peer is ignored -> 403
- Missing `sensor_id` / `event` -> 400; invalid `event` -> 400; non-numeric `sensor_id` -> 400
- Unreplaced placeholder (e.g. `sensor_id=%sensorid`) -> 400
- Body over 16 KB -> 413; unsupported content type -> 415
- Form, JSON and GET inputs all give 202
- Same event delivered twice -> both 202, second has `duplicate: true` and the same `event_id`; one row stored
- Database write failure -> 500, nothing stored
- Token never appears in logs, in stored payloads, or in error bodies (capture log output and search for it)
- Healthz: 200 normally; `/healthz/queue` 503 with a `DEAD` event or a stale pending event

## Integration tests

Run `InHouseTicketAdapter` against the ticketing system's test environment: create, create again with the same key (R2), comment, resolve, reopen, findOpen, timeout handling, wrong credentials.

## PRTG end-to-end (pilot)

1. Pick 2-3 switches (include one low-risk test switch).
2. Disconnect or pause the ping sensor on the test switch for longer than the Down delay.
3. Confirm: one ticket created within 2 minutes.
4. Wait one repeat interval: confirm one update comment, no second ticket.
5. Restore: confirm the ticket is resolved with downtime noted.
6. Simulate a core uplink failure: confirm dependencies prevent a ticket storm.
7. Flap the link twice within the debounce window: confirm a single ticket, reopened.
8. Stop the ticketing test environment during an outage: confirm the ticket appears once it is back, and `/healthz/queue` reports the backlog meanwhile.

## Acceptance criteria (Phase 1)

- [ ] Every switch-down event during the pilot has a ticket
- [ ] Zero duplicate tickets
- [ ] Creation latency under 2 minutes
- [ ] Tickets auto-resolve on recovery
- [ ] No token leakage in logs, stored data or responses
- [ ] No event lost during a simulated ticketing outage
- [ ] Runbook reviewed by Infrastructure and service desk

## Pilot review (2-4 weeks)

Review missed alerts, noisy tickets, wrong fields, dead events and API failures. Decide go / adjust / extend scope.
