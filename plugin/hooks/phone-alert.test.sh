#!/usr/bin/env bash
#
# phone-alert.test.sh — deterministic, OFFLINE tests for phone-alert.sh (curl
# stubbed) and for lib-notify.sh choosing it.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
pass=0; fail=0
ok()   { if [ "$2" = "$3" ]; then pass=$((pass+1)); printf '  PASS  %s\n' "$1"
         else fail=$((fail+1)); printf '  FAIL  %s (got [%s], wanted [%s])\n' "$1" "$3" "$2"; fi; }
wait_for() { local i=0; while [ ! -s "$1" ] && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i+1)); done; cat "$1" 2>/dev/null; }

echo "phone-alert.test.sh:"
conf="$WORK/home/.config/sweap"; mkdir -p "$WORK/bin" "$conf"
cat > "$WORK/bin/curl" <<'S'
#!/usr/bin/env bash
cat > "$OUT.stdin"; printf '%s\n' "$@" > "$OUT.tmp"; mv "$OUT.tmp" "$OUT"; exit "${CURL_RC:-0}"
S
printf '#!/usr/bin/env bash\nexit 0\n' > "$WORK/bin/osascript"; chmod +x "$WORK/bin/"*
name="sweap-aaaa-bbbb-cccc-dddd"
echo "https://ntfy.sh/$name" > "$conf/phone"
run() { rm -f "$WORK/sent" "$WORK/sent.stdin"
  env -u SWEAP_NOTIFY_HOOK HOME="$WORK/home" OUT="$WORK/sent" PATH="$WORK/bin:$PATH" "$@"; }
alert() { run bash "$HERE/phone-alert.sh" "$@"; }
title() { if [ -f "$WORK/sent" ]; then sed -n 's/^Title: //p' "$WORK/sent"; else echo none; fi; }

alert --test; ok "a test is sent" "0 sweap can reach this phone" "$? $(title)"
ok "the address goes in on stdin" "url = \"https://ntfy.sh/$name\"" "$(cat "$WORK/sent.stdin")"
ok "...and never in an argument other programs can see" "0" "$(grep -c "$name" "$WORK/sent")"
CURL_RC=22 alert --test; ok "the server refused => exit 1" 1 "$?"

# Every headline the hooks raise today, read from the hooks, so a new or reworded
# one shows up here instead of arriving as "News from sweap".
heads="$(sed -nE 's/.*sweap_notify "[^"]*" "([^"]*)" "([^"]*)".*/\1|\2/p' "$HERE"/post-merge-auditcheck.sh "$HERE"/run-end-notify.sh "$HERE"/stop-failure-notify.sh "$HERE"/workflow-start-notify.sh)"
ok "the hooks' headlines were found" "yes" "$([ "$(printf '%s\n' "$heads" | wc -l)" -ge 10 ] && echo yes || echo "no: $heads")"
unknown=""; leaks=""
while IFS='|' read -r h b; do
  alert "SECRET1.2 $h" "SECRET1.2 $b"
  case "$(title)" in "News from sweap") unknown="$unknown [$h]" ;; esac
  grep -qE 'SECRET|\$|etype' "$WORK/sent" 2>/dev/null && leaks="$leaks [$h]"
done <<< "$heads"
ok "every headline has its own wording" "" "$unknown"
ok "no headline or body text is passed on" "" "$leaks"

t() { alert "$2" "$3"; ok "$2 ($1)" "0 $1" "$? $(title)"; }
t "A run is waiting for you" "F1 run stopped" "It needs your answer on F1.2."
t "A run stopped" "run stopped by an API error" "x"
t "A run hit an error" "run paused by an API error" "x"
t "A milestone is done" "F1 is complete" "x"
t "An audit needs you" "F1 is not audited yet" "x"
t "An audit needs you" "F1 audit report is incomplete" "x"
t "A milestone is built" "F1 is built" "All its items are merged. Next step: /sweap:milestone-audit F1"
t "none" "F1 is built" "All its items are merged. The audit starts by itself."
t "none" "F1 audit started" "x"
t "News from sweap" "something new" "x"

for bad in "" "ntfy.sh/$name" "file:///etc/passwd" "https://ntfy.sh/a\"b" "https://ntfy.sh/"; do
  printf '%s\n' "$bad" > "$conf/phone"; alert --test
  ok "address [$bad] => nothing sent" "1 none" "$? $(title)"
done
rm -f "$conf/phone"; alert --test; ok "not turned on => nothing sent" "1 none" "$? $(title)"

# lib-notify picks one route
note() { run "$@" bash -c '. "$0" && sweap_notify /x/repo "F1 run stopped" "b"' "$HERE/lib-notify.sh"; }
out="$(note env 2>&1)"; ok "off => silent" "0" "$?$out"
ok "off => nothing sent" "none" "$(sleep 0.3; title)"
echo "https://ntfy.sh/$name" > "$conf/phone"
note env; wait_for "$WORK/sent" >/dev/null; ok "on => the note reaches the phone" "A run is waiting for you" "$(title)"
note env SWEAP_NOTIFY_HOOK=/dev/null; ok "SWEAP_NOTIFY_HOOK=/dev/null turns this off too" "none" "$(sleep 0.3; title)"
printf '#!/usr/bin/env bash\necho x > "%s/own"\n' "$WORK" > "$conf/notify"; chmod +x "$conf/notify"
note env; wait_for "$WORK/own" >/dev/null; ok "their own command wins: no second alert" "none" "$(sleep 0.3; title)"

echo "phone-alert: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
