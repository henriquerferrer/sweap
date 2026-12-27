#!/usr/bin/env bash
#
# run-kickoff-check.test.sh — a Workflow-tool launch of sweap's run workflow is
# refused while `sweap-setup check --offline` has a FAIL (a relaunch of a
# started milestone only on an [agent] FAIL), and nothing else is ever refused.
# Fake payloads, a stub check (SWEAP_KICKOFF_CHECK_BIN) for the shapes the real
# check cannot be made to print on demand, and the real check on a bare and on a
# freshly scaffolded project.
#
# Run:  bash plugin/hooks/run-kickoff-check.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$HERE/run-kickoff-check.sh"
RUNJS="$HERE/../workflows/run.js"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
unset CLAUDE_PROJECT_DIR SWEAP_KICKOFF_CHECK_BIN SWEAP_KICKOFF_CHECK_TIMEOUT

pass=0; fail=0
ok() { if [ "$2" = "$3" ]; then pass=$((pass+1)); printf '  PASS  %s\n' "$1"; else fail=$((fail+1)); printf '  FAIL  %s (wanted %s, got %s)\n' "$1" "$2" "$3"; fi; }
has() { if printf '%s' "$2" | grep -F -- "$3" >/dev/null; then pass=$((pass+1)); printf '  PASS  %s\n' "$1"; else fail=$((fail+1)); printf '  FAIL  %s (missing %s in: %s)\n' "$1" "$3" "$2"; fi; }
hasnt() { if printf '%s' "$2" | grep -F -- "$3" >/dev/null; then fail=$((fail+1)); printf '  FAIL  %s (%s found in: %s)\n' "$1" "$3" "$2"; else pass=$((pass+1)); printf '  PASS  %s\n' "$1"; fi; }

# A sweap project (the config heading is what makes it one), and a plain repo.
P="$WORK/shop"; mkdir -p "$P/src"; git -C "$P" init -q
printf '# shop\n\n## sweap config\n\n```\nbackrog.dir: roadmap/\n```\n' > "$P/CLAUDE.md"
STARTED="$P/.git/sweap/runs-started"
PLAIN="$WORK/plain"; mkdir -p "$PLAIN"; git -C "$PLAIN" init -q; printf '# not sweap\n' > "$PLAIN/CLAUDE.md"
NOGIT="$WORK/nogit"; mkdir -p "$NOGIT"; printf '## sweap config\n' > "$NOGIT/CLAUDE.md"
ELSEWHERE="$WORK/elsewhere"; mkdir -p "$ELSEWHERE"

