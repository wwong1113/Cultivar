-- Payment safety: duplicate charges, cancelled-booking charges, refunds, disputes and
-- unpaid holds. Safe to run more than once.
-- Supabase: SQL Editor -> New query -> paste -> Run.
-- Then redeploy both functions:
--   supabase functions deploy create-checkout
--   supabase functions deploy stripe-webhook --no-verify-jwt
-- And in Stripe Dashboard -> Developers -> Webhooks -> your endpoint, make sure these events
-- are selected (for both test and live endpoints):
--   checkout.session.completed, checkout.session.async_payment_succeeded,
--   checkout.session.async_payment_failed, checkout.session.expired,
--   charge.refunded, charge.dispute.created, charge.dispute.closed

-- 1. Columns that track the Stripe side of each booking.
alter table public.bookings
  add column if not exists created_at            timestamptz not null default now(),
  add column if not exists stripe_session_id     text,        -- latest Checkout session
  add column if not exists checkout_started_at   timestamptz, -- when that session was opened
  add column if not exists stripe_payment_intent text,        -- the payment that paid this booking
  add column if not exists refund_status         text,        -- null, 'pending', 'refunded', 'failed', 'none'
  add column if not exists refunded_cents        int,
  add column if not exists payment_issue         text;        -- shown to admins: needs a human

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'bookings_refund_status_check') then
    alter table public.bookings add constraint bookings_refund_status_check
      check (refund_status is null or refund_status in ('pending','refunded','failed','none'));
  end if;
end $$;

create index if not exists bookings_payment_intent_idx on public.bookings(stripe_payment_intent);

-- 2. Only the server (Edge Functions) can change the payment-tracking columns. Students,
--    tutors and admins using the website can't, so nobody can fake a refund or hide an issue.
create or replace function public.lock_payment_columns() returns trigger
language plpgsql set search_path = public as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;
  new.stripe_session_id     := old.stripe_session_id;
  new.checkout_started_at   := old.checkout_started_at;
  new.stripe_payment_intent := old.stripe_payment_intent;
  new.refund_status         := old.refund_status;
  new.refunded_cents        := old.refunded_cents;
  -- admins may clear an issue once they've dealt with it
  if not public.is_admin() then
    new.payment_issue := old.payment_issue;
  end if;
  return new;
end $$;

drop trigger if exists lock_payment_columns on public.bookings;
create trigger lock_payment_columns
  before update on public.bookings
  for each row execute function public.lock_payment_columns();

-- 3. Release unpaid holds so a "Pay later" booking can't block a tutor's time forever.
--    An unpaid booking is cancelled 24 hours after it was made, or 6 hours before the
--    session, whichever comes first. It always gets at least 30 minutes, and it is left
--    alone while the student has a Stripe checkout open (checkouts expire after 30 minutes).
create or replace function public.release_unpaid_holds() returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update bookings set status = 'cancelled'
  where status = 'confirmed'
    and paid = 'unpaid'
    and created_at < now() - interval '30 minutes'
    and (created_at < now() - interval '24 hours' or start_at < now() + interval '6 hours')
    and (checkout_started_at is null or checkout_started_at < now() - interval '35 minutes');
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.release_unpaid_holds() from public, anon, authenticated;

-- Run it every 15 minutes. If this errors with "extension pg_cron is not available", turn on
-- pg_cron in Supabase: Database -> Extensions -> pg_cron, then run this file again.
create extension if not exists pg_cron;
select cron.schedule('release-unpaid-holds', '*/15 * * * *', $$select public.release_unpaid_holds()$$);
