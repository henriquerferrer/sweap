#!/usr/bin/env bash
#
# product-agent-guard.test.sh — tests for the product check's PreToolUse guard.
#
# Run:  bash plugin/hooks/product-agent-guard.test.sh
# Exit: 0 = all pass, 1 = a failure (prints which case).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUARD="$HERE/product-agent-guard.sh"

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export SWEAP_STATE_DIR="$T/state"
CHK="$SWEAP_STATE_DIR/app/product-checks/F1-abcdef1"
mkdir -p "$CHK/tree/src" "$CHK/live" "$SWEAP_STATE_DIR/app/product-checks/F0-0000000" "$T/repo/roadmap"
echo x >"$CHK/tree/src/a.ts"
echo secret >"$CHK/report.md"
echo old >"$SWEAP_STATE_DIR/app/product-checks/F0-0000000/report.md"
printf '{"milestone":"F1","finished":false}' >"$CHK/status.json"
mkdir -p "$SWEAP_STATE_DIR/app/product-checks/F0-0000000/live"
printf '{"milestone":"F0","finished": true}' >"$SWEAP_STATE_DIR/app/product-checks/F0-0000000/status.json"
echo "C3 · critical · an old finding" >"$SWEAP_STATE_DIR/app/product-checks/F0-0000000/live/arm-c.log"
echo roadmap >"$T/repo/roadmap/F1.1.md"
# A symlink planted in the tree that points at the backlog.
ln -s "$T/repo/roadmap" "$CHK/tree/escape"

pass=0; fail=0
OUT=""
run() { OUT="$(printf '%s' "$1" | bash "$GUARD" 2>&1)"; }
denied() { printf '%s' "$OUT" | jq -e '.hookSpecificOutput.permissionDecision == "deny"' >/dev/null 2>&1; }
check() { # check <desc> <deny|silent>
  local desc="$1" want="$2" got="silent"
  denied && got="deny"
  if [ "$got" = "$want" ]; then pass=$((pass+1)); printf '  PASS  %s\n' "$desc"
  else fail=$((fail+1)); printf '  FAIL  %s (got %s, wanted %s)\n    %s\n' "$desc" "$got" "$want" "$OUT"; fi
}
# ev <agent_type> <tool> <tool_input-json> [cwd]
ev() { jq -cn --arg a "$1" --arg t "$2" --argjson i "$3" --arg c "${4:-$T/repo}" '{agent_type:$a, tool_name:$t, cwd:$c, tool_input:$i}'; }
fp() { jq -cn --arg p "$1" '{file_path:$p}'; }
sp() { jq -cn --arg p "$1" --arg q "${2:-x}" '{path:$p, pattern:$q}'; }
bash_ev() { ev "$1" Bash "$(jq -cn --arg c "$2" '{command:$c}')"; }

echo "product-agent-guard.test.sh:"

# --- product-arm: read-only, inside the tree ----------------------------------
for t in Write Edit NotebookEdit Bash; do
  run "$(ev product-arm "$t" "$(fp "$CHK/tree/src/a.ts")")"; check "arm is denied $t" deny
done
run "$(ev product-arm Read "$(fp "$CHK/tree/src/a.ts")")"; check "arm may Read inside the tree" silent
run "$(ev product-arm Read "$(fp "$CHK/live/arm-c.log")")"; check "arm may Read the live arm's output" silent
run "$(ev product-arm Read "$(fp "$T/repo/roadmap/F1.1.md")")"; check "arm may not Read the backlog in the primary checkout" deny
run "$(ev product-arm Read "$(fp "roadmap/F1.1.md")")"; check "a relative path resolves against cwd (the primary checkout) and is denied" deny
run "$(ev product-arm Read "$(fp "$CHK/report.md")")"; check "arm may not Read this check's own report" deny
run "$(ev product-arm Read "$(fp "$SWEAP_STATE_DIR/app/product-checks/F0-0000000/report.md")")"; check "arm may not Read an earlier check's report" deny
run "$(ev product-arm Read "$(fp "$CHK/tree/../report.md")")"; check "'..' out of the tree is folded and denied" deny
run "$(ev product-arm Read "$(fp "$CHK/tree/escape/F1.1.md")")"; check "a symlink in the tree pointing at the backlog is followed and denied" deny
run "$(ev product-arm Read "$(fp "$SWEAP_STATE_DIR/app/product-checks/F0-0000000/live/arm-c.log")")"; check "N1: an earlier (finished) check's live log is not readable" deny
run "$(ev my-product-arm Read "$(fp "/etc/hosts")")"; check "N1: a third party's agent named *product-arm is not this hook's business" silent
run "$(ev product-arm Grep "$(jq -cn --arg p "$CHK/tree" '{path:$p,pattern:"x",glob:"../../../**"}')")"; check "a Grep glob climbing with .. is denied" deny
run "$(ev product-arm Glob "$(jq -cn --arg p "$CHK/tree" --arg q "{$T/repo/roadmap/*,x}" '{path:$p,pattern:$q}')")"; check "a Glob brace with an absolute alternative is denied" deny
run "$(ev product-arm Grep "$(sp "$CHK/tree")")"; check "arm may Grep the tree" silent
run "$(ev product-arm Grep '{"pattern":"TODO"}')"; check "Grep with no path (the primary checkout) is denied" deny
run "$(ev product-arm Glob '{"pattern":"**/*.md"}')"; check "Glob with no path is denied" deny
run "$(ev product-arm Glob "$(sp "$CHK/tree" "../../**/*.md")")"; check "a Glob pattern climbing with .. is denied" deny
run "$(ev product-arm Glob "$(sp "$CHK/tree" "$T/repo/**/*.md")")"; check "an absolute Glob pattern outside the tree is denied" deny
run "$(ev product-arm Glob "$(sp "$CHK/tree" "src/**/*.ts")")"; check "a relative Glob pattern inside the tree is allowed" silent
run "$(ev sweap:product-arm Read "$(fp "$T/repo/roadmap/F1.1.md")")"; check "the plugin-scoped name is matched too" deny
run "$(ev product-arm Read "$(fp "$SWEAP_STATE_DIR/app/product-checks/tree/x")")"; check "a directory merely named tree at the wrong depth is not the tree" deny

