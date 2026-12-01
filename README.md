# Webhook Lab

**Send signed webhooks, break the receiver on purpose, and see exactly why deliveries fail.**

Webhooks are where integrations quietly break. The sender says "we sent it," the customer says "we never got it," and support sits in the middle. Webhook Lab is a local sandbox that plays **both sides**: a sender that signs and retries events like a real SaaS platform, and a receiver you can switch into realistic failure modes. Every attempt shows up live, with a plain-English diagnosis and a next step.

## Why I built this

In support at a SaaS company I triaged a webhook flow where a scheduling app notified an integration platform, which then created a Zoom meeting and sent the calendar invite. When customers reported missing meetings, the tell was the webhook getting a **503 instead of a 200**. I built this lab to understand the whole lifecycle properly: signing, verification, timeouts, retries, duplicates and replays. And to have a safe place to reproduce each failure on demand.

## Quick start

Requires [Node.js](https://nodejs.org) 18 or later. **No `npm install`** - there are zero dependencies.

```bash
node server.js
```

Open **http://localhost:3000**. On Windows you can also double-click `start-windows.bat`.

## What you can do

1. **Pick a receiver mode** (the customer's endpoint):

   | Mode | What happens | What it teaches |
   |---|---|---|
   | 200 OK | Verifies signature, processes, returns 200 | The happy path |
   | Flaky | 503, 503, then 200 | Retries with backoff rescue intermittent failures |
   | 503 Service Unavailable | Always 503 + `Retry-After: 1` | Outage on the receiving side; recover later with **Replay** |
   | 500 Internal Server Error | Simulated bug in the customer's handler | 5xx means *their* code failed; send them the event ID and payload |
   | 429 Too Many Requests | 429 + `Retry-After: 2` | Good senders wait as instructed instead of hammering |
   | Timeout | Processes the event but replies after 8 s | The sender gives up and retries, so the receiver gets **duplicates** |
   | 401 Wrong signing secret | Signature check fails | Not retryable: retrying never fixes a bad secret |
   | 410 Gone | Endpoint removed | Not retryable; the subscription should be disabled |

2. **Send an event** (`appointment.created`, `invoice.paid`, `contact.updated`) to the built-in receiver, or paste any URL (for example one from [webhook.site](https://webhook.site)) to send a real signed webhook over the internet.
3. **Watch both sides**: the *Deliveries* panel shows what the sender saw (each attempt, status, latency, backoff). The *Receiver log* shows what actually arrived (signature verdict, duplicates, responses the sender never saw).
4. **Replay** any finished delivery, like you would after a customer fixes their endpoint.

## How it works

### Signing (HMAC-SHA256)

Every request carries a header like:

```
webhook-lab-signature: t=1764537600,v1=5f2c8e...e9
```

`v1` is `HMAC_SHA256(secret, "<t>.<raw body>")`. Including the timestamp means an old captured request can't be replayed later. The receiver:

1. Recomputes the HMAC over the **raw** request body (re-serializing the JSON changes whitespace and breaks the signature; that's a classic customer bug).
2. Compares with a **constant-time** comparison (`crypto.timingSafeEqual`).
3. Rejects timestamps older than 5 minutes.

See `verify()` in [`lib/webhooks.js`](lib/webhooks.js); it's about 20 lines.

### Retry policy

| Result | Retry? | Why |
|---|---|---|
| 2xx | Done | Delivered |
| Timeout, connection refused, DNS failure | Yes | Probably transient |
| 408, 429, 500, 502, 503, 504 | Yes | Server-side or capacity problem |
| Other 4xx (400, 401, 403, 404, 410...) | **No** | Repeating the same request will get the same answer |

Delays use exponential backoff (1 s, 2 s, 4 s... with jitter) unless the receiver sends `Retry-After`, which wins. Up to 4 attempts with a 4-second timeout each.

### Idempotency

Because of timeouts and retries, **"at least once" delivery means duplicates happen**. The built-in receiver remembers event IDs and acknowledges repeats without doing the work twice. Run the *Timeout* scenario to see why this matters.

## Troubleshooting playbook

The same reasoning the dashboard uses, as a quick reference for support tickets:

| Symptom | Likely cause | What to ask / check |
|---|---|---|
| 401 / signature mismatch on every event | Wrong or rotated signing secret, or verifying a re-serialized body | Have them re-copy the secret for the right environment; confirm they verify the raw body |
| Timeouts, then the customer sees duplicate records | Handler does slow work before responding | Respond 2xx immediately and process in a background queue; de-duplicate by event ID |
| Intermittent 502/503/504 | Their server deploying, overloaded, or a dependency down | Check their status page; replay failed events once healthy |
| 500 on specific events only | Bug in their handler for a particular payload shape | Send them the event ID and exact payload to reproduce |
| `ECONNREFUSED` | Nothing listening at that host/port | Server down or wrong port in the endpoint URL |
| `ENOTFOUND` | DNS can't resolve the host | Typo in the URL or missing DNS record (`nslookup`) |
| Certificate errors | Expired/self-signed cert or missing intermediate chain | Run their domain through an SSL checker |
| 404 | Wrong path | Compare the configured URL with their route |
| 410 | Endpoint intentionally removed | Disable or update the subscription |

## Project layout

```
server.js            HTTP server: sender, receiver, live event stream (SSE), JSON API
lib/webhooks.js      signing, verification, retry policy, diagnosis (pure, unit tested)
public/              dashboard (vanilla HTML/CSS/JS, no build step)
tests/               node:test unit tests
```

## API

| Method | Path | Body |
|---|---|---|
| POST | `/api/send` | `{ "eventType": "invoice.paid", "target": "https://..." }` (target optional) |
| POST | `/api/mode` | `{ "mode": "flaky" }` |
| POST | `/api/deliveries/:id/replay` | |
| POST | `/api/reset` | |
| GET | `/api/state` | |
| GET | `/events` | Server-Sent Events stream used by the dashboard |
| POST | `/hooks/receive` | The built-in receiver endpoint |

## Configuration

| Env var | Default |
|---|---|
| `PORT` | `3000` |
| `HOST` | `127.0.0.1` (local only) |
| `SIGNING_SECRET` | random per run, printed at startup |

## Tests

```bash
node --test
```

## License

MIT
