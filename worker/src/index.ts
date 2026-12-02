import type {
  CachedLink,
  CheckinRecord,
  Env,
  EventDraft,
  EventRecord,
  Party,
  PartyRecord,
  PublicEvent,
} from './types.ts';
import {
  parseBookingInquiry,
  parseCheckinPayload,
  parseCheckinPaymentPayload,
  parseEventCheckinPayload,
  parseEventDraft,
  parseEventPatch,
  parseMailingListSignup,
  parseShowId,
} from './validation.ts';
import { sendEmail } from './services/mailgun.ts';
import {
  markUnsubscribed,
  normalizeExisting,
  unsubscribeToken,
  upsertMailingListEntry,
  type MailingListEntry,
} from './services/mailing-list.ts';
import { buildNotificationEmail } from './templates/notification.ts';
import { buildConfirmationEmail } from './templates/confirmation.ts';
import { buildTicketConfirmationEmail } from './templates/ticket-confirmation.ts';
import { fetchUpcomingEvents } from './services/google-calendar.ts';
import { buildSalesReport, buildShowBuyers } from './sales.ts';
import { handleAdminCharts } from './charts.ts';
import { handleAdminClicks, handleGo } from './clicks.ts';
import { CANONICAL_ORIGIN, decideHost } from './canonical-host.ts';
import { AttachError, assertSeatingMutable, attachChart, detachChart, resyncChart, stripLayout } from './seating/attach.ts';
import { HOLD_TTL_MS, attachOrderToHold, confirmHold, deleteShowSeats, findHoldByOrder, getHold, holdSeatIds, occupancy, reassign, type HoldRow } from './seating/db.ts';
import { HOLD_ID_RE, handleSeatingPublic } from './seating/holds.ts';
import { groupSeatIds, objectNoun, seatNumbersPhrase } from '@seating/assign.ts';
import { SEAT_ID_RE, seatLabel } from '@seating/ids.ts';
import { listEventRecords } from './events-store.ts';
import { TransferError, isGoneFromShow, transferParty } from './transfer.ts';
import { DoorSaleError, parseDoorSale, recordSale, recordedSaleNote, voidSale } from './door-sale.ts';
import { RefundError, parseRefund, recordRefund, refundNote } from './refund.ts';
import { buildShowFeed, buildShowIcs, icsFilename, icsResponse } from './calendar-feed.ts';
import {
  adminPasscode,
  errorMessage,
  getCorsHeaders,
  isAuthorized,
  jsonResponse,
} from './http.ts';
import {
  createPaymentLink,
  deactivatePaymentLink,
  getCustomerContact,
  getOrderDetails,
  getPaymentDetails,
  verifyWebhookSignature,
} from './services/square.ts';

const MAX_CHECKOUT_QTY = 20;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Canonical host (LGD-44): old-host pages 301 to legendslivemusic.com;
    // old-host static files are served from Pages untouched.
    const host = decideHost(request);
    if (host.kind === 'redirect') return host.response;
    if (host.kind === 'pass-through') return fetch(request);

    const corsHeaders = getCorsHeaders(request, env.ALLOWED_ORIGINS);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 200, headers: corsHeaders });
    }

    const url = new URL(request.url);

    // Campaign links (LGD-28): /go/:slug records the click, then redirects.
    const goResponse = await handleGo(request, url, env, ctx, corsHeaders);
    if (goResponse) return goResponse;

    if (url.pathname === '/api/events') {
      if (request.method !== 'GET') {
        return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
      }
      return handleEvents(env, corsHeaders);
    }

    // Public iCalendar feed + one-show file (LGD-41).
    if (url.pathname === '/api/calendar.ics') {
      if (request.method !== 'GET') {
        return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
      }
      const records = await listEventRecords(env);
      return icsResponse(buildShowFeed(records, primaryOrigin(env)), corsHeaders, 'inline; filename="djkmd-legends-shows.ics"');
    }
    const icsMatch = url.pathname.match(/^\/api\/events\/([a-f0-9-]+)\/calendar\.ics$/);
    if (icsMatch) {
      if (request.method !== 'GET') {
        return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
      }
      const record = (await listEventRecords(env)).find((r) => r.id === icsMatch[1]);
      if (!record) return jsonResponse(404, { error: 'Event not found' }, corsHeaders);
      return icsResponse(buildShowIcs(record, primaryOrigin(env)), corsHeaders, `attachment; filename="${icsFilename(record.showName)}"`);
    }

    if (url.pathname === '/api/square/webhook') {
      if (request.method !== 'POST') {
        return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
      }
      return handleSquareWebhook(request, url, env, ctx, corsHeaders);
    }

    // Reserved seating (v0.5): layout/availability + holds for the buyer sheet.
    const seatingResponse = await handleSeatingPublic(request, url, env, ctx, corsHeaders);
    if (seatingResponse) return seatingResponse;

    const checkoutMatch = url.pathname.match(/^\/api\/events\/([a-f0-9-]+)\/checkout$/);
    if (checkoutMatch) {
      if (request.method !== 'POST') {
        return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
      }
      return handleCheckout(checkoutMatch[1], request, env, corsHeaders);
    }

    if (url.pathname === '/api/booking') {
      if (request.method !== 'POST') {
        return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
      }
      return handleBooking(request, env, corsHeaders);
    }

    if (url.pathname === '/api/mailing-list') {
      if (request.method !== 'POST') {
        return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
      }
      return handleMailingList(request, env, corsHeaders);
    }

    if (url.pathname === '/api/mailing-list/unsubscribe') {
      // GET = link click (human, gets a page); POST = RFC 8058 one-click.
      if (request.method !== 'GET' && request.method !== 'POST') {
        return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
      }
      return handleUnsubscribe(request, url, env, corsHeaders);
    }

    if (url.pathname.startsWith('/api/guestlist')) {
      return handleGuestlist(request, url, env, corsHeaders);
    }

    if (url.pathname === '/api/admin/charts' || url.pathname.startsWith('/api/admin/charts/')) {
      return handleAdminCharts(request, url, env, corsHeaders);
    }

    if (url.pathname.startsWith('/api/admin/events')) {
      return handleAdminEvents(request, url, env, corsHeaders);
    }

    if (url.pathname === '/api/admin/sales' || url.pathname.startsWith('/api/admin/sales/')) {
      return handleAdminSales(request, url, env, corsHeaders);
    }

    if (url.pathname === '/api/admin/clicks') {
      return handleAdminClicks(request, url, env, corsHeaders);
    }

    if (url.pathname === '/api/admin/mailing-list') {
      if (request.method !== 'GET') {
        return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
      }
      return handleAdminMailingList(request, env, corsHeaders);
    }

    const imageMatch = url.pathname.match(/^\/api\/events\/([a-f0-9-]+)\/image$/);
    if (imageMatch) {
      if (request.method !== 'GET') {
        return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
      }
      return handleEventImage(imageMatch[1], env, corsHeaders);
    }

    return jsonResponse(404, { error: 'Not found' }, corsHeaders);
  },
} satisfies ExportedHandler<Env>;

async function handleEvents(
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  try {
    const now = Date.now();

    // Form-created events from KV (primary source going forward).
    const records = await listEventRecords(env);
    const kvEvents: PublicEvent[] = records
      .filter((r) => new Date(r.endTime).getTime() >= now)
      .map(eventRecordToPublic);

    // Legacy Google Calendar events, kept during the grandfathering window.
    let legacyEvents: PublicEvent[] = [];
    if (env.LEGACY_CALENDAR_ENABLED === 'true') {
      try {
        legacyEvents = await fetchUpcomingEvents(env.GOOGLE_API_KEY, env.GOOGLE_CALENDAR_ID);
      } catch (err) {
        // Don't let a calendar outage break the whole feed; just log and continue.
        console.error('Legacy calendar fetch failed:', err instanceof Error ? err.message : err);
      }
    }

    const events = [...kvEvents, ...legacyEvents].sort((a, b) =>
      eventSortKey(a).localeCompare(eventSortKey(b)),
    );

    return jsonResponse(200, { events }, corsHeaders, {
      'Cache-Control': 'public, max-age=60',
    });
  } catch (err) {
    console.error('Failed to fetch events:', err instanceof Error ? err.message : err);
    return jsonResponse(500, { error: 'Failed to fetch events' }, corsHeaders);
  }
}

function eventSortKey(e: PublicEvent): string {
  return `${e.date}T${e.time ?? '00:00'}`;
}

function eventRecordToPublic(r: EventRecord): PublicEvent {
  // startTime/endTime are ISO 8601 with offset, e.g. "2026-07-12T20:00:00-04:00".
  return {
    id: r.id,
    title: r.showName,
    date: r.startTime.slice(0, 10),
    time: r.startTime.slice(11, 16),
    endTime: r.endTime.slice(11, 16),
    location: `${r.venueName}, ${r.venueAddress}`,
    description: r.description,
    imageUrl: r.imageKey ? `/api/events/${r.id}/image` : null,
    soldOut: r.soldOut ?? false,
    ...(r.cancelledAt ? { cancelled: true } : {}),
    ...(r.seating ? { seating: { seatCount: r.seating.seatCount } } : {}),
    tickets: r.tickets.map((t) => ({
      ticketType: t.ticketType,
      priceCents: t.priceCents,
      // Legacy v0.2 shows still carry a static link; new shows mint on demand.
      ...(t.checkoutUrl ? { checkoutUrl: t.checkoutUrl } : {}),
    })),
  };
}

