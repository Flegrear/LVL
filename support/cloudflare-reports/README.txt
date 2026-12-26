LVL Cloudflare report receiver | deployed and verified
================================================

Live: https://ingest.lvl-reports.workers.dev/v1/reports
Worker: ingest | D1 database: lvl-reports | binding: REPORTS
The receiver was deployed 2026-12-26 on the Workers Free plan.
All three migrations applied; synthetic v1/v3 HTTPS receipts and one synthetic
actual LVL Send click verified exact private D1 rows. Source Send is enabled
only for explicit preview submission; no release, install or publish yet.
The isolated demo uses a fake local receiver; it sends nothing to Cloudflare.
This is a Worker, not a Pages website or a public issue tracker.

What it accepts
---------------
POST application/json, maximum 2048 bytes, UTF-8. The original minimal v1,
detailed v2, and optional short reproduction note v3 contracts are in the
parent support directory and independently validated on the server. V3 has
explicit minimal/detailed selection; minimal v3 forbids detailed fields. Rejects
extra keys, invented fields, non-enum values, invalid version strings, duplicates,
oversized streamed bodies and compressed payloads. Errors never echo the input.
A valid report earns HTTP 201 and a random reportId. GET/admin routes are
unavailable. Only POST preflight from a loopback LVL HTTP(S) origin is allowed;
foreign or null origins are denied (no wildcard CORS or cookies). Non-browser
clients may submit without Origin. Preview is immutable per send attempt;
clicking Send report explicitly authorizes that one preview. No auto-retry,
redirect or credential use. No authentication secret in a public client.

D1 stores the validated diagnostic JSON, a random report ID, server receipt UTC
(truncated to the minute), surface/code, a digest grouping only error symptoms,
and triage_status (new/reviewed/resolved). The digest is not a device fingerprint.
Report grouping can be counted with SQL. No automatically gathered headers,
IP, raw user-agent, titles, library entries, URLs, media hashes, credentials
or full errors are stored. V3 may contain a voluntary reproduction note within
500 characters, 800 UTF-8 bytes and 10 lines. Obvious sensitive strings are
rejected in the app and independently at ingress. Text can still accidentally
contain identifying details; it is not claimed anonymous. It is kept only
when the reporter sees and explicitly submits the exact canonical preview. Receipt time is not the reported event time. The detailed
v2 payload adds tightly bucketed local-server hardware context, media route and
verified MSE encoder selection only where available (unknown actual browser
decoder). It contains no raw CPU/GPU names, exact RAM, device identifier or
complete OS build. Migration 0002 preserves existing v1 reports, receipt IDs,
daily budget and status. Migration 0003 likewise preserves v1/v2 while
accepting v3. Description is never included in the error-group digest.

Privacy and capacity
--------------------
Worker observability/logs/traces are disabled; there are no application log
statements or public read endpoint. Depending on Cloudflare's platform features,
the host may still process or retain connection metadata. Verify account-side
Logpush, tails/traces, analytics, D1 query insights and access controls before any
production activation; do not enable raw-request logging. Limit administrator
access and avoid copying real diagnostics to public tickets.

Cloudflare's managed limiter uses one constant key (20 requests per minute
at each edge location); it neither reads nor stores an actor identifier or IP.
It is approximate and not a global limit. In a single D1 write transaction a
separate trigger enforces a strict global 1,000 accepted-report cap per UTC day.
At either cap the service returns 429; missing/unavailable bindings return 503.
A flood can still consume Worker quota or cause legitimate reports to be refused.
Anonymous reports are unverified evidence, not proof of an app bug. For larger
scale, consider approved stronger anonymous abuse protection. Do not retry
uploads silently or automatically. Keep the Free plan unless the owner approves
a paid upgrade. Daily storage cap is not a guarantee of no Cloudflare billing.

Suggested retention: remove diagnostics and aggregate daily-budget rows older
than 30 days. This proposal is NOT automated yet: no Cron Trigger is configured.
Use retention-preview.sql to inspect counts, then the separately supplied
retention-30d.sql only when this retention policy is explicitly authorized.
A daily scheduled cleanup can be enabled later; backups/Time Travel remain
subject to Cloudflare's platform retention (the live table is not the backup).
Avoid keeping another permanent copy.

