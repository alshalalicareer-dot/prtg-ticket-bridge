# Ticketing Adapter: handoff for the ticketing team

**Audience:** the team that owns the in-house ticketing system. You do not need to know PRTG or this codebase. This page says what the PRTG Ticket Bridge will ask of your API, what we need you to guarantee, and what we still need you to decide.

**Status:** the bridge is built and tested against a **mock** that implements the _proposed_ API below. Nothing here is final until you confirm it. Anything you want different, say so: changing the bridge's adapter is a small, isolated job (`src/adapters/in-house-ticket-adapter.ts`).

## 1. What the bridge does, and what it needs from you

PRTG (our network monitor) sends the bridge a notification when a switch stops answering ping. The bridge keeps one ticket per PRTG sensor:

| PRTG event                                       | The bridge asks your API to                          |
| ------------------------------------------------ | ---------------------------------------------------- |
| Switch goes down                                 | create a ticket                                      |
| Still down (PRTG repeats every 30 min)           | add a comment to that ticket                         |
| Switch recovers                                  | add a resolution note and resolve the ticket         |
| Down again within 2 minutes of recovering (flap) | reopen the same ticket instead of creating a new one |

We do not rely on PRTG retrying a failed notification, so the bridge stores every alert first and calls your API from a background worker. If your API is down or slow, the bridge retries with backoff for about 30 minutes before giving up and flagging the alert for a person. **No alert is lost, but a duplicate ticket is the failure we most want to avoid**, and that depends on you (R2, R5 below).

**Load is tiny.** One worker, one call at a time. A normal outage is 2 calls to open (find, then create), then 1 per repeat, then 1 to resolve. A 50-switch outage is roughly 100 calls, spread over seconds.

### What we need from you (checklist)

- [ ] Confirm or replace the proposed API in section 3
- [ ] Deliver requirements **R1 to R6** (section 2)
- [ ] A **test environment** with a test queue and a service account for the bridge
- [ ] Answer the **open questions** in section 6

## 2. Requirements R1 to R6

Each one says what we need, why, how we will check it, and what happens if it is missing.

### R1. Searchable external key

A ticket field `external_key` holding `prtg:<sensor_id>` (for example `prtg:2041`), set at creation, searchable (exact match).

- **Why:** lets the bridge find a sensor's open ticket, and rebuild its memory if its own database is lost.
- **We check:** create a ticket with a key, then list tickets filtered by that key and status `open`: it is returned.
- **If missing:** the bridge cannot recover after losing its database, and may open a second ticket for a sensor that already has one.

### R2. Create is idempotent on the key

Creating a ticket while one with the same `external_key` is **open** must return the existing ticket (HTTP `200` plus its ID) and create nothing. Once that ticket is resolved, the same key may get a new ticket (`201`).

- **Why:** if the bridge crashes after your API created the ticket but before it noted the ID, its retry sends the same create again. This is what keeps "zero duplicates" true.
- **We check:** send the identical create twice. Expect `201` then `200`, same ID, one ticket.
- **If missing:** a crash at that exact moment can leave a duplicate ticket for a sensor whose previous ticket was already resolved. Rare, but real.

### R3. A least-privilege service account

A dedicated account for the bridge, limited to **one queue**, and to **create, comment, resolve and reopen** (plus read, to search). It cannot delete, reassign, edit other fields or touch other queues.

- **Why:** the bridge's credential sits on a server and is processed from network input; a leak should do little harm.
- **We check:** the account is refused (4xx) for a different queue and for a delete.

### R4. API key or OAuth client credentials, in a header, over HTTPS

We propose `Authorization: Bearer <api key>`. No credentials in URLs. Production must be HTTPS (the bridge refuses plain `http`, except to localhost for development). Tell us how the key is rotated.

- **Why:** credentials in URLs end up in logs.
- **We check:** a missing or wrong key gives `401` (or `403`) and no data.

### R5. Repeats of comment, resolve and reopen are ignored

Either honour an `Idempotency-Key` request header (we send one on `comment`, `resolve` and `reopen`; see section 3), or make the operations naturally repeat-safe:

- the same comment request twice adds one comment
- resolving a resolved ticket is a no-op success
- reopening an open ticket is a no-op success

- **Why:** a retry after a timeout may repeat a request your API already handled.
- **We check:** send each request twice; the ticket shows the effect once.
- **If missing:** a retried comment can appear twice. Annoying, not harmful.

### R6. Documented status names

Tell us exactly which statuses mean open, resolved and reopened, and which transitions the service account may make. We assume two statuses, `open` and `resolved`, a reopened ticket being `open` again, and that **any non-resolved status counts as open** when searching.

- **Why:** the bridge needs to know whether a ticket is still open.
- **We check:** your documentation, plus the open questions in section 6 (especially closed tickets and manual changes).

## 3. Proposed API

All calls are JSON over HTTPS with `Authorization: Bearer <api key>`, `Accept: application/json`, and a body encoded as UTF-8. `{base}` is the configured API root (for example `https://tickets.example.local/api`). Ticket IDs are opaque strings; the bridge URL-encodes them.