/* ── Public dynamic checkout (Option E) ───────────────────────── */

/**
 * Mint (or reuse) a Square checkout link priced for N tickets of one type.
 * Body: `{ ticketType, quantity }`. The buyer picks the quantity on our own
 * stepper, so Square's missing quantity selector doesn't matter — we set the
 * price to `unit × quantity`.
 */
async function handleCheckout(
  id: string,
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const noStore = { 'Cache-Control': 'no-store' };

  let body: { ticketType?: unknown; quantity?: unknown; holdId?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON body' }, corsHeaders);
  }
  const ticketType = typeof body.ticketType === 'string' ? body.ticketType.trim() : '';
  const quantity = typeof body.quantity === 'number' ? body.quantity : NaN;
  const holdId = typeof body.holdId === 'string' ? body.holdId : null;
  if (!ticketType) {
    return jsonResponse(400, { error: 'ticketType is required' }, corsHeaders);
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_CHECKOUT_QTY) {
    return jsonResponse(400, { error: `quantity must be between 1 and ${MAX_CHECKOUT_QTY}` }, corsHeaders);
  }

  const raw = await env.EVENTS.get(`event:${id}`);
  if (!raw) return jsonResponse(404, { error: 'Event not found' }, corsHeaders);
  let event: EventRecord;
  try {
    event = JSON.parse(raw) as EventRecord;
  } catch {
    return jsonResponse(500, { error: 'Event is malformed' }, corsHeaders);
  }

  const ticket = event.tickets.find((t) => t.ticketType === ticketType);
  if (!ticket) return jsonResponse(404, { error: 'Unknown ticket type' }, corsHeaders);

  if (event.cancelledAt) {
    return jsonResponse(409, { error: 'This show has been cancelled' }, corsHeaders);
  }

  // Capacity gate. Small oversell is acceptable, so we only block once fully sold out.
  if (event.soldOut || (event.capacity != null && (event.sold ?? 0) >= event.capacity)) {
    return jsonResponse(409, { error: 'Sold out' }, corsHeaders);
  }

  // Reserved seating (v0.5): a live hold is required and names the seats on the receipt.
  let hold: HoldRow | null = null;
  let seatSummary = '';
  if (event.seating) {
    if (!holdId || !HOLD_ID_RE.test(holdId)) {
      return jsonResponse(409, { error: 'Please choose your seats first.' }, corsHeaders, noStore);
    }
    hold = await getHold(env.SEATING, holdId);
    const now = Date.now();
    if (
      !hold ||
      hold.show_id !== id ||
      hold.status !== 'active' ||
      hold.expires_at < now ||
      hold.ticket_type !== ticketType ||
      hold.quantity !== quantity
    ) {
      return jsonResponse(409, { error: 'Your seats are no longer held — go back and we will find you seats again.' }, corsHeaders, noStore);
    }
    seatSummary = groupSeatIds(event.seating.layout, holdSeatIds(hold))
      .map((o) => `${objectNoun(o)}, ${seatNumbersPhrase(o.seats)}`)
      .join('; ');
  }

  // The link is minted at the account's one Square location. LGD-3 used to
  // create a location per venue for prettier receipts; that cost $149/month
  // per location on Square Premium and was reverted (see services/square.ts).

  // IMPORTANT: never reuse a previously minted link. A Square quick_pay link is
  // backed by a single order; once a buyer pays, that order is settled and any
  // later visit to the same link is bounced straight to `redirect_url`
  // (…/?purchase=success). Reusing a paid link is exactly the "opens Square for a
  // moment, then jumps back to the site" bug. So we mint a fresh link/order on
  // every checkout click — a buyer always lands on their own unpaid order.
  let link;
  try {
    link = await createPaymentLink(env, {
      itemName: `${ticketType} × ${quantity} · ${seatSummary ? `${seatSummary} · ` : ''}${formatEventDateTime(event.startTime)} · ${event.venueName}`,
      amountCents: ticket.priceCents * quantity,
      redirectUrl: primaryOrigin(env) + '/?purchase=success',
      paymentNote: `legends-event:${id}:${ticketType}:${quantity}`,
      customFieldTitle: 'Full name (for the guest list)',
    });
  } catch (err) {
    return jsonResponse(502, { error: `Square: ${errorMessage(err)}` }, corsHeaders);
  }

  // Record the minted link under a UNIQUE key (…:<paymentLinkId>) — not a shared
  // (type,qty) key — so multiple outstanding links accumulate rather than
  // overwrite. clearLinkCache lists the `link:<id>:` prefix and deactivates every
  // one of them on ticket edits, sell-out, and event deletion. We never read
  // these back to serve a buyer; they exist purely for cleanup bookkeeping.
  const minted: CachedLink = {
    checkoutUrl: link.checkoutUrl,
    squarePaymentLinkId: link.paymentLinkId,
    squareOrderId: link.orderId,
  };
  await env.EVENTS.put(
    `link:${id}:${ticketType}:${quantity}:${link.paymentLinkId}`,
    JSON.stringify(minted),
  );

  // Tie the hold to this Square order (the webhook looks it up by order_id)
  // and restart its clock now that the buyer is heading to Square.
  if (hold) {
    await attachOrderToHold(env.SEATING, hold.id, link.orderId, link.paymentLinkId, Date.now() + HOLD_TTL_MS);
  }

  return jsonResponse(200, { checkoutUrl: link.checkoutUrl }, corsHeaders, noStore);
}

/* ── Square webhook → auto-roster + sold counter ──────────────── */

interface SquareWebhookEvent {
  type: string;
  event_id?: string;
  data?: { object?: { payment?: { id: string; status: string; order_id?: string } } };
}

async function handleSquareWebhook(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.SQUARE_WEBHOOK_SIGNATURE_KEY) {
    console.error('[webhook] SQUARE_WEBHOOK_SIGNATURE_KEY not configured');
    return jsonResponse(500, { error: 'Webhook not configured' }, corsHeaders);
  }

  const signature = request.headers.get('x-square-hmacsha256-signature');
  if (!signature) {
    return jsonResponse(401, { error: 'Missing signature' }, corsHeaders);
  }

  const rawBody = await request.text();
  const notificationUrl = `${url.origin}/api/square/webhook`;
  const valid = await verifyWebhookSignature(
    env.SQUARE_WEBHOOK_SIGNATURE_KEY,
    notificationUrl,
    rawBody,
    signature,
  );
  if (!valid) {
    console.warn('[webhook] signature mismatch', {
      notificationUrl,
      sigPrefix: signature.slice(0, 8),
    });
    return jsonResponse(401, { error: 'Invalid signature' }, corsHeaders);
  }

  let event: SquareWebhookEvent;
  try {
    event = JSON.parse(rawBody) as SquareWebhookEvent;
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON' }, corsHeaders);
  }

  const payment = event.data?.object?.payment;
  if (event.type !== 'payment.updated' || !payment) {
    return jsonResponse(200, { ignored: true, type: event.type }, corsHeaders);
  }
  if (payment.status !== 'COMPLETED') {
    return jsonResponse(200, { ignored: true, status: payment.status }, corsHeaders);
  }
  if (!payment.order_id) {
    return jsonResponse(200, { ignored: true, reason: 'no order_id' }, corsHeaders);
  }

  // Return 200 fast; do the order fetch + KV writes in the background.
  ctx.waitUntil(
    processCompletedPayment(env, payment.id, payment.order_id).catch((err) => {
      console.error('[webhook] processing failed', errorMessage(err));
    }),
  );

  return jsonResponse(200, { ok: true }, corsHeaders);
}

/** Parse `legends-event:<id>:<ticketType>:<qty>` (ticketType may contain colons). */
function parsePaymentNote(
  note: string | null,
): { eventId: string; ticketType: string; quantity: number } | null {
  if (!note) return null;
  const m = note.match(/^legends-event:([^:]+):(.+):(\d+)$/);
  if (!m) return null;
  return { eventId: m[1], ticketType: m[2], quantity: Number(m[3]) };
}