# stub <name> <exit> <body>: a check that records its argv, prints <body>, exits <exit>.
RAN="$WORK/ran"
stub() { printf '#!/usr/bin/env bash\necho "$*" >> "%s"\n%s\nexit %s\n' "$RAN" "$3" "$2" > "$WORK/$1"; chmod +x "$WORK/$1"; }
SUM0='echo "sweap-setup check --offline: 3 PASS, 0 FAIL (0 agent, 0 owner), 1 WARN, 2 UNKNOWN, 1 WAIVED, 0 N/A"'
stub failing 1 'echo "PASS     remote: origin is o/r on github.com."
echo "FAIL     verify [agent]: verify.e2e still unset."
echo "FAIL     default-branch [owner]: the default branch is trunk."
echo "WARN     stubs: lint only echoes."
echo "sweap-setup check --offline: 1 PASS, 2 FAIL (1 agent, 1 owner), 1 WARN, 0 UNKNOWN, 0 WAIVED, 0 N/A"'
stub owner 1 'echo "FAIL     default-branch [owner]: the default branch is trunk."
echo "FAIL     required-check [owner]: needs admin."
echo "sweap-setup check --offline: 3 PASS, 2 FAIL (0 agent, 2 owner), 0 WARN, 0 UNKNOWN, 0 WAIVED, 0 N/A"'
stub agent 1 'echo "FAIL     allowlist [agent]: 2 sweap commands are not allowlisted."
echo "sweap-setup check --offline: 3 PASS, 1 FAIL (1 agent, 0 owner), 0 WARN, 0 UNKNOWN, 0 WAIVED, 0 N/A"'
stub untagged 1 'echo "FAIL     git: something new and untagged."
echo "sweap-setup check --offline: 3 PASS, 1 FAIL (0 agent, 0 owner), 0 WARN, 0 UNKNOWN, 0 WAIVED, 0 N/A"'
stub clean 0 "echo 'PASS     remote: ok'; echo 'WARN     stubs: lint only echoes.'; echo 'UNKNOWN  review-secret: not checked (--offline).'; echo 'WAIVED   required-check: no plan'; $SUM0"
stub clean_rc1 1 "echo 'WARN     stubs: lint only echoes.'; echo 'UNKNOWN  review-secret: not checked (--offline).'; $SUM0"
stub stray 1 "echo 'FAIL     verify [agent]: x'; $SUM0"
stub crash 1 'echo "file:///x/sweap-setup.mjs:12" >&2; echo "TypeError: cannot read properties of undefined" >&2'
stub nosummary 1 'echo "FAIL     verify [agent]: verify.e2e still unset."'
stub badcount 1 'echo "FAIL     verify [agent]: x"; echo "sweap-setup check --offline: 1 PASS, many FAIL"'
stub segv 139 'echo "FAIL     verify [agent]: x"; echo "sweap-setup check --offline: 1 PASS, 1 FAIL (1 agent, 0 owner), 0 WARN, 0 UNKNOWN, 0 WAIVED, 0 N/A"'
stub crash0 0 'echo "PASS     remote: ok"'
stub hang 1 'sleep 30; echo "FAIL     verify [agent]: x"; echo "sweap-setup check --offline: 0 PASS, 1 FAIL (1 agent, 0 owner), 0 WARN, 0 UNKNOWN, 0 WAIVED, 0 N/A"'
stub badbyte 1 'printf "FAIL     verify [agent]: bad byte \377 here\n"
echo "FAIL     ci-scripts [agent]: the line after the bad byte."
echo "sweap-setup check --offline: 1 PASS, 2 FAIL (2 agent, 0 owner), 0 WARN, 0 UNKNOWN, 0 WAIVED, 0 N/A"'

# fire <payload> [check-bin]: runs the hook with no recorded starts; OUT = stdout,
# RC, N = times the check ran. fire_keep keeps what earlier launches recorded.
fire_keep() {
  : > "$RAN"
  if [ -n "${2:-}" ]; then OUT="$(printf '%s' "$1" | SWEAP_KICKOFF_CHECK_BIN="$2" bash "$HOOK" 2>/dev/null)"
  else OUT="$(printf '%s' "$1" | bash "$HOOK" 2>/dev/null)"; fi
  RC=$?; N="$(wc -l < "$RAN" | tr -d ' ')"
}
fire() { rm -rf "$STARTED"; fire_keep "$@"; }
# No output is an allow; a systemMessage alone is an allow with a warning.
decision() {
  if [ -z "$OUT" ]; then echo allow
  else printf '%s' "$OUT" | jq -r 'if .hookSpecificOutput then .hookSpecificOutput.permissionDecision elif .systemMessage then "allow+warn" else "unexpected output" end' 2>/dev/null || echo unparsable; fi
}
reason() { printf '%s' "$OUT" | jq -r '.hookSpecificOutput.permissionDecisionReason // ""' 2>/dev/null; }
warning() { printf '%s' "$OUT" | jq -r '.systemMessage // ""' 2>/dev/null; }
run_at() { printf '{"tool_name":"Workflow","tool_input":{"name":"%s","args":{"ids":["DV.1"],"milestone":"F14"}%s},"cwd":"%s"}' "$1" "${3:-}" "$2"; }
wf() { printf '{"tool_name":"Workflow","tool_input":%s,"cwd":"%s"}' "$1" "${2:-$P}"; }

echo "run-kickoff-check.test.sh:"

