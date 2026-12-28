#!/usr/bin/env bash
# Step 17 Architecture Boundary Checker
#
# Enforces the structural rules documented in ARCHITECTURE.md:
#   1. Required directories (src, widgets, test, scripts) and docs (ARCHITECTURE.md, OBSERVABILITY.md, SECURITY.md) exist.
#   2. No cross-step imports (../step-* or step-NN-*) in src/, widgets/, scripts/, or test/.
#   3. Only src/db.ts may import the `pg` database driver.
#   4. Only src/db.ts may call `set_config` for `app.tenant_id`.
#   5. Only src/user-state.ts may call `idFromName` on Durable Object namespaces.
#   6. widgets/ must not import from src/, pg, cloudflare:workers, or @better-auth/*.
#   7. Tool input schemas must not declare `orgId` or `userId` fields.
#
# What this script CANNOT catch:
#   - Dynamic runtime imports, `eval`, or obfuscated/computed module specifiers.
#   - Semantic authorization bugs, missing scope checks, or incorrect Postgres RLS policies in Neon.
#   - Model tool-selection regressions caused by ambiguous tool descriptions (covered by npm run evals).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="${1:-$(cd "$SCRIPT_DIR/.." && pwd)}"

if [ ! -d "$ROOT_DIR" ]; then
  echo "[FAIL] Target directory does not exist: $ROOT_DIR" >&2
  exit 1
fi

FAILURES=0

fail_rule() {
  local rule="$1"
  local detail="$2"
  echo "[FAIL] $rule: $detail" >&2
  FAILURES=$((FAILURES + 1))
}

pass_rule() {
  local rule="$1"
  echo "[PASS] $rule"
}

# Run grep safely under `set -e`: exit 0 = matches found, exit 1 = no matches, >=2 = real error.
run_grep() {
  local rc=0
  grep "$@" || rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "[FAIL] Search command failed with exit code $rc: grep $*" >&2
    exit "$rc"
  fi
  return 0
}

# Strip single-line `//` comments and JSDoc `* ` lines before pattern matching to avoid doc/comment false positives.
scan_code_matches() {
  local pattern="$1"
  shift
  local file
  for file in "$@"; do
    [ -f "$file" ] || continue
    awk -v pat="$pattern" '
      /^[[:space:]]*(\/\/|\*|\*\/|\/\*)/ { next }
      $0 ~ pat { printf "%s:%d:%s\n", FILENAME, NR, $0 }
    ' "$file"
  done
}

# 1. Required directories and documentation
missing_items=()
for dir in src widgets test scripts; do
  [ -d "$ROOT_DIR/$dir" ] || missing_items+=("$dir/")
done
for doc in ARCHITECTURE.md OBSERVABILITY.md SECURITY.md; do
  [ -f "$ROOT_DIR/$doc" ] || missing_items+=("$doc")
done
if [ "${#missing_items[@]}" -gt 0 ]; then
  fail_rule "Required structure" "Missing required paths: ${missing_items[*]}"
else
  pass_rule "Required structure (src, widgets, test, scripts, ARCHITECTURE.md, OBSERVABILITY.md, SECURITY.md)"
fi

