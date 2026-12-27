#!/usr/bin/env bash
#
# audit-gate.test.sh — deterministic, offline tests for audit-gate.sh
# (mechanical enforcement of the milestone-audit invariant).
#
# Run:  bash plugin/hooks/audit-gate.test.sh
# Exit: 0 = all pass, 1 = a failure (prints which case).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATE="$HERE/audit-gate.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

pass=0; fail=0
# run_gate <repo> <args...>; captures OUT/RC for asserts
OUT=""; RC=0
run_gate() { local r="$1"; shift; OUT="$( (cd "$r" && bash "$GATE" "$@") 2>&1)"; RC=$?; }
check() { # check <desc> <wanted-rc>
  local desc="$1" want="$2"
  if [ "$RC" = "$want" ]; then pass=$((pass+1)); printf '  PASS  %s\n' "$desc"
  else fail=$((fail+1)); printf '  FAIL  %s (exit %s, wanted %s)\n%s\n' "$desc" "$RC" "$want" "$OUT"; fi
}
check_out() { # check_out <desc> <grep-pattern> (asserts on last run's OUT)
  local desc="$1" pat="$2"
  if printf '%s\n' "$OUT" | grep -q "$pat"; then pass=$((pass+1)); printf '  PASS  %s\n' "$desc"
  else fail=$((fail+1)); printf '  FAIL  %s (no match: %s)\n%s\n' "$desc" "$pat" "$OUT"; fi
}

# --- fixture builders -----------------------------------------------------------
# new_repo <name>: fresh git repo with roadmap/ + an initial commit; echoes path.
new_repo() {
  local r="$WORK/$1"
  mkdir -p "$r/roadmap/audits"
  git -C "$r" init -q
  git -C "$r" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
  printf '%s\n' "$r"
}
# mk_item <repo> <id> <status> [extra-frontmatter-line]
# done/blocked items are records (frontmatter only) — matches roadmap-lint.
mk_item() {
  local r="$1" id="$2" status="$3" extra="${4:-}"
  { printf -- '---\nid: %s\ntitle: %s\nstatus: %s\ndepends_on: []\nreview-dimensions: []\n' "$id" "$id" "$status"
    [ -n "$extra" ] && printf '%s\n' "$extra"
    printf -- '---\n\n# %s\n' "$id"
  } > "$r/roadmap/$id.md"
}
commit_all() { git -C "$1" add -A && git -C "$1" -c user.email=t@t -c user.name=t commit -qm "${2:-c}"; }
head_sha() { git -C "$1" rev-parse HEAD; }
# mk_record <repo> <milestone> <base> <head> <raw> <refuted> <confirmed> [body] [extra-frontmatter]
mk_record() {
  local r="$1" m="$2" base="$3" head="$4" raw="$5" ref="$6" conf="$7" body="${8:-}" extra="${9:-}"
  { printf -- '---\nsweap_format: 1\nmilestone: %s\nrange_base: %s\nrange_head: %s\nlens_mode: default\n' "$m" "$base" "$head"
    printf 'lenses: [correctness, authz]\nraw: %s\nrefuted: %s\nconfirmed: %s\n' "$raw" "$ref" "$conf"
    [ -n "$extra" ] && printf '%s\n' "$extra"
    printf -- 'workflow_run: wf_test\njournal_sha256: 0123abcd\n---\n\n# %s audit\n%s\n' "$m" "$body"
  } > "$r/roadmap/audits/$m.md"
}

echo "audit-gate.test.sh:"

# T1: empty repo (no items) -> pass
R="$(new_repo t1)"
run_gate "$R" --check
check "no items => no debt" 0

# T2: milestone in progress (one item todo... uses a done+todo pair) -> pass
R="$(new_repo t2)"
mk_item "$R" F1.1 'done'
mk_item "$R" F1.2 todo
commit_all "$R"
run_gate "$R" --check
check "incomplete milestone => no debt" 0

# T3: complete milestone, no record -> FAIL naming the milestone
R="$(new_repo t3)"
mk_item "$R" F1.1 'done'
mk_item "$R" F1.2 'done'
commit_all "$R"
run_gate "$R" --check
check "complete milestone without record => debt" 1
check_out "debt names milestone" "FAIL: milestone F1 .*no audit record"

# T4: audit.baseline exempts it
R="$(new_repo t4)"
mk_item "$R" F1.1 'done'
commit_all "$R"
printf '## sweap config\naudit.baseline: [F1, F7]\n' > "$R/CLAUDE.md"
run_gate "$R" --check
check "baseline-listed milestone exempt" 0

# T5: multi-segment milestone id (DS.2 with items DS.2.1) in debt
R="$(new_repo t5)"
mk_item "$R" DS.2.1 'done'
commit_all "$R"
run_gate "$R" --check
check "multi-segment milestone => debt" 1
check_out "multi-segment milestone named" "FAIL: milestone DS\.2 "

# T6: record file present and valid => debt cleared
R="$(new_repo t6)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
mk_item "$R" F1.2 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" record
run_gate "$R" --check
check "valid record clears debt" 0

# T7: record head not an ancestor of HEAD (bogus sha) -> debt stays
R="$(new_repo t7)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "0000000000000000000000000000000000000000" 0 0 0
commit_all "$R" record
run_gate "$R" --check
check "unresolvable range_head => invalid record" 1
check_out "binding failure named" "FAIL: record .*range_head"

# T8: done-flip commit outside the audited range -> invalid
# (item flips to done AFTER range_head: audit predates the milestone's last merge)
R="$(new_repo t8)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
early="$(head_sha "$R")"
mk_item "$R" F1.2 todo
commit_all "$R"
mk_item "$R" F1.2 'done'
commit_all "$R" "flip F1.2 after the audited range"
mk_record "$R" F1 "$base" "$early" 0 0 0
commit_all "$R" record
run_gate "$R" --check
check "done-flip outside range => invalid record" 1
check_out "names the unreached item" "FAIL: record .*F1\.2"

# T7b: a range end that is a REF, not a commit id. Both of these used to pass,
# and with them every done-flip is an ancestor of the range, so the flip check
# below is a no-op and the record's whole coverage claim is unfalsifiable.
for bad_head in HEAD main; do
  R="$(new_repo "t7b-$bad_head")"
  base="$(head_sha "$R")"
  mk_item "$R" F1.1 'done'
  commit_all "$R"
  mkdir -p "$R/src"; printf 'export const x = 1\n' > "$R/src/never-audited.ts"
  mk_item "$R" F1.2 'done'
  commit_all "$R" "F1.2 and code no audit read"
  mk_record "$R" F1 "$base" "$bad_head" 0 0 0 "" "finders_reporting: 6"
  commit_all "$R" record
  run_gate "$R" --check
  check "range_head: $bad_head is a ref, not a commit id => invalid" 1
  check_out "and it says why a ref cannot bind" "must be a full 40-character commit SHA"
done

R="$(new_repo t7c)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R" | cut -c1-12)" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" record
run_gate "$R" --check
check "an abbreviated SHA is not accepted either" 1

R="$(new_repo t7d)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
git -C "$R" tag -a v1 -m v1
mk_record "$R" F1 "$base" "$(git -C "$R" rev-parse v1)" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" record
run_gate "$R" --check
check "an annotated tag's own object id is not a commit id" 1

# The positive control: full SHAs still validate, so the tightening is a
# tightening and not a wall.
R="$(new_repo t7e)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" record
run_gate "$R" --check
check "two full SHAs still validate" 0

# T8b: the OPEN HAND-OFF carve-out (a consumer's DS.5.13). A record written EARLY, while
# a planned hand-off was still open, cannot be satisfied by any later PR: the flip
# is by construction after range_head. Exempt only on all THREE conjuncts.
# Fixture shape: F1.2 authored `attended`, the record written while it is open,
# then flipped in a commit touching nothing but its own item file.
mk_handoff_repo() {   # mk_handoff_repo <name> <status-at-record-time> <flip-carries-code?> [extra-frontmatter]
  local r; r="$(new_repo "$1")"
  local base; base="$(head_sha "$r")"
  mk_item "$r" F1.1 'done'
  mk_item "$r" F1.2 "$2" 'handoff: "walk the app and give the verdict"'
  commit_all "$r" "F1.1 done; F1.2 authored as $2"
  local rh; rh="$(head_sha "$r")"
  mk_record "$r" F1 "$base" "$rh" 0 0 0 "" "${4:-}"
  commit_all "$r" "the audit record, written while F1.2 is still open"
  mk_item "$r" F1.2 'done' 'handoff: "walk the app and give the verdict"'
  [ "$3" = "code" ] && { mkdir -p "$r/src"; printf 'export const x = 1\n' > "$r/src/a.ts"; }
  commit_all "$r" "flip F1.2"
  printf '%s\n' "$r"
}