fire "$(run_at sweap:run "$P")" "$WORK/failing"
ok "a fresh sweap:run launch with a FAIL => deny" deny "$(decision)"
ok "  the hook itself exits 0" 0 "$RC"
ok "  the event name is PreToolUse" PreToolUse "$(printf '%s' "$OUT" | jq -r '.hookSpecificOutput.hookEventName')"
ok "  the check is asked for --offline (no network fact refuses a launch)" "check --offline" "$(cat "$RAN")"
has "  the reason carries the [agent] FAIL line" "$(reason)" "FAIL     verify [agent]: verify.e2e still unset."
has "  the reason carries the [owner] FAIL line" "$(reason)" "FAIL     default-branch [owner]"
hasnt "  a WARN line is not in the reason" "$(reason)" "WARN     stubs"
has "  the reason says to fix the [agent] lines" "$(reason)" "fix every [agent] line yourself"
has "  the reason says an [owner] line is asked or waived" "$(reason)" "setup.waive: <fact> — <reason>"
hasnt "  the reason does not advertise resumes" "$(reason)" "resume"
hasnt "  ... nor the resume argument" "$(reason)" "resumeFromRunId"
ok "  a refused launch records no start" 0 "$(ls "$STARTED" 2>/dev/null | wc -l | tr -d ' ')"

fire "$(run_at run "$P")" "$WORK/failing"
ok "the bare name run is the same workflow => deny" deny "$(decision)"
fire "$(run_at sweap:run "$P/src")" "$WORK/failing"
ok "launched from a subdirectory => the project is still found => deny" deny "$(decision)"

# --- S2: the run is recognised by its meta, whatever form the call takes -------
mkdir -p "$WORK/copies"; cp "$RUNJS" "$WORK/copies/run-wf_1234.js"
printf "export const meta = {\n  name: 'tiny',\n  description: 'not the run',\n}\nreturn 1\n" > "$WORK/copies/tiny.js"
TI="$(jq -cn --arg p "$WORK/copies/run-wf_1234.js" '{scriptPath: $p, args: {ids: ["F1.1"]}}')"; fire "$(wf "$TI")" "$WORK/failing"
ok "a scriptPath to a copy of run.js (any file name) => deny" deny "$(decision)"
fire "$(wf '{"scriptPath":"../copies/run-wf_1234.js"}' "$WORK/shop")" "$WORK/failing"
ok "a relative scriptPath is resolved from the payload cwd => deny" deny "$(decision)"
TI="$(jq -cn --arg p "$WORK/copies/tiny.js" '{scriptPath: $p}')"; fire "$(wf "$TI")" "$WORK/failing"
ok "a scriptPath to another workflow => allow" allow "$(decision)"
ok "  without running the check" 0 "$N"
TI="$(jq -cn --arg p "$WORK/copies/missing.js" '{scriptPath: $p}')"; fire "$(wf "$TI")" "$WORK/failing"
ok "a scriptPath that does not exist => allow" allow "$(decision)"
TI="$(jq -cn --rawfile s "$RUNJS" '{script: $s, args: {ids: ["F1.1"]}}')"; fire "$(wf "$TI")" "$WORK/failing"
ok "an inline script that is run.js => deny" deny "$(decision)"
printf 'export const meta = { name: "run", description: "x" }\nreturn 1\n' > "$WORK/copies/oneline.js"
TI="$(jq -cn --rawfile s "$WORK/copies/oneline.js" '{script: $s}')"; fire "$(wf "$TI")" "$WORK/failing"
ok "an inline script with a one-line meta naming run => deny" deny "$(decision)"
TI="$(jq -cn --rawfile s "$WORK/copies/tiny.js" '{script: $s}')"; fire "$(wf "$TI")" "$WORK/failing"
ok "an inline script of another workflow => allow" allow "$(decision)"
printf "export const meta = {\n  name: 'runner',\n}\nconst stage = {\n  name: 'run',\n}\n" > "$WORK/copies/runner.js"
TI="$(jq -cn --rawfile s "$WORK/copies/runner.js" '{script: $s}')"; fire "$(wf "$TI")" "$WORK/failing"
ok "an inline script whose meta names runner (and a name: 'run' line outside meta) => allow" allow "$(decision)"
printf "const stage = {\n  name: 'run',\n}\nexport const meta = {\n  name: 'runner',\n}\n" > "$WORK/copies/before.js"
TI="$(jq -cn --rawfile s "$WORK/copies/before.js" '{script: $s}')"; fire "$(wf "$TI")" "$WORK/failing"
ok "a name: 'run' line BEFORE the meta block does not count => allow" allow "$(decision)"

