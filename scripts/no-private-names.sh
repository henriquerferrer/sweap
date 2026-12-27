#!/usr/bin/env bash
# no-private-names.sh — PreToolUse(Bash) hook: this repo is public, so nothing an
# agent pushes or posts may name a private project or a person. The list of names
# lives outside the repo (SWEAP_PRIVATE_NAMES, default
# ~/.config/sweap/private-names, one extended regex per line), because listing them
# here would publish them. A missing or empty list denies: this fails closed.
#
# It checks the three ways text leaves this machine: the commits a `git push` would
# send (diffs and messages), the command line of a `gh` call that writes (an inline
# PR title or body), and any file that call reads with --body-file / -F. A silent
# no-op for every other command. Exit 2 is Claude Code's "deny", with stderr as the
# reason the agent sees.
set -uo pipefail

cmd=$(jq -r '.tool_input.command // empty')
case "$cmd" in
  *"git push"* | *"gh pr "* | *"gh issue "* | *"gh api "* | *"gh release "*) ;;
  *) exit 0 ;;
esac

# A lone read-only `gh api` call is let through unchecked: a GET sends no body,
# so it publishes nothing, and its endpoint names private repos by design. "Lone"
# and "read-only" are decided strictly, because the first draft of this
# exemption (checked over the whole line) passed
# `gh api repos/o/r >/dev/null; gh pr create --title "<name> is done"`, and a
# denylist of write flags read `-iXPATCH` and `-ifbody=x` as GETs. So: one
# command (no ; & | newline backtick $ ( ) { } < > or backslash anywhere), its
# words split the way the shell splits them (quotes allowed, unquoted * ? [
# refused because the shell would expand them), `gh api` first, exactly one
# endpoint, and every flag from an allowlist in its spaced form: -H, --jq, -q,
# --cache, --hostname (each with a value not starting with -), --paginate, -i,
# and -X / --method only with the literal value GET. No combined short flags, no
# --flag=value. Anything else is checked as before.
lone_gh_api_read() {
  local c="$1" ch cur="" inq="" have=0 i want="" pos=0
  local -a words=()
  case "$c" in
    *';'* | *'&'* | *'|'* | *'`'* | *'$'* | *'('* | *')'* | *'{'* | *'}'* | *'<'* | *'>'* | *'\'*) return 1 ;;
  esac
  case "$c" in *$'\n'* | *$'\r'*) return 1 ;; esac
  for ((i = 0; i < ${#c}; i++)); do
    ch="${c:i:1}"
    if [ -n "$inq" ]; then
      if [ "$ch" = "$inq" ]; then inq=""; else cur="$cur$ch"; fi
      continue
    fi
    case "$ch" in
      "'" | '"') inq="$ch"; have=1 ;;
      ' ' | $'\t') if [ "$have" = 1 ]; then words+=("$cur"); cur=""; have=0; fi ;;
      '*' | '?' | '[') return 1 ;;
      *) cur="$cur$ch"; have=1 ;;
    esac
  done
  [ -z "$inq" ] || return 1
  [ "$have" = 1 ] && words+=("$cur")
  [ "${#words[@]}" -ge 3 ] && [ "${words[0]}" = gh ] && [ "${words[1]}" = api ] || return 1
  for ((i = 2; i < ${#words[@]}; i++)); do
    ch="${words[i]}"
    if [ -n "$want" ]; then
      case "$ch" in -*) return 1 ;; esac
      [ "$want" = method ] && [ "$ch" != GET ] && return 1
      want=""
      continue
    fi
    case "$ch" in
      -H | --jq | -q | --cache | --hostname) want=value ;;
      -X | --method) want=method ;;
      --paginate | -i) ;;
      -* | '') return 1 ;;
      *) pos=$((pos + 1)) ;;
    esac
  done
  [ -z "$want" ] && [ "$pos" -eq 1 ]
}
lone_gh_api_read "$cmd" && exit 0

list="${SWEAP_PRIVATE_NAMES:-$HOME/.config/sweap/private-names}"
if [ ! -s "$list" ]; then
  echo "no-private-names: $list is missing or empty, so this push or post can't be checked. Create it, one name per line." >&2
  exit 2
fi

hit() { grep -inE -f "$list" | head -5; }
found=$(printf '%s\n' "$cmd" | hit)

case "$cmd" in
  *"git push"*)
    root="${CLAUDE_PROJECT_DIR:-.}"
    range=$(git -C "$root" rev-parse --abbrev-ref --symbolic-full-name '@{upstream}' 2>/dev/null || echo origin/main)
    found="$found$(git -C "$root" log -p --format=%B "$range..HEAD" 2>/dev/null | hit)"
    ;;
esac

for f in $(printf '%s\n' "$cmd" | grep -oE -- '(--body-file|-F)[ =][^ ]+' | sed -E 's/^(--body-file|-F)[ =]//'); do
  if [ -f "$f" ]; then
    found="$found$(hit <"$f")"
  fi
done

if [ -n "$found" ]; then
  {
    echo "no-private-names: this would publish a private name. Say \"consumer A/B/C\" or remove it, then retry:"
    printf '%s\n' "$found" | cut -c1-160
  } >&2
  exit 2
fi
exit 0
