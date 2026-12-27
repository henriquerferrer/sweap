#!/usr/bin/env bash
# ci-status.sh — one CI job's status block, written to the job's step summary.
# Scaffolded by sweap: /sweap:init creates it whenever it is absent, and never
# overwrites it, so the file is this project's to change.
#
#   bash .github/scripts/ci-status.sh <job-name> <status>   # status = ${{ job.status }}
#
# Prints a short markdown heading and the JSON block documented in CLAUDE.md's
# CI section, so an agent can read a run's result without scraping logs:
#   {"job", "status", "annotations", "repro", "next_action"}
# `annotations` is empty here. A project whose lint or test tool writes a
# machine-readable report can fill it in ({file, line, level, message} each).
#
# It runs under `if: always()` in every job, so it must never turn a green job
# red: no `set -e`, jq is optional (the JSON is built by hand without it), and
# it always exits 0.
set -uo pipefail

job="${1:-unknown-job}"
status="${2:-unknown}"

repro="just ci-replay $job"
case "$status" in
  success) next_action="Nothing to do." ;;
  *)       next_action="Run \`$repro\` locally to reproduce this job." ;;
esac

json_string() { # a JSON string literal for $1: backslash, quote and control characters escaped
  local s="$1"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"; s="${s//$'\r'/\\r}"; s="${s//$'\t'/\\t}"
  printf '"%s"' "$s"
}

printf '## CI status: %s\n\n**Result:** %s\n\n```json\n' "$job" "$status"
if command -v jq >/dev/null 2>&1 && jq -nc \
    --arg job "$job" \
    --arg status "$status" \
    --argjson annotations '[]' \
    --arg repro "$repro" \
    --arg next_action "$next_action" \
    '{job: $job, status: $status, annotations: $annotations, repro: $repro, next_action: $next_action}'; then
  :
else
  printf '{"job":%s,"status":%s,"annotations":[],"repro":%s,"next_action":%s}\n' \
    "$(json_string "$job")" "$(json_string "$status")" "$(json_string "$repro")" "$(json_string "$next_action")"
fi
printf '```\n'
exit 0