R="$(mk_handoff_repo t8b attended nocode 'finders_reporting: 6
open_at_audit: [F1.2]')"
run_gate "$R" --check
check "declared open hand-off, attended at range_head, status-byte flip => valid" 0

R="$(mk_handoff_repo t8b2 attended nocode 'finders_reporting: 6')"
run_gate "$R" --check
check "same shape but NOT declared => still invalid" 1
check_out "the undeclared hand-off is named" "FAIL: record .*F1\.2 completed outside"

# The hole the first attempt opened, pinned shut: an ordinary item with a
# roadmap-only flip is NOT a hand-off, and declaring it does not make it one.
R="$(mk_handoff_repo t8c todo nocode 'finders_reporting: 6
open_at_audit: [F1.2]')"
run_gate "$R" --check
check "declared but merely todo at range_head => still invalid" 1
check_out "the false declaration is named" "was not an open hand-off at range_head"

R="$(mk_handoff_repo t8d attended code 'finders_reporting: 6
open_at_audit: [F1.2]')"
run_gate "$R" --check
check "declared hand-off whose flip carries code => still invalid" 1
check_out "the code-carrying flip is named" "FAIL: record .*F1\.2 completed outside"

R="$(mk_handoff_repo t8e attended nocode 'finders_reporting: 6
open_at_audit: [F1.2, F9.9]')"
run_gate "$R" --check
check "open_at_audit naming an item that does not exist => invalid" 1
check_out "the phantom id is named" "open_at_audit names F9\.9"

# T8f: `unscored:` — a panel that never ran is not an audit (a consumer's DS.5).
R="$(new_repo t8f)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
unscored: 3"
commit_all "$R" record
run_gate "$R" --check
check "unscored > 0 with no acknowledgement => invalid" 1
check_out "the failure points at the resumable run" "resume the run in workflow_run"

R="$(new_repo t8g)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
unscored: 3
unscored_accepted: capacity died mid-run; closing over it deliberately"
commit_all "$R" record
run_gate "$R" --check
check "unscored > 0 WITH an explicit acknowledgement => valid" 0

# T8p: `proofs_lost:` — an experiment that ran and was not read is not evidence (a consumer's F12).
R="$(new_repo t8p)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
proofs_dispatched: 4
proof_confirmed: 1
proof_refuted: 0
proof_unverifiable: 1
proofs_lost: 2"
commit_all "$R" record
run_gate "$R" --check
check "proofs_lost > 0 with no acknowledgement => invalid" 1
check_out "the failure says the verdicts are recoverable" "the journal holds the verdicts"

R="$(new_repo t8q)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
proofs_dispatched: 4
proofs_lost: 2
proofs_lost_accepted: harness outage; the two are re-filed as bucket-2 experiments deliberately"
commit_all "$R" record
run_gate "$R" --check
check "proofs_lost > 0 WITH an explicit acknowledgement => valid" 0

R="$(new_repo t8r)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
proofs_dispatched: 4
proof_confirmed: 3
proof_refuted: 1"
commit_all "$R" record
run_gate "$R" --check
check "the join keys without a proofs_lost key change nothing => valid" 0

R="$(new_repo t8s)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
proofs_lost:"
commit_all "$R" record
run_gate "$R" --check
check "an EMPTY proofs_lost value is not an absent key" 1

R="$(new_repo t8h)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
unscored: lots"
commit_all "$R" record
run_gate "$R" --check
check "non-numeric unscored => invalid (fail closed)" 1

# The two fail-opens a hostile review demonstrated: an EMPTY value (what a broken
# emitter writes) was treated as an absent key, and a digit string too large for
# `test -gt` made the shell error out and the record pass with the complaint on
# stderr, where no --check caller reads it.
R="$(new_repo t8j)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
unscored:"
commit_all "$R" record
run_gate "$R" --check
check "an EMPTY unscored value is not an absent key" 1
check_out "and it is named as not a count" "is not a count"

R="$(new_repo t8k)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
unscored: 99999999999999999999"
commit_all "$R" record
run_gate "$R" --check
check "an unscored count too large for arithmetic still fails" 1
check_out "the failure is on stdout, where --check callers read it" "unscored: 99999999999999999999"

R="$(new_repo t8i)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
unscored: 0"
commit_all "$R" record
run_gate "$R" --check
check "unscored: 0 is not a debt" 0

# T9: record for the WRONG milestone id in the filename slot -> invalid
R="$(new_repo t9)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F2 "$base" "$(head_sha "$R")" 0 0 0   # file is audits/F2.md, F1 unaudited
commit_all "$R" record
run_gate "$R" --check
check "record for other milestone leaves F1 in debt" 1
check_out "F1 still in debt" "FAIL: milestone F1 "

# T10: uncommitted done flip (working tree only) -> fail closed
R="$(new_repo t10)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'          # never committed
mk_record "$R" F1 "$base" "$base" 0 0 0
run_gate "$R" --check
check "uncommitted done flip => fail closed" 1

# mk_todo_followup <repo> <id> <milestone>: lint-clean todo follow-up item
mk_todo_followup() {
  local r="$1" id="$2" m="$3"
  cat > "$r/roadmap/$id.md" <<EOF_ITEM
---
id: $id
title: follow-up
status: todo
depends_on: []
review-dimensions: []
followup_of: $m
---

# $id — follow-up

## Spec
- **Surface:** src/fix.ts
- **Interfaces:** none
- **Out of scope:** everything else

## Acceptance (e2e)
- the finding is fixed
EOF_ITEM
}

# T11: counts inconsistent (raw != refuted + confirmed) -> invalid
R="$(new_repo t11)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 5 2 1
commit_all "$R" record
run_gate "$R" --check
check "raw != refuted+confirmed => invalid" 1

# T12: confirmed=1 but no finding block -> invalid
R="$(new_repo t12)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 1 0 1
commit_all "$R" record
run_gate "$R" --check
check "confirmed without finding block => invalid" 1

# T13: finding block missing disposition -> invalid
R="$(new_repo t13)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 1 0 1 '### 1. stale read
severity: high
lens: correctness
'
commit_all "$R" record
run_gate "$R" --check
check "finding without disposition => invalid" 1

# T14: dangling followup reference -> invalid
R="$(new_repo t14)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 1 0 1 '### 1. stale read
severity: high
lens: correctness
disposition: followup F1.9
'
commit_all "$R" record
run_gate "$R" --check
check "dangling followup ref => invalid" 1
check_out "names the dangling ref" "FAIL: record .*F1\.9"

# T15: fully closed record (fix_pr + followup + blocked) -> valid
R="$(new_repo t15)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_todo_followup "$R" F1.9 F1
mk_item "$R" F1.10 blocked 'followup_of: F1
blocked: should exports include archived rows?'
mk_record "$R" F1 "$base" "$(head_sha "$R")" 5 2 3 '### 1. stale read
severity: high
lens: correctness
disposition: fix_pr #42

### 2. missing index
severity: medium
lens: data-integrity
disposition: followup F1.9

### 3. export scope unclear
severity: low
lens: api-contract
disposition: blocked F1.10
'
commit_all "$R" record
run_gate "$R" --check
check "fully closed record => valid" 0

# T15b: follow-up completion after record should not invalidate it
# (done-flip loop must exclude items with followup_of:, just like item_rows does)
R="$(new_repo t15b)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
range_head="$(head_sha "$R")"
mk_record "$R" F1 "$base" "$range_head" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" record
# Now (after the record is committed) create and complete a follow-up item.
# This is the normal debt-drain flow: the follow-up was referenced in the record
# but only completes later (in a post-audit commit).
mk_todo_followup "$R" F1.9 F1
commit_all "$R"
# Flip F1.9 to done while preserving its followup_of: key (portable awk+mv, not sed -i)
awk '{ sub(/^status: todo$/, "status: done"); print }' "$R/roadmap/F1.9.md" > "$R/roadmap/F1.9.md.tmp" && mv "$R/roadmap/F1.9.md.tmp" "$R/roadmap/F1.9.md"
grep -q '^status: done$' "$R/roadmap/F1.9.md" || { echo 'T15b fixture broken: flip did not apply'; exit 1; }
commit_all "$R"
run_gate "$R" --check
check "follow-up completing after record doesn't invalidate it" 0

