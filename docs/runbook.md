# Runbook

## Deploy

1. Provision the host (VM or container) in the agreed network segment. Node.js 24 LTS, or the provided container image.
2. Create a persistent volume for the SQLite file. The rest of the file system can be read-only.
3. Set the environment variables:

| Variable                         | Required | Default              | Purpose                                                                     |
| -------------------------------- | -------- | -------------------- | --------------------------------------------------------------------------- |
| `BRIDGE_TOKEN`                   | yes      | -                    | Shared secret (min. 32 random characters)                                   |
| `BRIDGE_TOKEN_NEXT`              | no       | -                    | Second accepted token, used during rotation                                 |
| `BRIDGE_ALLOWED_IPS`             | yes      | -                    | Comma-separated IPs/CIDRs: the PRTG server (and monitoring)                 |
| `BRIDGE_TRUSTED_PROXY`           | no       | -                    | IP of the reverse proxy; only then is `X-Forwarded-For` used                |
| `BRIDGE_HOST` / `BRIDGE_PORT`    | no       | `127.0.0.1` / `8080` | Listen address; keep it on localhost behind the proxy                       |
| `BRIDGE_DB_PATH`                 | yes      | -                    | SQLite file on the persistent volume                                        |
| `BRIDGE_DEBOUNCE_SECONDS`        | no       | `120`                | Flap window                                                                 |
| `BRIDGE_WORKER_MAX_ATTEMPTS`     | no       | `12`                 | Retries before an event goes `DEAD`                                         |
| `BRIDGE_QUEUE_STALE_SECONDS`     | no       | `600`                | `/healthz/queue` turns 503 when the oldest pending event is older than this |
| `BRIDGE_EVENT_RETENTION_DAYS`    | no       | `30`                 | Purge age for processed events                                              |
| `BRIDGE_LOG_LEVEL`               | no       | `info`               |                                                                             |
| `BRIDGE_PRTG_BASE_URL`           | yes      | -                    | For the "Open in PRTG" link in tickets                                      |
| `BRIDGE_TICKETING_BASE_URL`      | yes      | -                    | In-house ticketing API                                                      |
| `BRIDGE_TICKETING_API_KEY`       | yes      | -                    | Service account credential                                                  |
| `BRIDGE_TICKETING_QUEUE`         | yes      | -                    | Target queue / project                                                      |
| `BRIDGE_TICKETING_TIMEOUT_MS`    | no       | `10000`              | Per call                                                                    |
| `BRIDGE_TICKET_PRIORITY`         | no       | `High`               | Priority of new tickets (placeholder until decided)                         |
| `BRIDGE_TICKET_CATEGORY`         | no       | `Network`            | Category of new tickets (placeholder until decided)                         |
| `BRIDGE_TICKET_ASSIGNMENT_GROUP` | no       | `Network Operations` | Assignment group of new tickets (placeholder until decided)                 |

Generate a token with: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`

4. Reverse proxy:
   - HTTPS. Before go-live, confirm that PRTG 2025 connects to the bridge over HTTPS.
   - Access log format **without the query string**. The bridge does not accept a token in the URL, but a misconfigured client could still send one, and it must never be written down.
   - Body size limit 16 KB.
   - Forward to `127.0.0.1:8080` and set `X-Forwarded-For`.
5. Firewall: only the PRTG server may reach the proxy port.
6. Start the service. Migrations run on startup; the process exits with a clear message if configuration is invalid.
7. Verify: `GET /healthz` and `GET /healthz/queue` return 200.
8. Send a test alert with curl (see `api-spec.md`), confirm the ticket is created, then send `event=up` and confirm it resolves.

## Monitoring the bridge

- PRTG HTTP sensor on `/healthz` (is it up?).
- PRTG HTTP sensor on `/healthz/queue` (are events being processed?). A 503 here means tickets are not being made: act on it.
- Logs are JSON lines. Useful fields: `request_id`, `event_id`, `sensor_id`, `outcome`, `attempt`, `error`.
- Back up the SQLite file daily (use the SQLite online backup or stop-copy-start; do not copy the file while it is being written).

## Troubleshooting

| Symptom                                  | Check                                                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| No ticket after an outage                | PRTG notification history; bridge logs for the request; 401 (token mismatch); 403 (IP blocked); `/healthz/queue` for pending or dead events |
| `/healthz/queue` 503 with pending events | Ticketing system down or credentials expired; check logs for `error`. Events are retried automatically                                      |
| `/healthz/queue` 503 with dead events    | See "Dead events" below                                                                                                                     |
| Duplicate tickets                        | Different `sensor_id` per alert (sensor recreated?); store file lost and ticketing R2 not in place                                          |
| Tickets not resolving                    | Up trigger missing; `Ticket-Bridge-Up` notification misconfigured; sensor ID changed                                                        |
| 400 with "unreplaced placeholder"        | Placeholder name wrong for this PRTG version (e.g. `%sensorid`)                                                                             |
| Many tickets at once                     | Dependencies not set; core device outage                                                                                                    |

## Dead events

An event goes `DEAD` after all retries fail or after a non-retryable ticketing error.

1. Find them: `sqlite3 $BRIDGE_DB_PATH "SELECT id, sensor_id, event, attempts, last_error FROM events WHERE status='DEAD';"`
2. Fix the cause (credentials, ticketing outage, bad field mapping).
3. Requeue: `npm run events:requeue -- <event_id>` (or `--all-dead`). The worker processes them in order. The scripts run from the build output, so run `npm run build` once first, and run them with the same `BRIDGE_*` environment as the service.
4. If an event is no longer relevant (the device recovered long ago): `npm run events:discard -- <event_id>`, and handle the ticket manually.

## Manual recovery

- Missing ticket: re-send the alert with curl, or create it manually and note the sensor ID.
- Stuck open ticket: resolve it in the ticketing system, then set `state='RESOLVED'` for that `sensor_id` in the `alerts` table.
- Lost state file: restart. Migrations recreate the schema; `findOpen` rebuilds the mapping on each sensor's next alert.

## Rollback

1. In PRTG, disable the `Ticket-Bridge-Down` and `Ticket-Bridge-Up` triggers on the switches group.
2. Existing email alerts continue (kept in parallel during the pilot).
3. Let the queue drain (`/healthz/queue` shows `pending: 0`), then stop the service. Resolve any remaining open tickets manually.

## Maintenance

- Rotate the shared token every 6-12 months or when staff change, without downtime:
  1. Set `BRIDGE_TOKEN_NEXT` to the new token and restart the bridge.
  2. Update both PRTG notifications to the new token.
  3. Move the new token to `BRIDGE_TOKEN`, clear `BRIDGE_TOKEN_NEXT`, restart.
- Update dependencies monthly (`npm audit`, `npm outdated`) and on security advisories.
- Review ticket noise monthly after rollout.
