# DJKMD Legends — Website

Marketing website for **DJKMD Legends**, a live celebrity impersonator and tribute act business — plus the staff **Admin PWA** and the Cloudflare Worker API behind both.

| Deployable | Source | Hosted at |
| --- | --- | --- |
| Public site | `src/` | `https://legendslivemusic.com` (canonical since LGD-44; Cloudflare Pages `legends-website`). `djkmdlegends.com` + `www` pages 301 there — see `docs/DOMAIN_MOVE.md` |
| Admin PWA (staff console) | `admin/` | `https://admin.djkmdlegends.com` (Cloudflare Pages `legends-admin`, installable, `noindex`) |
| Booking/API worker | `worker/` | `/api/*` + `/go/*` on `legendslivemusic.com`, `djkmdlegends.com` (+ `www`) and `admin.djkmdlegends.com`; also the host redirects (`worker/src/canonical-host.ts`) |

## Stack

| Layer        | Technology                          |
| ------------ | ----------------------------------- |
| Framework    | React 19 + TypeScript               |
| Build        | Vite 8                              |
| Styling      | CSS Modules + design tokens          |
| Linting      | ESLint 9 (flat config)              |
| Runtime      | Node 24                             |

## Getting started

### Option A — Docker (recommended)

Runs the public site and the booking worker together (the admin PWA is started separately — see below).

1. **Set up environment files:**

   ```bash
   # Frontend env (optional — has placeholder fallbacks for everything except booking)
   cp .env.example .env.local

   # Worker secrets (required for booking form to work)
   cp worker/.dev.vars.example worker/.dev.vars
   ```

   Edit `worker/.dev.vars` and fill in your real Mailgun API key and domain.

2. **Start everything:**

   ```bash
   docker compose up
   ```

   | Service | URL |
   |---|---|
   | Site | http://localhost:5173 |
   | Booking worker | http://localhost:8787 |

   Source files are volume-mounted — changes hot-reload automatically.

### Option B — Without Docker

```bash
# Install dependencies (site + worker + admin)
make install

# Start the frontend dev server (:5173)
npm run dev

# In a separate terminal, start the booking worker (:8787)
cd worker && npm run dev

# Optional, third terminal: the admin PWA (:5174, proxies /api → :8787)
make dev-admin
```

### Admin PWA (`admin/`)

