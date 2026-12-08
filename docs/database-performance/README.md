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

## DEV migration baseline and release order

DEV uses Supabase project `ctxugrkzpzyuwfezsmdz`. The DEV Vercel project deploys the `dev` branch. Merge and push the application only after schema verification, since Vercel can start a build from the push. Keep production credentials and deployment settings in the separate production project.

1. Establish what DEV actually has. Run `PGSERVICE=wmcc-dev psql -X -f supabase/checks/dev-migration-preflight.sql` through a direct PostgreSQL or session-pooler connection. The check refuses other project hosts and reads catalog and migration history only. REST 404 responses do not distinguish missing schema objects from an API exposure issue. An application API key does not replace database migration access.
2. Choose the baseline from the catalog and ledger. If DEV already has the original app schema, compare its tables, functions, triggers, RLS policies, and storage configuration with the intended release baseline. If the schema is empty, start with [000](../../supabase/migrations/000_app_baseline.sql) and review the fresh-bootstrap section below before applying the historical chain. A verified schema-only snapshot is an alternative when the existing hosted schema contains app objects or permissions that Git does not capture. Keep production rows, users, secrets and provider jobs out of the baseline.
3. Reconcile history only after proving equivalence. Use `supabase migration list` with an explicitly targeted DEV connection. If the original SQL was run manually, record a migration as applied only after verifying its effects. Do not run a blanket repair or restart from 001 on a blank project. Preserve the shipped migration versions and put fixes in new migrations. [Supabase migration history and repair](https://supabase.com/docs/guides/deployment/database-migrations)
4. Rehearse the exact pending range and take a DEV snapshot. Once the ledger matches the catalog, use `supabase db push --dry-run` against the explicit DEV target. Apply only the reviewed pending range in order. Merge and apply the WhatsApp migration 093 before the email rollout 094–102. If DEV is earlier than 083, account for the intervening dashboard migrations first. If the ledger contains a draft email version from 084–092, reconcile the migration history and schema before applying the renumbered files. Keep database-only credentials in the approved secret store. [Supabase CLI dry run](https://supabase.com/docs/reference/cli/supabase-db-push)
5. Re-run the preflight, then apply the separate [DEV seed](../../supabase/seeds/email-dev.sql) with sending paused. Deploy `dev` and verify login, dashboard reads, and registration listing. Verify the generation and delivery routes and signed webhook against the isolated provider account using only the approved inboxes. Deploy any website change that calls the new registration RPC after 102 is applied. Production receives a separately reviewed rollout after DEV passes. Prefer an app rollback and a forward corrective database migration for additive schema changes.

### Fresh bootstrap and CLI automation

`000_app_baseline.sql` reconstructs the pre-001 app tables from the repository's historical schema fixture and current table consumers. It creates no Auth or Storage objects and relies on managed Supabase roles. It enables RLS and leaves browser access to the later policies. Verify the reconstructed app schema against the original database when direct access is available. Apply 000 only to a fresh target. For an existing environment, reconcile the ledger after confirming that the equivalent objects are already present.

A disposable PostgreSQL replay passed 000, 001 and 002. The unmodified fresh chain stopped at 003. The same rehearsal reached 102 with the following isolated compatibility steps, which reproduce the earlier repository test harness:

| Migration | Fresh-bootstrap compatibility |
| --- | --- |
| 003 | Drop the default on `scheduled_posts.status` and the old `idx_sp_retry` before changing the enum. The migration rebuilds the retry index. |
| 006 | Convert `post_logs.platform` to the replacement enum before dropping `platform_type_old`. |
| 032 | Convert `audit_logs.entity_id` to text before applying the consolidation migration. |

These are one-time empty-database steps to review and verify. Keep the historical migration files intact. Before updating DEV, rehearse them on a fresh Supabase-compatible target with managed Auth and Storage, compare the resulting schema to the expected app catalog, then restore the verified schema-only baseline into empty DEV or repeat the reviewed bootstrap there. Establish the Supabase migration ledger only after verifying which versions the resulting schema represents. Keep the DEV seed separate and do not run it in an automatic release job.

Once DEV's ledger matches Git, use an explicitly DEV-linked worktree for routine releases:

```sh
supabase migration list --remote
supabase db push --remote --dry-run
supabase db push --remote
```

Review the dry-run list before the apply. The [DEV workflow](../../.github/workflows/dev-build-migrations.yml) builds and tests pull requests targeting `dev`. A push to `dev`, including a merge or direct push, runs migrations after the build passes. In GitHub, create the `dev` environment with the `DEV_DATABASE_URL` environment secret. Use the DEV Supabase Session pooler URI on port 5432, with the password URL-encoded and `?sslmode=require` (or `verify-full`) appended. Limit environment deployments to `dev`. To review the first fresh bootstrap before release, require approval for that environment. The build job uses fixture API settings and has no database secret.

The migration job serializes runs, validates the project identity, and checks that the applied ledger is an exact prefix of Git. It selects the compatibility bundle for the initial bootstrap and uses the repository migrations once the compatibility versions are recorded. It runs a dry run, applies, and verifies the final ledger. An unexplained nonempty schema or divergent history stops the job. The workflow does not seed or deploy Vercel. That project's independent Git integration can otherwise deploy before the migrations pass. For the first schema-dependent rollout, deploy the Vercel build after this job succeeds. [Supabase deployment and automation guide](https://supabase.com/docs/guides/deployment/database-migrations)

For the one-time empty DEV bootstrap, `bash scripts/prepare-dev-migration-bootstrap.sh` creates a temporary CLI workspace and prints its path. The three compatibility edits are applied to copies with the original migration version numbers. Before using it, confirm the DEV catalog and migration ledger with the read-only preflight. Initialize and link the temporary workspace to project `ctxugrkzpzyuwfezsmdz`, then review a CLI dry run. Keep the application and provider delivery paused until the database checks pass. After the bootstrap, verify the ledger against the repository and use the ordinary repo migrations for subsequent releases. The temporary bundle is for a verified empty DEV database only.