function splitName(full: string | null): { firstName: string; lastName: string } {
  const trimmed = (full ?? '').trim();
  if (!trimmed) return { firstName: '', lastName: '' };
  const parts = trimmed.split(/\s+/);
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

/**
 * Build a roster entry from a completed payment and advance the sold counter.
 * Idempotent on `paymentId`: the party key doubles as the dedupe marker, so a
 * duplicate webhook delivery sees the existing party and bails before
 * double-counting `sold`.
 */
async function processCompletedPayment(
  env: Env,
  paymentId: string,
  orderId: string,
): Promise<void> {
  // Buyer identity is spread across three Square objects (verified against
  // production data, LGD-2): the order's DIGITAL fulfillment note carries the
  // typed guest-list name, the payment carries buyer_email_address plus a
  // billing-address name, and the customer instant profile holds the phone.
  const [order, payment] = await Promise.all([
    getOrderDetails(env, orderId),
    getPaymentDetails(env, paymentId),
  ]);
  const parsed = parsePaymentNote(order?.note ?? payment?.note ?? null);
  if (!parsed) {
    console.warn('[webhook] no/unparseable payment_note for order', orderId);
    return;
  }
  const { eventId, ticketType, quantity } = parsed;

  const partyKey = `party:${eventId}:${paymentId}`;
  if (await env.GUESTLIST.get(partyKey)) {
    return; // already processed this payment
  }

  const customer = payment?.customerId
    ? await getCustomerContact(env, payment.customerId)
    : null;

  const { firstName, lastName } = splitName(
    order?.customFieldName ??
      customer?.name ??
      payment?.buyerName ??
      order?.recipientName ??
      null,
  );
  const party: PartyRecord = {
    paymentId,
    firstName,
    lastName,
    email: payment?.buyerEmail ?? customer?.email ?? order?.email ?? '',
    phone: customer?.phone ?? order?.phone ?? null,
    quantity,
    ticketType,
    purchasedAt: new Date().toISOString(),
    ...(payment?.amountCents != null ? { amountCents: payment.amountCents } : {}),
  };

  // Reserved seating (v0.5): convert the hold minted for this Square order
  // into sold seats. Whatever the party still wins is recorded; a late payer
  // whose seats were re-held ends up partial/unassigned for staff to fix —
  // the payment itself is never lost.
  const eventRaw = await env.EVENTS.get(`event:${eventId}`);
  let eventRecord: EventRecord | null = null;
  if (eventRaw) {
    try {
      eventRecord = JSON.parse(eventRaw) as EventRecord;
    } catch {
      eventRecord = null;
    }
  }
  if (eventRecord?.seating) {
    try {
      const hold = await findHoldByOrder(env.SEATING, orderId);
      const won = hold && hold.show_id === eventId ? await confirmHold(env.SEATING, hold, partyKey) : [];
      const layout = eventRecord.seating.layout;
      const byObject = new Map(layout.objects.map((o) => [o.id, o]));
      party.seats = won;
      party.seatLabels = won.map((sid) => {
        const dot = sid.lastIndexOf('.');
        const o = byObject.get(sid.slice(0, dot));
        return o ? seatLabel(o, Number(sid.slice(dot + 1))) : sid;
      });
      party.seatStatus = won.length >= quantity ? 'assigned' : won.length > 0 ? 'partial' : 'unassigned';
      if (party.seatStatus !== 'assigned') {
        console.warn('[webhook] seats', party.seatStatus, { eventId, paymentId, orderId, holdId: hold?.id ?? null, won: won.length, quantity });
      }
    } catch (err) {
      console.error('[webhook] seat confirmation failed', errorMessage(err));
      party.seats = [];
      party.seatStatus = 'unassigned';
    }
  }
  await env.GUESTLIST.put(partyKey, JSON.stringify(party));

  // Legends-branded confirmation (LGD-24): the buyer's real receipt for the
  // night — venue address + map link, seats, calendar file. Square's receipt
  // only knows our single Location. A mail problem never touches the sale.
  if (party.email && eventRecord) {
    try {
      const sent = await sendTicketConfirmation(env, eventRecord, party, party.email);
      if (sent.success) {
        party.confirmationSentAt = new Date().toISOString();
        await env.GUESTLIST.put(partyKey, JSON.stringify(party));
      } else {
        console.error('[webhook] confirmation email failed', sent.error);
      }
    } catch (err) {
      console.error('[webhook] confirmation email failed', errorMessage(err));
    }
  }

  // Every buyer joins the mailing list; never let this break the sale flow.
  if (party.email) {
    try {
      await upsertMailingListEntry(
        env.MAILING_LIST,
        party.email,
        `${firstName} ${lastName}`.trim() || null,
        'purchase',
      );
    } catch (err) {
      console.error('[webhook] mailing-list upsert failed', errorMessage(err));
    }
  }

  // Advance the sold counter and flip sold-out if capacity is now reached.
  const raw = await env.EVENTS.get(`event:${eventId}`);
  if (!raw) return;
  let record: EventRecord;
  try {
    record = JSON.parse(raw) as EventRecord;
  } catch {
    return;
  }
  record.sold = (record.sold ?? 0) + quantity;
  const nowSoldOut = record.capacity != null && record.sold >= record.capacity;
  if (nowSoldOut) record.soldOut = true;
  await env.EVENTS.put(`event:${eventId}`, JSON.stringify(record));

  if (nowSoldOut) {
    await clearLinkCache(env, eventId);
  }
}

async function handleBooking(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  let inquiry;
  try {
    const body = await request.json();
    inquiry = parseBookingInquiry(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid request';
    return jsonResponse(400, { error: message }, corsHeaders);
  }

  const notification = buildNotificationEmail(inquiry);
  const notificationResult = await sendEmail(
    {
      from: `DJKMD Legends <noreply@${env.MAILGUN_DOMAIN}>`,
      to: env.BOOKING_EMAIL,
      subject: notification.subject,
      text: notification.text,
      html: notification.html,
    },
    env.MAILGUN_API_KEY,
    env.MAILGUN_DOMAIN,
  );

  if (!notificationResult.success) {
    console.error('Notification email failed:', notificationResult.error);
    return jsonResponse(500, { error: 'Failed to send email' }, corsHeaders);
  }

  const confirmation = buildConfirmationEmail(inquiry);
  const confirmationResult = await sendEmail(
    {
      from: `DJKMD Legends <booking@${env.MAILGUN_DOMAIN}>`,
      to: inquiry.email,
      replyTo: env.BOOKING_EMAIL,
      subject: confirmation.subject,
      text: confirmation.text,
      html: confirmation.html,
    },
    env.MAILGUN_API_KEY,
    env.MAILGUN_DOMAIN,
  );

  if (!confirmationResult.success) {
    console.error('Confirmation email failed:', confirmationResult.error);
    return jsonResponse(500, { error: 'Failed to send email' }, corsHeaders);
  }

  return jsonResponse(200, { success: true }, corsHeaders);
}

async function handleMailingList(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  let signup;
  try {
    const body = await request.json();
    signup = parseMailingListSignup(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid request';
    return jsonResponse(400, { error: message }, corsHeaders);
  }

  try {
    await upsertMailingListEntry(env.MAILING_LIST, signup.email, signup.name ?? null, 'signup');
  } catch (err) {
    console.error('Failed to save signup:', err instanceof Error ? err.message : err);
    return jsonResponse(500, { error: 'Failed to save signup' }, corsHeaders);
  }

  return jsonResponse(200, { success: true }, corsHeaders);
}

/** Minimal branded page for the unsubscribe link (human GET path). */
function unsubscribePage(heading: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" /><title>${heading} — DJKMD Legends</title></head>
<body style="margin:0;background:#0c0a12;color:#e8e4da;font-family:Georgia,'Times New Roman',serif;">
<div style="max-width:480px;margin:0 auto;padding:4rem 1.5rem;text-align:center;">
<p style="letter-spacing:0.25em;text-transform:uppercase;font-size:12px;color:#d4af37;margin:0 0 1rem;">DJKMD Legends</p>
<h1 style="font-size:28px;margin:0 0 1rem;color:#f5f0e6;">${heading}</h1>
<p style="font-size:16px;line-height:1.6;color:#b8b2a6;margin:0 0 2rem;">${body}</p>
<a href="${CANONICAL_ORIGIN}" style="color:#d4af37;">legendslivemusic.com</a>
</div></body></html>`;
  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function handleUnsubscribe(
  request: Request,
  url: URL,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!env.UNSUBSCRIBE_SECRET) {
    console.error('[unsubscribe] UNSUBSCRIBE_SECRET not configured');
    return jsonResponse(500, { error: 'Not configured' }, corsHeaders);
  }
  const email = (url.searchParams.get('e') ?? '').trim().toLowerCase();
  const token = url.searchParams.get('t') ?? '';
  const expected = email.includes('@') ? await unsubscribeToken(env.UNSUBSCRIBE_SECRET, email) : '';
  if (!expected || !timingSafeEqualHex(token, expected)) {
    if (request.method === 'POST') {
      return jsonResponse(400, { error: 'Invalid link' }, corsHeaders);
    }
    return unsubscribePage(
      'Link not recognized',
      'This unsubscribe link is invalid or incomplete. Reply to any of our emails and we will remove you manually.',
    );
  }

  await markUnsubscribed(env.MAILING_LIST, email);

  if (request.method === 'POST') {
    return jsonResponse(200, { ok: true }, corsHeaders);
  }
  return unsubscribePage(
    "You're unsubscribed",
    'You will no longer receive emails from DJKMD Legends. Changed your mind? Rejoin anytime from our website.',
  );
}

/** Admin: the full mailing list (form signups + ticket buyers + imports). */
async function handleAdminMailingList(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!isAuthorized(request, adminPasscode(env))) {
    return jsonResponse(401, { error: 'Unauthorized' }, corsHeaders);
  }

  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.MAILING_LIST.list({ cursor });
    keys.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  const values = await Promise.all(
    keys.map((k) => env.MAILING_LIST.get<Partial<MailingListEntry>>(k, 'json')),
  );
  const subscribers = keys.flatMap((email, i) => {
    const entry = normalizeExisting(values[i]);
    return entry ? [{ email, ...entry }] : [];
  });
  subscribers.sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email, undefined, { sensitivity: 'base' }));

  return jsonResponse(200, { subscribers }, corsHeaders, { 'Cache-Control': 'no-store' });
}

async function handleGuestlist(
  request: Request,
  url: URL,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!isAuthorized(request, adminPasscode(env))) {
    return jsonResponse(401, { error: 'Unauthorized' }, corsHeaders);
  }

  const noStore = { 'Cache-Control': 'no-store' };

  if (url.pathname === '/api/guestlist/shows') {
    if (request.method !== 'GET') {
      return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
    }
    const list = await env.GUESTLIST.list({ prefix: 'roster:' });
    const shows = list.keys.map((k) => k.name.slice('roster:'.length)).sort();
    return jsonResponse(200, { shows }, corsHeaders, noStore);
  }

  const showMatch = url.pathname.match(/^\/api\/guestlist\/shows\/([^/]+)(?:\/(checkin))?$/);
  if (!showMatch) {
    return jsonResponse(404, { error: 'Not found' }, corsHeaders);
  }

  let showId: string;
  try {
    showId = parseShowId(showMatch[1]);
  } catch (err) {
    return jsonResponse(400, { error: errorMessage(err) }, corsHeaders);
  }
  const subroute = showMatch[2];

  if (!subroute) {
    if (request.method !== 'GET') {
      return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
    }
    return handleGetShow(showId, env, corsHeaders, noStore);
  }

  if (subroute === 'checkin') {
    if (request.method === 'POST') {
      return handleCheckin(request, showId, env, corsHeaders);
    }
    if (request.method === 'DELETE') {
      return handleUncheck(request, showId, env, corsHeaders);
    }
    return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
  }

  return jsonResponse(404, { error: 'Not found' }, corsHeaders);
}

async function handleGetShow(
  showId: string,
  env: Env,
  corsHeaders: Record<string, string>,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  const [rosterRaw, checkinList] = await Promise.all([
    env.GUESTLIST.get(`roster:${showId}`),
    env.GUESTLIST.list({ prefix: `checkin:${showId}:` }),
  ]);

  if (!rosterRaw) {
    return jsonResponse(404, { error: 'Show not found' }, corsHeaders);
  }

  let parties: Party[];
  try {
    parties = JSON.parse(rosterRaw) as Party[];
  } catch {
    return jsonResponse(500, { error: 'Roster is malformed' }, corsHeaders);
  }

  const prefix = `checkin:${showId}:`;
  const checkedInIds = checkinList.keys.map((k) => k.name.slice(prefix.length));
  const checkinValues = await Promise.all(
    checkedInIds.map((id) => env.GUESTLIST.get(`${prefix}${id}`)),
  );

  const checkedIn: Record<string, string> = {};
  for (let i = 0; i < checkedInIds.length; i++) {
    const raw = checkinValues[i];
    if (!raw) continue;
    try {
      const rec = JSON.parse(raw) as CheckinRecord;
      checkedIn[checkedInIds[i]] = rec.checkedInAt;
    } catch {
      // skip malformed entry
    }
  }

  return jsonResponse(200, { parties, checkedIn }, corsHeaders, extraHeaders);
}

async function handleCheckin(
  request: Request,
  showId: string,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  let payload: { partyId: string };
  try {
    const body = await request.json();
    payload = parseCheckinPayload(body);
  } catch (err) {
    return jsonResponse(400, { error: errorMessage(err) }, corsHeaders);
  }

  const rosterRaw = await env.GUESTLIST.get(`roster:${showId}`);
  if (!rosterRaw) {
    return jsonResponse(404, { error: 'Show not found' }, corsHeaders);
  }
  let parties: Party[];
  try {
    parties = JSON.parse(rosterRaw) as Party[];
  } catch {
    return jsonResponse(500, { error: 'Roster is malformed' }, corsHeaders);
  }
  if (!parties.some((p) => p.id === payload.partyId)) {
    return jsonResponse(404, { error: 'Party not found in show' }, corsHeaders);
  }

  const record: CheckinRecord = { checkedInAt: new Date().toISOString() };
  await env.GUESTLIST.put(`checkin:${showId}:${payload.partyId}`, JSON.stringify(record));

  return jsonResponse(200, { ok: true, checkedInAt: record.checkedInAt }, corsHeaders);
}

async function handleUncheck(
  request: Request,
  showId: string,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  let payload: { partyId: string };
  try {
    const body = await request.json();
    payload = parseCheckinPayload(body);
  } catch (err) {
    return jsonResponse(400, { error: errorMessage(err) }, corsHeaders);
  }

  await env.GUESTLIST.delete(`checkin:${showId}:${payload.partyId}`);
  return jsonResponse(200, { ok: true }, corsHeaders);
}

/* ── Admin: custom events (v0.2) ───────────────────────────── */

const ALLOWED_IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

interface UploadedFile {
  arrayBuffer(): Promise<ArrayBuffer>;
  type: string;
  size: number;
}

function isUploadedFile(v: unknown): v is UploadedFile {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as UploadedFile).arrayBuffer === 'function' &&
    typeof (v as UploadedFile).type === 'string' &&
    typeof (v as UploadedFile).size === 'number'
  );
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Format an event start time for the buyer-visible Square line item, e.g.
 * "Aug 15, 2026, 8:00 PM". Reads the authored wall-clock parts straight from
 * the ISO string (which carries the ET offset) so the worker's UTC runtime
 * doesn't shift the displayed time.
 */
function formatEventDateTime(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return iso;
  const [, year, month, day, hh, mm] = m;
  const monthName = MONTHS[Number(month) - 1] ?? month;
  let hour = Number(hh);
  const period = hour >= 12 ? 'PM' : 'AM';
  hour = hour % 12 || 12;
  return `${monthName} ${Number(day)}, ${year}, ${hour}:${mm} ${period}`;
}

/* ── Admin: sales report (LGD-10) ─────────────────────────── */

async function handleAdminSales(
  request: Request,
  url: URL,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!isAuthorized(request, adminPasscode(env))) {
    return jsonResponse(401, { error: 'Unauthorized' }, corsHeaders);
  }
  if (request.method !== 'GET') {
    return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
  }
  const noStore = { 'Cache-Control': 'no-store' };

  try {
    const events = await listEventRecords(env);

    const buyersMatch = url.pathname.match(/^\/api\/admin\/sales\/shows\/([a-f0-9-]+)$/);
    if (buyersMatch) {
      const event = events.find((e) => e.id === buyersMatch[1]);
      if (!event) return jsonResponse(404, { error: 'Show not found' }, corsHeaders);
      return jsonResponse(200, await buildShowBuyers(env, event), corsHeaders, noStore);
    }

    if (url.pathname === '/api/admin/sales') {
      return jsonResponse(200, await buildSalesReport(env, events), corsHeaders, noStore);
    }

    return jsonResponse(404, { error: 'Not found' }, corsHeaders);
  } catch (err) {
    console.error('[sales] report failed:', errorMessage(err));
    return jsonResponse(500, { error: 'Failed to build sales report' }, corsHeaders);
  }
}

async function handleAdminEvents(
  request: Request,
  url: URL,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (!isAuthorized(request, adminPasscode(env))) {
    return jsonResponse(401, { error: 'Unauthorized' }, corsHeaders);
  }

  const noStore = { 'Cache-Control': 'no-store' };

  if (url.pathname === '/api/admin/events') {
    if (request.method === 'POST') {
      return handleCreateEvent(request, env, corsHeaders, noStore);
    }
    if (request.method === 'GET') {
      const records = await listEventRecords(env);
      records.sort((a, b) => b.startTime.localeCompare(a.startTime));
      const events = records.map((record) => {
        const r = stripLayout(record);
        const sold = r.sold ?? 0;
        const capacity = r.capacity ?? null;
        return {
          ...r,
          sold,
          capacity,
          soldOut: r.soldOut ?? false,
          remaining: capacity === null ? null : Math.max(0, capacity - sold),
        };
      });
      return jsonResponse(200, { events }, corsHeaders, noStore);
    }
    return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
  }

  const guestsMatch = url.pathname.match(/^\/api\/admin\/events\/([a-f0-9-]+)\/guests$/);
  if (guestsMatch) {
    if (request.method !== 'GET') {
      return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
    }
    return handleGetEventGuests(guestsMatch[1], env, corsHeaders, noStore);
  }

  // Door sales (LGD-33): staff record a sale made outside Square, or void one.
  const partiesMatch = url.pathname.match(/^\/api\/admin\/events\/([a-f0-9-]+)\/parties$/);
  if (partiesMatch) {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
    }
    return handleRecordSale(partiesMatch[1], request, env, corsHeaders, noStore);
  }
  const partyMatch = url.pathname.match(/^\/api\/admin\/events\/([a-f0-9-]+)\/parties\/([A-Za-z0-9_-]{6,64})$/);
  if (partyMatch) {
    if (request.method !== 'DELETE') {
      return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
    }
    return handleVoidSale(partyMatch[1], partyMatch[2], env, corsHeaders, noStore);
  }

  const checkinMatch = url.pathname.match(/^\/api\/admin\/events\/([a-f0-9-]+)\/checkin$/);
  if (checkinMatch) {
    if (request.method === 'POST') {
      return handleEventCheckin(checkinMatch[1], request, env, corsHeaders);
    }
    if (request.method === 'DELETE') {
      return handleEventUncheck(checkinMatch[1], request, env, corsHeaders);
    }
    return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
  }

  // Reserved seating (v0.5 P5): staff give a party its seats (or move it).
  const seatsMatch = url.pathname.match(/^\/api\/admin\/events\/([a-f0-9-]+)\/parties\/([A-Za-z0-9_-]{6,64})\/seats$/);
  if (seatsMatch) {
    if (request.method !== 'PUT') {
      return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
    }
    return handleSetPartySeats(seatsMatch[1], seatsMatch[2], request, env, corsHeaders, noStore);
  }

  // Confirmation email (LGD-24): staff re-send to the buyer, or send a copy elsewhere.
  const confirmMatch = url.pathname.match(/^\/api\/admin\/events\/([a-f0-9-]+)\/parties\/([A-Za-z0-9_-]{6,64})\/confirmation$/);
  if (confirmMatch) {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
    }
    return handleResendConfirmation(confirmMatch[1], confirmMatch[2], request, env, corsHeaders, noStore);
  }

  // Refund (LGD-37): the buyer got money back, so tickets come off the show.
  const refundMatch = url.pathname.match(/^\/api\/admin\/events\/([a-f0-9-]+)\/parties\/([A-Za-z0-9_-]{6,64})\/refund$/);
  if (refundMatch) {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
    }
    return handleRecordRefund(refundMatch[1], refundMatch[2], request, env, corsHeaders, noStore);
  }

  // Ticket transfer: staff move a party (or part of it) to another show.
  const transferMatch = url.pathname.match(/^\/api\/admin\/events\/([a-f0-9-]+)\/parties\/([A-Za-z0-9_-]{6,64})\/transfer$/);
  if (transferMatch) {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
    }
    return handleTransferParty(transferMatch[1], transferMatch[2], request, env, corsHeaders, noStore);
  }

  const resyncMatch = url.pathname.match(/^\/api\/admin\/events\/([a-f0-9-]+)\/seating\/resync$/);
  if (resyncMatch) {
    if (request.method !== 'POST') {
      return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
    }
    return handleResyncSeating(resyncMatch[1], env, corsHeaders, noStore);
  }

  const idMatch = url.pathname.match(/^\/api\/admin\/events\/([a-f0-9-]+)$/);
  if (idMatch) {
    if (request.method === 'GET') {
      return handleGetEvent(idMatch[1], env, corsHeaders, noStore);
    }
    if (request.method === 'DELETE') {
      return handleDeleteEvent(idMatch[1], env, corsHeaders, noStore);
    }
    if (request.method === 'PATCH') {
      return handlePatchEvent(idMatch[1], request, env, corsHeaders, noStore);
    }
    return jsonResponse(405, { error: 'Method not allowed' }, corsHeaders);
  }

  return jsonResponse(404, { error: 'Not found' }, corsHeaders);
}

/* ── Admin: auto-roster + door check-in (v0.3) ────────────────── */

/** The door note: what they bought, and where the tickets came from if staff moved them here. */
function partyNote(r: PartyRecord): string | null {
  const from = r.transferredFrom;
  const moved = from
    ? `Transferred from ${from.showName} (${new Date(from.startTime).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' })})`
    : '';
  const recorded = r.recordedSale ? recordedSaleNote(r.recordedSale) : '';
  return [r.ticketType, recorded, moved, refundNote(r.refunds)].filter(Boolean).join(' · ') || null;
}

function partyRecordToParty(r: PartyRecord): Party {
  return {
    id: r.paymentId,
    firstName: r.firstName,
    lastName: r.lastName,
    email: r.email,
    phone: r.phone,
    quantity: r.quantity,
    purchases: [{ variation: 'Unknown', quantity: r.quantity }],
    orderDate: r.purchasedAt,
    notes: partyNote(r),
    // Reserved seating (v0.5): present once the webhook has confirmed seats.
    ...(r.seats ? { seats: r.seats, seatLabels: r.seatLabels ?? [], seatStatus: r.seatStatus ?? 'assigned' } : {}),
    ...(r.confirmationSentAt ? { confirmationSentAt: r.confirmationSentAt } : {}),
  };
}

async function handleGetEventGuests(
  id: string,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  const [partyList, checkinList, eventRaw] = await Promise.all([
    env.GUESTLIST.list({ prefix: `party:${id}:` }),
    env.GUESTLIST.list({ prefix: `checkin:${id}:` }),
    env.EVENTS.get(`event:${id}`),
  ]);

  const partyRaws = await Promise.all(partyList.keys.map((k) => env.GUESTLIST.get(k.name)));
  const parties: Party[] = [];
  for (const raw of partyRaws) {
    if (!raw) continue;
    try {
      const record = JSON.parse(raw) as PartyRecord;
      if (isGoneFromShow(record)) continue; // every ticket moved to another show, or refunded
      parties.push(partyRecordToParty(record));
    } catch {
      // skip malformed entry
    }
  }
  parties.sort((a, b) =>
    `${a.lastName} ${a.firstName}`.toLowerCase().localeCompare(`${b.lastName} ${b.firstName}`.toLowerCase()),
  );

  const prefix = `checkin:${id}:`;
  const checkedInIds = checkinList.keys.map((k) => k.name.slice(prefix.length));
  const checkinValues = await Promise.all(
    checkedInIds.map((cid) => env.GUESTLIST.get(`${prefix}${cid}`)),
  );
  const quantityById = new Map(parties.map((p) => [p.id, p.quantity]));
  const checkedIn: Record<string, string> = {};
  // How many of each checked-in party are here, never more than the party
  // still holds (a partial refund or transfer can shrink it after check-in).
  const arrived: Record<string, number> = {};
  for (let i = 0; i < checkedInIds.length; i++) {
    const raw = checkinValues[i];
    if (!raw) continue;
    try {
      const rec = JSON.parse(raw) as CheckinRecord;
      checkedIn[checkedInIds[i]] = rec.checkedInAt;
      const quantity = quantityById.get(checkedInIds[i]);
      if (quantity !== undefined) arrived[checkedInIds[i]] = Math.min(rec.count ?? quantity, quantity);
    } catch {
      // skip malformed entry
    }
  }

  // Reserved seating (v0.5 P4): the door chart needs the layout + who sits where.
  let seating: { layout: EventRecord['seating'] extends infer S ? (S extends { layout: infer L } ? L : never) : never; seats: Record<string, { status: string; partyId?: string }> } | undefined;
  if (eventRaw) {
    try {
      const record = JSON.parse(eventRaw) as EventRecord;
      if (record.seating) seating = { layout: record.seating.layout, seats: await occupancy(env.SEATING, id) };
    } catch (err) {
      console.error('[guests] seating occupancy failed', errorMessage(err));
    }
  }

  return jsonResponse(200, { parties, checkedIn, arrived, ...(seating ? { seating } : {}) }, corsHeaders, noStore);
}

/** Seat labels for ids, in the layout's own order (table by table, seat by seat). */
function labelsFor(layout: NonNullable<EventRecord['seating']>['layout'], seatIds: readonly string[]): string[] {
  const byObject = new Map(layout.objects.map((o) => [o.id, o]));
  return seatIds.map((sid) => {
    const dot = sid.lastIndexOf('.');
    const o = byObject.get(sid.slice(0, dot));
    return o ? seatLabel(o, Number(sid.slice(dot + 1))) : sid;
  });
}

/* ── Ticket confirmation email (LGD-24) ───────────────────────── */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Send the Legends confirmation for one party to `to`. Used by the webhook
 * (to the buyer) and by staff re-sends. Never throws on Mailgun errors — the
 * result says what happened.
 */
/**
 * POST /api/admin/events/:id/parties — record a sale made outside Square
 * (cash, check, comp). Writes the party the webhook would have, takes the
 * seats, bumps `sold`; emails the buyer only when `sendConfirmation` is set.
 */
async function handleRecordSale(
  id: string,
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON' }, corsHeaders);
  }
  try {
    const input = parseDoorSale(body);
    const r = await recordSale(env, id, input);
    if (r.nowSoldOut) await clearLinkCache(env, id);
    let confirmation: { sentTo: string } | { error: string } | undefined;
    if (input.sendConfirmation) {
      const sent = await sendTicketConfirmation(env, r.event, r.party, r.party.email);
      if (sent.success) {
        r.party.confirmationSentAt = new Date().toISOString();
        await env.GUESTLIST.put(`party:${id}:${r.party.paymentId}`, JSON.stringify(r.party));
        confirmation = { sentTo: r.party.email };
      } else {
        confirmation = { error: sent.error ?? 'send failed' };
      }
    }
    return jsonResponse(200, { party: partyRecordToParty(r.party), sold: r.sold, soldOut: r.event.soldOut ?? false, ...(confirmation ? { confirmation } : {}) }, corsHeaders, noStore);
  } catch (err) {
    if (err instanceof DoorSaleError) return jsonResponse(err.status, { error: err.message, ...err.extra }, corsHeaders, noStore);
    throw err;
  }
}

/** DELETE /api/admin/events/:id/parties/:paymentId — void a recorded (non-Square) sale. */
async function handleVoidSale(
  id: string,
  paymentId: string,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  try {
    const r = await voidSale(env, id, paymentId);
    return jsonResponse(200, { voided: partyRecordToParty(r.party), sold: r.sold }, corsHeaders, noStore);
  } catch (err) {
    if (err instanceof DoorSaleError) return jsonResponse(err.status, { error: err.message }, corsHeaders, noStore);
    throw err;
  }
}

/** POST /api/admin/events/:id/parties/:paymentId/refund — take refunded tickets off the show. */
async function handleRecordRefund(
  id: string,
  paymentId: string,
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON' }, corsHeaders);
  }
  try {
    const r = await recordRefund(env, id, paymentId, parseRefund(body));
    return jsonResponse(
      200,
      { refunded: r.refunded, remaining: r.party.quantity, sold: r.sold, party: partyRecordToParty(r.party) },
      corsHeaders,
      noStore,
    );
  } catch (err) {
    if (err instanceof RefundError) return jsonResponse(err.status, { error: err.message }, corsHeaders);
    throw err;
  }
}

async function handleTransferParty(
  id: string,
  paymentId: string,
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  let body: { toEventId?: unknown; quantity?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON' }, corsHeaders);
  }
  if (typeof body.toEventId !== 'string' || !/^[a-f0-9-]+$/.test(body.toEventId)) {
    return jsonResponse(400, { error: 'toEventId is required' }, corsHeaders);
  }
  if (body.quantity !== undefined && typeof body.quantity !== 'number') {
    return jsonResponse(400, { error: 'quantity must be a number' }, corsHeaders);
  }
  try {
    const r = await transferParty(env, id, paymentId, body.toEventId, body.quantity);
    if (r.targetNowSoldOut) await clearLinkCache(env, body.toEventId);
    return jsonResponse(
      200,
      {
        moved: r.moved,
        remainingOnSource: r.source.quantity,
        sourceSold: r.sourceSold,
        targetSold: r.targetSold,
        party: partyRecordToParty(r.target),
      },
      corsHeaders,
      noStore,
    );
  } catch (err) {
    if (err instanceof TransferError) return jsonResponse(err.status, { error: err.message }, corsHeaders);
    throw err;
  }
}

async function sendTicketConfirmation(
  env: Env,
  event: EventRecord,
  party: PartyRecord,
  to: string,
): Promise<{ success: boolean; error?: string }> {
  const seatSummary =
    event.seating && party.seats?.length
      ? groupSeatIds(event.seating.layout, party.seats)
          .map((o) => `${objectNoun(o)}, ${seatNumbersPhrase(o.seats)}`)
          .join('; ')
      : null;
  const mail = buildTicketConfirmationEmail({
    event,
    party,
    when: formatEventDateTime(event.startTime),
    origin: primaryOrigin(env),
    seatSummary,
  });
  return sendEmail(
    {
      from: `DJKMD Legends <tickets@${env.MAILGUN_DOMAIN}>`,
      to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      replyTo: env.BOOKING_EMAIL,
      attachments: [{ filename: 'djkmd-legends-show.ics', content: mail.ics, contentType: 'text/calendar; charset=utf-8; method=PUBLISH' }],
    },
    env.MAILGUN_API_KEY,
    env.MAILGUN_DOMAIN,
    env.MAILGUN_API_BASE,
  );
}

/**
 * POST /api/admin/events/:id/parties/:paymentId/confirmation { to? }
 * Re-send the confirmation to the buyer (records `confirmationSentAt`), or
 * send a copy to `to` without touching the party (support / verification).
 */
async function handleResendConfirmation(
  id: string,
  paymentId: string,
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  let body: { to?: unknown } = {};
  const raw = await request.text();
  if (raw.trim()) {
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      return jsonResponse(400, { error: 'Invalid JSON body' }, corsHeaders);
    }
  }
  if (typeof body !== 'object' || body === null || Object.keys(body).some((k) => k !== 'to')) {
    return jsonResponse(400, { error: 'Body must be { to? }' }, corsHeaders);
  }
  const override = body.to;
  if (override !== undefined && (typeof override !== 'string' || !EMAIL_RE.test(override.trim()))) {
    return jsonResponse(400, { error: 'to must be an email address' }, corsHeaders);
  }

  const eventRaw = await env.EVENTS.get(`event:${id}`);
  if (!eventRaw) return jsonResponse(404, { error: 'Event not found' }, corsHeaders);
  let event: EventRecord;
  try {
    event = JSON.parse(eventRaw) as EventRecord;
  } catch {
    return jsonResponse(500, { error: 'Event is malformed' }, corsHeaders);
  }
  const partyKey = `party:${id}:${paymentId}`;
  const party = await env.GUESTLIST.get<PartyRecord>(partyKey, 'json');
  if (!party || isGoneFromShow(party)) return jsonResponse(404, { error: 'Party not found' }, corsHeaders);

  const to = typeof override === 'string' ? override.trim() : party.email;
  if (!to) return jsonResponse(400, { error: 'This party has no email address on file' }, corsHeaders);

  const sent = await sendTicketConfirmation(env, event, party, to);
  if (!sent.success) {
    return jsonResponse(502, { error: `Email: ${sent.error ?? 'send failed'}` }, corsHeaders);
  }
  if (typeof override !== 'string') {
    party.confirmationSentAt = new Date().toISOString();
    await env.GUESTLIST.put(partyKey, JSON.stringify(party));
  }
  return jsonResponse(200, { sentTo: to, party: partyRecordToParty(party) }, corsHeaders, noStore);
}

/**
 * PUT /api/admin/events/:id/parties/:paymentId/seats { seatIds }
 * Assign (unassigned party), top up (partial) or move a party. Fewer seats
 * than tickets is allowed and leaves the party `partial`; `[]` releases all.
 */
async function handleSetPartySeats(
  id: string,
  paymentId: string,
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  let body: { seatIds?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON body' }, corsHeaders);
  }
  if (typeof body !== 'object' || body === null || Object.keys(body).some((k) => k !== 'seatIds')) {
    return jsonResponse(400, { error: 'Body must be { seatIds }' }, corsHeaders);
  }
  const seatIds = body.seatIds;
  if (!Array.isArray(seatIds) || seatIds.length > MAX_CHECKOUT_QTY || !seatIds.every((s) => typeof s === 'string' && SEAT_ID_RE.test(s))) {
    return jsonResponse(400, { error: 'seatIds must be a list of seat ids' }, corsHeaders);
  }
  if (new Set(seatIds).size !== seatIds.length) {
    return jsonResponse(400, { error: 'seatIds must not repeat' }, corsHeaders);
  }

  const eventRaw = await env.EVENTS.get(`event:${id}`);
  if (!eventRaw) return jsonResponse(404, { error: 'Event not found' }, corsHeaders);
  let event: EventRecord;
  try {
    event = JSON.parse(eventRaw) as EventRecord;
  } catch {
    return jsonResponse(500, { error: 'Event is malformed' }, corsHeaders);
  }
  if (!event.seating) return jsonResponse(404, { error: 'This show has no seating chart' }, corsHeaders);
  const layout = event.seating.layout;
  const known = new Set(layout.objects.filter((o) => o.kind !== 'stage').flatMap((o) => Array.from({ length: o.seats }, (_, i) => `${o.id}.${i + 1}`)));
  const unknown = (seatIds as string[]).filter((s) => !known.has(s));
  if (unknown.length) return jsonResponse(400, { error: `Unknown seat: ${unknown[0]}` }, corsHeaders);

  const partyKey = `party:${id}:${paymentId}`;
  const partyRaw = await env.GUESTLIST.get(partyKey);
  if (!partyRaw) return jsonResponse(404, { error: 'Party not found in show' }, corsHeaders);
  let party: PartyRecord;
  try {
    party = JSON.parse(partyRaw) as PartyRecord;
  } catch {
    return jsonResponse(500, { error: 'Party is malformed' }, corsHeaders);
  }
  if (seatIds.length > party.quantity) {
    return jsonResponse(400, { error: `This party has ${party.quantity} ${party.quantity === 1 ? 'ticket' : 'tickets'}; pick at most that many seats` }, corsHeaders);
  }

  const result = await reassign(env.SEATING, id, partyKey, seatIds as string[]);
  if (!result.ok) {
    const names = labelsFor(layout, result.unavailable);
    return jsonResponse(
      409,
      { error: `${names.length === 1 ? 'Seat' : 'Seats'} ${names.join(', ')} ${names.length === 1 ? 'was' : 'were'} just taken — pick again.`, unavailable: result.unavailable },
      corsHeaders,
      noStore,
    );
  }

  party.seats = seatIds as string[];
  party.seatLabels = labelsFor(layout, party.seats);
  party.seatStatus = party.seats.length >= party.quantity ? 'assigned' : party.seats.length > 0 ? 'partial' : 'unassigned';
  await env.GUESTLIST.put(partyKey, JSON.stringify(party));
  return jsonResponse(200, { party: partyRecordToParty(party) }, corsHeaders, noStore);
}

async function handleEventCheckin(
  id: string,
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  let payload: { paymentId: string; count?: number };
  try {
    payload = parseEventCheckinPayload(await request.json());
  } catch (err) {
    return jsonResponse(400, { error: errorMessage(err) }, corsHeaders);
  }

  const party = await env.GUESTLIST.get<PartyRecord>(`party:${id}:${payload.paymentId}`, 'json');
  if (!party || isGoneFromShow(party)) {
    return jsonResponse(404, { error: 'Party not found in show' }, corsHeaders);
  }

  // `count` is the party's arrived total, not an increment, so a retry or a
  // second phone sending the same number is harmless.
  const count = payload.count ?? party.quantity;
  if (count > party.quantity) {
    return jsonResponse(400, { error: `This party has only ${party.quantity} ticket${party.quantity === 1 ? '' : 's'}` }, corsHeaders);
  }
  const key = `checkin:${id}:${payload.paymentId}`;
  const previous = await env.GUESTLIST.get<CheckinRecord>(key, 'json').catch(() => null);
  const now = new Date().toISOString();
  const record: CheckinRecord = { checkedInAt: previous?.checkedInAt ?? now, count, updatedAt: now };
  await env.GUESTLIST.put(key, JSON.stringify(record));
  return jsonResponse(200, { ok: true, checkedInAt: record.checkedInAt, count }, corsHeaders);
}

async function handleEventUncheck(
  id: string,
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  let payload: { paymentId: string };
  try {
    payload = parseCheckinPaymentPayload(await request.json());
  } catch (err) {
    return jsonResponse(400, { error: errorMessage(err) }, corsHeaders);
  }
  await env.GUESTLIST.delete(`checkin:${id}:${payload.paymentId}`);
  return jsonResponse(200, { ok: true }, corsHeaders);
}

interface ParsedCreate {
  draft: EventDraft;
  /** Seating chart to attach at creation (v0.5); null/absent = general admission. */
  seatingChartId: string | null;
  imageBytes: ArrayBuffer | ArrayBufferView;
  imageMime: string;
  imageExt: string;
}

/**
 * Create an event. Accepts the admin form's multipart/form-data body OR a
 * programmatic application/json body with the same field contract (and the
 * image as base64 / a data URL). Both feed the same creation pipeline.
 */
async function handleCreateEvent(
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  const contentType = request.headers.get('Content-Type') ?? '';
  let parsed: ParsedCreate;
  try {
    parsed = contentType.includes('application/json')
      ? await parseJsonCreate(request)
      : await parseMultipartCreate(request);
  } catch (err) {
    return jsonResponse(400, { error: errorMessage(err) }, corsHeaders);
  }
  return finalizeEventCreation(parsed, env, corsHeaders, noStore);
}

/** Parse the admin form body: `payload` (JSON string) + `image` file. */
async function parseMultipartCreate(request: Request): Promise<ParsedCreate> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new Error('Expected multipart/form-data');
  }

  const payloadRaw = form.get('payload');
  if (typeof payloadRaw !== 'string') throw new Error('payload is required');
  const { seatingChartId = null, ...draft } = parseEventDraft(JSON.parse(payloadRaw));

  // FormData.get returns an uploaded file we duck-type (worker FormDataEntryValue omits File).
  const imageEntry: unknown = form.get('image');
  if (!isUploadedFile(imageEntry)) throw new Error('image is required');
  const imageExt = ALLOWED_IMAGE_TYPES[imageEntry.type];
  if (!imageExt) throw new Error('image must be JPEG, PNG, or WebP');
  if (imageEntry.size > MAX_IMAGE_BYTES) throw new Error('image must be 5 MB or smaller');

  return {
    draft,
    seatingChartId,
    imageBytes: await imageEntry.arrayBuffer(),
    imageMime: imageEntry.type,
    imageExt,
  };
}

