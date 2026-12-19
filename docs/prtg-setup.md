# PRTG Setup (for Infrastructure)

Applies to the installed PRTG 2012-era version. **Before starting, open the notification help page in the PRTG web UI and confirm the placeholder names below match.** Adjust if they differ.

## 1. Create notifications

Setup -> Account Settings -> Notifications -> Add new notification. Type: **Execute HTTP Action**.

### Notification A: `Ticket-Bridge-Down`

- URL: `https://<bridge-host>/api/v1/prtg/alerts`
- Method: POST
- Payload (form-encoded):

```
token=<SHARED_TOKEN>&event=down&sensor_id=%sensorid&device_id=%deviceid&device_name=%device&host=%host&sensor_name=%name&status=%status&message=%message&event_time=%datetime&group=%group&probe=%probe
```

### Notification B: `Ticket-Bridge-Up`

Same as A, but `event=up`.

Use POST whenever possible. Only if POST payload is not supported in this version, use GET with the same parameters in the URL query string, and tell the bridge team: the reverse proxy must then be confirmed to log URLs without the query string, because the token is in it.

The bridge replies `202 Accepted` within milliseconds and creates the ticket in the background, so the PRTG notification log shows success even while the ticketing system is briefly down. The bridge retries on its own.

### TLS check (do this first)

PRTG 2012 runs on an older .NET version and may only support TLS 1.0/1.1. Before configuring the notifications, add an HTTP sensor for `https://<bridge-host>/healthz` on the **local probe** (it runs on the core server, which is also where notifications are sent from) and confirm it goes green. Keep this sensor afterwards for monitoring. If the handshake fails, contact the bridge team: the fallback is a private network segment, not weakening TLS for everyone.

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

1. Use a test switch or the PRTG "Send test notification" feature.
2. Check the bridge logs for the request and the ticketing system for the ticket. A `400` with "unreplaced placeholder" means a placeholder name differs in this PRTG version.
3. Pause the sensor / simulate recovery; confirm the ticket resolves.

## 6. Keep in parallel during pilot

Leave the existing email notification on the same triggers until the pilot is reviewed.

## Security checklist

- [ ] Token stored only in the notification config
- [ ] Bridge firewall allows only the PRTG server IP
- [ ] HTTPS enabled, or bridge on a private segment if TLS is not possible
- [ ] POST used (not GET), so the token is not in the URL
- [ ] PRTG HTTP sensors added on `/healthz` and `/healthz/queue`
