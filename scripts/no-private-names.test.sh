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
echo 'all fine' >"$tmp/clean.md"
check 'a body file is denied' 2 "$(run "$names" "gh pr create --title ok --body-file $tmp/body.md")"

check 'a missing list fails closed' 2 "$(run "$tmp/nope" 'gh pr create --title ok')"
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

# --- the names list fails closed every way it used to fail open --------------
printf 'secretproject\nbad(\n' >"$tmp/badre"
check 'a pattern grep -E cannot compile denies' 2 "$(run "$tmp/badre" 'gh pr create --title secretproject')"
printf 'secretproject\n\nother\n' >"$tmp/blank"
check 'a blank line denies' 2 "$(run "$tmp/blank" 'gh pr create --title ok')"
printf 'secretproject \n' >"$tmp/trail"
check 'a trailing space denies' 2 "$(run "$tmp/trail" 'gh pr create --title ok')"
printf 'secretproject\r\n' >"$tmp/crlf"
check 'a CRLF line denies' 2 "$(run "$tmp/crlf" 'gh pr create --title ok')"

# --- body sources: read what can be read, deny what can't --------------------
check 'a quoted body-file path is denied (unreadable)' 2 "$(run "$names" "gh pr create --title ok --body-file \"$tmp/clean.md\"")"
check 'a $VAR body-file path is denied' 2 "$(run "$names" 'gh pr create --title ok --body-file $S/pr.md')"
check 'a $VAR path written by a heredoc on the line passes' 0 "$(run "$names" "cat > \"\$S/pr.md\" <<'X'
all fine
X
gh pr create --title ok --body-file \"\$S/pr.md\"")"
check 'that heredoc is still scanned' 2 "$(run "$names" "cat > \"\$S/pr.md\" <<'X'
from secretproject
X
gh pr create --title ok --body-file \"\$S/pr.md\"")"
check 'stdin with no heredoc is denied' 2 "$(run "$names" 'cat x | gh pr create --title ok --body-file -')"
check 'stdin from a heredoc passes' 0 "$(run "$names" "gh pr create --title ok --body-file - <<'X'
fine
X")"
check 'a relative body-file path is denied' 2 "$(run "$names" 'gh pr create --title ok --body-file pr.md')"
mkdir -p "$tmp/home"
echo 'from secretproject' >"$tmp/home/b.md"
check 'a ~/ body-file path is read' 2 "$(HOME="$tmp/home" run "$names" 'gh pr create --title ok --body-file ~/b.md')"
echo 'all fine' >"$tmp/home/ok.md"
check 'a clean ~/ body-file path passes' 0 "$(HOME="$tmp/home" run "$names" 'gh pr create --title ok --body-file ~/ok.md')"
check 'a missing plain body-file passes (gh errors itself)' 0 "$(run "$names" "gh pr create --title ok --body-file $tmp/none.md")"
check 'gh api -F k=@file is read' 2 "$(run "$names" "gh api repos/o/r/issues -F body=@$tmp/body.md")"
check 'gh api -F k=v is not a file' 0 "$(run "$names" 'gh api -X PATCH repos/o/r -F delete_branch_on_merge=true')"
check 'gh api --field k=v is not a file' 0 "$(run "$names" 'gh api -X PATCH repos/o/r --field has_wiki=false')"
check 'gh api --input file is read' 2 "$(run "$names" "gh api -X POST repos/o/r/issues --input $tmp/body.md")"
check 'gh release --notes-file is read' 2 "$(run "$names" "gh release create v1 --notes-file $tmp/body.md")"
check 'a plain -F file is still read' 2 "$(run "$names" "gh pr create --title ok -F $tmp/body.md")"
check 'grep -F -f is not a body source' 0 "$(run "$names" "grep -i -F -f $names x.md; gh pr create --title ok --body fine")"

# --- the trigger ---------------------------------------------------------------
check 'gh repo edit is checked' 2 "$(run "$names" 'gh repo edit --description "for secretproject"')"
check 'gh repo create with clean text passes' 0 "$(run "$names" 'gh repo create o/x --public --description ok')"

# --- pushes: the guard checks the pre-push hook is installed --------------------
# Everything below happens in $tmp: a throwaway repo, a bare remote beside it.
remote="$tmp/remote.git"
git init -q --bare "$remote"
git -C "$repo" remote add origin "$remote"
git -C "$repo" push -q origin main 2>/dev/null
git -C "$repo" fetch -q origin
mkdir -p "$repo/scripts/git-hooks"
cp "$here/private-names.lib.sh" "$repo/scripts/"
cp "$here/git-hooks/pre-push" "$repo/scripts/git-hooks/"
want="$(dirname "$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)")/scripts/git-hooks"