/**
 * Parse a programmatic JSON body. The draft fields match the form exactly; the
 * image is supplied as a base64 string or a data URL:
 *   { ...eventFields, "image": "data:image/jpeg;base64,..." }
 *   { ...eventFields, "image": "<base64>", "imageType": "image/jpeg" }
 */
async function parseJsonCreate(request: Request): Promise<ParsedCreate> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new Error('Invalid JSON body');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('Invalid JSON body');
  }

  // Separate the image fields; the rest must match the form's draft contract.
  const { image, imageBase64, imageType, ...rest } = body as Record<string, unknown>;
  const { seatingChartId = null, ...draft } = parseEventDraft(rest);

  const imageInput =
    typeof image === 'string' ? image : typeof imageBase64 === 'string' ? imageBase64 : null;
  if (!imageInput) {
    throw new Error('image is required (a base64 string or a data URL)');
  }
  const decoded = decodeBase64Image(
    imageInput,
    typeof imageType === 'string' ? imageType : undefined,
  );
  return { draft, seatingChartId, imageBytes: decoded.bytes, imageMime: decoded.mime, imageExt: decoded.ext };
}

function decodeBase64Image(
  input: string,
  explicitMime: string | undefined,
): { bytes: Uint8Array; mime: string; ext: string } {
  let mime = explicitMime;
  let b64 = input;
  const dataUrl = input.match(/^data:([^;,]+)(?:;base64)?,(.*)$/s);
  if (dataUrl) {
    mime = dataUrl[1];
    b64 = dataUrl[2];
  }
  if (!mime) {
    throw new Error('image type is required (use a data URL or set "imageType")');
  }
  const ext = ALLOWED_IMAGE_TYPES[mime];
  if (!ext) {
    throw new Error('image must be JPEG, PNG, or WebP');
  }

  let binary: string;
  try {
    binary = atob(b64.replace(/\s/g, ''));
  } catch {
    throw new Error('image is not valid base64');
  }
  if (binary.length === 0) throw new Error('image is empty');
  if (binary.length > MAX_IMAGE_BYTES) throw new Error('image must be 5 MB or smaller');

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, mime, ext };
}