fire "$(run_at sweap:run "$P")" "$WORK/clean"
ok "PASS / WARN / UNKNOWN / WAIVED only => allow" allow "$(decision)"
ok "  and silent" "" "$OUT"
ok "  the check did run" 1 "$N"
fire "$(run_at sweap:run "$P")" "$WORK/clean_rc1"
ok "exit 1 but the summary counts 0 FAIL (WARN / UNKNOWN only) => allow" allow "$(decision)"
fire "$(run_at sweap:run "$P")" "$WORK/stray"
ok "a summary counting 0 FAIL beside a stray FAIL line (inconsistent output) => allow" allow "$(decision)"

fire "$(run_at sweap:run "$P" ',"resumeFromRunId":"wf_1234abcd-001"')" "$WORK/failing"
ok "a resume => allow" allow "$(decision)"
ok "  without running the check" 0 "$N"
fire "$(run_at sweap:run "$P" ',"resumeFromRunId":""')" "$WORK/failing"
ok "an empty resumeFromRunId is not a resume => deny" deny "$(decision)"
TI="$(jq -cn --arg p "$WORK/copies/run-wf_1234.js" '{scriptPath: $p, resumeFromRunId: "wf_1234"}')"; fire "$(wf "$TI")" "$WORK/failing"
ok "a scriptPath resume => allow" allow "$(decision)"

for w in sweap:milestone-audit-workflow milestone-audit-workflow sweap:product-check-workflow sweap:runner; do
  fire "$(run_at "$w" "$P")" "$WORK/failing"
  ok "another workflow ($w) => allow" allow "$(decision)"
  ok "  without running the check" 0 "$N"
done
fire "$(jq -cn --arg c "$P" '{tool_name: "Bash", tool_input: {name: "sweap:run"}, cwd: $c}')" "$WORK/failing"
ok "another tool => allow" allow "$(decision)"

