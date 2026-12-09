# DEV migration and production promotion


DEV uses Supabase project `ctxugrkzpzyuwfezsmdz`. The DEV Vercel project deploys the `dev` branch. Merge and push the application only after schema verification, since Vercel can start a build from the push. Keep production credentials and deployment settings in the separate production project.

1. Establish what DEV actually has. Run `PGSERVICE=wmcc-dev psql -X -f supabase/checks/dev-migration-preflight.sql` through a direct PostgreSQL or session-pooler connection. The check refuses other project hosts and reads catalog and migration history only. REST 404 responses do not distinguish missing schema objects from an API exposure issue. An application API key does not replace database migration access.
2. Choose the baseline from the catalog and ledger. If DEV already has the original app schema, compare its tables, functions, triggers, RLS policies, and storage configuration with the intended release baseline. If the schema is empty, start with [000](../../supabase/migrations/000_app_baseline.sql) and review the fresh-bootstrap section below before applying the historical chain. A verified schema-only snapshot is an alternative when the existing hosted schema contains app objects or permissions that Git does not capture. Keep production rows, users, secrets and provider jobs out of the baseline.
3. Reconcile history only after proving equivalence. Use `supabase migration list` with an explicitly targeted DEV connection. If the original SQL was run manually, record a migration as applied only after verifying its effects. Do not run a blanket repair or restart from 001 on a blank project. Preserve the shipped migration versions and put fixes in new migrations. [Supabase migration history and repair](https://supabase.com/docs/guides/deployment/database-migrations)
4. Rehearse the exact pending range and take a DEV snapshot. Once the ledger matches the catalog, use `supabase db push --dry-run` against the explicit DEV target. Apply only the reviewed pending range in order. Keep database-only credentials in the approved secret store. [Supabase CLI dry run](https://supabase.com/docs/reference/cli/supabase-db-push)
5. Re-run the preflight and verify the deployed dashboard against the updated DEV schema. Review production rollout separately.

### Fresh bootstrap and CLI automation

`000_app_baseline.sql` reconstructs the pre-001 app tables from the repository's historical schema fixture and current table consumers. It creates no Auth or Storage objects and relies on managed Supabase roles. It enables RLS and leaves browser access to the later policies. Verify the reconstructed app schema against the original database when direct access is available. Apply 000 only to a fresh target. For an existing environment, reconcile the ledger after confirming that the equivalent objects are already present.

A disposable PostgreSQL replay passed 000, 001 and 002. The unmodified fresh chain stopped at 003. The same rehearsal reached the then-current migration head with the following isolated compatibility steps, which reproduce the earlier repository test harness:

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

Production pull requests to `main` must originate from this repository’s `dev` branch.
