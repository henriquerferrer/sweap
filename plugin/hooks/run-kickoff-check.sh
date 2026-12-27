#!/usr/bin/env bash
#
# run-kickoff-check.sh — PreToolUse(Workflow) hook: a fresh launch of sweap's
# run workflow does not start while the project's setup has a FAIL.
#
# The owner's rule (2026-12-27): setup and the flow are code, mandatory and
# deterministic. `sweap-setup check` states every setup fact; this hook is the
# point where that statement binds. A Workflow-tool launch of the run workflow
# is refused when `sweap-setup check --offline` prints a FAIL line, with those
# lines and the next step as the reason.
#
# Witnessed 2026-12-27 (claude -p, Claude Code 2.1.358, auto mode): a deny from
# a PreToolUse hook on `Workflow` stops the launch, the script does not run, and
# the model reads "PreToolUse:Workflow hook error: <reason>".
#
# WHICH LAUNCHES ARE THE RUN. The Workflow tool takes a `name`, a `scriptPath`
# or an inline `script`. A call is the run when its name is `sweap:run` (or bare
# `run`), or when the file at `scriptPath` or the inline `script` declares
# `meta` with `name: 'run'` (run.js's own meta block). No path guess is used.
# A `/sweap:run` the human types reaches this hook too: the harness turns the
# slash command into a model-issued Workflow call (`name: "<plugin>:<workflow>"`),
# probed 2026-12-27 with claude -p 2.1.358 and a one-line probe plugin.
#
# FIRST LAUNCH VERSUS RELAUNCH. sweap continues a stopped run with a FRESH launch
# with the same args, never a journal resume, so a relaunch passes through here
# too. When this hook lets a launch through on a check that finished, it records
# the run's key under <git-common-dir>/sweap/runs-started/ (the milestone from
# the args; for a batch with no milestone, `batch-<checksum of the sorted ids>`).
# A later launch with a recorded key is refused only on an [agent] FAIL (or an
# untagged one): an [owner] FAIL is let through with a warning to the human, so
# a release that adds an owner-only fact cannot strand an unattended relaunch
# mid-milestone. A first launch is refused on any FAIL.
#
# WHAT IT NEVER REFUSES
# - A call that carries `resumeFromRunId` (a journal resume). The deny reason
#   does not mention it on purpose: it is not a route around a refusal.
# - Any other workflow. The milestone-audit workflow is deliberately left alone:
#   it reads the merged default branch and is how audit debt is discharged, and
#   none of the setup facts bear on it. The product check likewise.
# - A project that is not a sweap project (no `## sweap config` heading in the
#   top-level CLAUDE.md). The project is $CLAUDE_PROJECT_DIR, falling back to the
#   payload's cwd only when that is unset or not a git repo: a session that has
#   `cd`'d elsewhere still launches the project's run.
# - A WARN, UNKNOWN, WAIVED or N/A line. Only FAIL refuses.
#
# FAILS OPEN on its own trouble: no jq, no node, a check that crashes, prints no
# summary line, or runs past the cap (SWEAP_KICKOFF_CHECK_TIMEOUT seconds of
# wall time, default 20; hooks.json gives the hook 30). It must never refuse a
# launch because the check broke, so it denies only when the check finished,
# exited 1 and its own summary line counts at least one FAIL. A fail-open launch
# records nothing.
set -uo pipefail
command -v jq >/dev/null 2>&1 || exit 0
input="$(cat 2>/dev/null || true)"
[ "$(printf '%s' "$input" | jq -r '.tool_name // empty' 2>/dev/null)" = "Workflow" ] || exit 0
resume="$(printf '%s' "$input" | jq -r '.tool_input.resumeFromRunId // empty | tostring' 2>/dev/null)"
[ -z "$resume" ] || exit 0

cwd="$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null)"
[ -n "$cwd" ] || cwd="$PWD"
tmpd="$(mktemp -d 2>/dev/null)" || exit 0
trap 'rm -rf "$tmpd"' EXIT

