#!/usr/bin/env bash
#
# product-agent-guard.sh — execution-time containment for the product check's
# readers (agents/product-arm.md) and its live arm (agents/product-live.md).
#
# Wired as a PreToolUse hook (hooks/hooks.json). Hooks fire inside subagents and
# the payload carries `agent_type`, so this denies at the moment of the call,
# the same way audit-agent-guard.sh does for the audit's agents.
#
# WHY: the arms must not see the project's history (its backlog, audits, notes,
# earlier product-check reports). The workflow builds them a tree with
# `git archive` and no .git, but deleting paths from a copy isolates nothing on
# its own: a workflow agent starts in the session's working directory, which is
# the primary checkout, so a relative Grep or a Glob with no path reads the live
# backlog. This hook is what makes the tree the only place they can read.
#
# Policies (both match bare and plugin-scoped names):
#   product-arm  — Write/Edit/NotebookEdit/Bash denied outright. Read, Grep and
#     Glob allowed only on a path that resolves (symlinks followed) inside
#       <state>/<repo>/product-checks/<check>/tree/  or  .../<check>/live/
#     where <state> is ${SWEAP_STATE_DIR:-$HOME/.local/state/sweap}. A Grep or
#     Glob with no path (it would search the primary checkout) is denied, and
#     so is a Glob pattern that climbs with "..".
#   product-live — the same rule for Read, Write, Edit, NotebookEdit, Grep and
#     Glob. Bash is allowed, minus: docker/podman/compose verbs that stop,
#     remove, kill, take down, prune, restart or recreate; `git` (the tree has
#     no history and the primary checkout's is not the live arm's to read);
#     pkill/killall (only its own pids, by number); `cd` to an absolute path
#     outside its two directories. A shell line cannot be parsed reliably
#     enough to be a path control, so the rest of Bash — `cat ~/repo/roadmap/x`
#     included — is instruction-governed, and the report says so in its
#     `isolation:` line rather than claiming more.
#
# Invariants (same as the other hooks): only ever DENY or stay silent; always
# exit 0 and speak via stdout JSON; an agent_type that is not one of these two
# is not this hook's business. Fails closed for these two agents when it cannot
# resolve a path (no node).
set -uo pipefail

command -v jq >/dev/null 2>&1 || exit 0

input="$(cat)"
tool="$(printf '%s' "$input" | jq -r '.tool_name // empty' 2>/dev/null)"
atype="$(printf '%s' "$input" | jq -r '.agent_type // empty' 2>/dev/null)"
[ -n "$tool" ] && [ -n "$atype" ] || exit 0

case "$atype" in
  *product-arm) role=arm ;;
  *product-live) role=live ;;
  *) exit 0 ;;
esac

deny() {
  jq -cn --arg r "$1" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}'
  exit 0
}

cwd="$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null)"
state="${SWEAP_STATE_DIR:-$HOME/.local/state/sweap}"

# canon <path>: absolute (against cwd), "." and ".." folded, the longest existing
# prefix resolved through symlinks, the rest appended. Empty on failure.
canon() {
  command -v node >/dev/null 2>&1 || { printf ''; return; }
  node -e '
    const fs = require("fs"), p = require("path");
    let x = p.resolve(process.argv[2] || "/", process.argv[1]);
    const tail = [];
    for (;;) {
      try { x = fs.realpathSync(x); break; } catch { const d = p.dirname(x); if (d === x) break; tail.unshift(p.basename(x)); x = d; }
    }
    process.stdout.write(p.join(x, ...tail));
  ' "$1" "${cwd:-/}" 2>/dev/null
}

root="$(canon "$state")"
[ -n "$root" ] || deny "product-check guard: cannot resolve paths here (node missing?), so the $atype agent's $tool is denied (fail closed)."

