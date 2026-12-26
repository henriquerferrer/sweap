#!/usr/bin/env bash
#
# no-grep-q-pipe.test.sh — under `set -o pipefail`, `… | grep -q` can read as
# NO match: grep -q exits at the first match, the writer dies of SIGPIPE, and
# the pipeline's status is the writer's 141. A consumer saw roadmap-lint reject
# two good item files this way on a busy machine (about 1 in 3,000 runs), and
# the merge gates used the same shape to decide what to deny. `grep … >/dev/null`
# reads all of its input. This keeps the shape out of every shipped script.
#
# Run:  bash plugin/hooks/no-grep-q-pipe.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
pass=0; fail=0
# Any grep that stops reading early: -q/--quiet/--silent, or -m/--max-count;
# via egrep/fgrep, `command grep` or a path; after `|` or `|&`, also when the
# pipe ends one line and grep starts the next.
EARLY='\|&?[[:space:]]*(command[[:space:]]+)?([^[:space:]|;]*/)?[ef]?grep([[:space:]][^|;&)]*)?[[:space:]](-[A-Za-z]*[qm]|--quiet|--silent|--max-count)'
for f in "$ROOT"/hooks/*.sh "$ROOT"/bin/* "$ROOT"/skills/*/*.sh "$ROOT"/tools/*.sh; do
  [ -f "$f" ] || continue
  case "$f" in *.test.sh) continue ;; esac
  hits="$(awk '/^[[:space:]]*#/ { next }
    { if (held != "") { $0 = held " " $0; held = "" }
      if ($0 ~ /\|[[:space:]]*\\?[[:space:]]*$/) { sub(/\\[[:space:]]*$/, ""); held = $0; next }
      print NR ":" $0 }' "$f" | grep -E "$EARLY" || true)"
  if [ -n "$hits" ]; then fail=$((fail+1)); printf '  FAIL  %s pipes into grep -q:\n%s\n' "${f#"$ROOT"/}" "$hits"
  else pass=$((pass+1)); fi
done
# The shape really does fail: a writer still writing when grep -q matches.
demo() { set -o pipefail; { echo hit; head -c 2000000 /dev/zero; } | grep -q hit; }
if demo; then printf '  NOTE  this machine did not reproduce the SIGPIPE race (the check above still holds)\n'
else pass=$((pass+1)); printf '  PASS  the race reproduces: a match read as a miss\n'; fi
ok_demo() { set -o pipefail; { echo hit; head -c 2000000 /dev/zero; } | grep hit >/dev/null; }
if ok_demo; then pass=$((pass+1)); printf '  PASS  grep >/dev/null reads the whole stream and matches\n'
else fail=$((fail+1)); printf '  FAIL  grep >/dev/null did not match\n'; fi
printf 'RESULT: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
