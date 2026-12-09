# Database performance engineering

## Release order

Production has received none of the pending migrations. The unreleased work is organized in dependency order after 053. Earlier migration files are unchanged.

| Step | Change | Verification and rollback |
|---|---|---|
| **054 Registrants on-demand reader** | Reads current accepted submissions on each page request and hoists the registration RLS check. The RPC signature remains compatible with legacy snapshot links. | Can ship independently. Stage the old and updated CMS against 054 and verify old links, page refresh, authorization, and a newly synced submission. |
| **055 broader dashboard performance** | Installs canonical authorization evaluation, broader RLS improvements, and the Announcement and Event Library read RPCs. | Apply before deploying the broader CMS. Revert the app first if rolling back. The [corrective SQL](rollback.sql) leaves 054 active. |

Use the approved migration procedure to record each step in order. Avoid a blanket migration push when shipping only the hotfix. Stage and approve production changes independently. Verify the deployed catalog matches the expected baseline before applying SQL.

## Registration incident

Production logs recorded thousands of stale snapshot errors from the 046 table RPC. The supplied index counters showed approximately 157.5 million profile scans and 20.8 million registration scans, with roughly 2.61 million and 326,000 additional scans between snapshots. The counters have no common verified interval. The reported 27 tracked table RPC executions cannot quantify failed or nested executions. Production inventory found no additional registration-dependent function or ordinary view and no pg_cron.

The CMS Registrants Server Component is the only runtime caller found across the CMS and website repositories. The public website reads published event data and loads Cognito forms. Deployed integrations remain outside that repository evidence. Older CMS pagination links could prefetch URLs carrying a now-stale token. A new navigation, browser history entry or reload could request that URL again. The stale response itself renders a manual recovery link and has no automatic navigation. The surrounding event error boundary retries only on user input. The dashboard proxy validates access and does not call the registration reader.

