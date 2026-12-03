// Creates a Stripe Checkout session for a booking and verifies payment on return.
//
// The browser only sends a booking reference. The AMOUNT, tutor, student and
// email all come from your database, so a customer can't change the price.
//
// Also cancels bookings ("cancel") and refunds them when the Terms say so.
//
// Secrets needed:  STRIPE_SECRET_KEY, SITE_URL   (optional: CURRENCY=cad, EXTRA_ORIGINS, REFUND_HOURS=24)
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

// Hours before a session that a student can cancel a paid booking for a full refund.
// Keep this the same as LEGAL.refundDays in app.js (that's what the Terms promise).
const REFUND_HOURS = Number(Deno.env.get("REFUND_HOURS") ?? "24");

Deno.serve(async (req) => {
  const cors = corsHeaders(req.headers.get("origin"));
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST")
    return json(cors, { error: "Method not allowed" }, 405);

  try {
    if (!STRIPE_KEY || !SITE_URL)
      return json(cors, { error: "Payments are not configured yet." }, 500);

    const admin = adminClient();
    const user = await getCaller(req, admin);
    if (!user) return json(cors, { error: "Please log in again." }, 401);

    const body = await req.json().catch(() => ({}));

    // ---------------------------------------------------------- create
    if (body.action === "create") {
      const ref = String(body.ref ?? "");
      const { data: b } = await admin
        .from("bookings")
        .select("*")
        .eq("id", ref)
        .maybeSingle();
      if (!b || b.student_id !== user.id)
        return json(cors, { error: "Booking not found." }, 404);
      if (b.status !== "confirmed" || b.paid !== "unpaid") {
        return json(
          cors,
          {
            error:
              b.paid === "paid"
                ? "This booking is already paid."
                : "This booking can't be paid right now.",
          },
          409,
        );
      }
      if (Date.parse(b.start_at) <= Date.now())
        return json(cors, { error: "This session has already started." }, 409);
      const cents = Math.round(Number(b.amount) * 100);
      if (!(cents >= 50))
        return json(cors, { error: "Amount is too small to charge." }, 400);

      // Already have a checkout for this booking? Reuse it while it's open, so a second tab,
      // a double-click or the Back button can't start a second payment.
      if (b.stripe_session_id) {
        const old = await stripe(
          "GET",
          `checkout/sessions/${encodeURIComponent(b.stripe_session_id)}`,
        );
        if (old.ok && old.data.payment_status === "paid") {
          const state = await settlePayment(admin, old.data);
          if (state === "paid")
            await notifyBooking(admin, b.id).catch((e) =>
              console.error("notify error", e),
            );
          return json(
            cors,
            { error: "This booking is already paid. Please refresh the page." },
            409,
          );
        }
        if (
          old.ok &&
          old.data.status === "open" &&
          old.data.amount_total === cents &&
          old.data.url
        )
          return json(cors, { url: old.data.url });
      }

      const { data: tutor } = b.tutor_id
        ? await admin
            .from("profiles")
            .select("email")
            .eq("id", b.tutor_id)
            .maybeSingle()
        : { data: null };

      const path =
        typeof body.path === "string" &&
        /^\/[A-Za-z0-9._~\-\/]*$/.test(body.path)
          ? body.path
          : "/";
      const date = new Intl.DateTimeFormat("en-CA", {
        timeZone: b.tz,
        dateStyle: "full",
      }).format(new Date(b.start_at));
      const time = new Intl.DateTimeFormat("en-CA", {
        timeZone: b.tz,
        hour: "numeric",
        minute: "2-digit",
      }).format(new Date(b.start_at));

      // Requests in the same minute for the same booking share one idempotency key and
      // identical parameters, so Stripe returns the same checkout instead of making two.
      const minute = Math.floor(Date.now() / 60000) * 60;
      const p = new URLSearchParams();
      p.set("mode", "payment");
      p.set("client_reference_id", b.id);
      p.set("customer_email", b.student_email);
      p.set("success_url", `${SITE_URL}${path}?cs={CHECKOUT_SESSION_ID}#paid`);
      p.set("cancel_url", `${SITE_URL}${path}#account`);
      // Stripe's minimum is 30 minutes. A short expiry means an abandoned checkout can't be
      // paid hours later, after the booking was cancelled or released.
      p.set("expires_at", String(minute + 31 * 60));
      p.set("line_items[0][quantity]", "1");
      p.set("line_items[0][price_data][currency]", CURRENCY);
      p.set("line_items[0][price_data][unit_amount]", String(cents));
      p.set(
        "line_items[0][price_data][product_data][name]",
        `Tutoring session with ${b.tutor_name}`,
      );
      p.set(
        "line_items[0][price_data][product_data][description]",
        `${b.subject} · ${date}, ${time}`,
      );
      p.set("payment_intent_data[metadata][ref]", b.id);
      const meta: Record<string, string> = {
        ref: b.id,
        studentEmail: b.student_email,
        studentName: b.student_name,
        tutorEmail: tutor?.email ?? "",
        tutorName: b.tutor_name,
        subject: b.subject,
        date,
        time,
      };
      for (const [k, v] of Object.entries(meta))
        p.set(`metadata[${k}]`, String(v).slice(0, 500));

      const r = await stripe(
        "POST",
        "checkout/sessions",
        p,
        `checkout-${b.id}-${b.stripe_session_id ?? "first"}-${minute}`,
      );
      const s = r.data;
      if (!r.ok || !s.url) {
        console.error("Stripe create error", JSON.stringify(s));
        return json(cors, { error: "Could not start checkout." }, 502);
      }
      await admin
        .from("bookings")
        .update({
          stripe_session_id: s.id,
          checkout_started_at: new Date().toISOString(),
        })
        .eq("id", b.id);
      return json(cors, { url: s.url });
    }

    // ---------------------------------------------------------- verify
    if (body.action === "verify") {
      const sid = String(body.session_id ?? "");
      if (!/^cs_[A-Za-z0-9_]+$/.test(sid))
        return json(cors, { error: "Bad session." }, 400);

      const r = await stripe("GET", `checkout/sessions/${sid}`);
      const s = r.data;
      if (!r.ok) return json(cors, { paid: false });

      const ref = String(s.client_reference_id ?? s.metadata?.ref ?? "");
      const { data: b } = await admin
        .from("bookings")
        .select("id, student_id")
        .eq("id", ref)
        .maybeSingle();
      if (!b || b.student_id !== user.id)
        return json(cors, { paid: false, error: "Booking not found." }, 404);

      const state = await settlePayment(admin, s);
      if (state === "paid")
        await notifyBooking(admin, b.id).catch((e) =>
          console.error("notify error", e),
        );
      return json(cors, {
        paid: state === "paid",
        refunded: state === "refunded",
        flagged: state === "flagged",
        ref: b.id,
        amount_cents: s.amount_total,
      });
    }

    // ---------------------------------------------------------- cancel
    // Cancels through the site's own cancel_booking rules (run as the caller), then refunds
    // the payment if the Terms say it should be refunded.
    if (body.action === "cancel") {
      const id = String(body.ref ?? "");
      const { data: b } = await admin
        .from("bookings")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      const { data: prof } = await admin
        .from("profiles")
        .select("role, status")
        .eq("id", user.id)
        .maybeSingle();
      const isAdmin = prof?.role === "admin" && prof?.status === "active";
      if (
        !b ||
        !(b.student_id === user.id || b.tutor_id === user.id || isAdmin)
      )
        return json(cors, { error: "Booking not found." }, 404);
      if (b.status !== "confirmed")
        return json(cors, { error: "This booking is already cancelled." }, 409);

      const asUser = createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_ANON_KEY")!,
        {
          global: {
            headers: { Authorization: req.headers.get("Authorization")! },
          },
          auth: { persistSession: false, autoRefreshToken: false },
        },
      );
      const { error: cErr } = await asUser.rpc("cancel_booking", { p_id: id });
      if (cErr) return json(cors, { error: cErr.message }, 400);

      // Close any open checkout so the cancelled booking can't be paid now. (If a payment
      // slips through anyway, the webhook refunds it.)
      if (b.stripe_session_id && b.paid !== "paid")
        await stripe(
          "POST",
          `checkout/sessions/${encodeURIComponent(b.stripe_session_id)}/expire`,
        );

      if (b.paid !== "paid")
        return json(cors, { cancelled: true, refund: "none" });

      // Terms: full refund if the tutor or Cultivar+ cancels, or if the student cancels
      // REFUND_HOURS+ hours before the start. Later student cancellations aren't refunded.
      const byStudent = b.student_id === user.id && !isAdmin;
      const early =
        Date.parse(b.start_at) - Date.now() >= REFUND_HOURS * 3600_000;
      const set = (patch: Record<string, unknown>) =>
        admin.from("bookings").update(patch).eq("id", id);
      if (byStudent && !early) {
        await set({ refund_status: "none" });
        return json(cors, { cancelled: true, refund: "none" });
      }

      let pi = b.stripe_payment_intent ?? "";
      if (!pi && b.stripe_session_id) {
        const s = await stripe(
          "GET",
          `checkout/sessions/${encodeURIComponent(b.stripe_session_id)}`,
        );
        if (s.ok && s.data.payment_status === "paid") pi = piOf(s.data);
      }
      const day = new Date().toISOString().slice(0, 10);
      if (!pi) {
        await set({
          refund_status: "pending",
          payment_issue: `${day}: Cancelled a paid booking with no Stripe payment on file. Refund it by hand.`,
        });
        return json(cors, { cancelled: true, refund: "pending" });
      }
      const who = byStudent ? "student" : b.tutor_id === user.id ? "tutor" : "admin";
      const r = await refundPayment(pi, `Booking ${id} cancelled by ${who}`);
      await set(
        r.ok
          ? {
              stripe_payment_intent: pi,
              refund_status: "refunded",
              refunded_cents: r.cents || Math.round(Number(b.amount) * 100),
            }
          : {
              stripe_payment_intent: pi,
              refund_status: "failed",
              payment_issue: `${day}: Automatic refund of ${pi} FAILED after cancellation. Refund it in Stripe.`,
            },
      );
      return json(cors, {
        cancelled: true,
        refund: r.ok ? "refunded" : "pending",
      });
    }

    return json(cors, { error: "Unknown action." }, 400);
  } catch (e) {
    console.error(e);
    return json(cors, { error: "Something went wrong." }, 500);
  }
});