# is_run_meta <file>: 0 when the file's `export const meta = {...}` names `run`.
# Quotes are matched by alternation, not inside [...]: macOS and busybox awk
# do not read \047 inside a bracket expression.
is_run_meta() {
  awk '
    f == 0 && /export[[:space:]]+const[[:space:]]+meta[[:space:]]*=[[:space:]]*\{/ {
      f = 1
      if ($0 ~ /[{,][[:space:]]*name:[[:space:]]*("|\047)run("|\047)[[:space:]]*[,}]/) found = 1
      if (found || $0 ~ /\}/) exit
      next
    }
    f == 1 && /^\}/ { exit }
    f == 1 && /^[[:space:]]*name:[[:space:]]*("|\047)run("|\047)[[:space:]]*,?[[:space:]]*$/ { found = 1; exit }
    END { exit !found }
  ' "$1" 2>/dev/null
}
name="$(printf '%s' "$input" | jq -r '.tool_input.name // empty' 2>/dev/null)"
spath="$(printf '%s' "$input" | jq -r '.tool_input.scriptPath // empty' 2>/dev/null)"
is_run=0
case "$name" in
  sweap:run|run) is_run=1 ;;
  "")
    if [ -n "$spath" ]; then
      case "$spath" in /*) : ;; *) spath="$cwd/$spath" ;; esac
      [ -f "$spath" ] && is_run_meta "$spath" && is_run=1
    elif printf '%s' "$input" | jq -e '.tool_input.script | type == "string"' >/dev/null 2>&1; then
      printf '%s' "$input" | jq -r '.tool_input.script' > "$tmpd/script.js" 2>/dev/null && is_run_meta "$tmpd/script.js" && is_run=1
    fi
    ;;
esac
[ "$is_run" = 1 ] || exit 0

proj=""
[ -n "${CLAUDE_PROJECT_DIR:-}" ] && proj="$(git -C "$CLAUDE_PROJECT_DIR" rev-parse --show-toplevel 2>/dev/null)"
[ -n "$proj" ] || proj="$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null)" || exit 0
[ -n "$proj" ] && [ -f "$proj/CLAUDE.md" ] || exit 0
grep -E '^##[[:space:]]+sweap config' "$proj/CLAUDE.md" >/dev/null 2>&1 || exit 0

# The run's key: its milestone, or for a milestone-less batch a checksum of the
# sorted ids. args is an object, a JSON string, an array or a comma list
# (run.js's parseArgs); no milestone and no ids (a bare launch) has no key, so
# every bare launch is a first launch.
args_norm='.tool_input.args | if type == "string" then (fromjson? // .) else . end'
key="$(printf '%s' "$input" | jq -r "$args_norm"' | if type == "object" then (.milestone // "") else "" end | tostring' 2>/dev/null \
  | LC_ALL=C tr -cd 'A-Za-z0-9._-')"
if [ -z "$key" ]; then
  ids="$(printf '%s' "$input" | jq -r "$args_norm"'
    | if type == "object" then .ids else . end
    | if type == "array" then (map(tostring) | .[])
      elif type == "string" then (split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0)) | .[])
      else empty end' 2>/dev/null | LC_ALL=C sort)"
  [ -n "$ids" ] && key="batch-$(printf '%s' "$ids" | cksum | awk '{print $1}')"
fi
started_dir=""
if gcd="$(git -C "$proj" rev-parse --git-common-dir 2>/dev/null)" && [ -n "$gcd" ]; then
  case "$gcd" in /*) : ;; *) gcd="$proj/$gcd" ;; esac
  started_dir="$gcd/sweap/runs-started"
fi
started=0
[ -n "$key" ] && [ -n "$started_dir" ] && [ -e "$started_dir/$key" ] && started=1
# A milestone already under way before this hook existed (a plugin update in the
# middle of a milestone) has no record yet: the backlog says so instead. Any
# item of the milestone (id = <milestone>.<n>) already `status: done` means the
# milestone has started.
if [ "$started" = 0 ] && [ -n "$key" ] && [ "${key#batch-}" = "$key" ]; then
  bdir="$(sed -n 's/^backlog\.dir:[[:space:]]*\([^[:space:]#]*\).*/\1/p' "$proj/CLAUDE.md" 2>/dev/null | head -1)"
  [ -n "$bdir" ] || bdir="roadmap/"
  bdir="$proj/${bdir%/}"
  if [ -d "$bdir" ] && awk -v m="$key" '
      FNR == 1 { fm = 0; id = ""; st = "" }
      /^---[[:space:]]*$/ { fm++; if (fm == 2 && index(id, m ".") == 1 && st == "done") found = 1; next }
      fm == 1 && /^id:/ { id = $2 }
      fm == 1 && /^status:/ { st = $2 }
      END { exit found ? 0 : 1 }' "$bdir"/*.md 2>/dev/null; then
    started=1
  fi