# Collect source files (excluding generated artifacts and node_modules)
SRC_FILES=()
if [ -d "$ROOT_DIR/src" ]; then
  while IFS= read -r -d '' f; do SRC_FILES+=("$f"); done < <(find "$ROOT_DIR/src" -type f \( -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.mjs" \) -print0)
fi

WIDGET_FILES=()
if [ -d "$ROOT_DIR/widgets" ]; then
  while IFS= read -r -d '' f; do WIDGET_FILES+=("$f"); done < <(find "$ROOT_DIR/widgets" -type f \( -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.mjs" \) -print0)
fi

TEST_SCRIPT_FILES=()
for d in test scripts; do
  if [ -d "$ROOT_DIR/$d" ]; then
    while IFS= read -r -d '' f; do
      # Skip the checker's own test fixture definitions
      case "$f" in
        */test/architecture.node-test.mjs|*/scripts/check-architecture.sh) continue ;;
      esac
      TEST_SCRIPT_FILES+=("$f")
    done < <(find "$ROOT_DIR/$d" -type f \( -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.mjs" \) -print0)
  fi
done

# 2. No cross-step imports or references in code
CROSS_STEP_MATCHES="$(scan_code_matches '(from|import|require)[[:space:](]+.*step-[0-9]{2}-' "${SRC_FILES[@]}" "${WIDGET_FILES[@]}" "${TEST_SCRIPT_FILES[@]}")"
if [ -n "$CROSS_STEP_MATCHES" ]; then
  fail_rule "No cross-step imports" "$CROSS_STEP_MATCHES"
else
  pass_rule "No cross-step imports"
fi

# 3. Database driver (`pg`) only imported in src/db.ts
PG_MATCHES=""
for f in "${SRC_FILES[@]}"; do
  [ "$f" = "$ROOT_DIR/src/db.ts" ] && continue
  m="$(scan_code_matches '(from|import|require)[[:space:](]+["'\'']pg["'\'']' "$f")"
  if [ -n "$m" ]; then
    PG_MATCHES="${PG_MATCHES}${m}"$'\n'
  fi
done
if [ -n "$PG_MATCHES" ]; then
  fail_rule "Database driver boundary (src/db.ts only)" "$PG_MATCHES"
else
  pass_rule "Database driver boundary (only src/db.ts imports pg)"
fi

# 4. `set_config` only called in src/db.ts
SET_CONFIG_MATCHES=""
for f in "${SRC_FILES[@]}"; do
  [ "$f" = "$ROOT_DIR/src/db.ts" ] && continue
  m="$(scan_code_matches 'set_config[[:space:]]*[(]' "$f")"
  if [ -n "$m" ]; then
    SET_CONFIG_MATCHES="${SET_CONFIG_MATCHES}${m}"$'\n'
  fi
done
if [ -n "$SET_CONFIG_MATCHES" ]; then
  fail_rule "Tenant transaction boundary (src/db.ts only)" "$SET_CONFIG_MATCHES"
else
  pass_rule "Tenant transaction boundary (only src/db.ts calls set_config)"
fi

# 5. Durable Object `idFromName` only called in src/user-state.ts
DO_NAME_MATCHES=""
for f in "${SRC_FILES[@]}"; do
  [ "$f" = "$ROOT_DIR/src/user-state.ts" ] && continue
  m="$(scan_code_matches '[.]idFromName[[:space:]]*[(]' "$f")"
  if [ -n "$m" ]; then
    DO_NAME_MATCHES="${DO_NAME_MATCHES}${m}"$'\n'
  fi
done
if [ -n "$DO_NAME_MATCHES" ]; then
  fail_rule "Durable Object naming boundary (src/user-state.ts only)" "$DO_NAME_MATCHES"
else
  pass_rule "Durable Object naming boundary (only src/user-state.ts calls idFromName)"
fi

# 6. Widget isolation: widgets/ must not import src/, pg, cloudflare:workers, or @better-auth/*
WIDGET_IMPORT_MATCHES="$(scan_code_matches '(from|import|require)[[:space:](]+["'\'']([.][.]/src/|pg|cloudflare:workers|@better-auth/)' "${WIDGET_FILES[@]}")"
if [ -n "$WIDGET_IMPORT_MATCHES" ]; then
  fail_rule "Widget isolation" "$WIDGET_IMPORT_MATCHES"
else
  pass_rule "Widget isolation (widgets/ free of server, db, and auth imports)"
fi

# 7. Tool input schemas must not accept client-supplied orgId or userId
# Inspect *InputSchema definitions in src/server.ts, src/sales-queries.ts, src/company.ts, src/events.ts, src/imports.ts
TOOL_INPUT_LEAK=""
for f in "$ROOT_DIR/src/server.ts" "$ROOT_DIR/src/sales-queries.ts" "$ROOT_DIR/src/company.ts" "$ROOT_DIR/src/events.ts" "$ROOT_DIR/src/imports.ts"; do
  [ -f "$f" ] || continue
  m="$(awk '
    /InputSchema[[:space:]]*=/ { in_schema=1 }
    in_schema && /^[[:space:]]*(orgId|userId)[[:space:]]*:[[:space:]]*z[.]/ { printf "%s:%d:%s\n", FILENAME, NR, $0 }
    in_schema && /\)[[:space:]]*(\.strict\(\))?[[:space:]]*;[[:space:]]*$/ { in_schema=0 }
    in_schema && /^[[:space:]]*\}[)]*[[:space:]]*$/ { in_schema=0 }
  ' "$f")"
  if [ -n "$m" ]; then
    TOOL_INPUT_LEAK="${TOOL_INPUT_LEAK}${m}"$'\n'
  fi
done
if [ -n "$TOOL_INPUT_LEAK" ]; then
  fail_rule "Tool input schema boundary (no orgId/userId inputs)" "$TOOL_INPUT_LEAK"
else
  pass_rule "Tool input schema boundary (no orgId/userId in tool input schemas)"
fi

if [ "$FAILURES" -gt 0 ]; then
  echo "Architecture check FAILED with $FAILURES violation(s)." >&2
  exit 1
fi

echo "Architecture check PASSED (all rules satisfied)."