| Operation  | Request                                                        | Success                                                                                        |
| ---------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `findOpen` | `GET {base}/tickets?external_key=…&status=open&queue=…`        | `200 {"tickets":[{"id":"…"}]}` (empty list if none)                                            |
| `create`   | `POST {base}/tickets`                                          | `201 {"id":"…"}` new ticket, or `200 {"id":"…"}` if one with that key is already open (**R2**) |
| `comment`  | `POST {base}/tickets/{id}/comments` + `Idempotency-Key` header | `201` (or `200` for a repeated key)                                                            |
| `resolve`  | `POST {base}/tickets/{id}/resolve` + `Idempotency-Key` header  | `200`; resolving a resolved ticket is a no-op                                                  |
| `reopen`   | `POST {base}/tickets/{id}/reopen` + `Idempotency-Key` header   | `200`; reopening an open ticket is a no-op                                                     |

Only the `id` field of a `create` or `findOpen` response is read. Other fields are ignored, so you may add more. Response bodies of `comment`, `resolve` and `reopen` are not read.

### Examples

**create**

```http
POST {base}/tickets
Authorization: Bearer <api key>
Content-Type: application/json

{
  "external_key": "prtg:2041",
  "queue": "NETWORK",
  "title": "[PRTG] SW-HQ-01 (10.1.1.5) is DOWN - Ping",
  "description": "Switch unreachable (ping)\n\nDevice:      SW-HQ-01\nHost:        10.1.1.5\nSensor:      Ping (ID 2041)\nDown since:  2026-12-19 10:15:02\nPRTG says:   Ping timeout\n\nOpen in PRTG: https://prtg.example.local/device.htm?id=2040\n\nThis ticket is managed automatically by the PRTG Ticket Bridge.\nIt will be updated while the device stays down and resolved when it recovers.",
  "priority": "High",
  "category": "Network",
  "assignment_group": "Network Operations"
}
```

```http
HTTP/1.1 201 Created
{ "id": "TCK-10482" }
```

Sent again while that ticket is open: `200 { "id": "TCK-10482" }`, nothing new created.

**findOpen**

```http
GET {base}/tickets?external_key=prtg%3A2041&status=open&queue=NETWORK
```

```http
HTTP/1.1 200 OK
{ "tickets": [ { "id": "TCK-10482" } ] }
```

**comment**, **resolve**, **reopen**

```http
POST {base}/tickets/TCK-10482/comments
Idempotency-Key: 9f2b…64 hex characters…
{ "text": "Still down at 2026-12-19 10:45:02. Repeat #1. PRTG says: Ping timeout" }

POST {base}/tickets/TCK-10482/resolve
{ "note": "Recovered at 2026-12-19 10:51:40. Downtime: 36 min 38 s." }

POST {base}/tickets/TCK-10482/reopen
{ "note": "Down again at 2026-12-19 10:52:10, 30 s after recovery. Ticket reopened instead of creating a new one." }
```

`reopen`'s `note` should be recorded as a comment on the ticket.

### Idempotency-Key

A SHA-256 (64 hex characters) of `operation|ticketId|text`. An identical retry sends an identical key; a different text or operation sends a different key. `create` sends **no** key: the external key guards it (R2), and a reused key could replay the answer of an earlier, already resolved ticket.

### How the bridge reacts to errors

| Your answer                                                   | The bridge                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Network error, timeout (10 s per call), `408`, `429`, `5xx`   | Retries with growing delays (5 s, 10 s, 20 s ... capped at 5 min), 12 attempts, about 30 minutes |
| Any other `4xx` (including `401`, `403`, `404`, `409`, `422`) | **Gives up on that alert at once**; a person must fix the cause and requeue it                   |
| `2xx` whose body cannot be read                               | Treated as a failure and retried                                                                 |

Please answer with a clear `4xx` only when the request itself is wrong, and `5xx` or `503` when you are down or deploying. Error bodies are never read or logged. After 12 failed attempts the alert is marked dead and the bridge's `/healthz/queue` turns `503`; a PRTG HTTP sensor on that URL (set up at rollout) is how the network team gets alerted.

## 4. Ticket content

The bridge builds all text; you only store and display it.

| Ticket field       | Value                                                            |
| ------------------ | ---------------------------------------------------------------- |
| Title              | `[PRTG] {device_name} ({host}) is DOWN - Ping`                   |
| Description        | See template below                                               |
| Priority           | Placeholder `High` until decided (open question 5)               |
| Category           | Placeholder `Network` until decided (open question 5)            |
| Assignment group   | Placeholder `Network Operations` until decided (open question 5) |
| Requester / source | The "PRTG Monitoring" service account                            |
| External key       | `prtg:{sensor_id}`                                               |

Size: the description is about 600 characters plus the PRTG message (at most 2000). A comment is at most about 2100 characters. Tell us if your limits are lower.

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

### Content rules

- All PRTG values are untrusted. The bridge removes control characters and **HTML-escapes** `& < > " '` before they reach a ticket, whatever the rendering format. Whether that is right for your system is open question 4.
- Values are length-limited at the bridge's API (longer ones are rejected, not cut).
- No token or credential ever appears in ticket content.