# T16: no debt -> any file list passes
R="$(new_repo t16)"
mk_item "$R" F1.1 todo
commit_all "$R"
run_gate "$R" --files roadmap/F1.2.md src/a.ts
check "no debt => merge mode passes" 0

# T17: debt + code-only PR -> pass
R="$(new_repo t17)"
mk_item "$R" F1.1 'done'
commit_all "$R"
run_gate "$R" --files src/a.ts docs/x.md
check "debt + code-only PR => pass" 0

# T18: debt + roadmap-advancing PR -> deny
run_gate "$R" --files roadmap/F2.1.md src/a.ts
check "debt + item-file PR => deny" 1
check_out "deny names the debt" "FAIL: audit debt .*F1"

# T19: debt + discharge PR (record + follow-up in same PR) -> pass
run_gate "$R" --files roadmap/audits/F1.md roadmap/F1.9.md ROADMAP.md
check "discharge PR passes" 0

# T20: debt + record for a NON-debt milestone does not discharge -> deny
run_gate "$R" --files roadmap/audits/F9.md roadmap/F2.1.md
check "wrong-milestone record does not discharge" 1

# T21: subdir files (ideas/) are not item files -> pass
run_gate "$R" --files roadmap/ideas/some-idea.md
check "ideas/ files do not trigger the gate" 0
# T21b: the discovered inbox is exempt the same way — this exemption is what
# makes a mid-run discovered note safe to carry on ANY PR during audit debt,
# where an item file would be denied (playbook "Discovered work").
run_gate "$R" --files roadmap/discovered/pager-strands-focus-0a1b2c.md roadmap/discovered/archive/old-111111.md src/a.ts
check "discovered/ notes (and their archive) do not trigger the gate" 0
run_gate "$R" --files roadmap/discovered/pager-strands-focus-0a1b2c.md roadmap/F2.2.md
check "...but a promoted item file riding with a note still does" 1

# T22-T24: invalid record (unresolvable range_head, T7 fixture shape) must join
# the debt set SILENTLY in merge mode, not deny outright. Regression: every
# internal fail() inside validate_record set the shared `fails` global, and
# only the record-MISSING branch was --check-gated, so an INVALID record used
# to deny even code-only PRs in --files mode.
R="$(new_repo t22)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "0000000000000000000000000000000000000000" 0 0 0
commit_all "$R" record

# T22: invalid record + code-only PR -> pass
run_gate "$R" --files src/a.ts docs/x.md
check "invalid record + code-only PR => pass" 0

# T23: invalid record + item-file PR -> deny (invalid record still counts as debt)
run_gate "$R" --files roadmap/F2.1.md
check "invalid record + item-file PR => deny" 1
check_out "deny names the debt for invalid record" "FAIL: audit debt .*F1"

# T24: invalid record + discharge PR (record path present) -> pass
run_gate "$R" --files roadmap/audits/F1.md roadmap/F2.1.md
check "discharge PR may fix an invalid record" 0

# --check on the same repo still fails AND still prints the range_head
# diagnostic (guards the re-emit path — no loss of --check diagnostics)
run_gate "$R" --check
check "--check still denies invalid record" 1
check_out "--check still prints the range_head diagnostic" "FAIL: record .*range_head"

# T25: CLAUDE.md using the SHIPPED TEMPLATE's exact commented `backlog.dir:`
# style (copied verbatim from plugin/templates/CLAUDE.md) with a complete
# milestone and no record. Regression: cfg_get used to capture the whole rest
# of the line, so BACKLOG_DIR became "roadmap/  ... Backlog format"/ (a
# nonexistent dir) -> item_rows found zero items -> gate passed unconditionally
# on every template-scaffolded repo. Must now deny, naming the milestone.
R="$(new_repo t25)"
mk_item "$R" F1.1 'done'
commit_all "$R"
{
  printf '## sweap config\n'
  printf 'backlog.dir:      roadmap/                  # one file per item — see playbook "Backlog format"\n'
  printf 'audit.baseline:   []\n'
} > "$R/CLAUDE.md"
commit_all "$R" "template-style CLAUDE.md"
run_gate "$R" --check
check "template-commented backlog.dir still finds the debt" 1
check_out "debt names milestone despite the inline comment" "FAIL: milestone F1 .*no audit record"

# T26: inline list + trailing comment (`audit.baseline: [F1] # grandfathered`)
# must strip the comment while keeping the list intact, so F1 stays exempt.
R="$(new_repo t26)"
mk_item "$R" F1.1 'done'
commit_all "$R"
printf '## sweap config\naudit.baseline: [F1] # grandfathered\n' > "$R/CLAUDE.md"
commit_all "$R" "baseline with inline comment"
run_gate "$R" --check
check "inline-comment baseline still exempts F1" 0

# --- record format versioning -----------------------------------------------------
# There is NO grandfathering. An earlier gate reported an already-merged record
# with no `sweap_format:` as STALE (non-blocking) — built for a consumer's F9's prose
# record, long since migrated. It was a hole: deleting that one key from ANY
# merged record downgraded its validation failure to a warning. Milestones that
# predate adoption are exempted by `audit.baseline`, which is explicit.
anchor_main() { git -C "$1" update-ref refs/remotes/origin/main HEAD; }
# mk_prose_record <repo> <milestone>: a pre-format record — pure prose, no frontmatter.
mk_prose_record() { printf '# %s milestone audit\n\nWe audited it. Trust me.\n' "$2" > "$1/roadmap/audits/$2.md"; }

# T27: a record that DECLARES a format this gate does not speak is hard debt —
# it carries sweap_format, so it is not inherited, it is wrong.
R="$(new_repo t27)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0
sed -i.bak 's/^sweap_format: 1$/sweap_format: 2/' "$R/roadmap/audits/F1.md" && rm -f "$R/roadmap/audits/F1.md.bak"
commit_all "$R" rec
anchor_main "$R"
run_gate "$R" --check
check "unknown sweap_format => hard debt" 1
check_out "names the format mismatch" "sweap_format: 2 but this gate speaks format 1"

# T28: an ALREADY-MERGED pre-format record is hard debt, in both modes.
R="$(new_repo t28)"
mk_item "$R" F1.1 'done'
mk_prose_record "$R" F1
commit_all "$R"
anchor_main "$R"
run_gate "$R" --check
check "merged pre-format record => hard debt" 1
check_out "judged strictly, not grandfathered" "FAIL: record roadmap/audits/F1.md: missing sweap_format:"
run_gate "$R" --files roadmap/F2.1.md
check "and it blocks an item-file PR" 1

# T29: THE HOLE. A merged record that fails validation must not become
# non-blocking by ALSO losing its sweap_format: key.
R="$(new_repo t29)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0
commit_all "$R" rec
anchor_main "$R"
sed -i.bak '/^range_head:/d; /^sweap_format:/d' "$R/roadmap/audits/F1.md" && rm -f "$R/roadmap/audits/F1.md.bak"
commit_all "$R" "strip two keys"
run_gate "$R" --check
check "stripping sweap_format does not downgrade a broken record" 1

# T30: a pre-format record introduced by the work under review
# (its adding commit is not reachable from origin/main) is judged strictly, like
# every other.
R="$(new_repo t30)"
mk_item "$R" F1.1 'done'
commit_all "$R"
anchor_main "$R"
mk_prose_record "$R" F1
commit_all "$R" "sneak in a prose record"
run_gate "$R" --check
check "newly-added pre-format record => hard debt" 1
check_out "judged strictly, not grandfathered" "FAIL: record roadmap/audits/F1.md: missing sweap_format:"
run_gate "$R" --files roadmap/F2.1.md
check "newly-added pre-format record still blocks merges" 1

# T31: no mainline anchor (no remote) => nothing can be proven inherited, so the
# gate judges strictly. Uncertainty is never a free pass.
R="$(new_repo t31)"
mk_item "$R" F1.1 'done'
mk_prose_record "$R" F1
commit_all "$R"
run_gate "$R" --check
check "no origin/main => pre-format record judged strictly" 1

# --- defects: collapsing converged findings -------------------------------------
# A multi-lens ensemble converging on ONE defect is the normal case, not an edge
# case (a consumer's F9: six lenses hit the same claim-lease bug). Blocks are
# dispositions, not findings.

# T32a: without `defects:`, blocks must still equal confirmed (unchanged contract).
R="$(new_repo t32a)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 6 0 6 '### 1. a
disposition: fix_pr #1
### 2. b
disposition: fix_pr #2'
commit_all "$R" rec
run_gate "$R" --check
check "no defects: key => blocks must equal confirmed" 1