/**
 * Shared pipeline: store the image in R2, persist the record. Under Option E
 * creation makes ZERO Square calls — tickets are stored as price configs and
 * checkout links are minted on demand at purchase time.
 */
async function finalizeEventCreation(
  parsed: ParsedCreate,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  const { draft, seatingChartId, imageBytes, imageMime, imageExt } = parsed;
  const id = crypto.randomUUID();

  // Store the image in R2.
  const imageKey = `events/${id}.${imageExt}`;
  try {
    await env.EVENT_IMAGES.put(imageKey, imageBytes, {
      httpMetadata: { contentType: imageMime },
    });
  } catch (err) {
    console.error('Image upload failed:', errorMessage(err));
    return jsonResponse(500, { error: 'Failed to store image' }, corsHeaders);
  }

  // Build the record; a seating chart (v0.5) is snapshotted in and its seats
  // materialized in D1 BEFORE the single KV write, so the record is written once.
  let record: EventRecord = {
    id,
    ...draft,
    tickets: draft.tickets, // stored as {ticketType, priceCents} configs
    imageKey,
    sold: 0,
    soldOut: false,
    createdAt: new Date().toISOString(),
    source: 'form',
  };
  if (seatingChartId) {
    try {
      record = await attachChart(env, record, seatingChartId);
    } catch (err) {
      await env.EVENT_IMAGES.delete(imageKey).catch(() => {});
      const status = err instanceof AttachError ? err.status : 500;
      if (status === 500) console.error('Seat materialization failed:', errorMessage(err));
      return jsonResponse(status, { error: status === 500 ? 'Failed to set up seating' : errorMessage(err) }, corsHeaders);
    }
  }

  // Persist the event record (commit point).
  try {
    await env.EVENTS.put(`event:${id}`, JSON.stringify(record));
  } catch (err) {
    await env.EVENT_IMAGES.delete(imageKey).catch(() => {});
    if (record.seating) await deleteShowSeats(env.SEATING, id).catch(() => {});
    console.error('Event KV write failed:', errorMessage(err));
    return jsonResponse(500, { error: 'Failed to save event' }, corsHeaders);
  }

  return jsonResponse(200, { event: record }, corsHeaders, noStore);
}