# --- S1: a relaunch of a started milestone is refused only on an [agent] FAIL ---
fire "$(run_at sweap:run "$P")" "$WORK/owner"
ok "a FIRST launch with [owner]-only FAILs => deny" deny "$(decision)"
ok "  and records no start" 0 "$(ls "$STARTED" 2>/dev/null | wc -l | tr -d ' ')"
fire "$(run_at sweap:run "$P")" "$WORK/clean"
ok "a first launch on a clean check => allow" allow "$(decision)"
ok "  and records the milestone as started" 1 "$([ -f "$STARTED/F14" ] && echo 1 || echo 0)"
fire_keep "$(run_at sweap:run "$P")" "$WORK/owner"
ok "a relaunch of the started milestone over [owner]-only FAILs => allow with a warning" "allow+warn" "$(decision)"
has "  the warning names the [owner] line" "$(warning)" "default-branch [owner]"
has "  and says why it was not refused" "$(warning)" "F14 had already started"
fire_keep "$(run_at sweap:run "$P")" "$WORK/agent"
ok "a relaunch of the started milestone with an [agent] FAIL => deny" deny "$(decision)"
fire_keep "$(run_at sweap:run "$P")" "$WORK/untagged"
ok "a relaunch with an untagged FAIL => deny (only [owner] is let through)" deny "$(decision)"
fire_keep "$(run_at sweap:run "$P")" "$WORK/failing"
ok "a relaunch with [agent] and [owner] FAILs => deny" deny "$(decision)"
TI="$(jq -cn '{name: "sweap:run", args: {ids: ["F15.1"], milestone: "F15"}}')"; fire_keep "$(wf "$TI")" "$WORK/owner"
ok "a first launch of ANOTHER milestone over [owner]-only FAILs => deny" deny "$(decision)"
TI="$(jq -cn '{name: "sweap:run", args: ({ids: ["DV.1"], milestone: "F14"} | tojson)}')"; fire_keep "$(wf "$TI")" "$WORK/owner"
ok "args as a JSON string name the same started milestone => allow with a warning" "allow+warn" "$(decision)"
# A milestone already under way before the hook existed (a plugin update mid-
# milestone) has no record: an item already `status: done` says it has started.
mkdir -p "$P/roadmap"
printf -- '---\nid: F16.1\ntitle: x\nstatus: done\n---\n' > "$P/roadmap/F16.1.md"
printf -- '---\nid: F16.2\ntitle: y\nstatus: todo\n---\n' > "$P/roadmap/F16.2.md"
printf -- '---\nid: F17.1\ntitle: z\nstatus: todo\n---\n' > "$P/roadmap/F17.1.md"
printf -- '---\nid: F160.1\ntitle: w\nstatus: done\n---\n' > "$P/roadmap/F160.1.md"
TI="$(jq -cn '{name: "sweap:run", args: {ids: ["F16.2"], milestone: "F16"}}')"; fire "$(wf "$TI")" "$WORK/owner"
ok "no record, but an item of the milestone is done => a relaunch: [owner]-only FAILs allow with a warning" "allow+warn" "$(decision)"
TI="$(jq -cn '{name: "sweap:run", args: {ids: ["F16.2"], milestone: "F16"}}')"; fire "$(wf "$TI")" "$WORK/agent"
ok "  an [agent] FAIL is still refused" deny "$(decision)"
TI="$(jq -cn '{name: "sweap:run", args: {ids: ["F17.1"], milestone: "F17"}}')"; fire "$(wf "$TI")" "$WORK/owner"
ok "no item of the milestone done => a first launch: [owner]-only FAILs deny" deny "$(decision)"
printf -- '---\nid: F16.1\ntitle: x\nstatus: todo\n---\n' > "$P/roadmap/F16.1.md"
TI="$(jq -cn '{name: "sweap:run", args: {ids: ["F16.2"], milestone: "F16"}}')"; fire "$(wf "$TI")" "$WORK/owner"
ok "a done F160.1 does not count as F16 having started" deny "$(decision)"
rm -rf "$P/roadmap"
fire_keep "$(run_at sweap:run "$P")" "$WORK/crash"
ok "a fail-open launch => allow" allow "$(decision)"
rm -rf "$STARTED"
fire_keep "$(run_at sweap:run "$P")" "$WORK/crash"
ok "  and a fail-open launch records no start" 0 "$(ls "$STARTED" 2>/dev/null | wc -l | tr -d ' ')"
fire_keep "$(run_at sweap:run "$P")" "$WORK/crash0"
ok "  nor does a clean exit with no summary line" 0 "$(ls "$STARTED" 2>/dev/null | wc -l | tr -d ' ')"
# A batch with no milestone is keyed by its sorted ids.
fire "$(wf '{"name":"sweap:run","args":{"ids":["DV.2","DV.1"]}}')" "$WORK/clean"
nb=0; for f in "$STARTED"/batch-*; do case "${f##*/}" in batch-*[!0-9]*) : ;; batch-?*) nb=$((nb + 1)) ;; esac; done
ok "a milestone-less batch launch on a clean check records batch-<sum>" 1 "$nb"
fire_keep "$(wf '{"name":"sweap:run","args":{"ids":["DV.1","DV.2"]}}')" "$WORK/owner"
ok "  the same ids in another order are the same run => allow with a warning" "allow+warn" "$(decision)"
fire_keep "$(wf '{"name":"sweap:run","args":"DV.1, DV.2"}')" "$WORK/owner"
ok "  ... and as a comma list" "allow+warn" "$(decision)"
fire_keep "$(wf '{"name":"sweap:run","args":{"ids":["DV.3"]}}')" "$WORK/owner"
ok "  another batch is a first launch => deny" deny "$(decision)"
fire_keep "$(wf '{"name":"sweap:run"}')" "$WORK/clean"
fire_keep "$(wf '{"name":"sweap:run"}')" "$WORK/owner"
ok "a bare launch has no key, so it is always a first launch => deny" deny "$(decision)"

