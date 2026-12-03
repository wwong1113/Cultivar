// Stripe -> Supabase webhook. This is the authoritative way a booking becomes "paid",
// so it works even if the customer closes the tab before returning to your site.
//
// Deploy WITHOUT JWT verification (Stripe doesn't send one; we verify Stripe's signature):
//   supabase functions deploy stripe-webhook --no-verify-jwt
// Secrets needed: STRIPE_WEBHOOK_SECRET (one whsec_ per endpoint, comma-separated for test + live),
//   STRIPE_SECRET_KEY (to refund duplicate / unwanted payments)  (optional: CURRENCY=cad)
// Stripe Dashboard -> Developers -> Webhooks -> add endpoint:
//   https://<project-ref>.supabase.co/functions/v1/stripe-webhook
//   events: checkout.session.completed, checkout.session.async_payment_succeeded,
//           checkout.session.async_payment_failed, checkout.session.expired,
//           charge.refunded, charge.dispute.created, charge.dispute.closed
import { createClient } from "npm:@supabase/supabase-js@2";
import { SMTPClient } from "https://deno.land/x/denomailer@1.6.0/mod.ts";

// ---- shared helpers (inlined so this function is self-contained) ----
const SITE_URL = (Deno.env.get("SITE_URL") ?? "").replace(/\/+$/, "");
const EXTRA = (Deno.env.get("EXTRA_ORIGINS") ?? "")
  .split(",")
  .map((s) => s.trim().replace(/\/+$/, ""))
  .filter(Boolean);
const ALLOWED = [SITE_URL, ...EXTRA].filter(Boolean);

/** CORS: only reflect origins you've allowed (SITE_URL + optional EXTRA_ORIGINS, e.g. http://localhost:5500). */
function corsHeaders(origin: string | null): Record<string, string> {
  const ok = origin && ALLOWED.includes(origin.replace(/\/+$/, ""));
  return {
    "Access-Control-Allow-Origin": ok ? origin! : SITE_URL || "null",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
}

function json(headers: Record<string, string>, body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

/** Service-role client: bypasses RLS. Never expose this key to the browser.
 *  Created once per warm instance and reused, instead of rebuilt on every request. */
const makeAdminClient = () =>
  createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    {
      auth: { persistSession: false, autoRefreshToken: false },
    },
  );
let ADMIN: ReturnType<typeof makeAdminClient> | null = null;
const adminClient = () => (ADMIN ??= makeAdminClient());

/** Verify the caller's access token and return their user (or null). */
async function getCaller(req: Request, admin = adminClient()) {
  const token = (req.headers.get("Authorization") ?? "").replace(
    /^Bearer\s+/i,
    "",
  );
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  return error || !data?.user ? null : data.user;
}
// ---- end helpers ----

// ---- email notifications (sent from your Gmail after a payment is confirmed) ----
// Needs secrets: GMAIL_USER, GMAIL_APP_PASSWORD. Each email is "claimed" in the database
// first, so the tutor and student each get exactly one, even if both the webhook and the
// return-from-Stripe check confirm the same payment.
const clean = (v: unknown) =>
  String(v ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim();
const fixSpaces = (s: string) => s.replace(/[\u202f\u00a0]/g, " ");
const fmtDate = (iso: string, tz: string) =>
  fixSpaces(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      dateStyle: "full",
    }).format(new Date(iso)),
  );
const fmtTime = (iso: string, tz: string) =>
  fixSpaces(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(iso)),
  );

const escHtml = (v: unknown) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
// The logo shown at the bottom of every email. Upload assets/email-logo.png to your website
// (so it is reachable at this address), or set the LOGO_URL secret to point somewhere else.
const LOGO_URL =
  Deno.env.get("LOGO_URL") ??
  "https://cultivarplus.cultivarplus.workers.dev/assets/email-logo.png";
// Wraps the email lines in simple, email-safe HTML and puts the logo at the bottom.
const emailHtml = (paragraphs: string[]) =>
  `<div style="font-family:-apple-system,'Segoe UI',Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#111111;max-width:560px">` +
  paragraphs.map((p) => `<p style="margin:0 0 16px">${p}</p>`).join("") +
  `<img src="${escHtml(LOGO_URL)}" alt="Cultivar+" width="240" style="display:block;border:0;width:240px;max-width:100%;height:auto;margin-top:8px"></div>`;

