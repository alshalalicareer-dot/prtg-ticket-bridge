# Getting started

For someone who has cloned this repo and wants to try the bridge in their own environment: first locally with a mock ticketing server, then with a real PRTG server.

All commands are for **Windows PowerShell** (`powershell.exe`). Use PowerShell, not Git Bash: under Git Bash Vitest fails with "Vitest failed to find the current suite".

## 1. Prerequisites (Windows)

| Tool                                                      | Why                                                                     | Check                                                    |
| --------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------- |
| Git                                                       | Clone the repo                                                          | `git --version`                                          |
| Node.js 24                                                | Runtime (`engines` requires `>=24`)                                     | `node --version` (should print `v24.x`)                  |
| Python 3.12                                               | Needed by `node-gyp` if `better-sqlite3` has to be compiled             | `python --version`                                       |
| Visual Studio Build Tools, "Desktop development with C++" | Compiles `better-sqlite3` when the prebuilt binary cannot be downloaded | Open "Visual Studio Installer" and look for the workload |

Python and the Build Tools only matter if `npm ci` cannot download a prebuilt `better-sqlite3` binary (for example on a restricted network). If it can, `npm ci` works without them.

## 2. Clone, install, check, build

```powershell
git clone https://github.com/alshalalicareer-dot/prtg-ticket-bridge.git
cd prtg-ticket-bridge
npm ci
npm run check
npm run build
```

`npm run check` runs lint, typecheck, format check and tests. It must pass before you go further.

If PowerShell blocks npm scripts ("running scripts is disabled on this system"), either call `npm.cmd` instead of `npm` (for example `npm.cmd ci`), or allow local scripts for your user:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

## 3. Local test: mock ticketing server and Postman

A dev-only mock ticketing server stands in for the real system (`npm run mock:ticketing`), and a Postman collection drives the bridge. Follow [postman/README.md](../postman/README.md) for the settings file, the two servers and the requests. It is not repeated here.

## 4. Test with a real PRTG server

This runs the bridge on your PC and points a PRTG server at it. Tickets still go to the mock ticketing server, so nothing reaches a real ticketing system.

### 4.1 Settings file

Start the mock ticketing server as in the Postman README (`npm run mock:ticketing`). Then create `.env.prtg` in the repo root. It is git-ignored: never commit it. All values below are placeholders; replace them with your own.

```powershell
@'
BRIDGE_TOKEN=<random-string-of-at-least-32-characters>
BRIDGE_HOST=<this-pc-lan-ip>
BRIDGE_PORT=8080
BRIDGE_ALLOWED_IPS=127.0.0.1,<prtg-server-ip>
BRIDGE_DB_PATH=.\data\prtg.db
BRIDGE_PRTG_BASE_URL=https://<prtg-server>
BRIDGE_TICKETING_BASE_URL=http://127.0.0.1:9090/api
BRIDGE_TICKETING_API_KEY=dev-ticketing-key
BRIDGE_TICKETING_QUEUE=NETWORK
'@ | Set-Content -Encoding ascii .env.prtg
```

- `-Encoding ascii` matters in PowerShell 5.1: the default adds a byte-order mark that hides the first variable.
- `BRIDGE_HOST` must be an IP address. It must be the PC's LAN IP (not `127.0.0.1`) so the PRTG server can reach the bridge.
- `BRIDGE_ALLOWED_IPS` must include the PRTG server's IP. Requests from any other address get `403`.
- `BRIDGE_TOKEN` needs at least 32 characters. Generate one with:
  `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`
- The `data` folder must exist: `New-Item -ItemType Directory -Force data | Out-Null`.

Start the bridge:

```powershell
node --env-file=.env.prtg dist\server.js
```

### 4.2 Windows Firewall

Allow port 8080 only from the PRTG server (run PowerShell as Administrator):

```powershell
New-NetFirewallRule -DisplayName "PRTG Ticket Bridge (test)" -Direction Inbound -Protocol TCP -LocalPort 8080 -RemoteAddress <prtg-server-ip> -Action Allow
```

Remove it when you are done: `Remove-NetFirewallRule -DisplayName "PRTG Ticket Bridge (test)"`.

### 4.3 Check reachability

On the PRTG server, open a browser at `http://<this-pc-lan-ip>:8080/healthz`. You should see `status: ok`. If not, fix the network, firewall or `BRIDGE_ALLOWED_IPS` before touching PRTG.

### 4.4 PRTG notification templates

Create two notifications of type **Execute HTTP Action**. Use method **POST** and the payload from [docs/prtg-setup.md](prtg-setup.md), section 1. The URL is `http://<this-pc-lan-ip>:8080/api/v1/prtg/alerts`.

| Template             | Payload difference |
| -------------------- | ------------------ |
| `Ticket-Bridge-Down` | `event=down`       |
| `Ticket-Bridge-Up`   | `event=up`         |

Everything else in the payload is identical, including your `token=` value. On both templates set **Summarization method** to **Always notify immediately, never summarize**.

### 4.5 Triggers on one test sensor only

Attach the triggers to **one test sensor** (a ping sensor), not a group:

- State trigger Down: when the sensor is Down for 60 seconds, run `Ticket-Bridge-Down`, repeating at an interval you choose.
- State trigger Up: when the sensor changes to Up, run `Ticket-Bridge-Up`.

Do not cause a real outage. On that sensor use **Simulate Error Status** to go Down and **Resume** to go back to Up.

### 4.6 Expected results

| What you do in PRTG                              | What you should see                               |
| ------------------------------------------------ | ------------------------------------------------- |
| Simulate Error Status, wait for the Down trigger | A ticket is created                               |
| Stay Down until the Down trigger repeats         | A comment on the same ticket, not a second ticket |
| Resume                                           | The ticket is resolved                            |

Watch the bridge window (JSON log lines) and the mock server window (one line per request).

## 5. Troubleshooting

| Symptom                                                               | Cause and fix                                                                                                                                                                        |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "Send test notification" returns `400`                                | By design. The test sends the raw `%placeholders` unfilled, so validation rejects it. The bridge log shows `invalid_fields` naming the fields. Test with a simulated status instead. |
| SSL errors in the PRTG log just before `[Unsecure] HTTP`              | Normal when the bridge runs plain HTTP: the PRTG log shows the failed TLS attempts before the `[Unsecure] HTTP` line.                                                                |
| `403` from the bridge                                                 | The caller's IP is not in `BRIDGE_ALLOWED_IPS`. Add the PRTG server IP and restart the bridge.                                                                                       |
| The Up notification is handled as a repeat-down (comment, no resolve) | The Up template's payload still has `event=down`. Set `event=up`.                                                                                                                    |

## 6. PRTG version note

[docs/prtg-setup.md](prtg-setup.md) was written for PRTG 2012. This guide was tested against **PRTG 2025**, where the menu is called **Notification Templates** (the 2012 guide calls it Notifications). Check the placeholder names against the help page of your PRTG version, as the 2012 guide advises.
