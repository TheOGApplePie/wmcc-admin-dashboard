#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$repo_dir"

# Supabase's pooler uses a shared hostname. Its username identifies the project.
# Reject query parameters that could override libpq's validated connection fields.
node --input-type=module <<'JS'
const project = "ctxugrkzpzyuwfezsmdz";
let target;
try {
  target = new URL(process.env.DEV_DATABASE_URL ?? "");
} catch {
  throw new Error("Set the DEV_DATABASE_URL environment secret to the DEV PostgreSQL URI.");
}
const direct = target.hostname === `db.${project}.supabase.co` && target.username === "postgres";
const pooler = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(target.hostname) && target.username === `postgres.${project}`;
const ssl = [...target.searchParams];
if (!["postgres:", "postgresql:"].includes(target.protocol) ||
    (!direct && !pooler) || target.pathname !== "/postgres" || !target.password ||
    !["", "5432"].includes(target.port) || target.hash ||
    ssl.length !== 1 || ssl[0][0] !== "sslmode" || !["require", "verify-full"].includes(ssl[0][1])) {
  throw new Error("Expected the WMCC DEV direct or session-pooler PostgreSQL URI with sslmode=require or verify-full.");
}
JS

export PGCONNECT_TIMEOUT=10
psql_cmd=(psql -X -w -qAt -v ON_ERROR_STOP=1 --dbname="$DEV_DATABASE_URL")
"${psql_cmd[@]}" -f supabase/checks/dev-migration-preflight.sql

catalog=$("${psql_cmd[@]}" <<'SQL'
BEGIN READ ONLY;
SELECT CASE WHEN to_regclass('auth.users') IS NOT NULL AND to_regclass('storage.buckets') IS NOT NULL
 THEN 'managed' ELSE 'missing' END;
SELECT CASE WHEN EXISTS (
 SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f','S')
) THEN 'populated' ELSE 'empty' END;
SELECT to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS has_history \gset
\if :has_history
  SELECT version FROM supabase_migrations.schema_migrations ORDER BY version;
\endif
ROLLBACK;
SQL
)

{
  read -r managed
  read -r schema
  applied=()
  while IFS= read -r version; do
    applied+=("$version")
  done
} <<< "$catalog"

if [[ "$managed" != managed ]]; then
  echo 'DEV managed Auth or Storage is missing. Review the project before migrating.' >&2
  exit 1
fi

files=(supabase/migrations/*.sql)
if (( ${#applied[@]} > ${#files[@]} )); then
  echo 'DEV has more migration versions than this checkout.' >&2
  exit 1
fi
for ((index=0; index<${#applied[@]}; index++)); do
  file=${files[index]##*/}
  if [[ "${applied[index]}" != "${file%%_*}" ]]; then
    echo 'DEV history is not an exact prefix of the repository. Review it before applying migrations.' >&2
    exit 1
  fi
done

if (( ${#applied[@]} == 0 )); then
  if [[ "$schema" != empty ]]; then
    echo 'DEV already has public objects without migration history. Reconcile the baseline first.' >&2
    exit 1
  fi
elif [[ "$schema" != populated ]]; then
  echo 'DEV has migration history without the application schema. Review it before migrating.' >&2
  exit 1
fi

if (( ${#applied[@]} == ${#files[@]} )); then
  echo 'DEV is already at the repository migration head.'
  exit 0
fi

workdir="$repo_dir"
if [[ " ${applied[*]-} " != *" 032 "* ]]; then
  workdir=$(bash scripts/prepare-dev-migration-bootstrap.sh)
  trap 'rm -rf -- "$workdir"' EXIT
fi

supabase db push --workdir "$workdir" --db-url "$DEV_DATABASE_URL" --dry-run
supabase db push --workdir "$workdir" --db-url "$DEV_DATABASE_URL" --yes
expected=$(for file in "${files[@]}"; do name=${file##*/}; printf '%s\n' "${name%%_*}"; done)
actual=$("${psql_cmd[@]}" -c 'SELECT version FROM supabase_migrations.schema_migrations ORDER BY version')
if [[ "$actual" != "$expected" ]]; then
  echo 'DEV migration history does not match this checkout after the apply.' >&2
  exit 1
fi
"${psql_cmd[@]}" -f supabase/checks/dev-migration-preflight.sql