# T32b: `defects: 2` lets 6 converged findings collapse to 2 disposition blocks.
sed -i.bak 's/^confirmed: 6$/confirmed: 6\ndefects: 2/' "$R/roadmap/audits/F1.md" && rm -f "$R/roadmap/audits/F1.md.bak"
commit_all "$R" collapse
run_gate "$R" --check
check "defects: collapses converged findings" 0

# T32c: a collapse may merge, never invent — defects > confirmed is rejected.
sed -i.bak 's/^defects: 2$/defects: 9/' "$R/roadmap/audits/F1.md" && rm -f "$R/roadmap/audits/F1.md.bak"
commit_all "$R" overclaim
run_gate "$R" --check
check "defects > confirmed => invalid" 1
check_out "names the collapse rule" "defects (9) must be >0 and <= total confirmed across all axes (6)"

# T32d: nor may it drop everything — confirmed findings must land somewhere.
sed -i.bak 's/^defects: 9$/defects: 0/' "$R/roadmap/audits/F1.md" && rm -f "$R/roadmap/audits/F1.md.bak"
commit_all "$R" dropall
run_gate "$R" --check
check "defects: 0 with confirmed findings => invalid" 1

# --- multi-axis audits (code + Tier-2 UI) ---------------------------------------
# A UI-heavy milestone is audited on two axes, each a separate run with its own
# lens set, stats and journal. A consumer's F9: 54/34/20 on code, 11/9/2 on UI, and the
# two UI survivors (FK.4, FK.5) needed disposition blocks that no single
# `confirmed` count could account for.
add_axis() { # add_axis <repo> <milestone> <axis> <raw> <refuted> <confirmed>
  local r="$1" m="$2" ax="$3"
  python3 - "$r/roadmap/audits/$m.md" "$ax" "$4" "$5" "$6" <<'PYEOF'
import sys
p,ax,raw,ref,conf=sys.argv[1:6]
s=open(p).read().split('---')
fm=s[1].rstrip('\n')
fm+=f"\naxes: [{ax}]\n{ax}.raw: {raw}\n{ax}.refuted: {ref}\n{ax}.confirmed: {conf}\n"
fm+=f"{ax}.lens_mode: explicit\n{ax}.lenses: [hierarchy, a11y]\n{ax}.workflow_run: wf_ui\n{ax}.journal_sha256: beef\n"
open(p,'w').write('---'+fm+'\n---'+'---'.join(s[2:]))
PYEOF
}

# T34: a UI-axis survivor may carry its own disposition block. Primary confirmed
# is 1, UI confirmed is 2 => 3 blocks are legitimate.
R="$(new_repo t34)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 1 0 1 '### 1. code defect
disposition: fix_pr #1
### 2. ui a11y defect
disposition: fix_pr #2
### 3. ui focus defect
disposition: fix_pr #3'
add_axis "$R" F1 ui 11 9 2
commit_all "$R" rec
run_gate "$R" --check
check "UI-axis survivors get their own disposition blocks" 0

# T35: a declared axis must carry its full key set.
R="$(new_repo t35)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 1 0 1 '### 1. x
disposition: fix_pr #1'
sed -i.bak 's/^confirmed: 1$/confirmed: 1\naxes: [ui]/' "$R/roadmap/audits/F1.md" && rm -f "$R/roadmap/audits/F1.md.bak"
commit_all "$R" rec
run_gate "$R" --check
check "declared axis missing its keys => invalid" 1
check_out "names the missing axis key" "axis 'ui' is declared but ui.raw: is missing"

# T36: axis stats must themselves add up.
R="$(new_repo t36)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 1 0 1 '### 1. x
disposition: fix_pr #1'
add_axis "$R" F1 ui 11 9 5
commit_all "$R" rec
run_gate "$R" --check
check "axis raw != refuted + confirmed => invalid" 1

# T37: blocks are still bounded — an axis does not license unlimited blocks.
R="$(new_repo t37)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 1 0 1 '### 1. a
disposition: fix_pr #1
### 2. b
disposition: fix_pr #2
### 3. c
disposition: fix_pr #3
### 4. d
disposition: fix_pr #4'
add_axis "$R" F1 ui 11 9 2
commit_all "$R" rec
run_gate "$R" --check
check "blocks beyond total confirmed across axes => invalid" 1

# --- T38-T43: the milestone boundary -------------------------------------------
# The final PR of a milestone is the one merge the gate cannot ask for a record
# on: the audit only runs against the merged mainline (playbook, "Audit
# evidence"), and validate_record enforces that (range_head ancestor of HEAD).
# Before this, that PR was denied in BOTH modes on its own checkout, so no
# milestone could ever be completed. A consumer hit it on F10.4, 2026-08-15.
#
# with_anchor <ref> <repo> <args...>: run the gate with SWEAP_MAIN_REF set.
# Exported/unset around the call rather than prefixed onto run_gate — a
# `VAR=x func` prefix on a FUNCTION can persist past the call in bash.
with_anchor() { local a="$1"; shift; export SWEAP_MAIN_REF="$a"; run_gate "$@"; unset SWEAP_MAIN_REF; }

# boundary_repo <name>: echoes "<repo> <base_sha>". At base_sha F1.1 is done and
# F1.2 is todo (F1 incomplete); the tip flips F1.2 to done, exactly as the PR
# that completes the milestone does.
boundary_repo() {
  local r; r="$(new_repo "$1")"
  mk_item "$r" F1.1 'done'
  mk_item "$r" F1.2 todo
  commit_all "$r" base
  local b; b="$(head_sha "$r")"
  mk_item "$r" F1.2 'done'
  commit_all "$r" "complete F1"
  printf '%s %s\n' "$r" "$b"
}

# T38: --check on the completing diff -> pass, and say why
read -r R BASE <<<"$(boundary_repo t38)"
with_anchor "$BASE" "$R" --check
check "milestone completed by this diff => --check passes" 0
check_out "--check explains the deferral" "^DEFERRED: milestone F1 becomes complete"

# T39: --files on the completing diff -> NOT denied. This is the case that
# actually unblocks the merge: the CI job runs --files on the PR's own checkout,
# and the PR touches the very item file that completed the milestone, so a
# --check-only exemption would leave the deadlock intact.
with_anchor "$BASE" "$R" --files roadmap/F1.2.md ROADMAP.md
check "completing PR is not denied in merge mode" 0

# T40: one PR later the exemption is GONE. The anchor now contains the
# completion, so F1 is real debt and the next backlog-advancing PR is denied.
with_anchor "$(head_sha "$R")" "$R" --files roadmap/F2.1.md
check "after the completion lands, debt blocks the next item PR" 1
check_out "post-landing denial names F1" "FAIL: audit debt .*F1"
with_anchor "$(head_sha "$R")" "$R" --check
check "after the completion lands, --check reports the debt" 1
check_out "post-landing --check names F1" "FAIL: milestone F1 is complete but has no audit record"

# T41: the exemption is per-milestone, not a blanket pass. Debt inherited from
# the anchor still fails on the very same diff that completes another milestone.
R="$(new_repo t41)"
mk_item "$R" F0.1 'done'
mk_item "$R" F1.1 'done'
mk_item "$R" F1.2 todo
commit_all "$R" base
BASE="$(head_sha "$R")"
mk_item "$R" F1.2 'done'
commit_all "$R" "complete F1"
with_anchor "$BASE" "$R" --check
check "inherited debt still fails on a completing diff" 1
check_out "inherited debt names F0" "FAIL: milestone F0 is complete but has no audit record"
check_out "and F1 is still deferred" "^DEFERRED: milestone F1"
with_anchor "$BASE" "$R" --files roadmap/F1.2.md
check "inherited debt still denies the completing PR in merge mode" 1

# T42: FAILS CLOSED on an unresolvable anchor — an unknown base exempts nothing,
# so the pre-existing behaviour (and T3) is what a bogus ref gets.
read -r R BASE <<<"$(boundary_repo t42)"
with_anchor "refs/heads/no-such-branch-here" "$R" --check
check "unresolvable anchor => nothing is exempt (fails closed)" 1
check_out "fail-closed names the milestone" "FAIL: milestone F1 is complete but has no audit record"

# T43: SCOPE — the exemption covers a MISSING record only. A record PRESENT on
# the completing diff is validated strictly, because CI is the only surface that
# catches a malformed record before it merges.
read -r R BASE <<<"$(boundary_repo t43)"
mk_record "$R" F1 "$BASE" "$(head_sha "$R")" 5 1 1 '### 1. x
disposition: fix_pr #1'
commit_all "$R" rec
with_anchor "$BASE" "$R" --check
check "a record present on the completing diff is still validated" 1
check_out "malformed record on the completing diff is named" "FAIL: record .*raw (5)"

