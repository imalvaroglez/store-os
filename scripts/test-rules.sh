#!/usr/bin/env bash
# The manifest runner is the main branch gate. It executes each declared
# suite in an isolated emulator process and rejects missing or undeclared files.
set -Eeu -o pipefail

# The manifest is the single required-suite inventory. Validation checks the
# composed checkout before any emulator is started and fails on drift.
# Keep one emulator process per file: shared emulator state made test order
# dependent in the 2026-11-03 #166 incident.
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "$script_dir/.." && pwd)"
manifest_list="$(mktemp)"
trap 'rm -f "$manifest_list"' EXIT
node "$script_dir/rules-test-manifest.mjs" --list > "$manifest_list"

executed=0
guard_integration_executed=false
current_suite=""
run_suite() {
  local runner="$1"
  local file="$2"
  current_suite="$file"
  printf 'RUN REQUIRED RULES SUITE [%s] %s\n' "$runner" "$file"
  case "$runner" in
    firestore)
      local command="npx vitest run --no-file-parallelism $file"
      if [ "$guard_integration_executed" = false ]; then
        command="$command && node scripts/firebase-emulator-guard.integration.mjs"
        guard_integration_executed=true
      fi
      firebase emulators:exec --project store-os-dev --config "$repo_root/firebase.emulator.json" --only firestore \
        "scripts/run-emulator-test.sh firestore sh -c '$command'"
      ;;
    functions)
      STORE_OS_DIAGNOSTICS_ENABLED=true firebase emulators:exec --project store-os-dev --config "$repo_root/firebase.emulator.json" --only auth,firestore,functions \
        "scripts/run-emulator-test.sh auth,firestore,functions npx vitest run --no-file-parallelism $file"
      ;;
    functions-node)
      firebase emulators:exec --project store-os-dev --config "$repo_root/firebase.emulator.json" --only firestore \
        "scripts/run-emulator-test.sh firestore node --test $file"
      ;;
    storage)
      firebase emulators:exec --project store-os-dev --config "$repo_root/firebase.emulator.json" --only storage \
        "scripts/run-emulator-test.sh storage npx vitest run --no-file-parallelism $file"
      ;;
    *)
      printf 'Unsupported runner in validated manifest: %s\n' "$runner" >&2
      return 2
      ;;
  esac
  executed=$((executed + 1))
}
on_failure() {
  local status=$?
  printf 'RULES SUITE FAILURE: %s (exit %s)\n' "${current_suite:-manifest validation}" "$status" >&2
  exit "$status"
}
trap on_failure ERR

if grep -q '^functions[[:space:]]' "$manifest_list" && [ ! -d "$repo_root/functions/node_modules" ]; then
  npm --prefix "$repo_root/functions" ci --silent
fi

while IFS=$'\t' read -r runner file <&3; do
  [ -n "$runner" ] || continue
  run_suite "$runner" "$file"
done 3< "$manifest_list"

trap - ERR
expected="$(wc -l < "$manifest_list" | tr -d ' ')"
if [ "$executed" -ne "$expected" ]; then
  printf 'RULES SUITE COUNT MISMATCH: %s/%s mandatory suites executed.\n' "$executed" "$expected" >&2
  exit 1
fi
printf 'RULES SUITES COMPLETE: %s/%s mandatory suites executed successfully.\n' "$executed" "$expected"
