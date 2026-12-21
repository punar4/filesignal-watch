<div align="center">

# Portal Watch (part of FileSignal)

**Know when to file.**

Watches the GST, income tax and TRACES portals and alerts the team the moment one is back up, with the list of clients ready to file.
No logins. No credentials. No captchas. No dependencies.

[![Live dashboard](https://img.shields.io/badge/dashboard-filesignal--watch.punar4.workers.dev-1f7a4d?style=for-the-badge)](https://filesignal-watch.punar4.workers.dev)
[![Ready](https://img.shields.io/badge/companion-File%20Ready-111?style=for-the-badge)](https://filesignal.punar4.workers.dev)

![Node](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)
![Tests](https://img.shields.io/badge/tests-12%20passing-brightgreen)
![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![Credentials](https://img.shields.io/badge/credentials%20stored-none-blue)

</div>

---

## Contents

- [The problem](#the-problem)
- [What it does](#what-it-does)
- [Architecture](#architecture)
- [How it decides](#how-it-decides)
- [Alerts](#alerts)
- [Security and good behaviour](#security-and-good-behaviour)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Project structure](#project-structure)
- [Testing](#testing)
- [Deployment](#deployment)
- [Roadmap](#roadmap)

---

## The problem

On deadline days, the government filing portals slow down or go offline. Someone on the team sits refreshing the page until it comes back, then files as fast as possible before it goes down again. Across 50+ clients, that's hours of waiting, and filings get missed.

## What it does

| | |
|---|---|
| 🩺 **Checks 4 portals** | GST (login and home), income tax e-filing, TRACES, about every 3 minutes |
| 🚦 **Up / Slow / Down / Maintenance** | Status from response codes, response time and maintenance pages |
| 🔔 **One alert per real change** | Two checks in a row must agree before an alert, so a blip sends nothing |
| 📋 **Pending filings in the alert** | "GST portal is back up after 1 h 35 min. 2 ready to file: …", sorted by due date |
| 📨 **Email, WhatsApp, Telegram, Slack** | Any combination; failed alerts retry 3 times |
| 🌙 **Quiet hours** | The GST portal goes down for maintenance most nights. Those outages don't send alerts (00:00–07:00 IST by default), unless a filing is due within a day, or the outage is still going after quiet hours end |
| 📈 **Dashboard** | Live status, the last 24 hours of checks, the last outage on each portal (e.g. "1:03 am – 6:12 am, 5 h 9 min"), and recent alerts, including the ones held back and why |

## Architecture

```mermaid
flowchart LR
  subgraph W["Portal Watch · Node.js, no dependencies"]
    direction LR
    L["⏱️ Scheduler<br/>every ~3 min, jittered<br/>portals staggered"] --> C["🩺 checkOnce()<br/>one GET of the public page<br/>20 s timeout · reads ≤200 KB"]
    C --> K["🏷️ classify<br/>up · slow · down · maintenance"]
    K --> S["🧠 PortalState<br/>confirm with 2 checks<br/>24 h history"]
    S -- "state changed" --> M["✍️ message()<br/>+ pending filings due ≤ 7 days"]
    M --> N["📨 notify()<br/>retry ×3 with backoff"]
    S --> D["📊 Dashboard + /api/status"]
  end
  P1["GST portal"] & P2["Income tax e-filing"] & P3["TRACES"] -. "public page only" .-> C
  N --> E1["Email (Resend)"] & E2["WhatsApp Cloud API"] & E3["Telegram"] & E4["Slack / Chat webhook"]
  F[("pending.csv<br/>client · return · due date")] --> M
```

## How it decides

**What counts as "up".** A portal is usable only if its page loads without an error, maintenance notice or missing content, **and** every extra step listed for it in `portals.json` works. So "the home page loads but login is broken" shows as down, and the reason names the step that failed. Pages that return 200 but show the GST back-end error ("Unable to load template") count as down.

```json
{ "id": "gst", "name": "GST portal (login)", "url": "https://services.gst.gov.in/services/login",
  "expect": "login",
  "steps": [ { "name": "Captcha service", "url": "<captcha URL from the browser's Network tab>", "accept": "image/*" } ] }
```

Only add public URLs that load without logging in. Watch never logs in, never submits forms and never solves captchas.

**Announced maintenance.** Copy `config/maintenance.example.json` to `config/maintenance.json` and add the windows GSTN or the income tax department announce. The dashboard shows a banner, and outages inside a window don't send alerts unless a filing for that portal is due within a day.


```mermaid
stateDiagram-v2
  [*] --> Unknown
  Unknown --> Up: 2 good checks (no alert at startup)
  Unknown --> Down: 2 bad checks · 🔴 alert
  Up --> Down: 2 bad checks in a row · 🔴 alert
  Down --> Up: 2 good checks in a row · 🟢 alert + pending list
  Up --> Up: 1 bad check (blip, ignored)
  Down --> Down: 1 good check (not trusted yet)
```

| Check result | Counts as | Rule |
|---|---|---|
| HTTP 2xx/3xx in under 8 s | **Up** | |
| HTTP 2xx/3xx in over 8 s | **Slow** | Still usable, worth trying |
| Page says "under maintenance" etc. | **Maintenance** | Not usable |
| HTTP 5xx or 429, no answer in 20 s, can't connect | **Down** | Not usable |

### Quiet hours

Watching the portals for a week showed the GST login going down almost every night. Two emails a day for a known maintenance window is noise, so:

```mermaid
flowchart TD
  E["Portal state changes"] --> Q{"Inside quiet hours<br/>(00:00–07:00 IST)?"}
  Q -- no --> S["📨 Send alert"]
  Q -- yes --> D{"Filing for this portal<br/>due within 1 day?"}
  D -- yes --> S
  D -- no --> H["🌙 Hold back · shown on dashboard as 'not sent'"]
  H --> L{"Still down 1 h after<br/>quiet hours end?"}
  L -- yes --> S2["📨 One late alert:<br/>'down since 2:00 am, still down'"]
  L -- "no, recovered" --> Z["Nothing sent: routine night outage"]
```

| Situation | What happens |
|---|---|
| Down at 1 am, back at 6 am | Nothing sent; the dashboard shows the outage and the held-back alerts |
| Down at 2 am, still down at 8 am | One alert at about 8 am ("down since 2:00 am"), then the normal "back up" alert |
| Down at 1 am, a GSTR-3B is due today | Alerts go out immediately |
| Down at 2 pm | Alerts go out immediately |

Set `QUIET_HOURS=off` to always alert, or change the window, e.g. `QUIET_HOURS=23:00-06:00`.

## Alerts

Example recovery alert:

```
🟢 GST portal (login) is back up after 1 h 35 min (2.1s response). File now.
2 ready to file, 3 due within 7 days:
• Sunrise Foods Pvt Ltd: GSTR-3B Oct 2026 (due today, ready)
• Kaveri Textiles LLP: GSTR-3B Oct 2026 (due today, ready)
• Nimbus Labs Pvt Ltd: GSTR-3B Oct 2026 (due today, needs review)
```

Each alert only lists filings for **that** portal (GST returns for GST, TDS for TRACES), skips anything marked `filed`, and sorts by due date.

| Channel | Variables | Notes |
|---|---|---|
| Email | `RESEND_API_KEY`, `ALERT_EMAIL_FROM`, `ALERT_EMAIL_TO` | Easiest; comma-separate recipients |
| WhatsApp | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID`, `WHATSAPP_TO`, `WHATSAPP_TEMPLATE` | Meta's official Cloud API; business-initiated alerts need an approved template |
| Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Free, 2-minute setup |
| Slack / Google Chat / Discord | `WEBHOOK_URL` | Incoming webhook |

## Security and good behaviour

| | |
|---|---|
| Never logs in | Loads only the public page, the same as opening it in a browser. No credentials, no captchas, no forms |
| Honest identity | Sends `User-Agent: FileSignalWatch/1.0 (uptime check)` instead of pretending to be a browser |
| Polite | At most one request per portal per minute (default about every 3 min, randomly spaced) |
| Secrets | Read only from environment variables, never logged. A test checks the Telegram token never reaches the logs |
| Dashboard | Read-only (GET only), strict CSP, no framing, no caching, optional password (`DASH_PASSWORD`). Without a password, real client names are replaced with "Client 1, 2…". Fonts are self-hosted |
| HTTPS only | Portal URLs must be `https://` |
| No client data | The pending list holds only client names, return names and dates |

## Quick start

```bash
git clone https://github.com/punar4/filesignal-watch.git
cd filesignal-watch
npm test          # 12 tests against a fake portal, nothing to install
npm run once      # check all portals once and print the results
npm start         # watch continuously, dashboard on http://localhost:3100
```

```
$ npm run once
UP      729ms  GST portal (login)  Responding normally
UP      331ms  GST portal (home)  Responding normally
UP      381ms  Income tax e-filing  Responding normally
UP      461ms  TRACES (TDS)  Responding normally
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `INTERVAL_SEC` | 180 | Seconds between checks (minimum 60) |
| `SLOW_MS` | 8000 | Above this, a portal counts as slow |
| `PENDING_FILE` | `config/pending.csv` | Your pending filings: `client,return,period,due_date,status` (format in `config/pending.example.csv`). Without it, a fictional sample is shown whose due dates follow the real monthly calendar, so the demo never goes stale |
| `QUIET_HOURS` | `00:00-07:00` | IST window for holding back routine outage alerts; `off` to disable |
| `QUIET_OVERRIDE_DAYS` | `1` | Alert even in quiet hours if a filing for that portal is due within this many days |
| `PORTALS_FILE` | `config/portals.json` | Portal names, URLs, the returns filed on each, and optional `expect` text and extra `steps` |
| — | `config/maintenance.json` | Optional list of announced maintenance windows (see `config/maintenance.example.json`) |
| `DASH_PASSWORD` | — | Puts the dashboard behind a password |
| `PORT` | 3100 | |

## Project structure

```
src/
  watch.js     checkOnce(), PortalState (hysteresis), pending list, alert text
  notify.js    email / WhatsApp / Telegram / webhook, with retry
  server.js    scheduler + dashboard + /api/status, --once mode
public/        dashboard (no inline scripts, strict CSP)
config/        portals.json, pending.example.csv
test/          node:test suite with a fake portal
```

## Testing

```bash
npm test
```

| Test | What it proves |
|---|---|
| Classification | Up, slow, maintenance, server error and timeout are told apart (fake portal) |
| Hysteresis | One alert per real change; blips ignored; nothing sent at startup |
| Alert content | Only due filings for that portal, soonest first; filed ones skipped |
| Delivery | Failed alerts retry; secrets never appear in logs |
| Dashboard | Security headers, password, read-only, no path traversal |
| Channels | Email and WhatsApp requests are built correctly |
| Sample dates | Checked for every day of 2026–2027: the sample filings follow the real calendar and are never overdue |
| Quiet hours | Night outages stay silent; deadlines override; outages that outlast quiet hours send one late alert; daytime outages always alert |
| Privacy | Without a password, real client names never reach the dashboard; with one, they do |
| Fonts | Served with a strict CSP; no path traversal |
| Multi-step checks | Home page up but a filing step broken = down, with the step named; error pages and missing content detected |
| Maintenance windows | Parsed safely; outages inside a window stay silent unless a filing is due |

## Deployment

**Render:** New → Blueprint → pick this repo. [`render.yaml`](render.yaml) deploys it in Singapore (closest to the Indian portals). On the free plan, point a [cron-job.org](https://cron-job.org) job at `/health` every 10 minutes so it never sleeps.

**Docker:**

```bash
docker build -t filesignal-watch . && docker run -p 3100:3100 filesignal-watch
```

## Roadmap

- [x] Portal checks with hysteresis and 24 h history
- [x] Email, WhatsApp, Telegram and Slack alerts
- [x] Pending filings in every recovery alert
- [x] Quiet hours for the nightly GST maintenance window
- [x] Last outage shown on every portal card
- [x] Multi-step checks (a portal is up only if each filing step works)
- [x] Announced maintenance windows
- [ ] Read the pending list straight from [File Ready (part of FileSignal)](https://github.com/punar4/filesignal)
- [ ] Outage history: which hours are safest to file
- [ ] Help with mid-filing failures (session drops, submit errors)

---

<div align="center">

Built by **Punarnava** · Part of **FileSignal** · Know what's ready. Know when to file.

</div>
