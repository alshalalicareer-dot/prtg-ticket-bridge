# API Specification (v1)

A machine-readable version of this contract is in [`openapi.yaml`](openapi.yaml).

## `POST /api/v1/prtg/alerts`

Receives one PRTG alert, stores it, and replies at once. Ticket work happens afterwards in the background (see `architecture.md`).

`POST` is the only method. Every parameter, including the token, goes in the body; the query string is not read. Other methods on this path get `404`. A token in the URL would end up in proxy and server logs, so it is deliberately not accepted.

### Authentication

- Shared token in the `token` field of the body. Missing or wrong (including a token sent only in the query string) -> `401`.
- Source IP must be in `BRIDGE_ALLOWED_IPS` -> otherwise `403`.

### Parameters

| Name          | Required | Source (PRTG placeholder) | Max length | Notes                                                |
| ------------- | -------- | ------------------------- | ---------- | ---------------------------------------------------- |
| `token`       | yes      | static                    | 256        | shared secret                                        |
| `event`       | yes      | static per notification   | -          | `down` or `up` (case-insensitive)                    |
| `sensor_id`   | yes      | `%sensorid`               | 32         | digits only; dedupe key                              |
| `device_id`   | yes      | `%deviceid`               | 32         | digits only                                          |
| `device_name` | yes      | `%device`                 | 255        |                                                      |
| `host`        | yes      | `%host`                   | 255        | IP or DNS name                                       |
| `sensor_name` | no       | `%name`                   | 255        | e.g. "Ping"                                          |
| `status`      | no       | `%status`                 | 255        | informational                                        |
| `message`     | no       | `%message`                | 2000       | PRTG message text                                    |
| `event_time`  | no       | `%datetime`               | 64         | PRTG timestamp, kept as text; used for deduplication |
| `group`       | no       | `%group`                  | 255        |                                                      |
| `probe`       | no       | `%probe`                  | 255        |                                                      |

- Accepted content types: `application/x-www-form-urlencoded`, or `application/json`.
- Maximum body size: 16 KB.
- Unknown parameters are ignored.
- Text is trimmed. A value that still holds an unreplaced placeholder (e.g. `%sensorid`) is rejected with `400`, because it means the notification is misconfigured.

### Responses

Accepted (new event):

```json
HTTP/1.1 202 Accepted
{
  "status": "accepted",
  "event_id": "5f0c1c9e-3a0e-4f7b-9d7e-2b8f3c1a4e55",
  "sensor_id": "2041",
  "duplicate": false
}
```

Accepted (same event already received): same body with `"duplicate": true` and the original `event_id`.

Error body:

```json
{ "error": "invalid_parameter", "message": "sensor_id is required", "request_id": "req-..." }
```

| Code | `error`                  | Meaning                                                                                |
| ---- | ------------------------ | -------------------------------------------------------------------------------------- |
| 202  | -                        | Event stored; it will be processed                                                     |
| 400  | `invalid_parameter`      | Missing, malformed or unreplaced parameter                                             |
| 401  | `unauthorized`           | Bad or missing token                                                                   |
| 403  | `forbidden`              | Source IP not allowed                                                                  |
| 413  | `payload_too_large`      | Body over the limit                                                                    |
| 415  | `unsupported_media_type` | Content type not accepted                                                              |
| 500  | `internal_error`         | Unexpected error, e.g. the database could not be written. The event is **not** stored. |

Error messages never include the token, stack traces or internal paths. Every response carries an `X-Request-Id` header that also appears in the logs.

### Processing result (asynchronous)

The worker records one outcome per event. It appears in the logs and in the `events` table, not in the HTTP response.

| `event` | Sensor state                     | Outcome                   |
| ------- | -------------------------------- | ------------------------- |
| down    | no ticket                        | `created`                 |
| down    | open ticket                      | `updated` (comment added) |
| down    | resolved within debounce window  | `reopened`                |
| down    | resolved outside debounce window | `created` (new ticket)    |
| up      | open ticket                      | `resolved`                |
| up      | no open ticket                   | `ignored`                 |

### Idempotency

When `event_time` is present, the same `sensor_id` + `event` + `event_time` delivered more than once is stored and processed once. Every delivery gets `202`, and repeats are flagged with `"duplicate": true`.

## `GET /healthz`

Liveness: the process runs and the database answers. `200 {"status":"ok"}` or `503 {"status":"unavailable"}`.

## `GET /healthz/queue`

Processing health, for a PRTG HTTP sensor. Returns `503` when:

- any event is `DEAD`, or
- the oldest `PENDING` event is older than `BRIDGE_QUEUE_STALE_SECONDS` (default 600).

```json
{ "status": "ok", "pending": 0, "dead": 0, "oldest_pending_seconds": 0 }
```

When a limit above is exceeded the same body is returned with `"status": "degraded"`. If the queue cannot be read at all the answer is `503 {"status":"unavailable"}`.

Both health endpoints are subject to the IP allowlist and need no token. They return counts only, never alert content.

## Example calls

```
POST /api/v1/prtg/alerts
Content-Type: application/x-www-form-urlencoded

token=***&event=down&sensor_id=2041&device_id=2040&device_name=SW-HQ-01&host=10.1.1.5&message=Ping+timeout&event_time=2026-12-19+10:15:02
```

```
curl -X POST https://bridge.example.local/api/v1/prtg/alerts \
  --data-urlencode "token=$BRIDGE_TOKEN" -d event=down -d sensor_id=2041 -d device_id=2040 \
  -d device_name=SW-HQ-01 -d host=10.1.1.5 --data-urlencode "message=Ping timeout"
```