check 'a push with no hook installed is denied' 2 "$(run "$names" 'git push origin HEAD')"
check 'git -C <dir> push is checked too' 2 "$(run "$names" "git -C $repo push origin HEAD")"
git -C "$repo" config core.hooksPath scripts/git-hooks
check 'a relative hooksPath is denied, even from the clone root' 2 "$(cd "$repo" && run "$names" 'git push origin HEAD')"
mkdir -p "$tmp/other-hooks"
printf '#!/bin/sh\nexit 0\n' >"$tmp/other-hooks/pre-push"
chmod +x "$tmp/other-hooks/pre-push"
git -C "$repo" config core.hooksPath "$tmp/other-hooks"
check 'a hooksPath to another directory is denied' 2 "$(run "$names" 'git push origin HEAD')"
chmod -x "$repo/scripts/git-hooks/pre-push"
git -C "$repo" config core.hooksPath "$want"
check 'a hook that is not executable is denied' 2 "$(run "$names" 'git push origin HEAD')"
check 'and the reason says the main checkout lacks the hook (no git config loop)' 1 \
  "$(jq -n --arg c 'git push origin HEAD' '{tool_input:{command:$c}}' |
    CLAUDE_PROJECT_DIR="$repo" SWEAP_PRIVATE_NAMES="$names" bash "$hook" 2>&1 | grep -c 'has no scripts/git-hooks/pre-push yet')"
chmod +x "$repo/scripts/git-hooks/pre-push"
check 'an installed hook lets a push through' 0 "$(run "$names" 'git push origin HEAD')"
check 'git -C <dir> push passes once installed' 0 "$(run "$names" "git -C $repo push origin HEAD")"
check 'a heredoc commit then push passes' 0 "$(run "$names" "git commit -q -F - <<'X'
clean
X
git push")"
# These are only strings handed to the guard; none of them runs.
for bad in 'git push --no-verify' 'git push --no-ver origin HEAD' 'git -c core.hooksPath=/dev/null push' 'git -c core.hookspath=/dev/null push' 'GIT_CONFIG_PARAMETERS="core.hooksPath=/x" git push'; do
  check "a push that skips the hook is denied: $bad" 2 "$(run "$names" "$bad")"
done
check 'installing the hook in the same call as a push is denied' 2 "$(run "$names" "git config core.hooksPath $want && git push")"
# "push" only as a word: these name hooksPath or --no-verify but push nothing.
for ok in 'grep -rn "core.hooksPath\|pre-push" scripts' 'pushd /tmp && git config --get core.hooksPath' 'echo pushed_at --no-verify'; do
  check "not a push, so not denied: $ok" 0 "$(run "$names" "$ok")"
done
# shellcheck disable=SC2088 # a literal ~/ for git to expand
git -C "$repo" config core.hooksPath '~/git-hooks'
check 'a ~/ hooksPath counts as installed' 0 "$(HOME="$(dirname "$want")" run "$names" 'git push origin HEAD')"
git -C "$repo" config core.hooksPath "$want"
git -C "$repo" worktree add -q -b wtsess "$tmp/wtsess" origin/main
check 'a session in a worktree is checked against the main checkout' 0 \
  "$(jq -n --arg c 'git push origin HEAD' '{tool_input:{command:$c}}' |
    CLAUDE_PROJECT_DIR="$tmp/wtsess" SWEAP_PRIVATE_NAMES="$names" bash "$hook" 2>/dev/null; echo $?)"
check 'body-file=path is read' 2 "$(run "$names" "gh pr create --title ok --body-file=$tmp/body.md")"
check 'gh api --field k=@path is read' 2 "$(run "$names" "gh api repos/o/r/issues --field body=@$tmp/body.md")"

# --- the pre-push hook: what is actually pushed (to the bare remote in $tmp) ------
export SWEAP_PRIVATE_NAMES="$names"
commit() { git -C "$1" -c user.name=t -c user.email=t@t commit -q "${@:2}"; }
pushes() { if git -C "$1" push -q "${@:2}" 2>/dev/null; then echo pushed; else echo refused; fi; }
tip() { git --git-dir="$remote" rev-parse -q --verify "$1" 2>/dev/null || echo none; }
fresh() { git -C "$repo" checkout -q -b "$1" origin/main; } # a new branch from the remote's main

echo clean >"$repo/c.txt"
git -C "$repo" add c.txt
commit "$repo" -m clean
check 'the hook passes a clean push' pushed "$(pushes "$repo" origin main)"
git -C "$repo" fetch -q origin

fresh msg
echo text >"$repo/c2.txt"
git -C "$repo" add c2.txt
commit "$repo" -m 'fix for SecretProject'
check 'the hook refuses a commit message with a name' refused "$(pushes "$repo" origin msg)"

