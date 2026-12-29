# PRTG Setup (for Infrastructure)

Applies to **PRTG 2025**, the approved version. The placeholder names below are **verified on PRTG 2025 (2026-12-29)**: a real alert (Simulate Error Status) passed the bridge's validation and created a ticket, and the bridge rejects any literal `%placeholder`, so all 10 were substituted.

## 1. Create notification templates

Setup -> Account Settings -> Notification Templates -> add a new template. Type: **Execute HTTP Action**.

The Execute HTTP Action template offers these fields: URL, SNI Handling, HTTP Method (GET/POST/PUT/PATCH), Payload and HTTP Version. There is no custom-header field, so the token stays in the POST body.

On every template set **Summarization method** to **Always notify immediately, never summarize**, otherwise PRTG may combine several alerts into one call.

### Notification A: `Ticket-Bridge-Down`

- URL: `https://<bridge-host>/api/v1/prtg/alerts`
- Method: POST
- Payload (form-encoded):

```
token=<SHARED_TOKEN>&event=down&sensor_id=%sensorid&device_id=%deviceid&device_name=%device&host=%host&sensor_name=%name&status=%status&message=%message&event_time=%datetime&group=%group&probe=%probe
```

### Notification B: `Ticket-Bridge-Up`

Same as A, but `event=up`.

Use POST, so the token is not in the URL. The bridge also accepts GET with the parameters in the URL query string as a fallback; if you ever use it, tell the bridge team: the reverse proxy must then be confirmed to log URLs without the query string, because the token is in it.

The bridge replies `202 Accepted` within milliseconds and creates the ticket in the background, so the PRTG notification log shows success even while the ticketing system is briefly down. We do not rely on PRTG retrying a failed notification; the bridge retries on its own.

### HTTPS check (before go-live)

Production uses HTTPS. Confirm that PRTG 2025 connects to the bridge over HTTPS: add an HTTP sensor for `https://<bridge-host>/healthz` on the **local probe** (it runs on the core server, which is also where notifications are sent from) and confirm it goes green. Keep this sensor afterwards for monitoring.

PRTG tries HTTPS first. If the template URL is plain `http://`, the PRTG log shows SSL errors and then falls back to "[Unsecure] HTTP". Those SSL errors in production mean the bridge is not serving HTTPS: fix that, do not accept the fallback.

## 2. Attach triggers (on the switches group)

Put the triggers on the **group** that contains the switches so new switches inherit them. Limit to the **ping sensor** only (see section 3).

| Trigger             | Setting                                                                             |
| ------------------- | ----------------------------------------------------------------------------------- |
| State trigger: Down | When sensor is Down for 60 seconds -> `Ticket-Bridge-Down`; repeat every 30 minutes |
| State trigger: Up   | When sensor changes to Up -> `Ticket-Bridge-Up`                                     |

Do not attach these triggers to other sensor types in Phase 1.

## 3. Keep scope to switch ping only

Options (pick what fits your tree):

- Put triggers on the Ping sensor of each switch device (inherit from a template), or
- Put triggers on the group and ensure only ping sensors exist as alerting sensors in that group, or
- Use a dedicated "Switch ping" sensor naming convention and review the trigger list after rollout.

## 4. Dependencies

Set each access switch's parent dependency to its uplink/core device so a core failure does not produce dozens of tickets.

## 5. Test

1. Use a test switch or a simulated error status. (The "Send test notification" button sends the raw `%placeholders` unfilled, so a `400` there is expected; see `GETTING-STARTED.md`.)
2. Check the bridge logs for the request and the ticketing system for the ticket. A `400` with "unreplaced placeholder" on a real alert means a placeholder name differs in this PRTG version.
3. Stay down past the repeat interval and confirm a comment is added to the same ticket.
4. Resume the sensor / simulate recovery; confirm the ticket resolves.

This down, repeat-down, up sequence was tested end to end on PRTG 2025 (ticket created, comment added, ticket resolved).

## 6. Keep in parallel during pilot

Leave the existing email notification on the same triggers until the pilot is reviewed.

## Security checklist

- [ ] Token stored only in the notification config
- [ ] Bridge firewall allows only the PRTG server IP
- [ ] HTTPS enabled, and PRTG 2025 confirmed to connect over HTTPS
- [ ] POST used (not GET), so the token is not in the URL
- [ ] PRTG HTTP sensors added on `/healthz` and `/healthz/queue`