The staff console (Sales, Create a Show, Manage Shows, Seating Charts, Door Check-in, Mailing List) is its own Vite + React app in `admin/`, deployed as a separate Pages project and installable to a phone home screen. It has no build-time secrets: it calls `/api` on its own origin (the worker is routed on the admin host), so it needs no `.env` at all. Routes: `/`, `/sales`, `/events/new`, `/events`, `/charts`, `/charts/new`, `/charts/:id`, `/checkin`, `/mailing-list`. `/charts` is the Seating Charts editor (LGD-15, v0.5; attach a chart to a show from Create/Edit Show — LGD-16 — and the show's capacity becomes its seat count; buyers of a seated show get their seats chosen and held for them on a second sheet before Square — LGD-17; Door Check-in gets a List | Chart toggle with tap-a-seat check-in and staff seat assignment, and Manage Shows a live Seating chart — LGD-18 / LGD-13): named venue layouts (round/rect tables, seat rows, stage) drawn on an SVG floor plan with drag / rotate / resize / undo, stored in KV as `chart:<id>` via `GET/POST/PUT/DELETE /api/admin/charts[/:id]` (+ `POST …/:id/duplicate`); design in `docs/v0.5/seating-chart/`. `/sales` is the box-office dashboard (LGD-10): gross ticket sales by show from our own KV (`GET /api/admin/sales`), tickets by type, buyers per show, CSV export of the current view (Upcoming by default; toggle to All shows for the past year) — refunds/fees/payouts stay in Square. The old `djkmdlegends.com/admin` and `/guestlist` URLs 301 to it.

```bash
make dev-admin      # dev server on :5174
make build-admin    # → admin/dist/
make deploy-admin   # wrangler pages deploy → legends-admin (needs Cloudflare creds in env)
```

## Environment variables

### Frontend (`.env.local`)

Copy the example and fill in values when ready:

```bash
cp .env.example .env.local
```

| Variable                            | Purpose                              |
| ----------------------------------- | ------------------------------------ |
| `VITE_BOOKING_API_URL`              | Worker URL (`http://localhost:8787` for local dev) |

> **Note:** The site runs locally without any `.env` file — all values have placeholder fallbacks. The booking form and calendar require the worker to be running.

### Worker secrets (`worker/.dev.vars`)

```bash
cp worker/.dev.vars.example worker/.dev.vars
```

| Variable          | Purpose                              |
| ----------------- | ------------------------------------ |
| `MAILGUN_API_KEY` | Mailgun API key                      |
| `MAILGUN_DOMAIN`  | Mailgun sending domain (`mg.djkmdlegends.com`); booking mail and the buyer's ticket confirmation (`tickets@…`) go through it. `MAILGUN_API_BASE` / `SQUARE_API_BASE` (optional) point the worker at the e2e stubs. |
| `GOOGLE_API_KEY`  | Google Calendar API key (legacy events) |
| `ADMIN_PASSCODE`  | Shared passcode gating the admin PWA (`admin.djkmdlegends.com`: check-in, shows, mailing list) |
| `SQUARE_ACCESS_TOKEN` | Square API token (use **sandbox** locally) |
| `SQUARE_LOCATION_ID`  | The account's one Square location — every payment link is minted here. **Never create Square Locations (or Team members, or anything else Square bills per seat) from code**: the per-venue locations LGD-3 minted cost $149/month each under Square Premium (LGD-21). Buyers get the venue address from the Legends confirmation email instead. |
| `SQUARE_ENVIRONMENT`  | `sandbox` (local) / `production`     |

These are read automatically by `wrangler dev`. In production they are stored as Cloudflare Worker secrets (`wrangler secret put`).

**Worker bindings** (`worker/wrangler.toml`): KV namespaces `MAILING_LIST`, `GUESTLIST`, `EVENTS` (custom events + seating-chart layouts), R2 bucket `EVENT_IMAGES` (show images), and D1 database `SEATING` (`legends-seating`: per-show seat state + checkout holds for reserved-seating shows, v0.5 — schema in `worker/migrations/`, apply with `make d1-migrate-remote` under the shared Cloudflare token; design in `docs/v0.5/seating-chart/`). See `docs/v0.2/event_form/` for the event-form feature. The worker's routes are listed and explained in `worker/wrangler.toml` (LGD-44: `/api/*` + `/go/*` on every public host, plus redirect-only catch-alls on `djkmdlegends.com`, `www.djkmdlegends.com` and `www.legendslivemusic.com`; the Square webhook, calendar feed and unsubscribe links stay on `djkmdlegends.com`); `ALLOWED_ORIGINS` lists the public, admin, and local dev origins — the first entry is the canonical origin used for Square's return URL and email links.

## Build

```bash
npm run build          # public site → dist/
make build-admin       # admin PWA  → admin/dist/
make test              # every suite below, in order
make test-shared       # unit: shared/seating (geometry, ids, validation, seat assignment) — vitest
make test-worker       # integration: the worker inside workerd with local D1/KV/R2, Square mocked — vitest-pool-workers
make test-e2e          # browser: buyer flow + door console on a phone viewport — Playwright
```

## Tests

Three layers, all runnable offline and in CI (`.github/workflows/test.yml` runs them on every PR):

| Layer | Where | What it proves |
|---|---|---|
| Unit | `shared/seating/*.test.ts` | Geometry, ids, chart validation, and the seat-assignment rule (front tables first, keep the party together, split only when nothing fits). |
| Worker integration | `worker/test/*.test.ts` | Every seating + money route end to end inside workerd: attach/detach/re-sync, holds (validation, choosing, change table, release, expiry, a 20-way race for the last seats), checkout (general admission unchanged; seated shows need a live hold; Square outage keeps the hold), and the Square webhook (signature, roster party, sold counter, seat confirmation, late payers flagged `partial`/`unassigned`, never a lost payment). Square is stubbed with `fetchMock`; nothing leaves the machine. |
| Browser | `tests/e2e/specs/*.spec.ts` | What a buyer on a phone sees: general admission goes straight to checkout with the legacy body; reserved seating shows the sheet with the party's seats, taken seats dimmed, Change table, Back/close releasing the hold, split parties, not-enough-seats and sold-out copy, and checkout/hold failures with a way back. A whole purchase runs end to end against a **Square stub** (`tests/e2e/lib/square-stub.mjs`: mints links, serves a one-button pay page, fires the signed webhook). The door console: List \| Chart, tap-a-seat check-in, a second phone catching up within 8 s, staff seat assignment, the Manage Shows seating modal, the print sheet. Playwright boots `wrangler dev` (own state dir, :8797), the stub (:8798) and production builds of the site (:5183) and admin (:5184). |

`make install` sets everything up (including the Playwright Chromium). Failed browser tests leave screenshots + traces in `tests/e2e/test-results/`.

## Deploy

One manual GitHub Actions workflow (**Deploy to Cloudflare Pages**, `workflow_dispatch`) builds and ships all three artifacts in order: public site → admin PWA → worker. Locally: `make deploy-admin` / `make deploy-worker`. See `docs/resources/1-SOPS.md` → SOP 6.

## Project structure

```
src/
├── app/            # App shell (App.tsx, App.css)
├── components/
│   ├── layout/     # Header, Footer, Section, Container
│   ├── marketing/  # Hero, About, Performers, Media, Calendar, BookingForm, PressKit
│   └── shared/     # Button, Card, Heading
├── content/        # All site copy and configuration
├── services/       # API clients (booking, events, mailing-list signup)
├── styles/         # Global styles and design tokens
└── types/          # TypeScript interfaces

shared/seating/     # Layout types, geometry, seat ids, validation (+ SeatMap renderer) shared by src/, admin/ and worker/ via the @seating/* alias
admin/              # Staff console PWA (separate Vite app, separate Pages project)
├── index.html      # PWA chrome: manifest link, theme-color, apple-touch-icon, noindex
├── public/         # manifest.webmanifest, sw.js (no-cache), icons/, _redirects, _headers, robots.txt
└── src/
    ├── app/        # App shell: passcode gate + menu + client-side routes
    ├── components/ # admin/ (EventForm, ManageShows, MailingList) + guestlist/ (door check-in)
    ├── services/   # Bearer-passcode API clients (api-base.ts = same-origin /api)
    ├── styles/     # tokens.css + globals.css (copied from the site's design system)
    ├── types/, utils/
    └── main.tsx    # registers /sw.js

worker/
├── src/
│   ├── index.ts        # Worker entry point
│   ├── services/       # Mailgun email client
│   ├── templates/      # Email template builders
│   ├── types.ts        # Shared types
│   └── validation.ts   # Payload validation
└── wrangler.toml       # Cloudflare Worker config
```