async function handleGetEvent(
  id: string,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  const raw = await env.EVENTS.get(`event:${id}`);
  if (!raw) {
    return jsonResponse(404, { error: 'Event not found' }, corsHeaders);
  }
  let record: EventRecord;
  try {
    record = JSON.parse(raw) as EventRecord;
  } catch {
    return jsonResponse(500, { error: 'Event is malformed' }, corsHeaders);
  }
  return jsonResponse(200, { event: record }, corsHeaders, noStore);
}

async function handleDeleteEvent(
  id: string,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  const raw = await env.EVENTS.get(`event:${id}`);
  if (!raw) {
    return jsonResponse(404, { error: 'Event not found' }, corsHeaders);
  }
  let record: EventRecord;
  try {
    record = JSON.parse(raw) as EventRecord;
  } catch {
    // Malformed record — still allow deleting the key.
    await env.EVENTS.delete(`event:${id}`);
    return jsonResponse(200, { ok: true }, corsHeaders, noStore);
  }

  await env.EVENTS.delete(`event:${id}`);
  if (record.imageKey) {
    await env.EVENT_IMAGES.delete(record.imageKey).catch(() => {});
  }
  // Reserved seating (v0.5): drop the show's seat rows + holds.
  await deleteShowSeats(env.SEATING, id).catch((err) => console.error('[delete] seat cleanup failed', errorMessage(err)));
  // Deactivate any legacy per-ticket links and any on-demand cached links.
  await Promise.all(
    record.tickets
      .map((t) => t.squarePaymentLinkId)
      .filter((linkId): linkId is string => Boolean(linkId))
      .map((linkId) => deactivatePaymentLink(env, linkId)),
  );
  await clearLinkCache(env, id);

  return jsonResponse(200, { ok: true }, corsHeaders, noStore);
}