# --- hand-off provenance (attended is authored, never transitioned into) --------
# mk_attended <repo> <id>: a valid hand-off item (handoff: + ## Hand-off).
mk_attended() {
  local r="$1" id="$2"
  { printf -- '---\nid: %s\ntitle: %s\nstatus: attended\ndepends_on: []\nreview-dimensions: []\n' "$id" "$id"
    printf 'handoff: Create the live account and paste its key into .env.local\n---\n\n'
    printf '# %s\n\n## Hand-off\n- **Steps:** create the account, copy the key\n' "$id"
  } > "$r/roadmap/$id.md"
}

# T44: a hand-off AUTHORED as attended (born that way) passes.
R="$(new_repo t44)"
mk_attended "$R" F1.1
commit_all "$R" author-handoff
run_gate "$R" --check
check "attended item authored as attended passes provenance" 0

# T45: a todo item LATER flipped to attended fails — the laundering move.
R="$(new_repo t45)"
mk_item "$R" F1.1 todo
commit_all "$R" author-todo
mk_attended "$R" F1.1
commit_all "$R" relabel
run_gate "$R" --check
check "todo later flipped to attended fails provenance" 1
check_out "the violation names the item" "FAIL: hand-off F1.1: status: attended was introduced by"

# T46: blocked -> attended fails too (relabelling stuck work is the exact hazard).
R="$(new_repo t46)"
mk_item "$R" F1.1 blocked 'blocked: which provider should we use?'
commit_all "$R" author-blocked
mk_attended "$R" F1.1
commit_all "$R" relabel
run_gate "$R" --check
check "blocked later flipped to attended fails provenance" 1

# T47: an UNCOMMITTED hand-off is skipped, not failed — /sweap:roadmap lints items in
# the working tree before they are ever committed.
R="$(new_repo t47)"
mk_attended "$R" F1.1
run_gate "$R" --check
check "uncommitted attended item is not judged on provenance" 0

# T48: attended -> done is legal (only items CURRENTLY attended are judged).
# F1.2 stays todo so completing F1.1 does not also complete the milestone — this
# case is about provenance, not about audit debt.
R="$(new_repo t48)"
mk_attended "$R" F1.1
mk_item "$R" F1.2 todo
commit_all "$R" author-handoff
mk_item "$R" F1.1 'done'
commit_all "$R" human-finished-it
run_gate "$R" --check
check "a completed hand-off (attended -> done) is not a provenance violation" 0

# T49: an attended item keeps its milestone INCOMPLETE, so no audit is due and no
# debt accrues. This is the property that makes the whole feature free at the gate.
R="$(new_repo t49)"
mk_item "$R" F1.1 'done'
mk_attended "$R" F1.2
commit_all "$R" mixed
run_gate "$R" --check
check "an open hand-off keeps its milestone incomplete (no audit debt)" 0

# --- blocked-question aging (AGING:, informational, never a failure) -----------
# The whole point of this block is that it CANNOT change an exit code. If a
# future edit lets it, these are the tests that catch it.
mk_blocked() { # mk_blocked <repo> <id> [carried]
  local r="$1" id="$2" carried="${3:-}"
  { printf -- '---\nid: %s\ntitle: %s\nstatus: blocked\ndepends_on: []\nreview-dimensions: []\n' "$id" "$id"
    printf 'blocked: "Should the row lead with the file name? Answer with > ANSWER: add it / skip it."\n'
    [ -n "$carried" ] && printf 'carried: %s\n' "$carried"
    printf -- '---\n\n# %s\n' "$id"
  } > "$r/roadmap/$id.md"
}

# T50: a blocked item with no debt anywhere still exits 0, and says so.
R="$(new_repo t50)"
mk_blocked "$R" F1.1
mk_item "$R" F1.2 todo
commit_all "$R" blocked-question
run_gate "$R" --check
check "a blocked question never fails the gate" 0
check_out "AGING line names the item" "AGING: blocked F1\.1 "
check_out "AGING line points at /sweap:unblock" "/sweap:unblock F1\.1"

# T51: absent carried: reads as 0, not as an error or a blank.
check_out "absent carried: reads as 0" "carried 0 milestone boundary"
# A blocked: value is normally written already-quoted; the line must not double up.
check_out "an already-quoted question is not double-quoted" ': "Should the row'

# T52: at carried >= 2 the message changes from offered to ASKED — this is the
# bounded-deferral deadline, and the wording is the only thing that carries it.
R="$(new_repo t52)"
mk_blocked "$R" F1.1 2
mk_item "$R" F1.2 todo
commit_all "$R" carried-twice
run_gate "$R" --check
check "a twice-carried question still does not fail the gate" 0
check_out "carried 2 says ASKED, not offered" "AGING: blocked F1\.1 — carried 2 .*ASKED, not offered"

# T53: AGING coexists with real audit debt without masking it — the debt still
# fails, still names the milestone, and the AGING line rides alongside.
R="$(new_repo t53)"
mk_item "$R" F1.1 'done'
mk_blocked "$R" F2.1
commit_all "$R" debt-and-a-question
run_gate "$R" --check
check "audit debt still fails with a blocked item present" 1
check_out "debt is still named" "FAIL: milestone F1 .*no audit record"
check_out "AGING rides alongside the failure" "AGING: blocked F2\.1 "

# T54: merge mode (--files) says nothing about blocked items. Blocked questions
# are a boundary concern; the merge path must stay silent and fast.
R="$(new_repo t54)"
mk_blocked "$R" F1.1
mk_item "$R" F1.2 todo
commit_all "$R" q
run_gate "$R" --files src/a.ts
check "merge mode passes with a blocked item" 0
if printf '%s\n' "$OUT" | grep -q '^AGING:'; then
  fail=$((fail+1)); printf '  FAIL  merge mode must not print AGING lines\n%s\n' "$OUT"
else
  pass=$((pass+1)); printf '  PASS  merge mode prints no AGING lines\n'
fi

# --- "this audit ran" is a separate claim from "this audit was clean" ----------
# A 0/0/0 record satisfies every other check in validate_record: required keys
# present, raw == refuted + confirmed, blocks == defects, binding intact. It is
# also precisely what a run whose finders ALL died emits. These cases pin the
# affirmative evidence that separates the two.

# T55: zero findings with no evidence of work -> invalid, and says why
R="$(new_repo t55)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0
commit_all "$R" record
run_gate "$R" --check
check "zero-findings record without finders_reporting => debt" 1
check_out "the failure names the missing evidence" "raw: 0 but no finders_reporting:"

# T56: zero findings, and the evidence says nothing reported -> invalid
R="$(new_repo t56)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 0"
commit_all "$R" record
run_gate "$R" --check
check "zero findings from zero reporting finders => debt" 1
check_out "it is called a dead run, not a clean milestone" "not a clean milestone"

# T57: zero findings with a non-numeric count -> invalid
R="$(new_repo t57)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: all of them"
commit_all "$R" record
run_gate "$R" --check
check "non-numeric finders_reporting => debt" 1
check_out "names the numeric requirement" "finders_reporting must be numeric"

# T58: the demand is scoped to a zero-findings record. A record that found things
# is self-evidently the product of a run, and every record written before this
# key existed must keep validating (purely additive, no sweap_format bump).
R="$(new_repo t58)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 1 0 1 '### 1. a
disposition: fix_pr #1'
commit_all "$R" record
run_gate "$R" --check
check "a record with findings needs no finders_reporting" 0

# T59: the UI axis is a different producer and is not conscripted into this.
R="$(new_repo t59)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6
axes: [ui]
ui.raw: 0
ui.refuted: 0
ui.confirmed: 0
ui.lens_mode: explicit
ui.lenses: [a11y]
ui.workflow_run: wf_ui
ui.journal_sha256: beef"
commit_all "$R" record
run_gate "$R" --check
check "a zero UI axis needs no ui.finders_reporting" 0

# --- item-file frontmatter parsing -----------------------------------------------
# The item scan (audit-gate.sh's ITEM_SCAN_AWK) replaced a per-file
# basename+fm_get fan-out with one awk pass, so the parsing rules the old shape
# got for free from `frontmatter | sed | head -1 | sed` are now this scan's job.
# Each case below pins one of them THROUGH OBSERVABLE GATE BEHAVIOUR: a
# milestone is complete iff every one of its non-follow-up items reads `done`,
# and a complete milestone with no record is debt. So "this file parsed as done"
# and "this file did not" are exactly distinguishable by the exit code.

