/**
 * Canonical host (LGD-44): old-host pages 301 to legendslivemusic.com with the
 * path + query kept; the API, campaign links and static files on the old host
 * keep working exactly as before.
 */
import { describe, expect, it } from 'vitest';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import worker from '../src/index.ts';
import { CANONICAL_ORIGIN, decideHost } from '../src/canonical-host.ts';

const decide = (url: string, method = 'GET') => decideHost(new Request(url, { method }));

function expectRedirect(url: string, location: string, status = 301, method = 'GET') {
  const d = decide(url, method);
  expect(d.kind).toBe('redirect');
  if (d.kind !== 'redirect') return;
  expect(d.response.status).toBe(status);
  expect(d.response.headers.get('Location')).toBe(location);
  expect(d.response.headers.get('Cache-Control')).toBe('public, max-age=86400');
}

describe('decideHost', () => {
  it('is legendslivemusic.com', () => {
    expect(CANONICAL_ORIGIN).toBe('https://legendslivemusic.com');
  });

  it('301s old-host pages to the same path + query on the canonical host', () => {
    expectRedirect('https://djkmdlegends.com/', 'https://legendslivemusic.com/');
    expectRedirect('https://djkmdlegends.com/?s=fb-rpx-a', 'https://legendslivemusic.com/?s=fb-rpx-a');
    expectRedirect('https://djkmdlegends.com/80s-legends/', 'https://legendslivemusic.com/80s-legends/');
    expectRedirect('https://www.djkmdlegends.com/ladies-legends/?x=1#y', 'https://legendslivemusic.com/ladies-legends/?x=1');
    expectRedirect('http://djkmdlegends.com/calendar', 'https://legendslivemusic.com/calendar');
    expectRedirect('https://DJKMDLEGENDS.COM/privacy/', 'https://legendslivemusic.com/privacy/');
  });

  it('redirects page-ish files (index.html, robots.txt, sitemap.xml)', () => {
    expectRedirect('https://djkmdlegends.com/ladies-legends/index.html', 'https://legendslivemusic.com/ladies-legends/index.html');
    expectRedirect('https://djkmdlegends.com/robots.txt', 'https://legendslivemusic.com/robots.txt');
    expectRedirect('https://djkmdlegends.com/sitemap.xml', 'https://legendslivemusic.com/sitemap.xml');
  });

  it('uses 308 for non-read methods so the body survives', () => {
    expectRedirect('https://djkmdlegends.com/contact', 'https://legendslivemusic.com/contact', 308, 'POST');
  });

  it('redirects everything on www.legendslivemusic.com to the apex', () => {
    expectRedirect('https://www.legendslivemusic.com/', 'https://legendslivemusic.com/');
    expectRedirect('https://www.legendslivemusic.com/ladies-legends/?s=a', 'https://legendslivemusic.com/ladies-legends/?s=a');
    expectRedirect('https://www.legendslivemusic.com/assets/x.png', 'https://legendslivemusic.com/assets/x.png');
  });

  it('never touches the API or campaign links on the old host', () => {
    for (const path of ['/api/square/webhook', '/api/calendar.ics', '/api/events', '/api', '/go/ratpack', '/go/e/abc', '/go']) {
      expect(decide('https://djkmdlegends.com' + path).kind).toBe('handle');
      expect(decide('https://www.djkmdlegends.com' + path).kind).toBe('handle');
    }
    expect(decide('https://djkmdlegends.com/api/square/webhook', 'POST').kind).toBe('handle');
  });

  it('serves old-host static files from Pages (old emails embed them)', () => {
    for (const path of ['/assets/images/og-image.jpg', '/assets/email/hero.png', '/favicon.svg', '/openapi.json', '/.well-known/acme-challenge/x']) {
      expect(decide('https://djkmdlegends.com' + path).kind).toBe('pass-through');
    }
  });

  it('leaves other hosts alone', () => {
    for (const url of [
      'https://legendslivemusic.com/api/events',
      'https://legendslivemusic.com/go/ratpack',
      'https://admin.djkmdlegends.com/api/events',
      'http://localhost:8787/api/events',
    ]) {
      expect(decide(url).kind).toBe('handle');
    }
  });

  it('runs before the API handlers in the worker', async () => {
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request('https://djkmdlegends.com/?s=fb-x', { redirect: 'manual' }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('https://legendslivemusic.com/?s=fb-x');
  });
});