# --- product-live: file tools inside, destructive verbs and git denied --------
run "$(ev product-live Write "$(fp "$CHK/live/cleanup.sh")")"; check "live may write its output directory" silent
run "$(ev product-live Write "$(fp "$CHK/tree/e2e/probe.spec.ts")")"; check "live may write in the tree" silent
run "$(ev product-live Write "$(fp "$T/repo/roadmap/x.md")")"; check "live may not write the primary checkout" deny
run "$(ev product-live Read "$(fp "$CHK/report.md")")"; check "live may not read the report" deny
for c in "docker stop pg" "docker compose down" "docker-compose rm -f" "docker system prune -af" "docker volume rm data" \
         "docker compose up -d --force-recreate" "docker restart mailpit" "podman kill x" "sudo docker rm -f pg" \
         "cd tree && docker compose down -v" "FOO=1 docker kill pg" "caffeinate -i docker stop pg" "/usr/local/bin/docker rm x" \
         "timeout 60 docker compose stop" "echo hi; docker container prune -f"; do
  run "$(bash_ev product-live "$c")"; check "live denied: $c" deny
done
# S8: the forms the hostile review got past the first version.
for c in 'bash -c "docker compose down"' 'sh -c "docker stop pg"' '$(docker compose down)' '`docker stop pg`' '"docker" compose down' '\docker stop pg' \
         'eval docker stop pg' 'podman-compose down' 'colima stop' 'brew services stop postgresql' \
         'kill $(lsof -ti :5432)' 'kill -9 $(pgrep postgres)' '/usr/bin/env git log' 'xcrun git log' '"git" log' 'find . -name x -exec git log \;' \
         'pushd /Users' "cd ../../../../repo" 'env -i docker compose down' 'nohup docker compose down &' 'osascript -e "quit app \"Docker\""' \
         'docker   compose down' "$(printf 'docker\tcompose down')" 'docker compose -f e2e.yml down -v' 'kill $PID' 'orb stop' 'limactl stop default'; do
  run "$(bash_ev product-live "$c")"; check "S8 live denied: $c" deny
done
for c in "docker exec pg psql -c 'update users set x=1 where id=0'" "docker compose run --rm migrate" "docker logs app 2>&1 | tail" "command -v git" \
         "docker compose exec db psql -c 'select status from jobs where status = paused'" "docker ps --filter status=paused" "pnpm exec playwright test --update-snapshots" "kill -TERM 4242"; do
  run "$(bash_ev product-live "$c")"; check "S8 live allowed: $c" silent
done
for c in "git log --oneline" "cd /tmp && git -C $T/repo show HEAD:roadmap/F1.1.md" "pkill node" "killall node"; do
  run "$(bash_ev product-live "$c")"; check "live denied: $c" deny
done
run "$(bash_ev product-live "cd $T/repo && ls")"; check "live denied: cd into the primary checkout" deny
for c in "docker info" "docker compose up -d" "docker ps" "docker exec pg psql -c 'select 1'" "kill 4242" "cd $CHK/tree && pnpm install" \
         "caffeinate -i node e2e/run.mjs" "curl -s localhost:3999 | grep -c sign" "echo rm is just a word"; do
  run "$(bash_ev product-live "$c")"; check "live allowed: $c" silent
done
run "$(bash_ev product-arm "ls")"; check "arm is denied Bash even for ls" deny

# --- everyone else is none of this hook's business ----------------------------
run "$(ev general-purpose Read "$(fp "$T/repo/roadmap/F1.1.md")")"; check "other agents are untouched" silent
run "$(ev product-stage Bash '{"command":"git log"}')"; check "product-stage (bookkeeping, not a reader) is untouched" silent
run "$(jq -cn '{tool_name:"Read", tool_input:{file_path:"/etc/hosts"}}')"; check "no agent_type (the main session) is untouched" silent

# --- fail closed when paths cannot be resolved --------------------------------
OUT="$(ev product-arm Read "$(fp "$CHK/tree/src/a.ts")" | PATH="$(dirname "$(command -v jq)"):/usr/bin:/bin" SWEAP_NO_NODE=1 bash -c 'node() { return 127; }; export -f node; bash "$0"' "$GUARD" 2>&1)"
# (node shadowed by a function that fails: canon prints nothing → deny)
check "no way to resolve a path fails closed" deny

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