# T60: FIRST-wins on a duplicate key (fm_get's `| head -1`). This repo
# deliberately differs from last-wins parsers elsewhere; sweap-board.test.mjs
# pins the same rule on the JS side. `done` first, `todo` second => done.
R="$(new_repo t60)"
printf -- '---\nid: F1.1\nstatus: done\nstatus: todo\n---\n\n# F1.1\n' > "$R/roadmap/F1.1.md"
commit_all "$R"
run_gate "$R" --check
check "duplicate status: first wins (done, then todo => done)" 1
check_out "first-wins completes the milestone" "FAIL: milestone F1 .*no audit record"

# T61: and the other direction, which is what a last-wins parser would get
# wrong in the DANGEROUS direction (inventing a completion).
R="$(new_repo t61)"
printf -- '---\nid: F1.1\nstatus: todo\nstatus: done\n---\n\n# F1.1\n' > "$R/roadmap/F1.1.md"
commit_all "$R"
run_gate "$R" --check
check "duplicate status: first wins (todo, then done => todo)" 0

# T62: a file whose line 1 is not `---` has NO frontmatter at all — keys in its
# body are not frontmatter and must not be read (the old `frontmatter` awk
# exited at NR==1; the scan breaks out of its getline loop).
R="$(new_repo t62)"
mk_item "$R" F1.1 'done'
printf '# F1.2\n\n---\nid: F1.2\nstatus: done\n---\n' > "$R/roadmap/F1.2.md"
commit_all "$R"
run_gate "$R" --check
check "no frontmatter => unknown, body keys not read" 0

# T63: a CRLF checkout still parses — `\r$` is stripped before anything is
# compared, so line 1 `---\r` is still the frontmatter opener (without the
# strip this file would read as having no frontmatter, i.e. `unknown`).
R="$(new_repo t63)"
printf -- '---\r\nid: F1.1\r\nstatus: done\r\n---\r\n\r\n# F1.1\r\n' > "$R/roadmap/F1.1.md"
commit_all "$R"
run_gate "$R" --check
check "CRLF item file parses (\\r stripped)" 1
check_out "CRLF item counts toward completion" "FAIL: milestone F1 .*no audit record"

# T64: a filename with no dot is not an item file (`case "$id" in *.*)`).
# roadmap/F1.md is a milestone-level note, not an item — if it were counted its
# `todo` would hold F1 open forever.
R="$(new_repo t64)"
mk_item "$R" F1.1 'done'
printf -- '---\nid: F1\nstatus: todo\n---\n\n# F1\n' > "$R/roadmap/F1.md"
commit_all "$R"
run_gate "$R" --check
check "dotless filename is not an item file" 1
check_out "dotless file did not hold the milestone open" "FAIL: milestone F1 .*no audit record"

# T65: a present-but-empty `status:` renders `unknown`, exactly like a missing
# one — not `done`, and not a crash.
R="$(new_repo t65)"
mk_item "$R" F1.1 'done'
printf -- '---\nid: F1.2\nstatus:\n---\n\n# F1.2\n' > "$R/roadmap/F1.2.md"
commit_all "$R"
run_gate "$R" --check
check "empty status: => unknown, not done" 0

# T66: a non-empty followup_of: excludes the item from its milestone entirely —
# triage debt OF a milestone is not a member of it, so it must not hold the
# milestone open.
R="$(new_repo t66)"
mk_item "$R" F1.1 'done'
mk_item "$R" F1.2 todo 'followup_of: F1'
commit_all "$R"
run_gate "$R" --check
check "followup_of: excludes the item from its milestone" 1
check_out "follow-up did not hold the milestone open" "FAIL: milestone F1 .*no audit record"

# T67: a filename containing a space is still an item file. The scan hands paths
# to awk as argv entries it opens itself, so nothing word-splits: this item's
# `todo` must still hold F1 open (a dropped path would read as a completion).
R="$(new_repo t67)"
mk_item "$R" F1.1 'done'
printf -- '---\nid: F1.2\nstatus: todo\n---\n\n# F1.2\n' > "$R/roadmap/F1.2 note.md"
commit_all "$R"
run_gate "$R" --check
check "filename with a space is still read" 0

# T68: an UNREADABLE item file yields no frontmatter, i.e. `unknown` — it is NOT
# silently dropped from its milestone (dropping it would manufacture a
# completion out of a permissions problem). Root ignores the mode bits, so the
# assertion follows what this process can actually read; the suite stays green
# either way and the pass count is stable.
R="$(new_repo t68)"
mk_item "$R" F1.1 'done'
mk_item "$R" F1.2 'done'
commit_all "$R"
chmod 000 "$R/roadmap/F1.2.md"
run_gate "$R" --check
if [ -r "$R/roadmap/F1.2.md" ]; then
  check "unreadable item file => unknown, not skipped (readable as root: parses)" 1
else
  check "unreadable item file => unknown, not skipped" 0
fi
chmod 644 "$R/roadmap/F1.2.md"


# --- 0.32.0: one pickaxe for the backlog, each disposition ref judged once, ---
# --- the repo root fail-closed, hermetic git ------------------------------------
# The per-item `git log -S` + `merge-base` pair became one directory-wide pickaxe
# joined against one rev-list per record (2026-09-23 memo). These pin the three
# histories where a directory-wide -S could plausibly differ from per-path.

# T70: co-edit — one commit flips F1.2 to done AND edits F1.1's body. The pickaxe
# lists a path only when ITS match count changed, so F1.1's flip stays its
# original commit (inside the range) and the record validates; the same commit
# placed after range_head must fail F1.2 only.
R="$(new_repo t70)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'; mk_item "$R" F1.2 todo; commit_all "$R" "F1.1 done, F1.2 todo"
rh="$(head_sha "$R")"
mk_item "$R" F1.2 'done'; printf '\nbody edit\n' >> "$R/roadmap/F1.1.md"; commit_all "$R" "flip F1.2 + co-edit F1.1"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" 'finders_reporting: 3'
commit_all "$R" rec
run_gate "$R" --check
check "T70a: co-edit commit inside the range => valid" 0
mk_record "$R" F1 "$base" "$rh" 0 0 0 "" 'finders_reporting: 3'
commit_all "$R" "rec with range_head before the co-edit"
run_gate "$R" --check
check "T70b: range_head before the co-edit => F1.2 outside, invalid" 1
check_out "T70b: names F1.2, not the co-edited F1.1" "FAIL: record .*F1\.2 completed outside"
if printf '%s\n' "$OUT" | grep -q 'F1\.1 completed outside'; then fail=$((fail+1)); printf '  FAIL  T70b: F1.1 wrongly attributed to the co-edit commit\n'; else pass=$((pass+1)); printf '  PASS  T70b: F1.1 keeps its own flip commit\n'; fi

# T71: flip-unflip-flip — the OLDEST flip is the one that must be in range
# (per-path semantics: `git log -S | tail -1`). Record range_head at the first
# flip => valid even though a later re-flip is outside it.
R="$(new_repo t71)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'; commit_all "$R" "flip"
rh="$(head_sha "$R")"
mk_item "$R" F1.1 todo; commit_all "$R" "unflip"
mk_item "$R" F1.1 'done'; commit_all "$R" "flip again"
mk_record "$R" F1 "$base" "$rh" 0 0 0 "" 'finders_reporting: 3'
commit_all "$R" rec
run_gate "$R" --check
check "T71: oldest flip inside the range => valid (re-flip later is not the flip)" 0

# T72: a record that names the same follow-up under two blocks is judged once
# per (kind, id) and still validates; a `blocked` ref whose status is not blocked
# still fails even when the same id passed as a `followup` ref.
R="$(new_repo t72)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'; commit_all "$R"
mk_todo_followup "$R" F1.9 F1
mk_record "$R" F1 "$base" "$(head_sha "$R")" 2 0 2 $'### one\ndisposition: followup F1.9\n\n### two\ndisposition: followup F1.9\n' 'finders_reporting: 3'
commit_all "$R" rec
run_gate "$R" --check
check "T72a: the same follow-up under two blocks => valid, judged once" 0
mk_record "$R" F1 "$base" "$(head_sha "$R")" 2 0 2 $'### one\ndisposition: followup F1.9\n\n### two\ndisposition: blocked F1.9\n' 'finders_reporting: 3'
commit_all "$R" "rec2"
run_gate "$R" --check
check "T72b: followup F1.9 passes but blocked F1.9 (status todo) still fails" 1
check_out "T72b: the blocked-status failure is named" "disposition says blocked but its status is not"

