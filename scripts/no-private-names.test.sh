#!/usr/bin/env bash
# Tests for no-private-names.sh. Hermetic: a throwaway repo and name list.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hook="$here/no-private-names.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pass=0 fail=0

names="$tmp/names"
echo 'secretproject' >"$names"

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
repo="$tmp/repo"
git init -q -b main "$repo"
git -C "$repo" -c user.name=t -c user.email=t@t commit -q --allow-empty -m base
git -C "$repo" update-ref refs/remotes/origin/main HEAD

run() { # run <list> <command>
  jq -n --arg c "$2" '{tool_input:{command:$c}}' |
    CLAUDE_PROJECT_DIR="$repo" SWEAP_PRIVATE_NAMES="$1" bash "$hook" 2>/dev/null
  echo $?
}
check() { # check <label> <want> <got>
  if [ "$2" = "$3" ]; then pass=$((pass + 1)); else
    fail=$((fail + 1))
    echo "FAIL $1: wanted $2, got $3"
  fi
}

check 'an unrelated command is ignored' 0 "$(run "$names" 'ls secretproject')"
check 'a clean PR passes' 0 "$(run "$names" 'gh pr create --title ok --body fine')"
check 'an inline PR body is denied' 2 "$(run "$names" 'gh pr create --title ok --body "from SecretProject"')"

echo 'ported from secretproject' >"$tmp/body.md"
check 'a body file is denied' 2 "$(run "$names" "gh pr create --title ok --body-file $tmp/body.md")"

check 'a push with clean commits passes' 0 "$(run "$names" 'git push origin HEAD')"
echo 'text' >"$repo/a.txt"
git -C "$repo" add a.txt
git -C "$repo" -c user.name=t -c user.email=t@t commit -q -m 'fix for secretproject'
check 'a commit message on push is denied' 2 "$(run "$names" 'git push origin HEAD')"
git -C "$repo" update-ref refs/remotes/origin/main HEAD

echo 'secretproject' >"$repo/b.txt"
git -C "$repo" add b.txt
git -C "$repo" -c user.name=t -c user.email=t@t commit -q -m clean
check 'a diff on push is denied' 2 "$(run "$names" 'git push origin HEAD')"

check 'a missing list fails closed' 2 "$(run "$tmp/nope" 'git push origin HEAD')"
: >"$tmp/empty"
check 'an empty list fails closed' 2 "$(run "$tmp/empty" 'gh pr create --title ok')"

# --- a lone read-only `gh api` call is exempt; anything more is checked ---------
# The name sits in the endpoint, as a private repo slug would.
ep='repos/o/secretproject/pulls'
check 'a lone gh api read naming a private repo passes' 0 "$(run "$names" "gh api $ep")"
check 'it passes even with no name list (nothing is published)' 0 "$(run "$tmp/nope" "gh api $ep")"
for flags in "-H Accept:application/json" "-H 'Accept: application/vnd.github+json'" '--jq .title' "--jq '.[0].title'" \
  '-q .title' '--paginate' '--cache 60s' '-i' '--hostname github.com' '--method GET' '-X GET' '-X "GET"' \
  "--paginate --jq '.[].number' -H 'X-GitHub-Api-Version: 2022-11-28'"; do
  check "allowlisted flags pass: $flags" 0 "$(run "$names" "gh api $ep $flags")"
done
check 'flags before the endpoint pass too' 0 "$(run "$names" "gh api --paginate -X GET $ep")"

# The refuter's bypass: a second command on the same line.
check 'a name in a second command after ; is denied' 2 "$(run "$names" 'gh api repos/o/r >/dev/null; gh pr create --title "secretproject is done" --body x')"
check 'the same without the redirect is denied' 2 "$(run "$names" 'gh api repos/o/r; gh pr create --title "secretproject is done" --body x')"
for sep in ';' '&&' '||' '|' '&'; do
  check "a second command after $sep is denied" 2 "$(run "$names" "gh api repos/o/r $sep gh issue create --title secretproject")"
