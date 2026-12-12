#!/usr/bin/env bash
# The architecture check (step 17): fails any change that crosses a boundary
# in ARCHITECTURE.md. CI runs it on every push (.github/workflows), and you
# can run it yourself: `npm run check:architecture` (or bash scripts/check-architecture.sh).
#
# Each rule is a text search: it looks for the thing the rule forbids, and
# fails, naming the rule, the file and the line, when it finds it outside the
# files the rule allows. Comment lines (starting with //, /* or *) are skipped,
# so explaining a rule in a comment is fine.
#
# What it CANNOT catch (a text search is not a compiler):
# - a forbidden thing written another way: a dynamic import("p" + "g"), a
#   driver reached through a re-export, `env["BETTER_" + "AUTH_SECRET"]`,
#   a key or object name built in a helper that itself takes a raw string;
# - code inside a multi-line string or a comment that doesn't start its line;
# - whether a tool's INPUT schema takes a company or user id: the server is
#   asked that directly in test/architecture/boundaries.test.ts;
# - whether row-level security is really on: the cross-tenant and isolation
#   tests prove that against a real database.
# So it is a tripwire for the common mistake, not a proof. The tests are the
# other half.
#
# It FAILS (never passes quietly) when a folder it checks is missing or a
# search itself errors, because a check that found nothing to read would
# otherwise look like a clean pass.

set -u
cd "$(dirname "$0")/.." || exit 2

failures=0

fail() {
  echo "ARCHITECTURE: $1" >&2
  failures=$((failures + 1))
}

for dir in src widgets scripts; do
  if [ ! -d "$dir" ]; then
    echo "ARCHITECTURE: cannot check: the folder $dir/ is missing (run from the step folder)." >&2
    exit 2
  fi
done
if [ "$(find src -name '*.ts' | wc -l)" -lt 20 ]; then
  echo "ARCHITECTURE: cannot check: src/ has fewer than 20 .ts files, so this is not the server's source." >&2
  exit 2
fi

