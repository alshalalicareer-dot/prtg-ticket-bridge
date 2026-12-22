# Ticketing Adapter

The ticketing system is **in-house** (Node.js / Next.js, owned by our team). All calls to it go through the `TicketAdapter` interface. No ticketing-specific code exists outside `src/adapters/`.

## Interface

```ts
// src/ports/ticket-adapter.ts
export interface TicketDraft {
  externalKey: string; // PRTG sensor_id
  title: string;
  description: string; // already escaped, see "Content rules"
  priority: string;
  category: string;
  assignmentGroup: string;
}

export interface TicketAdapter {
  /** Create a ticket, or return the existing open one with the same externalKey. Returns the ticket ID. */
  create(draft: TicketDraft): Promise<string>;

  /** Add an update / work note. */
  comment(ticketId: string, text: string): Promise<void>;

  /** Move the ticket to its resolved state with a resolution note. */
  resolve(ticketId: string, resolutionNote: string): Promise<void>;

  /** Reopen a recently resolved ticket (flap handling). */
  reopen(ticketId: string, text: string): Promise<void>;

  /** Return the open ticket ID for this key, or null. Used to rebuild state if the local store is lost. */
  findOpen(externalKey: string): Promise<string | null>;
}
```

Implementations:

- `FakeTicketAdapter`: in memory, for tests. Can be told to fail on demand.
- `InHouseTicketAdapter`: the real one.

Every method throws a typed `TicketingError` that carries a `retryable` flag. Network errors, timeouts, 429 and 5xx count as retryable; other 4xx do not, and the event goes straight to `DEAD` so a person can fix the cause.

## Requirements on the in-house ticketing API

Because we own the ticketing system, we ask its team for these. They are what makes "zero duplicates" hold even when the bridge crashes at a bad moment.

| #   | Requirement                                                                                                                                           | Why                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| R1  | A ticket field `external_key` (here: `prtg:<sensor_id>`), searchable                                                                                  | `findOpen` and state recovery |
| R2  | Creating a ticket while one with the same `external_key` is **open** returns the existing ticket (HTTP 200 + its ID) instead of creating a second one | Safe retries after a crash    |
| R3  | A service account for the bridge, limited to one queue and to create / comment / resolve / reopen                                                     | Least privilege               |
| R4  | Auth by API key or OAuth client credentials, sent in a header over HTTPS                                                                              | No credentials in URLs        |
| R5  | Comment, resolve and reopen ignore repeats of the same request (or accept an `Idempotency-Key` header)                                                | Safe retries                  |
| R6  | Documented status names for open / resolved / reopened                                                                                                | Correct state mapping         |

If R2 or R5 cannot be delivered for Phase 1, the adapter falls back to calling `findOpen` before every `create`. That narrows the duplicate window but does not close it fully.

## Ticketing API contract (proposed)

This is what `InHouseTicketAdapter` calls today. It is a **proposal** for the ticketing team: the dev mock server (`tools/mock-ticketing/`) implements exactly this, and the real API can differ as long as the adapter is changed to match. All calls are JSON over HTTPS with `Authorization: Bearer <api key>`. `{base}` is `BRIDGE_TICKETING_BASE_URL`.

| Operation  | Request                                                                                                                | Success                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `create`   | `POST {base}/tickets` with `external_key`, `queue`, `title`, `description`, `priority`, `category`, `assignment_group` | `201 {"id"}` new ticket, or `200 {"id"}` if one with that key is already open (R2) |
| `findOpen` | `GET {base}/tickets?external_key=prtg:2041&status=open&queue=NETWORK`                                                  | `200 {"tickets":[{"id"}]}`, empty list if none                                     |
| `comment`  | `POST {base}/tickets/{id}/comments` with `{"text"}` and an `Idempotency-Key` header                                    | `201` (or `200` for a repeated key)                                                |
| `resolve`  | `POST {base}/tickets/{id}/resolve` with `{"note"}` and an `Idempotency-Key` header                                     | `200`; resolving a resolved ticket is a no-op                                      |
| `reopen`   | `POST {base}/tickets/{id}/reopen` with `{"note"}` and an `Idempotency-Key` header; the note is added as a comment      | `200`; reopening an open ticket is a no-op                                         |

- Ticket statuses used: `open` and `resolved` (a reopened ticket is `open` again). `findOpen` must treat every non-resolved state as open (R6).
- The `Idempotency-Key` is a SHA-256 of operation, ticket and text, so an identical retry carries the same key (R5). `create` sends none: the external key is its guard (R2).
- Failures: network errors, timeouts, `408`, `429` and `5xx` are retried by the bridge. Any other `4xx` (including `401`/`403`) is final and the event goes `DEAD` for a person to fix.
- Error bodies are never read or logged, so they cannot leak anything into the bridge's logs.

## Field mapping

| Ticket field       | Value                                          |
| ------------------ | ---------------------------------------------- |
| Title              | `[PRTG] {device_name} ({host}) is DOWN - Ping` |
| Description        | See template below                             |
| Priority           | TBD (suggested: High for switch down)          |
| Category           | TBD (e.g. Network / Infrastructure)            |
| Assignment group   | TBD                                            |
| Requester / source | "PRTG Monitoring" service account              |
| External key       | `prtg:{sensor_id}`                             |

### Description template

```
Switch unreachable (ping)

Device:      {device_name}
Host:        {host}
Sensor:      {sensor_name} (ID {sensor_id})
Group:       {group}
Probe:       {probe}
Down since:  {event_time}
PRTG says:   {message}

Open in PRTG: {prtg_base_url}/device.htm?id={device_id}

This ticket is managed automatically by the PRTG Ticket Bridge.
It will be updated while the device stays down and resolved when it recovers.
```

Empty optional fields are left out instead of shown blank.

### Update comment (repeat down)

`Still down at {event_time}. Repeat #{repeat_count}. PRTG says: {message}`

### Reopen comment (flap)

`Down again at {event_time}, {seconds} s after recovery. Ticket reopened instead of creating a new one.`

### Resolution note

`Recovered at {event_time}. Downtime: {duration}.`

Durations are written as `1 h 12 min`, `4 min 30 s`.

## Content rules

- All PRTG values are untrusted. They are escaped for the ticketing system's rendering format (HTML or Markdown) before use.
- Control characters are removed; values are cut to the length limits in `api-spec.md`.
- No token or credential ever appears in ticket content.

## System details (to fill in with the ticketing team)

- API base URL (test and production):
- Auth method and service account:
- Queue / project ID:
- Field name for `external_key`:
- Status names for open / resolved / reopened:
- Rendering format of descriptions (HTML / Markdown / plain):
- Rate limits / quirks:

### Open question: escaping

The bridge currently HTML-escapes every PRTG value (`& < > " '`) and turns control characters into spaces. That is safe whatever the renderer, but a plain-text view would show `&amp;` instead of `&`. **Ticketing team: how are ticket titles and descriptions rendered?** If plain text only, we can drop the HTML escaping. If Markdown or HTML, tell us whether raw HTML is allowed and whether titles are escaped on your side too (to avoid escaping twice).

## Error handling

- Timeout: 10 s per call (`BRIDGE_TICKETING_TIMEOUT_MS`). This no longer affects PRTG, since the worker runs in the background.
- On failure: log the event ID and the error (no secrets), leave local state unchanged, and let the worker retry with backoff.
- The adapter itself never retries; retry policy lives in the worker.
