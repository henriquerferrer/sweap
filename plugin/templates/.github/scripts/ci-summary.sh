#!/usr/bin/env bash
# ci-summary.sh — the run-level CI summary: every job of this run and its result.
# Scaffolded by sweap: /sweap:init creates it whenever it is absent, and never
# overwrites it, so the file is this project's to change.
#
#   bash .github/scripts/ci-summary.sh >> "$GITHUB_STEP_SUMMARY"
#
# Reads the run's jobs with `gh api`, so the step needs GH_TOKEN and the job
# needs `actions: read` (the template's ci-status job sets both). It never fails
# the job: a missing gh or token prints a note instead, because the gate is the
# next step's needs.*.result check, not this summary.
set -uo pipefail

echo "## CI summary"
echo
if ! command -v gh >/dev/null 2>&1; then
  echo "(gh is not installed on this runner, so the run-level summary was skipped)"
  exit 0
fi
if ! command -v jq >/dev/null 2>&1; then
  echo "(jq is not installed on this runner, so the run-level summary was skipped)"
  exit 0
fi
if [ -z "${GITHUB_RUN_ID:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ]; then
  echo "(GITHUB_RUN_ID or GITHUB_REPOSITORY is unset, so there is no run to summarize)"
  exit 0
fi

jobs_json="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" 2>/dev/null)" || jobs_json=""
if [ -z "$jobs_json" ]; then
  echo "(gh api could not list this run's jobs: check GH_TOKEN and the job's actions: read permission)"
  exit 0
fi

echo "| Job | Result |"
echo "|---|---|"
printf '%s' "$jobs_json" | jq -r '.jobs[] | "| \(.name) | \(.conclusion // .status) |"'
echo
echo '```json'
printf '%s' "$jobs_json" | jq -c '[.jobs[] | {name, status, conclusion}]'
echo '```'
exit 0