// returns true when done or intentionally skipped, false if an email failed to send (worth retrying)
async function notifyBooking(admin: any, bookingId: string): Promise<boolean> {
  const user = (Deno.env.get("GMAIL_USER") ?? "").trim();
  const pass = (Deno.env.get("GMAIL_APP_PASSWORD") ?? "").replace(/\s+/g, "");
  if (!user || !pass) {
    console.error(
      "Booking emails skipped: set the GMAIL_USER and GMAIL_APP_PASSWORD secrets.",
    );
    return true;
  }
  const { data: b } = await admin
    .from("bookings")
    .select("*")
    .eq("id", bookingId)
    .maybeSingle();
  if (!b || b.paid !== "paid") return true;
  // Both emails already went out (e.g. Stripe retried the webhook, or the person reloaded
  // the payment page): nothing to do, so skip the extra query and the Gmail connection.
  if (b.tutor_emailed_at && b.student_emailed_at) return true;

  let tutorEmail = "";
  if (b.tutor_id) {
    const { data: t } = await admin
      .from("profiles")
      .select("email")
      .eq("id", b.tutor_id)
      .maybeSingle();
    tutorEmail = clean(t?.email);
  }
  const date = fmtDate(b.start_at, b.tz),
    time = fmtTime(b.start_at, b.tz);
  const studentName = clean(b.student_name),
    tutorName = clean(b.tutor_name),
    subject = clean(b.subject);

  const tutorText = [
    "Hi Tutor,",
    "",
    "You have a new tutoring session booked.",
    "",
    `Student: ${studentName}`,
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Time: ${time}`,
    "",
    `Please email the student at ${clean(b.student_email)} before the session and send them your Zoom link.`,
    "",
    "Make sure to double-check the date and time and arrive prepared for the session.",
    "",
    "If there are any issues with the booking, please contact us as soon as possible.",
    "",
    "Thanks,",
    "Cultivar",
  ].join("\n");

  const studentText = [
    `Hi ${studentName},`,
    "",
    "Your tutoring session is confirmed!",
    "",
    `Tutor: ${tutorName}`,
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Time: ${time}`,
    "",
    "Your tutor will contact you by email with the Zoom link for your session.",
    "",
    "Please keep an eye on your inbox before your scheduled time.",
    "",
    "We’re looking forward to your session!",
    "",
    "Cultivar",
  ].join("\n");

  const e = escHtml;
  const tutorHtml = emailHtml([
    "Hi Tutor,",
    "You have a new tutoring session booked.",
    `Student: ${e(studentName)}<br>Subject: ${e(subject)}<br>Date: ${e(date)}<br>Time: ${e(time)}`,
    `Please email the student at <a href="mailto:${e(clean(b.student_email))}" style="color:#111111">${e(clean(b.student_email))}</a> before the session and send them your Zoom link.`,
    "Make sure to double-check the date and time and arrive prepared for the session.",
    "If there are any issues with the booking, please contact us as soon as possible.",
    "Thanks,<br>Cultivar",
  ]);
  const studentHtml = emailHtml([
    `Hi ${e(studentName)},`,
    "Your tutoring session is confirmed!",
    `Tutor: ${e(tutorName)}<br>Subject: ${e(subject)}<br>Date: ${e(date)}<br>Time: ${e(time)}`,
    "Your tutor will contact you by email with the Zoom link for your session.",
    "Please keep an eye on your inbox before your scheduled time.",
    "We’re looking forward to your session!",
    "Cultivar",
  ]);

  const claim = async (col: string) => {
    const { data } = await admin
      .from("bookings")
      .update({ [col]: new Date().toISOString() })
      .eq("id", b.id)
      .is(col, null)
      .select("id");
    return !!data?.length;
  };
  const release = (col: string) =>
    admin
      .from("bookings")
      .update({ [col]: null })
      .eq("id", b.id);

  // Connect to Gmail only once an email has actually been claimed for sending.
  let client: SMTPClient | null = null;
  const smtp = () =>
    (client ??= new SMTPClient({
      connection: {
        hostname: "smtp.gmail.com",
        port: 465,
        tls: true,
        auth: { username: user, password: pass },
      },
    }));
  let allOk = true;
  const send = async (
    col: string,
    to: string,
    subjectLine: string,
    content: string,
    html: string,
  ) => {
    if (!to || !(await claim(col))) return; // nothing to send, or already sent
    try {
      await smtp().send({
        from: `Cultivar <${user}>`,
        to,
        subject: subjectLine,
        content,
        html,
      });
    } catch (e) {
      console.error(`Email to ${col} failed:`, e);
      await release(col); // lets a retry send it
      allOk = false;
    }
  };
  try {
    await send(
      "tutor_emailed_at",
      tutorEmail,
      "New tutoring session booked",
      tutorText,
      tutorHtml,
    );
    await send(
      "student_emailed_at",
      clean(b.student_email),
      "Your tutoring session is confirmed",
      studentText,
      studentHtml,
    );
  } finally {
    try {
      await (client as SMTPClient | null)?.close(); // only set if we connected
    } catch (_) {
      /* ignore */
    }
  }
  return allOk;
}
// ---- end email notifications ----

