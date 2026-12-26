#!/usr/bin/env bash
#
# phone-alert.sh — one sweap notification, sent to the owner's phone through ntfy.
#
#   phone-alert.sh <headline> <body>     what lib-notify.sh passes to every note
#   phone-alert.sh --test                the board's "Send a test"
#
# Off until the owner turns it on in /sweap:board, which writes the alert address
# (https://<server>/<name>) to ~/.config/sweap/phone. Anyone who knows the name can
# read what is sent to it, so the message says what kind of thing happened and never
# which project, milestone, item or error: the words below are all that ever leaves.
#
# Exit 0: the server took it, or it was progress nobody has to act on. 1: not sent.
set -uo pipefail

url="$(head -n 1 "${HOME:-}/.config/sweap/phone" 2>/dev/null | tr -d '[:space:]')"
printf '%s' "$url" | grep -E '^https?://[A-Za-z0-9.-]+(:[0-9]+)?/[A-Za-z0-9_-]+$' >/dev/null || exit 1

# send <title> <body> <priority>. The address goes in on stdin: an argument would
# show the name to every process on the machine.
send() {
  printf 'url = "%s"\n' "$url" |
    curl -fsS -m 10 --retry 2 -o /dev/null -H "Title: $1" -H "Priority: $3" -d "$2" -K - 2>/dev/null || exit 1
  exit 0
}

case "${1:-}" in
  --test)                          send "sweap can reach this phone" "You will get a note like this when a run stops, needs you or finishes." 3 ;;
  *"run paused by an API error"*)  send "A run hit an error" "It retries by itself. Look only if nothing moves in 25 minutes." 2 ;;
  *"run stopped by an API error"*) send "A run stopped" "It hit an error and will not retry. Open the session to resume it." 4 ;;
  *"run stopped"*)                 send "A run is waiting for you" "Open the session to see what it needs." 4 ;;
  *"is complete"*)                 send "A milestone is done" "Built and audited. Open the session to see the result." 3 ;;
  *"is not audited yet"*|*"report is incomplete"*) send "An audit needs you" "Open the session to see the next step." 3 ;;
  *"is built"*)                    # with a run under way the audit starts by itself
    case "${2:-}" in *"Next step"*) send "A milestone is built" "Its audit is waiting for you to start it." 3 ;; esac ;;
  *"audit started"*)               ;;   # progress: the result is the next note
  *)                               send "News from sweap" "Open the session to see it." 3 ;;
esac
exit 0