/**
 * List the on-demand checkout links cached for an event, deactivate each on
 * Square, and delete the cache keys. Best-effort and safe to call repeatedly.
 */
async function clearLinkCache(env: Env, id: string): Promise<void> {
  const prefix = `link:${id}:`;
  const list = await env.EVENTS.list({ prefix });
  await Promise.all(
    list.keys.map(async (k) => {
      const raw = await env.EVENTS.get(k.name);
      if (raw) {
        try {
          const cached = JSON.parse(raw) as CachedLink;
          if (cached.squarePaymentLinkId) {
            await deactivatePaymentLink(env, cached.squarePaymentLinkId);
          }
        } catch {
          // ignore malformed cache entry
        }
      }
      await env.EVENTS.delete(k.name);
    }),
  );
}

/**
 * Update an event (JSON, partial). Any subset of the create fields can be sent,
 * plus `capacity` and `soldOut`.
 * - Metadata edits (name, description, venue, dates, capacity, soldOut) update
 *   the record in place. No Square calls.
 * - Sending `tickets` (new types or prices) clears the on-demand link cache so
 *   the next checkout re-mints at the new price. No upfront minting.
 * - Image: `image` (base64/data URL) replaces it; `image: null` or
 *   `removeImage: true` removes it; omit to leave it unchanged.
 */