# T73: the repo root. From a subdirectory the gate used to find no CLAUDE.md, no
# items, no debt — exit 0, vacuous. Now it runs from the toplevel and gives the
# same verdict; outside a work tree it fails closed.
R="$(new_repo t73)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'; commit_all "$R"
mk_record "$R" F1 "$base" "0000000000000000000000000000000000000000" 0 0 0
commit_all "$R" "invalid record"
mkdir -p "$R/apps/web"
OUT="$( (cd "$R/apps/web" && bash "$GATE" --files roadmap/F2.1.md) 2>&1)"; RC=$?
check "T73a: run from a subdirectory => same deny as from the root" 1
check_out "T73a: the debt is named" "FAIL: audit debt .*F1"
NOGIT="$WORK/nogit"; mkdir -p "$NOGIT"
OUT="$( (cd "$NOGIT" && bash "$GATE" --files roadmap/F2.1.md) 2>&1)"; RC=$?
check "T73b: outside a git work tree => fail closed, not exit 0" 1
check_out "T73b: says why" "not inside a git work tree"

# T74: hermetic git — a `git replace` graft that would un-ancestor range_base
# from range_head must not change the verdict (replace refs are ignored for the
# whole run), and `log.follow = true` in the repo config must not either.
R="$(new_repo t74)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'; commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" 'finders_reporting: 3'
commit_all "$R" rec
run_gate "$R" --check
check "T74a: baseline valid" 0
orphan="$(git -C "$R" commit-tree -m orphan "$(git -C "$R" rev-parse 'HEAD^{tree}')")"
git -C "$R" replace --graft "$(git -C "$R" rev-parse HEAD~1)" "$orphan" >/dev/null 2>&1
git -C "$R" config log.follow true
run_gate "$R" --check
check "T74b: a replace graft and log.follow=true change nothing" 0


# T75: the pickaxe is PER PATH and must stay so. A branch flips F1.1 done, the
# merge puts F1.1 back to todo (TREESAME to the mainline parent for that path,
# so per-path history follows the mainline only), and the mainline flips F1.1
# done AFTER the audit's range_head. The item completed outside the range and
# the record must fail. A directory-wide `-S -- roadmap/` walks the branch side
# (the merge is not TREESAME on the directory), attributes the older branch flip,
# and validates the record — the fail-open a 2026-09-23 review caught before it
# shipped. This test is the fence.
R="$(new_repo t75)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 todo; mk_item "$R" F1.2 todo; commit_all "$R" "items todo"
git -C "$R" checkout -q -b side
mk_item "$R" F1.1 'done'; commit_all "$R" "side: F1.1 done"
mk_item "$R" F1.2 'done'; commit_all "$R" "side: F1.2 done"
git -C "$R" checkout -q -
git -C "$R" -c user.email=t@t -c user.name=t merge -q --no-ff --no-commit side >/dev/null 2>&1
mk_item "$R" F1.1 todo; commit_all "$R" "merge side, F1.1 kept todo"
mh="$(head_sha "$R")"
mk_item "$R" F1.1 'done'; commit_all "$R" "main: F1.1 done after the merge"
mk_record "$R" F1 "$base" "$mh" 0 0 0 "" 'finders_reporting: 3'
commit_all "$R" rec
run_gate "$R" --check
check "T75: a merge TREESAME on the item path but not on the directory => per-path flip is the later mainline commit, record invalid" 1
check_out "T75: names F1.1 as completed outside the range" "FAIL: record .*F1\.1 completed outside"

# T76: a one-seat record (0.52.0). Removed findings are listed after the blocks
# in a `## Refuted (no disposition)` section of `- ` bullets, and the blocks carry
# `refute_score:` / `route:` lines. The gate counts `^### ` over the whole body
# and wants exactly one `^disposition:` per block, everything after the last
# `### ` belonging to the last block, so the section must contain neither. No
# gate change: this pins that the shape the workflow emits validates, and that
# the two lines the workflow's sanitiser strips would each break it.
R="$(new_repo t76)"
base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'
commit_all "$R"
REFUTED_SECTION='## Refuted (no disposition)

- Stale read · score 0.95 · one-reading · low · correctness · src/a.ts:3 — src/a.ts:9 returns early
- Missing guard · score 0.7 · prover · low · authz · src/b.ts:1 — src/b.ts:4 checks the role
'
mk_record "$R" F1 "$base" "$(head_sha "$R")" 4 2 2 "### 1. stale cache
severity: medium
lens: correctness
refuted_votes: 0/1
refute_score: 0.2
proven: confirmed
disposition: fix_pr #42

### 2. race on save
severity: low
lens: concurrency
refuted_votes: 1/1
refute_score: 0.7
route: escalated
proven: unverifiable
disposition: fix_pr #43

$REFUTED_SECTION" "refute_seats: 1"
commit_all "$R" record
run_gate "$R" --check
check "T76: a one-seat record with a Refuted bullet section validates" 0
# The mutant a removed sanitiser would write: a bullet's evidence spilled onto its
# own line as a heading. One more `### ` than confirmed findings.
mk_record "$R" F1 "$base" "$(head_sha "$R")" 4 2 2 "### 1. stale cache
disposition: fix_pr #42

### 2. race on save
disposition: fix_pr #43

## Refuted (no disposition)

- Stale read · score 0.95 · one-reading — evidence
### x
" "refute_seats: 1"
commit_all "$R" "mutant heading"
run_gate "$R" --check
check "T76b: a \`### \` line inside the Refuted section is counted as a block => invalid" 1
check_out "T76b: names the block count" "3 finding block(s) but 2 distinct defect(s)"
# And a spilled `disposition:` line lands in the LAST block, which then has two.
mk_record "$R" F1 "$base" "$(head_sha "$R")" 4 2 2 "### 1. stale cache
disposition: fix_pr #42

### 2. race on save
disposition: fix_pr #43

## Refuted (no disposition)

- Stale read · score 0.95 · one-reading — evidence
disposition: fix_pr #1
" "refute_seats: 1"
commit_all "$R" "mutant disposition"
run_gate "$R" --check
check "T76c: a \`disposition:\` line inside the Refuted section breaks the last block => invalid" 1
check_out "T76c: names the last block" "finding block 2 needs exactly one disposition"

# --- T80-T89: the UI axis is owed when a member item carries `review-dimensions: ui` ---
# 3 of a consumer's last 7 audits skipped the UI axis silently. A record not yet
# on the default branch (MAIN_REF) must declare `axes: [ui]` or say why not in
# `ui.skipped: <reason>`. Forward-only by git provenance: a record already on
# MAIN_REF is never judged by this rule, or every merged record without the
# axis would be debt and --check would red every PR.
# mk_ui_item <repo> <id> <dims> [extra]: an item whose review-dimensions is <dims>.
mk_ui_item() {
  { printf -- '---\nid: %s\ntitle: %s\nstatus: done\ndepends_on: []\nreview-dimensions: %s\n' "$2" "$2" "$3"
    [ -n "${4:-}" ] && printf '%s\n' "$4"
    printf -- '---\n\n# %s\n' "$2"
  } > "$1/roadmap/$2.md"
}
# ui_repo <name> <dims>: F1.1 untagged + F1.2 tagged <dims>, both done; echoes "<repo> <base>".
ui_repo() {
  local r b; r="$(new_repo "$1")"; b="$(head_sha "$r")"
  mk_item "$r" F1.1 'done'; mk_ui_item "$r" F1.2 "$2"; commit_all "$r"
  printf '%s %s\n' "$r" "$b"
}
set_key() { # set_key <repo> <milestone> <line>: add a frontmatter line to the record
  python3 - "$1/roadmap/audits/$2.md" "$3" <<'EOF'
import sys
p, line = sys.argv[1], sys.argv[2]
s = open(p).read().split('---')
s[1] = s[1].rstrip('\n') + '\n' + line + '\n'
open(p, 'w').write('---'.join(s))
EOF
}

# T80: a new record, a ui-tagged member, no axis and no skip => invalid, naming the item.
read -r R base <<<"$(ui_repo t80 '[ui]')"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" rec
run_gate "$R" --check
check "T80: ui-tagged member, new record without the UI axis => invalid" 1
check_out "T80: names the tagged item and the way out" "F1 has item(s) tagged review-dimensions: ui (F1.2) but the record has no UI axis.*ui.skipped: <reason>"

# T81: the same record with the axis declared => valid.
add_axis "$R" F1 ui 3 3 0
commit_all "$R" axis
run_gate "$R" --check
check "T81: ... with axes: [ui] and its keys => valid" 0

