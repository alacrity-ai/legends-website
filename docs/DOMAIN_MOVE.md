# Domain move: legendslivemusic.com becomes the main site (LGD-44)

**Status:** implementation plan + record. Written 2026-12-01.
**Goal:** https://legendslivemusic.com is the public, canonical home of the Legends site.
djkmdlegends.com keeps working: every public *page* on it 301s to the same path + query on the
new domain, and everything machine-facing on it keeps answering as before.

## 1. Shape of the change (one site, one worker, more hostnames)

```
                         ┌──────────── Pages project legends-website ────────────┐
legendslivemusic.com/*  ─┤ SPA + static featured-act pages (canonical host)       │
                         └────────────────────────────────────────────────────────┘
legendslivemusic.com/api/*, /go/*        ─┐
djkmdlegends.com/api/*, /go/*             │
www.djkmdlegends.com/api/*, /go/*         ├─ Worker legends-booking-worker (unchanged handlers)
admin.djkmdlegends.com/api/*              │
djkmdlegends.com/*  (NEW catch-all)       │  → host redirect: page paths 301 → legendslivemusic.com
www.djkmdlegends.com/* (NEW catch-all)    │    static files (/assets/…, *.png …) pass through to Pages
www.legendslivemusic.com/* (NEW)         ─┘  → everything 301 → apex
```

No second deployment, no proxying between sites. The worker's more specific `/api/*` and `/go/*`
routes keep handling those paths on every host; the new catch-all routes only add the redirect.

### Stays on djkmdlegends.com permanently (invisible to customers)
| Thing | Why it must not move / redirect |
|---|---|
| `djkmdlegends.com/api/square/webhook` | Square signs `notificationUrl = url.origin + path`; the registered URL is the old host. A redirect or host change breaks signature checks and the door roster. |
| `djkmdlegends.com/api/calendar.ics` | People are subscribed to this URL in Google/Apple/Outlook. |
| `/api/mailing-list/unsubscribe` links | Already in inboxes. |
| `/go/*` links + printed QR codes | Already printed / emailed. They now land on the new domain (worker `SITE`). |
| `/assets/*` and other static files | Past email campaigns embed images from `djkmdlegends.com/assets/…`; some mail clients don't follow image redirects. |
| `admin.djkmdlegends.com` | Staff PWA; nothing to gain. |
| `booking@djkmdlegends.com`, `mg.djkmdlegends.com` | Email Routing + Mailgun sending domain (plan capped at 1 domain). |
| `.ics` `UID:…@djkmdlegends.com` | Changing a UID duplicates every event in subscribers' calendars. Never change. |

## 2. Audit findings that shaped the plan
1. **The production build bakes in an absolute API base.** It uses `VITE_BOOKING_API_URL` from a GH secret: the live bundle calls `https://djkmdlegends.com/api/...` cross-origin.
   - The deploy workflow will set it to the literal `https://legendslivemusic.com`. The value is public, not a secret.
   - That makes API calls same-origin on the canonical host, so a checkout POST no longer needs a CORS preflight.
2. **`primaryOrigin()` comes from the first entry in `ALLOWED_ORIGINS`.** It drives the Square checkout `redirect_url` (`/?purchase=success`), the ticket-email show links and the .ics URLs.
   - The new domain goes first.
   - Both new origins are added for CORS.
3. **The Square webhook signature uses `url.origin`.** `/api/*` is therefore never redirected on any host.
4. **Old emails embed images from `djkmdlegends.com/assets/…`.** Static-file paths pass through to Pages instead of redirecting.
5. **Token scopes, checked 2026-12-01:**
   - `cloudflare_dns_token` can edit DNS and zone settings on the new zone. It has no Pages scope.
   - `legends_cloudflare_token` can manage Pages and write worker routes on the new zone. A test route was created and then deleted.
   - No token has Rulesets or Email Routing scope, so the redirect lives in the worker. That also keeps it in code and under test.
6. **Imported zone records were GoDaddy parking leftovers:**
   - A @ 15.197.148.33 and 3.33.130.190
   - `_domainconnect`
   - a GoDaddy `_dmarc`

   None of them are worth keeping, and the domain has no mail.
7. **`always_use_https` is off on both zones.** It gets turned on for the new zone. On the old hosts the worker redirects any http page request straight to https on the new domain.
8. **301 caching:** the redirect sends `Cache-Control: max-age=86400` rather than letting browsers cache it forever, so a rollback takes effect within a day.

## 3. Steps

### Step 1. Infrastructure: the new domain serves the site (API-only routes come in step 2)
- Delete the 5 imported records: 2 A, `_domainconnect`, the `www` CNAME (recreated below) and `_dmarc`.
- Add the Pages custom domain `legendslivemusic.com` on `legends-website` (POST `/accounts/:a/pages/projects/legends-website/domains`).
- Add DNS records:
  - `CNAME @ → legends-website.pages.dev`, proxied (apex flattening)
  - `CNAME www → legendslivemusic.com`, proxied. The worker route redirects it, so it needs no Pages domain.
  - `TXT @ "v=spf1 -all"`
  - `TXT _dmarc "v=DMARC1; p=reject; adkim=s; aspf=s"`. This domain sends no mail. If email on the new domain is wanted later, revisit both TXT records.
- Zone setting: `always_use_https = on`.
- Wait for the Pages domain to go `active`. It sits at about 522 for roughly 2 minutes while it validates.
- Until step 2 deploys, `/api` on the new host falls through to the SPA. Nobody visits the new domain yet.