// One or more Stripe signing secrets (whsec_...), comma-separated, so the test-mode and
// live-mode endpoints can both point here. Stray spaces/newlines from pasting are ignored.
const SECRETS = (Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// The signing keys never change, so import them once per warm instance.
let HMAC_KEYS: Promise<CryptoKey[]> | null = null;
async function validSignature(
  payload: string,
  header: string,
  tolerance = 300,
) {
  let t = "";
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=");
    if (k === "t") t = v;
    if (k === "v1") v1.push(v);
  }
  if (!t || !v1.length || Math.abs(Date.now() / 1000 - Number(t)) > tolerance)
    return false;
  const keys = await (HMAC_KEYS ??= Promise.all(
    SECRETS.map((s) =>
      crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(s),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      ),
    ),
  ));
  const signed = new TextEncoder().encode(`${t}.${payload}`);
  for (const key of keys) {
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
    const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (v1.some((sig) => safeEqual(sig, hex))) return true;
  }
  return false;
}

// ---- Stripe helpers + payment settlement (same code in create-checkout and stripe-webhook) ----
const STRIPE_KEY = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
const CURRENCY = (Deno.env.get("CURRENCY") ?? "cad").toLowerCase();

/** Call the Stripe API. `idem` = Idempotency-Key, so a retried request can't act twice. */
async function stripe(
  method: "GET" | "POST",
  path: string,
  params?: URLSearchParams,
  idem?: string,
): Promise<{ ok: boolean; data: any }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${STRIPE_KEY}`,
  };
  if (params) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (idem) headers["Idempotency-Key"] = idem;
  const r = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers,
    body: params,
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, data };
}

/** Refund a payment in full. Safe to call twice for the same payment. */
async function refundPayment(pi: string, why: string) {
  const p = new URLSearchParams();
  p.set("payment_intent", pi);
  p.set("metadata[why]", why.slice(0, 500));
  const r = await stripe("POST", "refunds", p, `refund-${pi}`);
  if (r.ok) return { ok: true, cents: Number(r.data.amount) || 0 };
  if (r.data?.error?.code === "charge_already_refunded")
    return { ok: true, cents: 0 };
  console.error("Stripe refund error", pi, JSON.stringify(r.data));
  return { ok: false, cents: 0 };
}

const piOf = (s: any): string =>
  typeof s?.payment_intent === "string"
    ? s.payment_intent
    : (s?.payment_intent?.id ?? "");

type Settled =
  | "paid" // this payment now pays the booking (send confirmation emails)
  | "unpaid" // Stripe hasn't received the money yet
  | "refunded" // payment wasn't wanted (duplicate, cancelled booking, wrong amount) and was refunded
  | "flagged" // something needs an admin; see bookings.payment_issue
  | "no_booking";

/**
 * Decide what a paid Checkout session means for its booking. Used by both the webhook and
 * the return-from-Stripe check, so whichever runs first wins and the other sees the same result.
 *  - normal payment        -> booking marked paid (only once, even if two payments race)
 *  - booking cancelled     -> payment refunded
 *  - booking already paid  -> second payment refunded (duplicate)
 *  - wrong amount/currency -> payment refunded, booking stays unpaid
 */
async function settlePayment(admin: any, s: any, depth = 0): Promise<Settled> {
  if (s?.payment_status !== "paid") return "unpaid";
  const ref = String(s.client_reference_id ?? s.metadata?.ref ?? "");
  const pi = piOf(s);
  const { data: b, error } = await admin
    .from("bookings")
    .select("id, amount, paid, status, stripe_payment_intent, refund_status")
    .eq("id", ref)
    .maybeSingle();
  if (error) throw error;
  if (!b) {
    console.error("Paid checkout for an unknown booking", ref, s.id, pi);
    return "no_booking";
  }
  const cents = Math.round(Number(b.amount) * 100);
  const issue = (msg: string, extra: Record<string, unknown> = {}) =>
    admin
      .from("bookings")
      .update({
        payment_issue: `${new Date().toISOString().slice(0, 10)}: ${msg}`,
        ...extra,
      })
      .eq("id", b.id);

  // The same payment arriving again (Stripe retry, page reload): already handled.
  if (pi && b.stripe_payment_intent === pi) {
    if (b.paid === "paid" && b.status === "confirmed") return "paid";
    if (b.refund_status === "refunded") return "refunded";
  }

  // Refund this payment. `own` = it was the booking's only payment (so the booking shows as refunded).
  const refundIt = async (why: string, own: boolean): Promise<Settled> => {
    if (!pi) {
      await issue(`${why} Refund checkout ${s.id} by hand in Stripe.`);
      return "flagged";
    }
    const r = await refundPayment(pi, why);
    const extra = own
      ? {
          stripe_payment_intent: pi,
          refund_status: r.ok ? "refunded" : "failed",
          refunded_cents: r.ok ? r.cents || s.amount_total : null,
        }
      : {};
    await issue(
      r.ok
        ? `${why} Payment ${pi} was refunded automatically.`
        : `${why} Automatic refund of ${pi} FAILED: refund it in Stripe.`,
      extra,
    );
    return r.ok ? "refunded" : "flagged";
  };

  if (
    s.amount_total !== cents ||
    String(s.currency).toLowerCase() !== CURRENCY
  )
    return refundIt(
      `Charged ${s.amount_total / 100} ${String(s.currency).toUpperCase()} but the booking costs ${cents / 100} ${CURRENCY.toUpperCase()}.`,
      false,
    );
  if (b.status !== "confirmed")
    return refundIt("Paid after the booking was cancelled.", true);
  if (b.paid === "paid") {
    if (b.stripe_payment_intent)
      return refundIt(
        `Duplicate payment: already paid by ${b.stripe_payment_intent}.`,
        false,
      );
    // Paid some other way (marked paid by an admin, or paid before this check existed).
    // Could be a genuine duplicate or a retry of the original payment, so a person decides.
    await issue(
      `Possible duplicate payment ${pi || s.id}: the booking was already marked paid. Check Stripe and refund if needed.`,
    );
    return "flagged";
  }

  // Mark paid only if nobody else did in the meantime (a second payment, or a cancel).
  const { data: won, error: upErr } = await admin
    .from("bookings")
    .update({
      paid: "paid",
      stripe_payment_intent: pi || null,
      stripe_session_id: s.id,
    })
    .eq("id", b.id)
    .eq("status", "confirmed")
    .neq("paid", "paid")
    .select("id");
  if (upErr) throw upErr;
  if (won?.length) return "paid";
  if (depth > 1) throw new Error(`Could not settle payment for ${b.id}`);
  return settlePayment(admin, s, depth + 1); // the booking changed under us: look again
}
// ---- end Stripe helpers ----

/** Find the booking a Stripe payment belongs to. */
async function bookingByPayment(admin: any, pi: string) {
  if (!pi) return null;
  const { data } = await admin
    .from("bookings")
    .select("id")
    .eq("stripe_payment_intent", pi)
    .maybeSingle();
  return data;
}
const day = () => new Date().toISOString().slice(0, 10);
const ok = () =>
  new Response(JSON.stringify({ received: true }), {
    headers: { "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method !== "POST")
    return new Response("Method not allowed", { status: 405 });
  if (!SECRETS.length || !STRIPE_KEY)
    return new Response("Webhook not configured", { status: 500 });

  const payload = await req.text();
  if (
    !(await validSignature(payload, req.headers.get("stripe-signature") ?? ""))
  ) {
    // Usually means STRIPE_WEBHOOK_SECRET doesn't include this endpoint's signing secret
    // (e.g. only the test-mode one is set and a live event arrived). Never log the secret.
    const live = /"livemode":\s*true/.test(payload);
    console.error(
      `Invalid Stripe signature for a ${live ? "LIVE" : "test"} event. ` +
        `Add that mode's endpoint signing secret to STRIPE_WEBHOOK_SECRET (${SECRETS.length} configured).`,
    );
    return new Response("Invalid signature", { status: 400 });
  }

  let event: any;
  try {
    event = JSON.parse(payload);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  const o = event.data?.object ?? {};
  const admin = adminClient();

  // Any error below returns 500, so Stripe retries the event later. Every step is safe to
  // repeat: refunds use idempotency keys and a booking is only marked paid once.
  try {
    switch (event.type) {
      // Money received (cards right away; bank debits later via async_payment_succeeded).
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const state = await settlePayment(admin, o);
        if (state === "paid") {
          const ref = String(o.client_reference_id ?? o.metadata?.ref ?? "");
          // send the tutor/student emails (once). If sending fails, ask Stripe to retry later.
          const emailed = await notifyBooking(admin, ref).catch((e) => {
            console.error("notify error", e);
            return false;
          });
          if (!emailed) return new Response("Email error", { status: 500 });
        }
        break;
      }

      // A delayed payment (bank debit) bounced. The booking stays unpaid; tell the admin.
      case "checkout.session.async_payment_failed": {
        const ref = String(o.client_reference_id ?? o.metadata?.ref ?? "");
        if (ref)
          await admin
            .from("bookings")
            .update({ payment_issue: `${day()}: Payment failed (${o.id}). The booking is still unpaid.` })
            .eq("id", ref);
        break;
      }

      // Checkout abandoned: let the unpaid-hold timer release the slot without waiting.
      case "checkout.session.expired": {
        await admin
          .from("bookings")
          .update({ checkout_started_at: null })
          .eq("stripe_session_id", o.id);
        break;
      }

      // Refund made anywhere (here, or by hand in the Stripe Dashboard): show it on the booking.
      case "charge.refunded": {
        const b = await bookingByPayment(admin, piOf(o));
        if (b)
          await admin
            .from("bookings")
            .update({
              refund_status: "refunded",
              refunded_cents: Number(o.amount_refunded) || null,
            })
            .eq("id", b.id);
        break;
      }

      // Chargebacks: the admin has to respond in Stripe before the deadline.
      case "charge.dispute.created":
      case "charge.dispute.closed": {
        const b = await bookingByPayment(admin, piOf(o));
        if (!b) {
          console.error("Dispute for an unknown payment", o.id, piOf(o));
          break;
        }
        const due = o.evidence_details?.due_by
          ? new Date(o.evidence_details.due_by * 1000).toISOString().slice(0, 10)
          : "see Stripe";
        const msg =
          event.type === "charge.dispute.created"
            ? `CHARGEBACK opened (${o.reason}). Respond in Stripe -> Disputes by ${due}.`
            : `Chargeback closed: ${o.status}.`;
        await admin
          .from("bookings")
          .update({ payment_issue: `${day()}: ${msg}` })
          .eq("id", b.id);
        break;
      }
    }
  } catch (e) {
    console.error(`Error handling ${event.type} ${event.id}`, e);
    return new Response("Error", { status: 500 });
  }
  return ok();
});