async function handlePatchEvent(
  id: string,
  request: Request,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  const existingRaw = await env.EVENTS.get(`event:${id}`);
  if (!existingRaw) {
    return jsonResponse(404, { error: 'Event not found' }, corsHeaders);
  }
  let existing: EventRecord;
  try {
    existing = JSON.parse(existingRaw) as EventRecord;
  } catch {
    return jsonResponse(500, { error: 'Event is malformed' }, corsHeaders);
  }

  // Parse the body: metadata/ticket fields via parseEventPatch, image directives separately.
  let patch: Partial<EventDraft> & { soldOut?: boolean; cancelled?: boolean; seatingChartId?: string | null };
  let imageAction: { type: 'none' } | { type: 'remove' } | { type: 'replace'; bytes: Uint8Array; mime: string; ext: string };
  try {
    const body: unknown = await request.json();
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new Error('Invalid JSON body');
    }
    const { image, imageBase64, imageType, removeImage, ...rest } = body as Record<string, unknown>;
    patch = parseEventPatch(rest);

    if (removeImage === true || image === null) {
      imageAction = { type: 'remove' };
    } else if (typeof image === 'string' || typeof imageBase64 === 'string') {
      const input = typeof image === 'string' ? image : (imageBase64 as string);
      const decoded = decodeBase64Image(input, typeof imageType === 'string' ? imageType : undefined);
      imageAction = { type: 'replace', ...decoded };
    } else {
      imageAction = { type: 'none' };
    }
  } catch (err) {
    return jsonResponse(400, { error: errorMessage(err) }, corsHeaders);
  }

  if (Object.keys(patch).length === 0 && imageAction.type === 'none') {
    return jsonResponse(400, { error: 'No fields to update' }, corsHeaders);
  }

  // Reserved seating (v0.5): attach / swap / detach a chart. Refused once
  // tickets have sold; the D1 rows are written before the KV commit below.
  const { seatingChartId, ...fields } = patch;
  patch = fields;
  let seated: EventRecord = existing;
  if (seatingChartId !== undefined) {
    const currentId = existing.seating?.chartId ?? null;
    if (seatingChartId !== currentId) {
      try {
        assertSeatingMutable(existing);
        seated = seatingChartId ? await attachChart(env, existing, seatingChartId) : await detachChart(env, existing);
      } catch (err) {
        const status = err instanceof AttachError ? err.status : 500;
        if (status === 500) console.error('Seating change failed:', errorMessage(err));
        return jsonResponse(status, { error: status === 500 ? 'Failed to change seating' : errorMessage(err) }, corsHeaders);
      }
    }
  }
  // While a chart is attached, capacity is the seat count — the forms send it disabled.
  if (seated.seating) patch.capacity = seated.seating.seatCount;

  // Merge metadata and validate cross-field date ordering.
  const merged = { ...seated, ...patch };
  if (new Date(merged.endTime).getTime() <= new Date(merged.startTime).getTime()) {
    return jsonResponse(400, { error: 'endTime must be after startTime' }, corsHeaders);
  }

  // If tickets (types or prices) changed, the cached on-demand links are stale —
  // clear them so the next checkout re-mints at the new price. Done after commit.
  const ticketsChanged =
    !!patch.tickets &&
    JSON.stringify(patch.tickets.map((t) => [t.ticketType, t.priceCents])) !==
      JSON.stringify(existing.tickets.map((t) => [t.ticketType, t.priceCents]));

  // Resolve the image change. New image stored before commit; old removed after.
  let imageKey = existing.imageKey;
  let oldImageKeyToDelete: string | null = null;
  let storedNewKey: string | null = null;
  if (imageAction.type === 'remove') {
    oldImageKeyToDelete = existing.imageKey;
    imageKey = null;
  } else if (imageAction.type === 'replace') {
    const newKey = `events/${id}.${imageAction.ext}`;
    try {
      await env.EVENT_IMAGES.put(newKey, imageAction.bytes, {
        httpMetadata: { contentType: imageAction.mime },
      });
      storedNewKey = newKey;
    } catch (err) {
      console.error('Image upload failed:', errorMessage(err));
      return jsonResponse(500, { error: 'Failed to store image' }, corsHeaders);
    }
    if (existing.imageKey && existing.imageKey !== newKey) {
      oldImageKeyToDelete = existing.imageKey;
    }
    imageKey = newKey;
  }

  // Commit the updated record. `tickets` are stored as plain price configs.
  // `cancelled` is a switch on the wire and a timestamp at rest; restoring clears it.
  const { cancelled, ...metadata } = patch;
  const updated: EventRecord = {
    ...seated,
    ...metadata,
    tickets: patch.tickets ?? existing.tickets,
    imageKey,
  };
  if (cancelled === true) updated.cancelledAt = existing.cancelledAt ?? new Date().toISOString();
  if (cancelled === false) delete updated.cancelledAt;
  const newlyCancelled = cancelled === true && !existing.cancelledAt;
  try {
    await env.EVENTS.put(`event:${id}`, JSON.stringify(updated));
  } catch (err) {
    if (storedNewKey) await env.EVENT_IMAGES.delete(storedNewKey).catch(() => {});
    console.error('Event KV write failed:', errorMessage(err));
    return jsonResponse(500, { error: 'Failed to save event' }, corsHeaders);
  }

  // Best-effort cleanup of resources the old record referenced.
  // A cancelled show must not stay payable through a checkout link minted earlier.
  if (ticketsChanged || newlyCancelled) await clearLinkCache(env, id);
  if (oldImageKeyToDelete) {
    await env.EVENT_IMAGES.delete(oldImageKeyToDelete).catch(() => {});
  }

  return jsonResponse(200, { event: updated }, corsHeaders, noStore);
}

/** Re-snapshot the master chart onto a show that has not sold anything yet (v0.5). */
async function handleResyncSeating(
  id: string,
  env: Env,
  corsHeaders: Record<string, string>,
  noStore: Record<string, string>,
): Promise<Response> {
  const raw = await env.EVENTS.get(`event:${id}`);
  if (!raw) return jsonResponse(404, { error: 'Event not found' }, corsHeaders);
  let record: EventRecord;
  try {
    record = JSON.parse(raw) as EventRecord;
  } catch {
    return jsonResponse(500, { error: 'Event is malformed' }, corsHeaders);
  }
  let updated: EventRecord;
  try {
    updated = await resyncChart(env, record);
  } catch (err) {
    const status = err instanceof AttachError ? err.status : 500;
    if (status === 500) console.error('Seating re-sync failed:', errorMessage(err));
    return jsonResponse(status, { error: status === 500 ? 'Failed to re-sync seating' : errorMessage(err) }, corsHeaders);
  }
  await env.EVENTS.put(`event:${id}`, JSON.stringify(updated));
  return jsonResponse(200, { event: stripLayout(updated) }, corsHeaders, noStore);
}

async function handleEventImage(
  id: string,
  env: Env,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  const raw = await env.EVENTS.get(`event:${id}`);
  if (!raw) {
    return jsonResponse(404, { error: 'Event not found' }, corsHeaders);
  }
  let record: EventRecord;
  try {
    record = JSON.parse(raw) as EventRecord;
  } catch {
    return jsonResponse(500, { error: 'Event is malformed' }, corsHeaders);
  }

  if (!record.imageKey) {
    return jsonResponse(404, { error: 'Image not found' }, corsHeaders);
  }
  const object = await env.EVENT_IMAGES.get(record.imageKey);
  if (!object) {
    return jsonResponse(404, { error: 'Image not found' }, corsHeaders);
  }

  return new Response(object.body, {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable',
    },
  });
}

function primaryOrigin(env: Env): string {
  const first = env.ALLOWED_ORIGINS.split(',')[0]?.trim();
  return first || CANONICAL_ORIGIN;
}
