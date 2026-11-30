#!/usr/bin/env bash
set -euo pipefail
psql_cmd=(psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "${WMCC_CI_PORT:-5432}" -U postgres -d wmcc_ci)
"${psql_cmd[@]}" -f supabase/tests/bootstrap.sql
for migration in supabase/migrations/*.sql; do
  case "${migration##*/}" in
    003_*) "${psql_cmd[@]}" -c 'ALTER TABLE scheduled_posts ALTER COLUMN status DROP DEFAULT; DROP INDEX IF EXISTS idx_sp_retry;' ;;
    032_*) "${psql_cmd[@]}" -c 'ALTER TABLE audit_logs ALTER COLUMN entity_id TYPE text;' ;;
  esac
  if [[ ${migration##*/} == 006_* ]]; then
    sed '/^DROP TYPE platform_type_old;/i ALTER TABLE post_logs ALTER COLUMN platform TYPE platform_type USING platform::text::platform_type;' "$migration" | "${psql_cmd[@]}"
  else
    "${psql_cmd[@]}" -f "$migration"
  fi
done
"${psql_cmd[@]}" -f supabase/tests/database_performance.sql