# search RULE PATTERN ALLOWED_REGEX PATH...
# Lists code lines matching PATTERN (extended regex) in .ts/.tsx files under
# PATH, minus comment lines, minus files whose path matches ALLOWED_REGEX
# (use '^$' to allow none). Each hit is a failure of RULE.
search() {
  local rule="$1" pattern="$2" allowed="$3"
  shift 3
  local out status
  out=$(grep -rnE --include='*.ts' --include='*.tsx' --exclude='widgets.generated.ts' -e "$pattern" "$@" 2>&1)
  status=$?
  if [ "$status" -gt 1 ]; then
    echo "ARCHITECTURE: cannot check $rule: the search failed: $out" >&2
    exit 2
  fi
  [ -z "$out" ] && return 0
  while IFS= read -r hit; do
    local file="${hit%%:*}"
    local rest="${hit#*:}"
    local line="${rest%%:*}"
    local code="${rest#*:}"
    # Skip comment lines.
    if [[ "$code" =~ ^[[:space:]]*(//|/\*|\*) ]]; then continue; fi
    if [[ "$file" =~ $allowed ]]; then continue; fi
    fail "$rule broken at $file:$line: $(echo "$code" | sed -E 's/^[[:space:]]+//' | cut -c1-140)"
  done <<< "$out"
}

# R1. Only the tenant router (src/db.ts) imports the database driver.
#     Tools, resources, widgets and consumers reach Neon through forTenant().
#     (scripts/ and test/ are outside the Worker and use the owner role.)
search "R1 (only src/db.ts imports the database driver)" \
  "(from|import)[[:space:]]*\(?[[:space:]]*[\"'](pg|postgres|@neondatabase/serverless)[\"']|require\([\"']pg[\"']\)" \
  '^src/db\.ts$' src widgets

# R2. Only the tenant router opens or ends a transaction or sets the tenant.
#     A SAVEPOINT inside the router's transaction is allowed (src/imports.ts
#     uses one per CSV row, so one bad row doesn't undo the batch): it can't
#     start a transaction or change the tenant. So the search matches a SQL
#     string that IS "BEGIN", "COMMIT" or "ROLLBACK", not "ROLLBACK TO SAVEPOINT".
search "R2 (only src/db.ts opens or ends a transaction or calls set_config)" \
  "set_config|[\"'\`][[:space:]]*(BEGIN|COMMIT|ROLLBACK|START TRANSACTION|END)[[:space:]]*;?[[:space:]]*[\"'\`]|SET[[:space:]]+(LOCAL[[:space:]]+)?app\.tenant_id" \
  '^src/db\.ts$' src

# R3. Durable Object names come only from tenantObjectName() (src/tenant.ts).
#     Every getByName() call names the object with it, on the same line, and
#     no code makes ids from raw strings.
search "R3 (Durable Object names come from tenantObjectName)" \
  "\.(idFromName|idFromString|newUniqueId)\(" '^$' src
grep_out=$(grep -rnE --include='*.ts' "\.getByName\(" src 2>&1); status=$?
if [ "$status" -gt 1 ]; then echo "ARCHITECTURE: cannot check R3: $grep_out" >&2; exit 2; fi
while IFS= read -r hit; do
  [ -z "$hit" ] && continue
  code="${hit#*:}"; code="${code#*:}"
  if [[ "$code" =~ ^[[:space:]]*(//|/\*|\*) ]]; then continue; fi
  if [[ "$code" != *"tenantObjectName("* ]]; then
    fail "R3 (Durable Object names come from tenantObjectName) broken at ${hit%%:*}: getByName() without tenantObjectName()"
  fi
done <<< "$grep_out"

# R4. KV keys are built only by the tenant helpers: only src/settings.ts
#     touches the CONFIG namespace (with tenantKey), and no other file writes
#     an "org:..." key or name by hand.
search "R4 (only src/settings.ts uses the KV namespace)" \
  "env\.CONFIG\b" '^src/settings\.ts$' src
search "R4 (keys and object names start with the company only via src/tenant.ts)" \
  "[\"'\`]org:" '^src/tenant\.ts$' src

# R5. Secrets are read from env in one place each: BETTER_AUTH_SECRET in
#     src/auth.ts, REQUEST_STATE_SECRET in src/index.ts (handed to the
#     confirmation codec). No other file reads any *SECRET binding.
search "R5 (secrets are read from env only in src/auth.ts and src/index.ts)" \
  "env\.[A-Z_]*SECRET\b" '^src/(auth|index)\.ts$' src

# R6. Folders: the Worker (src/) never imports scripts/, test/ or widgets/
#     source; widgets/ never import Worker code (only the built
#     src/widgets.generated.ts, for the preview page).
search "R6 (src/ imports nothing from scripts/, test/ or widgets/)" \
  "from[[:space:]]+[\"']\.\./(scripts|test|widgets)/" '^$' src
# (the one allowed import, widgets/preview/host.ts -> src/widgets.generated.ts,
#  is a built file, so it is listed here by name)
widget_imports=$(grep -rnE --include='*.ts' --include='*.tsx' "from[[:space:]]+[\"'](\.\./)+src/" widgets 2>&1 | grep -v "src/widgets\.generated\.ts" || true)
[ -n "$widget_imports" ] && fail "R6 (widgets/ import no Worker code) broken at ${widget_imports%%:*}"

# R7. Logs and traces: only src/observability.ts opens custom spans.
search "R7 (only src/observability.ts opens trace spans)" \
  "\btracing\.(enterSpan|startActiveSpan|startSpan)\(" '^src/observability\.ts$' src

if [ "$failures" -gt 0 ]; then
  echo "ARCHITECTURE: $failures boundary crossing(s). Fix the code, or propose a rule change in its own commit (ARCHITECTURE.md)." >&2
  exit 1
fi
echo "ARCHITECTURE: all 7 rules hold (R1 to R7). Not checked here: tool input schemas (test/architecture) and row-level security (the isolation tests)."