done
# The same separators glued to the endpoint, so the word count cannot catch them:
# each is refused by the separator check alone.
for glued in ';true' '&&true' '||true' '|cat' '&' '`true`' '$(true)' '$HOME' '(x)' '(' ')' '{a,b}' '{' '}' '>x' '<x' '\\x'; do
  check "a glued $glued is denied" 2 "$(run "$names" "gh api repos/o/secretproject$glued")"
done
check 'a glued newline is denied' 2 "$(run "$names" "gh api repos/o/secretproject
true")"
check 'a glued carriage return is denied' 2 "$(run "$names" "gh api repos/o/secretproject$(printf '\r')true")"
check 'a second command after a newline is denied' 2 "$(run "$names" "gh api repos/o/r
gh issue create --title secretproject")"
check 'a backtick substitution is denied' 2 "$(run "$names" 'gh api repos/o/`echo secretproject`')"
check 'a $( ) substitution is denied' 2 "$(run "$names" 'gh api repos/o/$(echo secretproject)')"
check 'a variable is denied (it can expand to -X POST)' 2 "$(run "$names" 'gh api repos/o/secretproject $EXTRA')"
check 'a subshell is denied' 2 "$(run "$names" '(gh api repos/o/secretproject)')"
check 'a brace expansion is denied' 2 "$(run "$names" 'gh api {repos/o/secretproject,-XPOST}')"
check 'a redirection is denied' 2 "$(run "$names" "gh api $ep > out.json")"
check 'an input redirection is denied' 2 "$(run "$names" "gh api $ep < body.json")"
check 'a backslash is denied' 2 "$(run "$names" "gh api $ep -\\XPOST")"
check 'an unquoted glob is denied (the shell expands it)' 2 "$(run "$names" "gh api $ep *")"
check 'an unquoted [ is denied (also a glob)' 2 "$(run "$names" "gh api $ep --jq .[0].title")"
check 'an unbalanced quote is denied' 2 "$(run "$names" "gh api $ep --jq '.title")"

# Writes, and every flag not on the allowlist, stay checked.
for flags in '-X POST' '--method POST' '-X get' '-XGET' '-XPOST' '-iXPATCH' '-iX PATCH' '-ifbody=x' '-f title=x' '-F title=x' \
  '--field title=x' '--raw-field title=x' '--input body.json' '--method=GET' '--jq=.title' '-H -XPOST' '-X' '--silent' '--verbose' '--' ; do
  check "not on the allowlist, so checked and denied: $flags" 2 "$(run "$names" "gh api $ep $flags")"
done
# A flag off the allowlist, bare and right before the endpoint, so the endpoint
# stays the only other word; and with no endpoint at all, so the flag would be
# the only word left if it were ever read as one.
for flag in -f -F --field --raw-field --input --silent --verbose --include -XGET -XPOST -iXPATCH -ifbody=x --method=GET --jq=.title -- -p; do
  check "bare $flag before the endpoint is checked" 2 "$(run "$names" "gh api $flag $ep")"
  check "$flag as the only other word is checked" 2 "$(run "$names" "gh api --jq secretproject $flag")"
done
check 'a command not named gh is checked' 2 "$(run "$names" "xgh api $ep")"
check 'two endpoints are checked' 2 "$(run "$names" "gh api $ep repos/o/other")"
check 'no endpoint is checked' 2 "$(run "$names" 'gh api --jq secretproject')"
check 'an env prefix is checked' 2 "$(run "$names" "GH_HOST=x gh api $ep")"
check 'a command before gh api is checked' 2 "$(run "$names" "echo hi gh api $ep")"
check 'a write with no name is still allowed' 0 "$(run "$names" 'gh api -X POST repos/o/r/issues -f title=ok')"
check 'a write with no list fails closed' 2 "$(run "$tmp/nope" 'gh api -X POST repos/o/r/issues -f title=ok')"

echo "no-private-names: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