# T82: ui.skipped with a reason stands in for the axis.
read -r R base <<<"$(ui_repo t82 '[security, ui]')"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
set_key "$R" F1 'ui.skipped: the only ui-tagged item changes a lint rule; no screen changed'
commit_all "$R" rec
run_gate "$R" --check
check "T82: ui.skipped: <a reason> in place of the axis => valid" 0

# T83: ui.skipped needs a real reason: empty, blank quotes, or the template placeholder => invalid.
for v in 'ui.skipped:' 'ui.skipped:    ' 'ui.skipped: ""' "ui.skipped: ''" 'ui.skipped: <reason>' \
  'ui.skipped: skipped' 'ui.skipped: n/a' 'ui.skipped: none' 'ui.skipped: false' 'ui.skipped: -' 'ui.skipped: todo' \
  'ui.skipped: TODO.' 'ui.skipped: Skipped.' 'ui.skipped: no app' 'ui.skipped: # TODO' 'ui.skipped: <reason> TBD' \
  'ui.skipped: not applicable' 'ui.skipped: x  # the whole reason is a comment'; do
  mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
  set_key "$R" F1 "$v"
  commit_all "$R" "skip: $v"
  run_gate "$R" --check
  check "T83: '$v' is not a reason => invalid" 1
  check_out "T83: '$v' fails on the UI rule" "has no UI axis"
done

# T84: FORWARD-ONLY. A record already on the default branch without the UI axis
# stays valid (it predates the rule); the very same bytes not yet on the anchor
# are judged.
read -r R base <<<"$(ui_repo t84 '[ui]')"
before="$(head_sha "$R")"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" rec
anchor_main "$R"
run_gate "$R" --check
check "T84: a pre-existing record (on origin/main) without the UI axis => still valid" 0
with_anchor "$before" "$R" --check
check "T84: the same record, not yet on the anchor => judged, invalid" 1
check_out "T84: it fails on the UI rule" "has no UI axis"
mk_item "$R" F2.1 todo; commit_all "$R" next
run_gate "$R" --files roadmap/F2.1.md
check "T84: merge mode, record on origin/main => no debt, the PR is allowed" 0
with_anchor "$before" "$R" --files roadmap/F2.1.md
check "T84: merge mode, record not on the anchor => debt, the PR is denied" 1

# T85: a record edited after it merged (regenerated) is still the merged record's path => not judged.
echo "regenerated" >> "$R/roadmap/audits/F1.md"
commit_all "$R" regen
run_gate "$R" --check
check "T85: a merged record edited later is not judged by the rule" 0

# T86: only MEMBER items trigger it: a ui-tagged follow-up of another milestone is debt, not a member.
R="$(new_repo t86)"; base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'; mk_ui_item "$R" F1.2 '[ui]' 'followup_of: F0'; commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" rec
run_gate "$R" --check
check "T86: a ui-tagged follow-up is not a member => no UI axis owed" 0

# T87: a ui-tagged item of ANOTHER milestone does not reach this record.
R="$(new_repo t87)"; base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'; mk_ui_item "$R" F2.1 '[ui]'; mk_item "$R" F2.2 todo; commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" rec
run_gate "$R" --check
check "T87: ui on another milestone's item => not owed here" 0

# T88: the tag is a list element, never a substring: [gui, uix] owes nothing; a bare `ui` does.
read -r R base <<<"$(ui_repo t88 '[gui, uix]')"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" rec
run_gate "$R" --check
check "T88: [gui, uix] is not ui => valid" 0
read -r R base <<<"$(ui_repo t88b 'ui')"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" rec
run_gate "$R" --check
check "T88: a bare review-dimensions: ui => owed" 1
check_out "T88: on the UI rule" "has no UI axis"

# T89: first-wins applies to review-dimensions like every key: [] then [ui] => not tagged.
read -r R base <<<"$(ui_repo t89 '[]')"
mk_ui_item "$R" F1.2 '[]' 'review-dimensions: [ui]'
commit_all "$R" dup
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" rec
run_gate "$R" --check
check "T89: duplicate review-dimensions, first ([]) wins => valid" 0

# --- T90-T93: block-list review-dimensions, comments, case (0.61.0 fix round) ---
# roadmap-lint accepts a YAML block list, so the gate must read one: a ui tag it
# cannot see is the silent skip the rule exists to stop.
ui_block_item() { # ui_block_item <repo> <id> <lines after the key>
  printf -- '---\nid: %s\ntitle: %s\nstatus: done\ndepends_on: []\nreview-dimensions:\n%s\n---\n\n# %s\n' "$2" "$2" "$3" "$2" > "$1/roadmap/$2.md"
}
k=0
for form in '  - ui' $'  - security\n  - ui' $'- security\n- ui  # the screens' $'  - UI'; do
  k=$((k + 1)); R="$(new_repo "t90$k")"; base="$(head_sha "$R")"
  mk_item "$R" F1.1 'done'; ui_block_item "$R" F1.2 "$form"; commit_all "$R"
  bash "$HERE/roadmap-lint.sh" "$R/roadmap/F1.2.md" >/dev/null 2>&1; RC=$?; OUT="lint"
  check "T90: roadmap-lint accepts the block form [$(printf '%s' "$form" | tr '\n' '|')]" 0
  mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
  commit_all "$R" rec
  run_gate "$R" --check
  check "T90: block-list ui [$(printf '%s' "$form" | tr '\n' '|')] => owed" 1
  check_out "T90: on the UI rule" "has no UI axis"
done
R="$(new_repo t91)"; base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'; ui_block_item "$R" F1.2 $'  - security\n  - migration'; commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" rec
run_gate "$R" --check
check "T91: a block list without ui => not owed" 0
R="$(new_repo t92)"; base="$(head_sha "$R")"
mk_item "$R" F1.1 'done'; mk_ui_item "$R" F1.2 '[security]  # no ui in this one'; commit_all "$R"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" rec
run_gate "$R" --check
check "T92: a comment naming ui is not a tag" 0
read -r R base <<<"$(ui_repo t93 '[Security, UI]')"
mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
commit_all "$R" rec
run_gate "$R" --check
check "T93: [Security, UI] is tagged ui (case-folded) => owed" 1

# T94: portable awk. busybox awk does not strip `[` or `]` through a bracket
# expression, and macOS awk does not read \047 inside one, so the item scan's
# character stripping is single-char alternation (checked by hand on macOS awk,
# mawk 1.3.4 and busybox awk; this pins the shape so it cannot drift back).
scan_src="$(sed -n "/^ITEM_SCAN_AWK='/,/^}'/p" "$GATE")"
RC="$(printf '%s\n' "$scan_src" | grep -cE '(gsub|sub)\(/\[[^]/]*(\\\[|\\\]|\\047)' || true)"; OUT="$scan_src"
check "T94: no bracket expression strips [ ] or \\047 in the item scan" 0

# T95: a record's counts never reach shell arithmetic unless they are all digits.
# Bash arithmetic evaluates a variable's text as an expression, including a
# command substitution inside an array subscript, and `set -u` does not stop a
# built-in array. `confirmed:` failed its digit check but was still summed with
# each axis's confirmed count, so a record with any axis ran the command. Every
# count key is tried, on the primary and on the axis.
for key in confirmed refuted raw ui.confirmed ui.refuted ui.raw defects; do
  R="$(new_repo "t95-$key")"; base="$(head_sha "$R")"
  mk_item "$R" F1.1 'done'; commit_all "$R"
  mk_record "$R" F1 "$base" "$(head_sha "$R")" 0 0 0 "" "finders_reporting: 6"
  add_axis "$R" F1 ui 0 0 0
  MARK="$R/../t95-$key.pwned"; rm -f "$MARK"
  python3 - "$R/roadmap/audits/F1.md" "$key" "BASH_VERSINFO[\$(touch $MARK)]" <<'PYEOF2'
import sys,re
p,k,v=sys.argv[1:4]; s=open(p).read()
pat=re.compile('^'+re.escape(k)+r':.*$', re.M)
s=pat.sub(lambda m: k+': '+v, s, count=1) if pat.search(s) else s.replace('\n---', '\n'+k+': '+v+'\n---', 1)
open(p,'w').write(s)
PYEOF2
  grep -q "^$key: BASH_VERSINFO" "$R/roadmap/audits/F1.md" || { echo "T95 setup: $key not planted"; fail=$((fail+1)); }
  commit_all "$R" rec
  run_gate "$R" --check
  check "T95: hostile $key => invalid" 1
  RC=0; [ -e "$MARK" ] && RC=1; OUT=""
  check "T95: hostile $key runs no command" 0
done

printf '\n%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