fresh diff
echo secretproject >"$repo/d.txt"
git -C "$repo" add d.txt
commit "$repo" -m clean
check 'the hook refuses a diff with a name' refused "$(pushes "$repo" origin diff)"

git -C "$repo" worktree add -q -b wt "$tmp/wt" origin/main
echo secretproject >"$tmp/wt/e.txt"
git -C "$tmp/wt" add e.txt
commit "$tmp/wt" -m clean
check 'the hook refuses a push from a worktree' refused "$(pushes "$tmp/wt" origin wt)"
check 'the refused branch never reached the remote' none "$(tip refs/heads/wt)"

fresh refname
check 'the hook refuses a ref name with a name' refused "$(pushes "$repo" origin HEAD:refs/heads/secretproject-x)"

# A force push over a remote tip this clone never fetched: "<remote>..<local>"
# would fail and let it through. The second clone has no hooks configured
# (global config is /dev/null), so it can put that tip on the remote.
other="$tmp/other"
git clone -q "$remote" "$other"
echo theirs >"$other/f.txt"
git -C "$other" add f.txt
commit "$other" -m theirs
git -C "$other" push -q origin HEAD:refs/heads/side 2>/dev/null
fresh side
echo secretproject >"$repo/g.txt"
git -C "$repo" add g.txt
commit "$repo" -m mine
check 'the hook refuses a force push over an unknown remote tip' refused "$(pushes "$repo" --force origin side)"
check 'the hook lets a delete through' pushed "$(pushes "$repo" origin --delete side)"

# A name that only the merge resolution adds (in neither parent).
fresh m1
echo one >"$repo/h.txt"
git -C "$repo" add h.txt
commit "$repo" -m one
fresh m2
echo two >"$repo/h.txt"
git -C "$repo" add h.txt
commit "$repo" -m two
git -C "$repo" merge -q m1 >/dev/null 2>&1
echo 'resolved for secretproject' >"$repo/h.txt"
git -C "$repo" add h.txt
commit "$repo" -m 'merge m1'
check 'the hook refuses a name only the merge resolution adds' refused "$(pushes "$repo" origin m2)"

fresh broken
echo clean2 >"$repo/i.txt"
git -C "$repo" add i.txt
commit "$repo" -m clean
check 'the hook refuses when the list is broken' refused "$(SWEAP_PRIVATE_NAMES="$tmp/badre" pushes "$repo" origin broken)"
check 'and passes the same push with a good list' pushed "$(pushes "$repo" origin broken)"
git -C "$repo" fetch -q origin

fresh trailing
echo secretproject >"$repo/j.txt"
git -C "$repo" add j.txt
commit "$repo" -m clean
check 'the hook refuses when a trailing space would disable a name' refused "$(SWEAP_PRIVATE_NAMES="$tmp/trail" pushes "$repo" origin trailing)"

fresh body
echo clean3 >"$repo/k.txt"
git -C "$repo" add k.txt
commit "$repo" -m 'subject is clean' -m 'but the body names secretproject'
check 'the hook reads the whole message, not only the subject' refused "$(pushes "$repo" origin body)"

# Commits another remote holds are still new to the one being pushed to.
mirror="$tmp/mirror.git"
git init -q --bare "$mirror"
git -C "$other" remote add mirror "$mirror"
git -C "$other" fetch -q origin
git -C "$other" checkout -q -b viamirror origin/main
echo secretproject >"$other/l.txt"
git -C "$other" add l.txt
commit "$other" -m clean
git -C "$other" push -q mirror viamirror 2>/dev/null # the second clone has no hooks
git -C "$repo" remote add mirror "$mirror"
git -C "$repo" fetch -q mirror
git -C "$repo" checkout -q -b viamirror mirror/viamirror
check 'the hook refuses commits only another remote has' refused "$(pushes "$repo" origin viamirror)"

fresh tagged
echo clean4 >"$repo/m.txt"
git -C "$repo" add m.txt
commit "$repo" -m clean
git -C "$repo" -c user.name=t -c user.email=t@t tag -a v-tag -m 'release for secretproject'
check 'the hook refuses an annotated tag message with a name' refused "$(pushes "$repo" origin v-tag)"

# A git log that fails (here, an object this clone doesn't have) refuses.
check 'the hook refuses when git log fails' 1 "$(printf 'refs/heads/x %s refs/heads/x %s\n' 1111111111111111111111111111111111111111 0000000000000000000000000000000000000000 |
  (cd "$repo" && bash "$here/git-hooks/pre-push" origin "$remote" >/dev/null 2>&1); echo $?)"
unset SWEAP_PRIVATE_NAMES

echo "no-private-names: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