# --- fail-open ------------------------------------------------------------------
fire "$(run_at sweap:run "$P")" "$WORK/crash"
ok "the check crashes (exit 1, a stack trace, no lines) => allow" allow "$(decision)"
fire "$(run_at sweap:run "$P")" "$WORK/nosummary"
ok "a FAIL line but no summary line (the check died mid-way) => allow" allow "$(decision)"
fire "$(run_at sweap:run "$P")" "$WORK/badcount"
ok "a summary whose FAIL count is not a number => allow" allow "$(decision)"
fire "$(run_at sweap:run "$P")" "$WORK/segv"
ok "a check killed by a signal (exit 139) => allow" allow "$(decision)"
fire "$(run_at sweap:run "$P")" "$WORK/missing-check"
ok "a check that cannot be executed => allow" allow "$(decision)"
start="$(date +%s)"
OUT="$(run_at sweap:run "$P" | SWEAP_KICKOFF_CHECK_BIN="$WORK/hang" SWEAP_KICKOFF_CHECK_TIMEOUT=2 bash "$HOOK" 2>/dev/null)"; RC=$?
took=$(( $(date +%s) - start ))
ok "a check that hangs past the cap => allow" allow "$(decision)"
ok "  after the cap in wall time (2 s), not the check's 30 s" 1 "$([ "$took" -ge 1 ] && [ "$took" -le 8 ] && echo 1 || echo "$took s")"

export LC_ALL=en_US.UTF-8   # a UTF-8 locale is where BSD cut chokes on the byte
fire "$(run_at sweap:run "$P")" "$WORK/badbyte"
unset LC_ALL
ok "a FAIL line with a non-UTF-8 byte => deny, and the JSON parses" deny "$(decision)"
has "  the FAIL line after it survives" "$(reason)" "the line after the bad byte"

fire "$(run_at sweap:run "$PLAIN")" "$WORK/failing"
ok "a repo with no sweap config => allow" allow "$(decision)"
ok "  without running the check" 0 "$N"
fire "$(run_at sweap:run "$NOGIT")" "$WORK/failing"
ok "a folder that is not a git repo => allow" allow "$(decision)"
fire "not json" "$WORK/failing"
ok "garbage input => allow" allow "$(decision)"
ok "  exit 0" 0 "$RC"

# --- S5: the project is CLAUDE_PROJECT_DIR, the payload cwd only as a fallback -
OUT="$(run_at sweap:run "$ELSEWHERE" | CLAUDE_PROJECT_DIR="$P" SWEAP_KICKOFF_CHECK_BIN="$WORK/failing" bash "$HOOK" 2>/dev/null)"
ok "a session cd'd out of the project (cwd not a repo) => still the project's check => deny" deny "$(decision)"
OUT="$(run_at sweap:run "$PLAIN" | CLAUDE_PROJECT_DIR="$P" SWEAP_KICKOFF_CHECK_BIN="$WORK/failing" bash "$HOOK" 2>/dev/null)"
ok "cwd in a non-sweap sibling repo => still the project's check => deny" deny "$(decision)"
OUT="$(run_at sweap:run "$P" | CLAUDE_PROJECT_DIR="$ELSEWHERE" SWEAP_KICKOFF_CHECK_BIN="$WORK/failing" bash "$HOOK" 2>/dev/null)"
ok "CLAUDE_PROJECT_DIR not a git repo => the payload cwd => deny" deny "$(decision)"
OUT="$(run_at sweap:run "$P" | CLAUDE_PROJECT_DIR="$PLAIN" SWEAP_KICKOFF_CHECK_BIN="$WORK/failing" bash "$HOOK" 2>/dev/null)"
ok "CLAUDE_PROJECT_DIR is a non-sweap repo => that is the project => allow" allow "$(decision)"