Installed CMS Supabase/PostgREST JS 2.119.2 uses a POST for this RPC. Its transport retries apply to GET, HEAD and OPTIONS for retryable fetch failures or HTTP 503/520. The actual-client regression observed one POST for 40001/500, PT409/409, 503 and 520. The CMS lockfile pins 2.110.7, and the website uses Supabase JS 2.54.0 with PostgREST JS 1.19.4. Check the deployed dependency and gateway when correlating real traffic. The production replay source remains unconfirmed. [PostgREST error mappings](https://docs.postgrest.org/en/stable/references/errors.html) · [Next.js navigation and prefetching](https://nextjs.org/docs/app/getting-started/linking-and-navigating)

Migration 046 hashed the event before it could reject a stale token. Its direct RLS predicate also evaluated the profile for candidate rows. The prior local experiment showed that hoisting authorization materially reduced that repeated work. Its stale-rejection benchmark used an earlier revision proposal and does not describe the current design.

The visitor-side workflow owns submissions after Cognito accepts them. The CMS reads the submissions already stored in Supabase. With 054 there is no cross-request consistency token, submission-trigger update or refresh timer for Registrants. Old snapshot parameters are accepted and ignored. The RPC still counts rows, discovers dynamic fields and fetches the ordered page under RLS. Totals and columns reflect the data visible to that request, so a later request may see a newly synced submission or new fields. Separate site or integration failures can still delay when a submission becomes visible. [Supabase RLS performance](https://supabase.com/docs/guides/database/postgres/row-level-security)

## Dashboard work and request budgets

| Area | Implemented change | Release check |
|---|---|---|
| Authorization | One profile read evaluates all 21 permissions through the canonical evaluator. Local scans fell from 22,000 to 1,000 for 1,000 access hydrations. Row-independent policies use statement-level checks and preserve row-dependent visibility. | Verify grant inventory, anonymous access, service access and revocation. |
| Social pages | Reuse one render authorization result, defer editor options, and fetch calendar summaries with lookahead and editor details on demand. | Expect zero independent permission RPCs and zero editor option requests on initial page render. Verify range changes, bulk actions and stale responses. |
| Announcements | A visible idle tab checks a compact change token every 30 seconds. It refreshes the route only on change and shows authoritative server results after mutations. | Expect two token RPCs and zero full-route refreshes per unchanged minute. Test cross-admin edits and publication/expiry. |
| Event workspace | Registrants reads no Overview schedules. Selecting an already-loaded submission updates browser history without another RPC for pages up to 32 KiB of submission JSON. Large pages retain server detail navigation. Event mutations invalidate dependent routes. | Test direct links, back/forward, stale snapshots and event mutation fan-out in a production-mode staging browser. |
| Event Library | Created/Updated sorts page in SQL and retrieve schedules for that page only. A local fixture returned 30 of 80 matches and retained cursor invalidation for changes elsewhere in the filtered dataset. | Check tied and nullable timestamps, filters and old cursors. Next Occurrence retains its existing reader. |
| Background and other routes | Generation avoids redundant searches; notification polling skips hidden tabs and overlaps. | Measure scheduler ownership, empty jobs, and downstream effects. Cron cadence, new indexes, shared caches and persisted next-occurrence projections require separate evidence. |

CI runs lint, types, the app build, JavaScript regressions and a disposable PostgreSQL fixture. The SQL runner supplies pre-001 objects and isolated compatibility steps for historical 003, 006 and 032 replay. Run `node --test scripts/test-registration-requests.mjs` and `node scripts/test-instagram-requirements.cjs` locally. Use `scripts/test-database-performance.sh` on a fresh local PostgreSQL CI database. The combined SQL suite covers registration, authorization, queue handling, announcement freshness and library cursors. The registration regression checks that an old bookmark still returns the current page after a new submission arrives.

## Production verification

Capture same-length UTC windows with comparable traffic before and after deployment. Export [read-only diagnostics](verification.sql) at the beginning and end of each window. Use [compare-windows.sql](compare-windows.sql) to compute counter deltas and rates. Flag instance restarts, stats resets, statement evictions and missing keys before comparing. PostgreSQL elapsed execution time and index scan counts are workload measures. Compare CPU and I/O independently. [PostgreSQL statistics](https://www.postgresql.org/docs/17/monitoring-stats.html) · [pg_stat_statements](https://www.postgresql.org/docs/17/pgstatstatements.html)

In Supabase Logs Explorer, group by minute, method, status and safe caller category. Include the exact `/rest/v1/rpc/event_registration_table` path, direct and legacy registration reads, auth, and top project routes. Count both 40001 and PT409 records with the stale-snapshot message. Correlate with CMS route logs and gateway request IDs where available. Confirm Lightsail and GitHub scheduler ownership using actual invocation timestamps. Export aggregate data without submissions, raw headers, addresses, tokens or query strings. Compare stale requests, registration and profile scans per minute, PostgREST requests, CPU/I/O and successful registration processing. A lower error-code count alone does not establish improvement. Verify comparable windows before closing the incident. [Supabase Logs Explorer](https://supabase.com/docs/guides/observability/logs)

## Engineering standards

Measure logical actions, API requests and nested database work separately. Give each route a request budget. Keep list projections narrow, choose stable pagination keys and load editor data on demand. Keep authorization current at the database boundary and hoist only row-independent policy terms. Use stable effect keys, cleanup, stale-response protection and scoped invalidation. Keep workers atomic, idempotent and observable. Benchmark representative reads and writes before adding indexes, caching or extra storage.

## Email rollout order

Apply WhatsApp migration 084 before email migrations 085–093. Before deployment, verify the target ledger and schema. If a previous draft of the WhatsApp or email migrations was applied under different filenames, reconcile the history before applying the renumbered files. Apply migration 093 before deploying website code that calls the new registration RPC.

The DEV migration automation is maintained on the `dev-to-prod-workflow` branch. See the [email workspace guide](../email-workspace.md) for the DEV email seed, provider setup, and smoke tests.