fi
record_start() {
  [ -n "$key" ] && [ -n "$started_dir" ] || return 0
  mkdir -p "$started_dir" 2>/dev/null && date -u +%Y-%m-%dT%H:%M:%SZ > "$started_dir/$key" 2>/dev/null
  return 0
}

# The check: the plugin's own sweap-setup, found from this file's real location
# (CLAUDE_PLUGIN_ROOT is not needed). SWEAP_KICKOFF_CHECK_BIN replaces it in tests.
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)" || exit 0
if [ -n "${SWEAP_KICKOFF_CHECK_BIN:-}" ]; then
  set -- "$SWEAP_KICKOFF_CHECK_BIN" check --offline
else
  command -v node >/dev/null 2>&1 || exit 0
  [ -f "$here/../tools/sweap-setup.mjs" ] || exit 0
  set -- node "$here/../tools/sweap-setup.mjs" check --offline
fi
cap="${SWEAP_KICKOFF_CHECK_TIMEOUT:-20}"
case "$cap" in ''|*[!0-9]*) cap=20 ;; esac
out="$tmpd/check.out"

# A time cap in WALL time ($SECONDS), without timeout(1), which macOS lacks: run
# the check in the background, poll, and kill it at the cap. Output goes to a
# file, never a pipe, so a killed check's children cannot hold this hook open.
(cd "$proj" && exec "$@") >"$out" 2>/dev/null </dev/null &
pid=$!
t0=$SECONDS
while kill -0 "$pid" 2>/dev/null; do
  if [ $((SECONDS - t0)) -ge "$cap" ]; then
    kill "$pid" 2>/dev/null
    exit 0
  fi
  sleep 0.1 2>/dev/null || sleep 1
done
wait "$pid"
rc=$?

# Proof the check ran to its end: its summary line, with a numeric FAIL count.
# Byte-safe (LC_ALL=C): a non-UTF-8 byte in a line must not truncate the reason.
summary="$(LC_ALL=C grep -aE '^sweap-setup check( --offline)?: [0-9]+ PASS, [0-9]+ FAIL' "$out" | tail -1)"
nfail="$(printf '%s' "$summary" | LC_ALL=C sed -nE 's/^sweap-setup check( --offline)?: [0-9]+ PASS, ([0-9]+) FAIL.*/\2/p')"
case "$nfail" in ''|*[!0-9]*) exit 0 ;; esac
if [ "$rc" -eq 0 ] && [ "$nfail" -eq 0 ]; then record_start; exit 0; fi
[ "$rc" -eq 1 ] || exit 0
[ "$nfail" -ge 1 ] || exit 0
fails="$(LC_ALL=C grep -aE '^FAIL[[:space:]]' "$out" | LC_ALL=C cut -c1-600)"
[ -n "$fails" ] || exit 0
blocking="$(printf '%s\n' "$fails" | LC_ALL=C grep -avF ' [owner]: ' || true)"

if [ "$started" = 1 ] && [ -z "$blocking" ]; then
  record_start
  msg="sweap: the $key run was relaunched over [owner] setup line(s); it was not refused because $key had already started. Fix them, or record setup.waive in CLAUDE.md's sweap config: $(printf '%s' "$fails" | LC_ALL=C tr -s ' \n' '  ' | LC_ALL=C cut -c1-600)"
  jq -n --arg m "$msg" '{systemMessage: $m}'
  exit 0
fi

reason="sweap: the run did not start, because \`sweap-setup check --offline\` reports $nfail FAIL line(s) in $proj:
$fails
Next: fix every [agent] line yourself (each says how), run \`sweap-setup check\` until it has none, then launch the run again with the same args. An [owner] line is the owner's: ask them, or, when they have decided to live with it, record \`setup.waive: <fact> — <reason>\` in CLAUDE.md's sweap config. Launching again unchanged is refused again."
jq -n --arg r "$reason" '{hookSpecificOutput: {hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: $r}}'
exit 0
