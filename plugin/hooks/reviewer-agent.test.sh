#!/usr/bin/env bash
#
# reviewer-agent.test.sh — the review-loop rules that live in prose (reviewer.md
# and the playbook's step 3) and have no other pre-merge check. A consumer's DV.9
# (2026-09-07): one reviewer re-messaged five times produced seven rounds and
# ~600k tokens, the last three rounds about comment wording; the CI reviewer
# approved the PR on its first pass. The remedy is on the reviewer side, and
# this pins it.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REVIEWER="$HERE/../agents/reviewer.md"
PLAYBOOK="$HERE/../playbook/agentic-loop-playbook.md"
pass=0; fail=0
ok() { local desc="$1"; shift; if "$@" >/dev/null 2>&1; then pass=$((pass+1)); printf '  PASS  %s\n' "$desc"; else fail=$((fail+1)); printf '  FAIL  %s\n' "$desc"; fi; }
echo "reviewer-agent.test.sh:"
ok "reviewer has an Advisory section for non-blocking remarks"   grep -qF '### Advisory' "$REVIEWER"
ok "Advisory never flips the verdict"                           grep -qF 'Advisory never flips the verdict' "$REVIEWER"
ok "a re-messaged reviewer answers only closure, no new class"  grep -qF 'do not open a new' "$REVIEWER"
ok "the verdict line is still the last line"                    grep -qF 'it must be the last line' "$REVIEWER"
ok "playbook: a re-review is a NEW dispatch"                    grep -qF 'A re-review is a NEW' "$PLAYBOOK"
ok "playbook records the DV.9 measurement"                      grep -qF "a consumer's DV.9, 2026-09-07" "$PLAYBOOK"
# The Run core is what an item driver reads and nothing else up front, and the
# worker brief inside it is dispatched BY REFERENCE to its two markers. A
# restructure that drops or reorders a marker fails silently everywhere but here.
# No line cap on the core: it is read up to its end marker (sweap-playbook
# --run-core), so its length decides nothing about what gets read.
core_end="$(grep -n -m1 '^<!-- run-core:end -->' "$PLAYBOOK" | cut -d: -f1)"
ok "playbook: the Run core is the first section"                [ "$(grep -n -m1 '^## ' "$PLAYBOOK" | cut -d: -f2-)" = "## Run core (read this; the rest is reference)" ]
ok "playbook: the Run core has its end marker"                  [ -n "$core_end" ]
# One function per multi-part check: `ok "…" [ a ] && [ b ]` hands only [ a ]
# to ok, and the rest runs outside it with its result thrown away.
brief_markers_in_order() {
  [ "$(grep -c '^<!-- worker-brief:\(begin\|end\) -->' "$PLAYBOOK")" = 2 ] &&
    [ "$(grep -n -m1 '^<!-- worker-brief:begin -->' "$PLAYBOOK" | cut -d: -f1)" -lt "$(grep -n -m1 '^<!-- worker-brief:end -->' "$PLAYBOOK" | cut -d: -f1)" ]
}
ok "playbook: the worker brief has both markers, in order"      brief_markers_in_order
ok "playbook: the brief sits inside the core"                   [ "$(grep -n -m1 '^<!-- worker-brief:end -->' "$PLAYBOOK" | cut -d: -f1)" -lt "${core_end:-0}" ]
brief="$(sed -n '/^<!-- worker-brief:begin -->/,/^<!-- worker-brief:end -->/p' "$PLAYBOOK")"
ok "brief: no full e2e suite locally — CI is the gate"          grep -qF 'Do NOT run the full e2e suite' <<<"$brief"
ok "brief: never edit a test to make it pass"                   grep -qF 'Never edit' <<<"$brief"
ok "core: fixes stay local until every reviewer approves"       grep -qF 'keep fixes local' "$PLAYBOOK"
ok "core: the run-end record's four keys are inline"            grep -qF 'why_not_agent: [<id>=identity|money|terms|taste|authority, ...]' "$PLAYBOOK"
ok "the Hard rules heading survives (agents navigate to it)"    grep -q '^## Hard rules for unattended runs$' "$PLAYBOOK"
# The hunt angles (0.37.0): ordered by what a consumer's history says they
# catch; the reviewer never breaks code itself (a killed reviewer would leave the
# mutation for the fixer's commit to push).
hunt="$(sed -n '/^## How you hunt/,/^## What you do/p' "$REVIEWER")"
first4="$(grep -oE '^- \*\*[^*]+\*\*' <<<"$hunt" | head -4 | tr '\n' '|')"
ok "hunt: the four highest-yield angles come first"             [ "$first4" = "- **Late and repeated work.**|- **Errors shown as data.**|- **Sibling code.**|- **Cache invalidation.**|" ]
ok "hunt: the reviewer never breaks code to test a test"        grep -qF 'Never break the code to find out yourself' <<<"$(tr -s ' \n' ' ' <<<"$hunt")"
ok "hunt: UI angles are one conditional group"                  grep -qF 'When the diff touches UI:' <<<"$hunt"
echo "RESULT: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
