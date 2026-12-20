#!/usr/bin/env bash
#
# lib-notify.test.sh — deterministic, OFFLINE tests for sweap_notify: the desktop
# note (osascript stubbed) and the owner's own command.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
pass=0; fail=0
ok()   { if [ "$2" = "$3" ]; then pass=$((pass+1)); printf '  PASS  %s\n' "$1"
         else fail=$((fail+1)); printf '  FAIL  %s (got [%s], wanted [%s])\n' "$1" "$3" "$2"; fi; }
# The owner's command is detached: poll for its output, up to 5 s.
wait_for() { local i=0; while [ ! -s "$1" ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i+1)); done; cat "$1" 2>/dev/null; }

echo "lib-notify.test.sh:"
mkdir -p "$WORK/mac" "$WORK/bare" "$WORK/home/.config/sweap"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "%s/osa"\n' "$WORK" > "$WORK/mac/osascript"
chmod +x "$WORK/mac/osascript"
for t in basename tr cat sleep bash env; do ln -s "$(command -v "$t")" "$WORK/bare/$t"; done
own="$WORK/home/.config/sweap/notify"
write_own() { printf '#!/usr/bin/env bash\n%s\nprintf "[%%s]" "$@" > "%s/own"\n' "$1" "$WORK" > "$own"; chmod +x "$own"; }
# call <PATH dir> [VAR=value…]: one notification whose text tries to break out of its quotes
call() { local p="$1"; shift; rm -f "$WORK/osa" "$WORK/own"
  env -u SWEAP_NOTIFY_HOOK HOME="$WORK/home" PATH="$p" "$@" /bin/bash -c \
    '. "$0" && sweap_notify "/x/my-repo" "F1 run stopped" "Answer F1.2\"; \$(touch pwned) \`x\`"' "$HERE/lib-notify.sh" 2>&1; }

out="$(call "$WORK/mac:$WORK/bare")"; rc=$?
ok "no owner command => exit 0, silent" "0" "$rc$out"
ok "no owner command => desktop note" 'display notification "Answer F1.2; (touch pwned) x" with title "my-repo: F1 run stopped"' "$(sed 's/^-e //' "$WORK/osa")"

write_own ""
call "$WORK/mac:$WORK/bare" >/dev/null
ok "owner command gets repo, headline, body, cleaned" "[my-repo][F1 run stopped][Answer F1.2; (touch pwned) x]" "$(wait_for "$WORK/own")"
ok "the desktop note is still raised" 1 "$(wc -l < "$WORK/osa" | tr -d ' ')"

call "$WORK/bare" >/dev/null
ok "no osascript (Linux) => the owner command still runs" "[my-repo][F1 run stopped][Answer F1.2; (touch pwned) x]" "$(wait_for "$WORK/own")"

write_own "sleep 2; echo noise; echo noise >&2"
t0=$(date +%s); out="$(call "$WORK/bare")"; t1=$(date +%s)
ok "a slow, noisy owner command neither holds the hook nor prints" "fast" "$([ $((t1-t0)) -lt 2 ] && [ -z "$out" ] && echo fast || echo "slow or noisy: $((t1-t0))s [$out]")"
ok "...and still finishes" "[my-repo][F1 run stopped][Answer F1.2; (touch pwned) x]" "$(wait_for "$WORK/own")"

write_own ""; chmod -x "$own"
call "$WORK/mac:$WORK/bare" >/dev/null
ok "a file that is not executable is not run" "absent" "$(sleep 0.3; [ -e "$WORK/own" ] && echo ran || echo absent)"
chmod +x "$own"; call "$WORK/mac:$WORK/bare" SWEAP_NOTIFY_HOOK=/dev/null >/dev/null
ok "SWEAP_NOTIFY_HOOK=/dev/null turns it off" "absent" "$(sleep 0.3; [ -e "$WORK/own" ] && echo ran || echo absent)"
mv "$own" "$WORK/other"; call "$WORK/mac:$WORK/bare" SWEAP_NOTIFY_HOOK="$WORK/other" >/dev/null
ok "SWEAP_NOTIFY_HOOK points elsewhere" "[my-repo][F1 run stopped][Answer F1.2; (touch pwned) x]" "$(wait_for "$WORK/own")"
ok "nothing in the text was executed" "absent" "$([ -e pwned ] && echo present || echo absent)"

echo "lib-notify: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
