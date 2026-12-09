#!/usr/bin/env bash
# Build a temporary Supabase CLI workspace for a verified empty DEV database.
set -euo pipefail

repo_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
bootstrap_dir=$(mktemp -d "${TMPDIR:-/tmp}/wmcc-dev-migrations.XXXXXX")
trap 'rm -rf -- "$bootstrap_dir"' EXIT
mkdir -p "$bootstrap_dir/supabase/migrations"
cp "$repo_dir"/supabase/migrations/*.sql "$bootstrap_dir/supabase/migrations/"

python3 - "$bootstrap_dir/supabase/migrations" <<'PY'
from pathlib import Path
import sys

migrations = Path(sys.argv[1])

def patch(version, marker, prefix):
    path, = migrations.glob(f"{version}_*.sql")
    contents = path.read_text()
    if contents.count(marker) != 1:
        raise SystemExit(f"{path.name}: unexpected contents; review bootstrap compatibility")
    path.write_text(contents.replace(marker, prefix + marker, 1))

patch(
    "003", "ALTER TYPE post_status RENAME TO post_status_old;",
    "ALTER TABLE scheduled_posts ALTER COLUMN status DROP DEFAULT;\n"
    "DROP INDEX IF EXISTS idx_sp_retry;\n\n",
)
patch(
    "006", "DROP TYPE platform_type_old;",
    "ALTER TABLE post_logs ALTER COLUMN platform TYPE platform_type\n"
    "  USING platform::text::platform_type;\n\n",
)
patch(
    "032", "LOCK TABLE social_campaigns, social_posts, social_post_variants, social_deliveries,",
    "ALTER TABLE public.audit_logs ALTER COLUMN entity_id TYPE text;\n\n",
)
PY

trap - EXIT
printf '%s\n' "$bootstrap_dir"
