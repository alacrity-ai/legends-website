/**
 * Canonical host (LGD-44, docs/DOMAIN_MOVE.md). legendslivemusic.com is the
 * public home of the site; djkmdlegends.com and both www hosts reach this
 * worker through catch-all routes and get their *pages* 301'd there, path and
 * query kept (so `?s=fb-…` ad sources survive).
 *
 * Never redirected on the old hosts:
 *  - /api/*   Square signs the webhook against `url.origin`; calendar
 *             subscriptions and unsubscribe links live there.
 *  - /go/*    printed QR codes and emailed campaign links (they 302 on to
 *             the canonical host themselves).
 *  - static files (/assets/…, anything with a file extension) and
 *    /.well-known/* — past emails embed images from the old host, and some
 *    mail clients don't follow image redirects. Served from Pages as before.
 */

export const CANONICAL_ORIGIN = 'https://legendslivemusic.com';

/** Hosts whose page requests move to the canonical origin. */
const OLD_HOSTS = new Set(['djkmdlegends.com', 'www.djkmdlegends.com']);
/** Hosts redirected wholesale (no API, no Pages domain behind them). */
const WWW_CANONICAL = 'www.legendslivemusic.com';

const KEEP_PREFIX_RE = /^\/(?:api|go)(?:\/|$)/;
const PASS_THROUGH_RE = /^\/(?:assets\/|\.well-known\/)|\/[^/]+\.[a-z0-9]{1,8}$/i;
/** Page paths that look like files but are pages — redirect these. */
const PAGE_FILES_RE = /(?:^|\/)index\.html?$|^\/(?:robots\.txt|sitemap\.xml)$/i;

/** One day, not forever: a cached 301 should not outlive a rollback for long. */
const REDIRECT_CACHE = 'public, max-age=86400';

export type HostDecision =
  | { kind: 'redirect'; response: Response }
  | { kind: 'pass-through' }
  | { kind: 'handle' };

/**
 * What to do with a request before the API handlers see it:
 *  - `redirect`: answer with the 301/308.
 *  - `pass-through`: an old-host static file — fetch it from Pages as-is.
 *  - `handle`: carry on (API, /go, or a host this module doesn't own).
 */
export function decideHost(request: Request): HostDecision {
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();

  if (host === WWW_CANONICAL) {
    return { kind: 'redirect', response: redirectTo(url, request.method) };
  }
  if (!OLD_HOSTS.has(host)) return { kind: 'handle' };

  if (KEEP_PREFIX_RE.test(url.pathname)) return { kind: 'handle' };
  if (PASS_THROUGH_RE.test(url.pathname) && !PAGE_FILES_RE.test(url.pathname)) {
    return { kind: 'pass-through' };
  }
  return { kind: 'redirect', response: redirectTo(url, request.method) };
}

function redirectTo(url: URL, method: string): Response {
  const location = CANONICAL_ORIGIN + url.pathname + url.search;
  // 308 keeps the method + body for anything that isn't a plain read.
  const status = method === 'GET' || method === 'HEAD' ? 301 : 308;
  return new Response(null, {
    status,
    headers: { Location: location, 'Cache-Control': REDIRECT_CACHE },
  });
}