# inside <path>: 0 when it resolves into <root>/<repo>/product-checks/<check>/tree
# or .../live, at any depth below. ".." is folded by canon before this looks.
inside() {
  local c rest repo pc check sub
  c="$(canon "$1")"
  [ -n "$c" ] || return 1
  case "$c" in "$root"/*) ;; *) return 1 ;; esac
  rest="${c#"$root"/}"
  IFS=/ read -r repo pc check sub _ <<<"$rest"
  [ -n "$repo" ] && [ "$pc" = "product-checks" ] && [ -n "$check" ] || return 1
  case "$sub" in tree|live) return 0 ;; esac
  return 1
}

WHY="The product check's readers see only the tree built for them (and the live arm's output beside it): no backlog, audits, notes or earlier reports, so what they find is not a re-find."

field() { printf '%s' "$input" | jq -r "$1 // empty" 2>/dev/null; }

check_path_tool() {
  case "$tool" in
    Read|Write|Edit)
      local fp; fp="$(field '.tool_input.file_path')"
      [ -n "$fp" ] || deny "$atype: $tool with no file_path. $WHY"
      inside "$fp" || deny "$atype may not $tool '$fp': it is outside the check's tree and output directory. $WHY"
      ;;
    NotebookEdit)
      local np; np="$(field '.tool_input.notebook_path')"
      inside "${np:-/}" || deny "$atype may not edit '$np'. $WHY"
      ;;
    Grep|Glob)
      local sp pat; sp="$(field '.tool_input.path')"; pat="$(field '.tool_input.pattern')"
      [ -n "$sp" ] || deny "$atype: $tool with no path searches the session's working directory, which is the primary checkout. Pass the tree's absolute path. $WHY"
      inside "$sp" || deny "$atype may not $tool in '$sp'. $WHY"
      if [ "$tool" = "Glob" ]; then
        case "$pat" in
          *..*) deny "$atype: a Glob pattern with '..' climbs out of the tree. $WHY" ;;
          /*) inside "$pat" || deny "$atype: an absolute Glob pattern outside the tree. $WHY" ;;
        esac
      fi
      ;;
  esac
}

if [ "$role" = "arm" ]; then
  case "$tool" in
    Write|Edit|NotebookEdit|Bash) deny "product-arm is read-only and may not use $tool. $WHY" ;;
    Read|Grep|Glob) check_path_tool ;;
  esac
  exit 0
fi

# --- product-live --------------------------------------------------------------
case "$tool" in
  Read|Write|Edit|NotebookEdit|Grep|Glob) check_path_tool; exit 0 ;;
  Bash) : ;;
  *) exit 0 ;;
esac

cmd="$(field '.tool_input.command')"
[ -n "$cmd" ] || exit 0

# Split into simple commands on ; & | and newlines; judge each one by its first
# words after any VAR=value assignments and the wrappers that pass a command on.
segments="$(printf '%s\n' "$cmd" | awk '{ gsub(/\|\||&&|;|\||&/, "\n"); print }')"
while IFS= read -r seg; do
  seg="$(printf '%s' "$seg" | sed -E 's/^[[:space:]]*[({]*[[:space:]]*//')"
  [ -n "$seg" ] || continue
  # strip leading assignments and pass-through wrappers
  while :; do
    case "$seg" in
      [A-Za-z_]*=*\ *) first="${seg%% *}"; case "$first" in *=*) seg="${seg#* }"; seg="${seg#"${seg%%[! ]*}"}"; continue ;; esac ;;
    esac
    case "$seg" in
      sudo\ *|env\ *|exec\ *|nohup\ *|command\ *|time\ *|caffeinate\ *|xargs\ *|timeout\ *|nice\ *)
        seg="${seg#* }"; seg="${seg#"${seg%%[! ]*}"}"
        # drop the wrapper's own options and a timeout's duration
        while :; do case "$seg" in -*\ *|[0-9]*\ *) seg="${seg#* }"; seg="${seg#"${seg%%[! ]*}"}" ;; *) break ;; esac; done
        continue ;;
    esac
    break
  done
  word="${seg%% *}"
  case "$word" in
    docker|podman|docker-compose|*/docker|*/podman|*/docker-compose)
      if printf ' %s ' "$seg" | grep -Eq '[[:space:]](stop|rm|rmi|kill|down|prune|restart|recreate|--force-recreate|--renew-anon-volumes|pause|update)([[:space:]]|$)'; then
        deny "product-live may not stop, remove, kill, take down, prune, restart or recreate containers, volumes or networks: '$seg'. The live arm only ever adds its own database and server, and removes them through its own cleanup.sh."
      fi
      ;;
    git|*/git)
      deny "product-live may not run git: the tree has no history on purpose, and the primary checkout's history is the project's record of what was already found. $WHY"
      ;;
    pkill|killall|*/pkill|*/killall)
      deny "product-live stops only the processes it started, by pid ('kill <pid>' from its own server.pid); '$word' can kill anyone's."
      ;;
    cd)
      dest="$(printf '%s' "$seg" | awk '{print $2}')"
      case "$dest" in
        /*|~*) d="${dest/#\~/$HOME}"; inside "$d" || deny "product-live may not cd to '$dest': it is outside the check's tree and output directory. $WHY" ;;
      esac
      ;;
  esac
done <<EOF_SEGS
$segments
EOF_SEGS
exit 0
