# Daily generation budgets

Every approved user (including admins) has a $200 USD daily generation budget.
Days run from midnight to midnight in `America/Mexico_City`, independently of
the browser or server timezone. At $100 of recorded spend, Glide shows the cowboy
warning once; acknowledgment is stored per user/day. At the daily limit, provider
submissions stop. Viewing, downloading, saving, and recovering existing work continue.

The dashboard includes current spend and a budget dialog. At the cap, users can
submit a required reason (up to 1,000 characters). One pending request per user/day
is allowed. Existing access-request email recipients receive a review link to
`/dashboard/admin/budget-requests/<id>`. Only approved admins can approve or deny;
the link itself never grants access or changes money. Admins enter an additional
USD amount, in cents. Approval adds to that day's limit, and both decisions send
a requester email. Requests expire at the day boundary, and additional budget
does not carry over. Repeated/concurrent decisions cannot add credit twice.

## Required rollout

1. Apply `supabase/migrations/020_daily_budgets.sql` to the production Supabase
   database **before** releasing the app. It depends on the existing profiles,
   generations (including migration 014), and realtime_usage tables.
2. Keep the existing `GMAIL_USER`, `GMAIL_APP_PASSWORD`,
   `SUPABASE_SERVICE_ROLE_KEY`, and `NEXT_PUBLIC_APP_URL` configured. No additional
   email provider or user password is needed. The app URL must be the canonical
   HTTPS URL used in review links.
3. Deploy the application following `docs/cloud-run.md`. A GitHub main push alone
   does not release the production Cloud Run service.
4. Check `/api/budget` as an approved user, and the Budget requests page as an
   admin. Unauthenticated or unapproved callers must not read or change budgets.

The database functions and tables are service-role-only; browser roles cannot
alter limits, grant credit, clear holds, or acknowledge warnings for other users.
If budget storage is unavailable, new paid work fails closed with a retry message.

## Accounting

FAL submissions reserve budget atomically under a database lock per user. Known
endpoint estimates include a 20% buffer (music uses its existing duration-based
estimate). Work with no reliable upfront estimate has a **$1 provisional hold**;
this is not reported as actual spend or a provider quote. Actual billing units
and the captured USD unit price replace the hold when results arrive. Missing
billing stays reserved and is retried, never recorded as a zero charge.

Provider prices and token use are not fully predictable. Jobs already accepted
can settle above their holds and take recorded spend above $200; further jobs
are then blocked. This is a submission limit, not a guarantee that the provider's
final invoice cannot exceed exactly $200. A single long video can cost more than
its available estimate. No browser-only check is relied on for enforcement.

All FAL generation/editing routes use this gate, including draft completion,
segmentation, audio, upscale, outpaint, and background removal. The legacy Google
Veo endpoint delegates to the same metered FAL route. Google prompt/analysis tools
are also blocked once the generation budget is exhausted, but their separate
Gemini API token charges are not part of the existing FAL generation-spend total.
Realtime retains its existing $4 sub-limit and per-frame compute estimate; it
now admits/records frames atomically on the same CDMX calendar day before sending.
Automatic media thumbnail extraction is background storage work, not a user
request, and is outside this generation budget.

Completed ledger entries are counted once per provider request, even when a
request yields several gallery rows. Legacy generations are counted from
`fal_cost_usd` or `parameters.falBilling.costUsd` only when no ledger entry exists.
A job is attributed to the day it was submitted, even if it finishes tomorrow.

## Recovery and notifications

Dashboard status checks reconcile up to eight outstanding provider jobs, so
closing the generation tab does not avoid charges. Confirmed provider rejection
releases the hold; ambiguous timeouts retain it to prevent duplicate paid work.
Stale or unpriced holds remain visible separately from recorded spend.

Request and decision emails are written to a durable outbox in the same
transaction as the corresponding state change. Delivery starts after the HTTP
response and is retried on budget/admin visits with exponential backoff. A lease
prevents concurrent workers from sending the same message. SMTP delivery is
at-least-once: an interrupted delivery-receipt write can cause a duplicate email.
A permanent email misconfiguration requires operator intervention; pending rows
and `last_error` remain available in `budget_email_outbox`. No test sends real
email or starts paid generation.

## Verification

`npm run test:budget` exercises the SQL against PGlite, including timezone
boundaries, privileged RPC access, concurrent holds, idempotent decisions,
expired requests, notification leases, fail-closed behavior, and email escaping.
Run existing generation suites as well as typecheck, targeted ESLint, and the
production build when changing provider integration.
