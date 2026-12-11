#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

tmp="${TMPDIR:-/tmp}"
failed=()
logs=()

cleanup() {
  [ "${#logs[@]}" -eq 0 ] || rm -f "${logs[@]}"
}
trap cleanup EXIT

section() {
  printf '\n=== %s ===\n' "$1"
}

record() {
  [ "$2" -eq 0 ] || failed+=("$1 (exit $2)")
}

run_step() {
  local name=$1
  shift
  section "$name"
  local code=0
  "$@" || code=$?
  record "$name" "$code"
}

section 'build'
code=0
bun run build || code=$?
if [ "$code" -ne 0 ]; then
  printf '\nverify: FAILED — build exited %s\n' "$code"
  exit 1
fi

run_step 'check' bun run check

export PAGE_TEST_PORT="${PAGE_TEST_PORT:-$((41000 + ($$ % 900)))}"
export COLLECTOR_TEST_PORT="${COLLECTOR_TEST_PORT:-$((43000 + ($$ % 900)))}"

suites=(price collector page recording recording-store)
codes=()
pids=()
for name in "${suites[@]}"; do
  log="$tmp/token-meter-$name-$$.log"
  logs+=("$log")
  node "scripts/$name-test.mjs" >"$log" 2>&1 &
  pids+=("$!")
done
for pid in "${pids[@]}"; do
  code=0
  wait "$pid" || code=$?
  codes+=("$code")
done

for index in "${!suites[@]}"; do
  name="${suites[$index]}"
  section "$name"
  cat "$tmp/token-meter-$name-$$.log"
  record "$name" "${codes[$index]}"
done

run_step 'secret-scan' bash scripts/secret-scan.sh
run_step 'secret-scan-test' bash scripts/secret-scan-test.sh
run_step 'check-changelog' bash scripts/check-changelog.sh

if [ "${#failed[@]}" -ne 0 ]; then
  printf '\nverify: FAILED\n'
  for entry in "${failed[@]}"; do
    printf '  - %s\n' "$entry"
  done
  exit 1
fi

printf '\nverify: every step passed\n'