## 5. Try it before the real system exists

The bridge repository contains a dev-only mock ticketing server that behaves exactly like section 3 (including R2 and R5), and a Postman collection to drive it. See `postman/README.md`. Your API can be checked against the same examples. The bridge's own API (what PRTG calls) is in `docs/openapi.yaml`.

### Acceptance test against your test environment

When your test environment is ready, we run these against it (they mirror `tests/integration/`):

1. create; create again with the same key (R2: `201` then `200`, same ID)
2. findOpen returns it; after resolve, findOpen returns nothing
3. comment, resolve, reopen; each sent twice has its effect once (R5)
4. create again after resolve: a **new** ticket
5. wrong key gives `401`/`403`; a different queue is refused (R3, R4)
6. a slow response (over 10 s) is retried; a `503` is retried; a `422` is not

## 6. Open questions

Please answer or decide. Until you do, the bridge assumes the value in the right-hand column.

| #   | Question                                                                                                                                                                                                                                                                                                                                       | Assumed meanwhile                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| 1   | **API shape.** Is the API in section 3 acceptable (paths, JSON field names, `Bearer` auth, `Idempotency-Key`), or what is the real one? We will adapt the bridge to yours.                                                                                                                                                                     | The proposal in section 3                                     |
| 2   | **R2 and R5.** Can you deliver them for Phase 1? Is `external_key` unique among **open** tickets only (so a resolved key can be reused)? Does your API support `Idempotency-Key`, or is another mechanism easier?                                                                                                                              | Yes to both                                                   |
| 3   | **Auth.** API key or OAuth client credentials? How is it issued and rotated? Is a header `Authorization: Bearer` fine?                                                                                                                                                                                                                         | Static key, Bearer header                                     |
| 4   | **HTML vs plain text.** How are titles and descriptions rendered: plain text, Markdown or HTML? If plain, we drop the escaping (otherwise `&` shows as `&amp;`). If Markdown or HTML, is raw HTML allowed, and do you escape titles yourselves (to avoid double escaping)?                                                                     | HTML-escaped text, safe in every renderer                     |
| 5   | **Real field values.** What are the correct **priority**, **category** and **assignment group** for a switch outage? Are they names or IDs, and which exact values are valid? Also the **queue / project** value.                                                                                                                              | `High` / `Network` / `Network Operations` / queue from config |
| 6   | **Statuses (R6).** Exact names of open, resolved and reopened. Can the service account move a ticket resolved to open? Is there any time limit on reopening, or an automatic close after resolve?                                                                                                                                              | `open`, `resolved`; reopen always allowed                     |
| 7   | **People changing the ticket.** If a person resolves or closes the ticket while the switch is still down, the next repeat alert will try to **comment on a resolved ticket**. Does your API accept that, or return an error? An error (`4xx`) makes that alert dead. What do you want to happen: comment anyway, reopen, or open a new ticket? | Comment is accepted on a resolved ticket                      |
| 8   | **Limits.** Maximum title, description and comment length; rate limits; request size; anything else odd (character set, required fields on create).                                                                                                                                                                                            | UTF-8, no limits below section 4 sizes                        |
| 9   | **Test environment.** Base URL, a test queue, and a service account (R3) for integration tests.                                                                                                                                                                                                                                                | Mock server on localhost                                      |
| 10  | **Production base URL and a contact** for incidents involving the bridge.                                                                                                                                                                                                                                                                      |                                                               |

### System details (fill in)

- API base URL (test / production):
- Auth method and service account:
- Queue / project ID:
- Field name for `external_key`:
- Status names for open / resolved / reopened:
- Rendering format of descriptions (HTML / Markdown / plain):
- Rate limits / quirks:

## 7. For bridge developers

All ticketing calls go through the `TicketAdapter` port. No ticketing-specific code exists outside `src/adapters/`.

```ts
// src/ports/ticket-adapter.ts
export interface TicketDraft {
  externalKey: string; // prtg:<sensor_id>
  title: string;
  description: string; // already escaped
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
  /** Return the open ticket ID for this key, or null. Rebuilds state if the local store is lost. */
  findOpen(externalKey: string): Promise<string | null>;
}
```

- `FakeTicketAdapter`: in memory, for unit tests; can be told to fail on demand.
- `InHouseTicketAdapter`: the real one (section 3).
- Every method throws `TicketingError` with a `retryable` flag. Messages carry the operation and HTTP status only: never a URL, response body or credential, because they are logged and stored.
- The adapter never retries and times out after `BRIDGE_TICKETING_TIMEOUT_MS` (default 10 s). Retry policy lives in the worker; it leaves local state unchanged on failure.
- Settings: `BRIDGE_TICKETING_BASE_URL`, `BRIDGE_TICKETING_API_KEY`, `BRIDGE_TICKETING_QUEUE`, `BRIDGE_TICKETING_TIMEOUT_MS`, `BRIDGE_TICKET_PRIORITY`, `BRIDGE_TICKET_CATEGORY`, `BRIDGE_TICKET_ASSIGNMENT_GROUP` (see `docs/runbook.md`).