### Step 2. Code (one PR, one deploy)
**Worker**
- New `src/canonical-host.ts`:
  - `canonicalRedirect(request)` returns a 301 (GET/HEAD) or 308 (any other method) to `https://legendslivemusic.com` + path + query, for the hosts `djkmdlegends.com`, `www.djkmdlegends.com` and `www.legendslivemusic.com`.
  - Paths that are never redirected on the old hosts: `/api/*`, `/go/*`, `/.well-known/*`, and static files (`/assets/*` or a file extension).
  - `www.legendslivemusic.com` redirects everything.
  - `passThrough(path)` tells `fetch` to serve the excluded non-API paths from Pages (`fetch(request)`).
  - Unit tests cover every branch.
- `index.ts`: run the redirect check first, then the passthrough for non-`/api` and non-`/go` paths on catch-all hosts. The existing handlers are unchanged.
- `wrangler.toml`:
  - `ALLOWED_ORIGINS` gets `https://legendslivemusic.com` first, then `https://www.legendslivemusic.com`, then the old origins.
  - New routes: `legendslivemusic.com/api/*`, `legendslivemusic.com/go/*`, `www.legendslivemusic.com/*`, `djkmdlegends.com/*`, `www.djkmdlegends.com/*`.
- `clicks.ts` `SITE` points at the new domain.
- Visible "djkmdlegends.com" text in emails and the calendar feed description changes to the new domain. UIDs are unchanged.

**Site**
- `index.html`, `public/{sinatra,ladies-legends,80s-legends,privacy}/index.html`, `sitemap.xml`, `robots.txt` and `openapi.json` all move to the new domain: canonical, og:url and og:image, JSON-LD url/@id, and the visible "Tickets at …" text.
  - Left alone: `booking@djkmdlegends.com`, `admin.djkmdlegends.com`, and the social handles (`@djkmdlegends`, which are account names, not the domain).
- `admin/src/utils/qr.ts` `SITE` points at the new domain, so new share links and QR codes print the new name.
- `.github/workflows/deploy.yml`: `VITE_BOOKING_API_URL: https://legendslivemusic.com`.
- `public/_redirects`: update the comments.

### Step 3. Verify live (curl matrix + browser)
| Request | Expect |
|---|---|
| `https://legendslivemusic.com/` and `/sinatra/`, `/ladies-legends/`, `/80s-legends/`, `/calendar`, `/privacy/` | 200, canonical = new domain |
| `https://legendslivemusic.com/api/events` | 200 JSON |
| `OPTIONS legendslivemusic.com/api/events/<id>/checkout` with Origin new domain | ACAO = new origin |
| `https://djkmdlegends.com/?s=fb-x` | 301 → `https://legendslivemusic.com/?s=fb-x` |
| `https://djkmdlegends.com/80s-legends/` | 301 → same path on the new domain |
| `https://www.djkmdlegends.com/sinatra/`, `https://www.legendslivemusic.com/x?y=1` | 301 → apex, same path and query |
| `http://djkmdlegends.com/` | ends at `https://legendslivemusic.com/` |
| `https://djkmdlegends.com/api/events`, `/api/calendar.ics` | 200, unchanged |
| `https://djkmdlegends.com/go/ratpack` | 302 → new domain |
| `https://djkmdlegends.com/assets/images/og-image.jpg` | 200 image (not a redirect) |
| `https://admin.djkmdlegends.com/` and `/api/events` | 200 |
| `POST djkmdlegends.com/api/square/webhook` with no signature | 401, not a redirect |

Plus a headless-browser pass on the new domain: shows load, a ticket modal opens, and there are no console CORS errors.

### Step 4. Search engines
- **Google Search Console** (Leif's signed-in Chromium, `tools/gsc-reindex/chrome.sh`):
  - Add the Domain property `legendslivemusic.com`. Verify it with the TXT record, which we add through `cloudflare_dns_token`.
  - Submit `https://legendslivemusic.com/sitemap.xml`.
  - Settings ▸ Change of address on `sc-domain:djkmdlegends.com` → legendslivemusic.com.
  - Request indexing for the home page and the 3 featured-act pages.
- **Bing Webmaster** (`bing_webmaster_api_key`): AddSite, then verify with the CNAME/meta method through DNS. Submit the sitemap and the URLs, and run the site move if the API exposes it. Otherwise it's a UI note.

### Step 5. Everything that prints the URL going forward (claude_ops side)
- Default ad link URLs in `tools/legends-ads` and the Legends ads SOPs, the mailing-list campaign SOP, and the venue pitch kit all switch to the new domain.
- Live Facebook ads are **not** edited. Their `djkmdlegends.com/?s=fb-*` links 301 with the query kept, so they need no edit and no trip back through Meta's review.
- Keith: update the Facebook and Instagram Page website field and his email signature.

## 4. Rollback
- **Redirects misbehave:** delete the two catch-all routes, `djkmdlegends.com/*` and `www.djkmdlegends.com/*`. Use the route API with `legends_cloudflare_token` and route ids from `GET /zones/:old/workers/routes`. Pages serves the old domain again at once, and the `/api` and `/go` routes are untouched. Then revert the PR so the next deploy doesn't recreate them.
- **New domain broken:** it is additive. Old-host traffic only reaches it via the redirect, so deleting the catch-all routes takes it out of the path.
- Browsers cache the 301 for at most 1 day (`max-age=86400`).

## 5. Out of scope
- Email at @legendslivemusic.com. This needs an Email Routing rule, which no token can create, so Leif would add it in the dashboard. Change SPF/DMARC at the same time.
- Renaming the brand ("DJKMD Legends") or the social handles.
- `legends-website.pages.dev` duplicate host. It is pre-existing; the canonical tags cover it.