Local verification (no Cloudflare authentication required)
-----------------------------------------------------------
From the LVL checkout in PowerShell:

  Set-Location support/cloudflare-reports
  $env:WRANGLER_SEND_METRICS = 'false'
  npm ci
  npm test
  npm run test:worker
  npm run build:check

Pinned Wrangler and locked dependency versions, installed locally in this folder.
The Worker check uses a separate disposable D1 database and loopback dev server.
It creates only synthetic reports. The default wrangler.jsonc is local-only
with a fake UUID; do not replace it with real credentials or production data.

Deployment procedure ONLY after authorization (no PAT or secret in chat)
------------------------------------------------------------------------
1. In the Cloudflare account verify Workers & Pages shows the account's
   workers.dev subdomain as lvl-reports.workers.dev. Ensure the intended account
   is on the chosen plan. The 'ingest' Worker must not belong to another app.
2. In this project folder authenticate through the owner's browser:

     npx --no-install wrangler login
     npx --no-install wrangler whoami

   Confirm the intended account in the response. No token in repo/chat.
3. Inspect the databases rather than creating a duplicate:

     npx --no-install wrangler d1 list
     npx --no-install wrangler d1 info lvl-reports

   If and only if no such database exists, create it with permission:
     npx --no-install wrangler d1 create lvl-reports
   Decline automatic rewrites to the local config. Copy the exact database UUID.
   Verify the database is dedicated to this service and existing tables will
   not conflict. For an already-used database, stop for a migration review.
4. Copy wrangler.production.jsonc.example to wrangler.production.jsonc
   (gitignored, do not overwrite existing config). Replace the database UUID
   and account ID placeholders with the verified values; leave the local config
   untouched. Confirm the rate-limiter namespace is unique within that account.
   Review the migration and production plan/observability settings.
5. Only on approved dedicated database:

     npx --no-install wrangler d1 migrations list REPORTS --remote --config wrangler.production.jsonc
     npx --no-install wrangler d1 migrations apply REPORTS --remote --config wrangler.production.jsonc
     npx --no-install wrangler deploy --config wrangler.production.jsonc

   Applying migrations and deploying are real external changes. Confirm URL
   matches the planned endpoint, not a name inferred from local dev.
6. After permission, send ONE synthetic report (no personal/library data):

     $body = @{schema='lvl.problem.v1';surface='app';code='user-request';version='0.5.1'} | ConvertTo-Json -Compress
     Invoke-RestMethod -Method Post -Uri 'https://ingest.lvl-reports.workers.dev/v1/reports' -ContentType 'application/json' -Body $body

   Expect ok:true and reportId. In your authenticated Cloudflare dashboard, open
   D1 > lvl-reports > Console, and run:
     SELECT report_id, received_at, surface, code, triage_status
     FROM reports ORDER BY received_at DESC LIMIT 30;
   Inspect only the synthetic receipt. GET on that Worker must be refused.
   Use the authenticated D1 Console, not a public API to retrieve reports.
   Source activation has been performed for this verified endpoint. For any
   future destination/config change, disable Send until the owner authorizes and
   synthetic live verification succeeds again. No automatic activation.
7. For future issue triage (authenticated database console only):
     SELECT fingerprint, surface, code, COUNT(*) AS reports, MAX(received_at) AS latest
     FROM reports WHERE triage_status='new'
     GROUP BY fingerprint, surface, code ORDER BY reports DESC LIMIT 50;
   Open just the group/receipt necessary for your review. Status changes happen
   account-side (by report ID). No GitHub account for reporters is necessary.

Official references:
https://developers.cloudflare.com/workers/wrangler/configuration/
https://developers.cloudflare.com/workers/wrangler/commands/d1/
https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
https://developers.cloudflare.com/d1/reference/time-travel/
https://developers.cloudflare.com/workers/configuration/routing/workers-dev/
