#!/usr/bin/env bash
# shellcheck disable=SC2154 # $list is set by private-names.lib.sh
# no-private-names.sh — PreToolUse(Bash) hook: this repo is public, so nothing an
# agent pushes or posts may name a private project or a person. The list of names
# lives outside the repo (see private-names.lib.sh); a missing, empty or broken
# list denies: this fails closed.
#
# Text leaves this machine three ways, and each has its check:
# - a push: git's own pre-push hook (scripts/git-hooks/pre-push) scans exactly
#   what is pushed. This guard only makes sure it is installed and not skipped:
#   it denies a `git push` (or `git -C <dir> push`) until core.hooksPath is the
#   absolute path of this clone's scripts/git-hooks, and denies any line with
#   the word push that also names --no-verify or hooksPath;
# - the command line of a gh call (an inline PR title or body);
# - a file that call reads. --body-file, --notes-file, --input and -F/--field
#   k=@file are read, and one it can't read ($VAR, a quote, stdin with no
#   heredoc, a relative path) is denied, never skipped. A bare -F <file> is
#   read when it is a plain existing file, and otherwise let through: it is
#   also git commit -F and grep -F -f.
# A silent no-op for every other command. Exit 2 is Claude Code's "deny", with
# stderr as the reason the agent sees. Pushes to other repos from a session
# here are not checked.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=private-names.lib.sh
. "$here/private-names.lib.sh"

cmd=$(jq -r '.tool_input.command // empty')

# The pre-push hook is the push check, so a push may never skip or repoint it.
# Lower-cased: git reads core.hookspath in any case. --no-v covers git's
# abbreviations of --no-verify. "push" as a word, so pre-push, pushd and
# pushed_at don't count.
lc=$(printf '%s' "$cmd" | tr '[:upper:]' '[:lower:]')
word_push='(^|[^a-z0-9_.-])push([^a-z0-9_-]|$)'
if [[ $lc =~ $word_push ]]; then
  case "$lc" in
    *--no-v* | *hookspath*)
      echo "no-private-names: never skip or repoint git hooks on a push: the pre-push hook is what checks it for private names. To install the hook, run its git config command on its own, then push in a separate call." >&2
      exit 2
      ;;
  esac
fi

push_re='git -C [^[:space:]]+ push'
repo_re='gh repo (create|edit) '
case "$cmd" in
  *"git push"* | *"gh pr "* | *"gh issue "* | *"gh api "* | *"gh release "*) ;;
  *) [[ $cmd =~ $push_re || $cmd =~ $repo_re ]] || exit 0 ;;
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

names_list_ok || exit 2

deny() { # deny <reason>...
  printf 'no-private-names: %s\n' "$@" >&2
  exit 2
}

if [[ $cmd == *"git push"* || $cmd =~ $push_re ]]; then
  root="${CLAUDE_PROJECT_DIR:-.}"
  common=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) ||
    deny "can't find the git repository at $root, so this push can't be checked."
  want="$(dirname "$common")/scripts/git-hooks"
  [ -x "$want/pre-push" ] ||
    deny "the main checkout at $(dirname "$common") has no scripts/git-hooks/pre-push yet, so pushes can't be checked. Bring the default branch there up to date first (setting core.hooksPath won't help until it has the hook)."
  hp=$(git -C "$root" config --type=path core.hooksPath 2>/dev/null)
  # Absolute, and the same directory as this clone's scripts/git-hooks (a
  # relative path resolves per worktree, to whatever that branch carries).
  real() { (cd "$1" 2>/dev/null && pwd -P); }
  if [[ $hp != /* ]] || [ "$(real "$hp")" != "$(real "$want")" ]; then
    {
      echo "no-private-names: pushes from this clone are checked by git's pre-push hook, and it isn't installed. Run this once, on its own, then push again:"
      echo "git config core.hooksPath \"$want\""
    } >&2
    exit 2
  fi
fi

hit() { grep -inE -f "$list" | head -5; }
found=$(printf '%s\n' "$cmd" | hit)

# Body sources. A bare -F <file> is read when it is a plain existing file and
# otherwise let through: it is also git commit -F and grep -F -f, which the
# pre-push hook or nothing covers.
# --body-file, --notes-file, --input and -F/--field k=@path are gh's own body
# sources: what can't be read is denied, because skipping it published it.
src_re='(--body-file|--notes-file|--input|--field|-F)[ =]("[^"]*"|'"'[^']*'"'|[^ ]+)'
while IFS= read -r pair; do
  [ -n "$pair" ] || continue
  flag="${pair%%[ =]*}"
  arg="${pair#"$flag"}"
  arg="${arg#[ =]}"
  strict=1
  case "$flag" in
    -F | --field)
      case "$arg" in
        *=@*) arg="${arg#*=@}" ;;
        *=*) continue ;; # a k=v field: its text is on the line, already scanned
        *) [ "$flag" = -F ] && strict=0 ;;
      esac
      ;;
  esac
  if [ "$arg" = - ]; then
    [[ $cmd == *"<<"* ]] && continue # a heredoc: its text is on the line
    deny "the guard can't read $flag - (stdin with no heredoc). Write the body to a file and pass its plain absolute path."
  fi
  if [ "$strict" = 0 ]; then
    [ -f "$arg" ] && found="$found$(hit <"$arg")"
    continue
  fi
  case "$arg" in
    *'$'* | *'"'* | *"'"* | *'`'*)
      # Written by a heredoc on this same line: that text is already scanned.
      [[ $cmd == *">$arg"* || $cmd == *"> $arg"* ]] && continue
      deny "the guard can't read $flag $arg. Write the body to a file and pass its plain absolute path."
      ;;
  esac
  # shellcheck disable=SC2088 # a literal ~/ the shell left unexpanded
  case "$arg" in "~/"*) arg="$HOME/${arg#"~/"}" ;; esac
  case "$arg" in
    /*) ;;
    *) deny "the guard can't read $flag $arg (a relative path). Pass its plain absolute path." ;;
  esac
  [ -f "$arg" ] && found="$found$(hit <"$arg")"
done < <(printf '%s\n' "$cmd" | grep -oE -- "$src_re")

if [ -n "$found" ]; then
  {
    echo "no-private-names: this would publish a private name. Say \"consumer A/B/C\" or remove it, then retry:"
    printf '%s\n' "$found" | cut -c1-160
  } >&2
  exit 2
fi
exit 0
