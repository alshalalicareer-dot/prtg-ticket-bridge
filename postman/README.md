# Postman: testing the bridge end to end

Everything here runs on your machine. A **dev-only mock ticketing server** stands in for the real ticketing system, so you can watch tickets appear, get commented, resolved and reopened. All values in these files are development placeholders, not secrets.

| File                                         | What                                                               |
| -------------------------------------------- | ------------------------------------------------------------------ |
| `prtg-ticket-bridge.postman_collection.json` | The requests, with tests on every response                         |
| `local.postman_environment.json`             | Variables: `baseUrl`, `token`, `sensorId`, mock server URL and key |

Commands below are for **Windows PowerShell 5.1** (the default `powershell.exe`). Use PowerShell, not Git Bash, for `npm` commands in this repo.

## 1. One-time setup

From the repository root:

```powershell
cd C:\projects\prtg-ticket-bridge
npm ci
npm run build
New-Item -ItemType Directory -Force data | Out-Null
```

Create the bridge settings file `.env.postman` (it is git-ignored). `-Encoding ascii` matters in PowerShell 5.1: the default would add a byte-order mark that hides the first variable.

```powershell
@'
BRIDGE_TOKEN=dev-only-token-0123456789abcdef0123456789abcdef
BRIDGE_ALLOWED_IPS=127.0.0.1
BRIDGE_DB_PATH=.\data\postman.db
BRIDGE_PRTG_BASE_URL=https://prtg.example.local
BRIDGE_TICKETING_BASE_URL=http://127.0.0.1:9090/api
BRIDGE_TICKETING_API_KEY=dev-ticketing-key
BRIDGE_TICKETING_QUEUE=NETWORK
BRIDGE_WORKER_MAX_ATTEMPTS=3
'@ | Set-Content -Encoding ascii .env.postman
```

`BRIDGE_WORKER_MAX_ATTEMPTS=3` is for the retry demo: the bridge retries after 5 s and 10 s, then gives up (about 17 s). The real default is 12 attempts over about 30 minutes. Plain `http` for the ticketing URL is accepted only because the host is `127.0.0.1`.

In Postman: **Import** both JSON files, then pick the environment **PRTG Ticket Bridge - local** (top right).

## 2. Start the two servers

Use **two PowerShell windows**, both in the repository root. Start with a fresh database each time you want clean counts.

Window 1, the mock ticketing server (tickets live in memory):

```powershell
npm run mock:ticketing
```

Window 2, the bridge:

```powershell
Remove-Item .\data\postman.db* -ErrorAction SilentlyContinue
node --env-file=.env.postman dist\server.js
```

Check: `Invoke-RestMethod http://127.0.0.1:8080/healthz` prints `status : ok`. Logs are JSON lines in window 2; the mock prints one line per request in window 1.

## 3. Run the collection

Folders **0 to 3** run as a normal collection run (Postman: right-click the collection, **Run**, untick folders 4 and 5). Folder 0 picks fresh sensor ids, so you can rerun without resetting anything.

| Folder                   | What it shows                                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 0. Setup                 | Fresh sensor ids; the bridge is up                                                                                                              |
| 1. Health                | `/healthz`, and `/healthz/queue` healthy                                                                                                        |
| 2. Alert flow            | down creates a ticket, repeat-down adds a comment, a duplicate changes nothing, up resolves it, down again within 120 s reopens the same ticket |
| 3. Error cases           | bad token (401), missing token (401), bad payload (400), unreplaced placeholder (400), oversized body (413), wrong content type (415)           |
| 4. Mock ticketing server | A toolbox: list/read tickets, make ticketing fail (503 or 400), clear the failure, reset the mock                                               |
| 5. DEMO retry to DEAD    | Guided demo, see below. Run it on its own                                                                                                       |

The "Mock:" requests wait 2 seconds first so the background worker can finish. That is why a run takes about 15 seconds.

Same run from the command line, with no Postman app (downloads Newman on first use):

```powershell
npx newman run postman\prtg-ticket-bridge.postman_collection.json -e postman\local.postman_environment.json --folder "0. Setup" --folder "1. Health" --folder "2. Alert flow (run in order)" --folder "3. Error cases"
```

## 4. Demo: ticketing outage, retry, DEAD, requeue

Needs `BRIDGE_WORKER_MAX_ATTEMPTS=3` (set in `.env.postman` above) and a bridge with no dead events (fresh database). Run folder 5 request by request:

1. **5.1** queue healthy.
2. **5.2** the mock now answers every write with 503 (the ticketing outage).
3. **5.3** send a down alert. The bridge still answers **202**: the alert is stored and retried in the background.
4. **5.4** `/healthz/queue`: one event pending, still 200.
5. **5.5** waits 20 s. All 3 attempts failed: `/healthz/queue` is now **503** with `"status":"degraded"` and `"dead":1`. A PRTG HTTP sensor on this URL would go Down.
6. **5.6** the outage ends.

Now give the event back to the worker. In a **third PowerShell window**, in the repository root:

```powershell
node --env-file=.env.postman dist\cli\requeue.js --all-dead
```

It prints `Requeued 1 event(s).` (To drop an event instead: `node --env-file=.env.postman dist\cli\discard.js <event_id>`.)

7. **5.7** the queue is healthy again (200, nothing dead).
8. **5.8** the mock shows the ticket for the demo sensor.

For a quicker DEAD, use **4. Make ticketing fail: 400 x1**: a 400 is not retryable, so the event is DEAD after the first attempt.

## Troubleshooting

| Symptom                                 | Cause                                                                                                                        |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Every bridge request is 401             | `token` in the environment differs from `BRIDGE_TOKEN` in `.env.postman`                                                     |
| 403 from the bridge                     | The request did not come from `127.0.0.1`. Keep `baseUrl` as `http://127.0.0.1:8080`, not `localhost`                        |
| Mock requests are 401                   | `ticketingKey` differs from the mock's key (`dev-ticketing-key`)                                                             |
| 2.2 finds no ticket                     | The bridge cannot reach the mock (check window 1 and `BRIDGE_TICKETING_BASE_URL`), or the worker is still busy               |
| `/healthz/queue` stays 503              | A dead event from an earlier run. Restart the bridge with a fresh database, or requeue it                                    |
| "Invalid configuration" at start        | A line is missing in `.env.postman`; the message lists the variable names                                                    |
| After **Reset the mock**, errors appear | The bridge database still remembers tickets the mock forgot. Restart the bridge with a fresh database, or use new sensor ids |