# The meta and quote matching must not rely on \047 inside a bracket expression:
# macOS and busybox awk do not read it there (the fix round's N3).
ok "is_run_meta matches quotes by alternation, never [..\\047..]" 0 "$(sed -n '/^is_run_meta()/,/^}/p' "$HOOK" | grep -cE '\[[^]]*\\047[^]]*\]')"

# No node on PATH and no override: the hook cannot run the check, so it allows.
NB="$WORK/nonode"; mkdir -p "$NB"
for t in bash jq git cat grep sed cut tail mktemp rm sleep dirname env wc tr awk sort cksum date mkdir; do
  p="$(command -v "$t")" && ln -s "$p" "$NB/$t"
done
OUT="$(run_at sweap:run "$P" | PATH="$NB" "$NB/bash" "$HOOK" 2>/dev/null)"
ok "no node on PATH => allow" allow "$(decision)"

# --- the real check (S4: --offline pinned by a gh that must never be called) ---
GHB="$WORK/ghbin"; mkdir -p "$GHB"; GHLOG="$WORK/gh.log"; : > "$GHLOG"
printf '#!/usr/bin/env bash\necho "$*" >> "%s"\nexit 1\n' "$GHLOG" > "$GHB/gh"; chmod +x "$GHB/gh"
git -C "$P" remote add origin https://github.com/example/shop.git
fire_real() { : > "$GHLOG"; rm -rf "$STARTED"; OUT="$(printf '%s' "$1" | PATH="$GHB:$PATH" bash "$HOOK" 2>/dev/null)"; }
fire_real "$(run_at sweap:run "$P")"
ok "the real sweap-setup check on an unscaffolded project => deny" deny "$(decision)"
has "  naming its scaffold FAIL" "$(reason)" "scaffold [agent]: missing:"
ok "  and it never called gh (the check ran --offline)" 0 "$(wc -l < "$GHLOG" | tr -d ' ')"

# --- B1: a repo scaffolded the way /sweap:init does it can start its first run --
G="$WORK/green"; mkdir -p "$G"; git -C "$G" init -q -b main
git -C "$G" remote add origin https://github.com/example/greenfield.git
echo x > "$G/README.md"; git -C "$G" add -A; git -C "$G" -c user.email=t@t -c user.name=t commit -qm init
printf '{"source":"init-command","cwd":"%s"}' "$G" | CLAUDE_PROJECT_DIR="$G" bash "$HERE/scaffold.sh" init-command >/dev/null 2>&1
git -C "$G" add -A; git -C "$G" -c user.email=t@t -c user.name=t commit -qm scaffold
git -C "$G" update-ref refs/remotes/origin/main HEAD; git -C "$G" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
: > "$GHLOG"
OUT="$(printf '{"tool_name":"Workflow","tool_input":{"name":"sweap:run","args":{"ids":["F1.1"],"milestone":"F1"}},"cwd":"%s"}' "$G" | CLAUDE_PROJECT_DIR="$G" PATH="$GHB:$PATH" bash "$HOOK" 2>/dev/null)"
ok "a freshly scaffolded, committed repo (template stubs unfilled) => its first run starts" allow "$(decision)"
ok "  and F1 is recorded as started" 1 "$([ -f "$G/.git/sweap/runs-started/F1" ] && echo 1 || echo 0)"
has "  the stubs are a WARN there, not a FAIL" "$(cd "$G" && node "$HERE/../tools/sweap-setup.mjs" check --offline 2>/dev/null)" "WARN     stubs:"
ok "  gh was never called" 0 "$(wc -l < "$GHLOG" | tr -d ' ')"

printf '%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
