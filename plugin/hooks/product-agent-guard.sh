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

# The bare name, or any plugin's scoped name (`sweap:product-arm`); never a
# third party's agent that merely ends in the same words.
case "$atype" in
  product-arm|*:product-arm) role=arm ;;
  product-live|*:product-live) role=live ;;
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
  case "$sub" in tree|live) ;; *) return 1 ;; esac
  # Only a check that has not finished: an earlier check's live/ holds its
  # findings, and a reader that could open it would re-find them.
  if grep -qE '"finished": *true' "$root/$repo/product-checks/$check/status.json" 2>/dev/null; then return 1; fi
  [ -f "$root/$repo/product-checks/$check/status.json" ] || return 1
  return 0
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
          *[\{,]/*) deny "$atype: a Glob pattern with an absolute alternative in braces. $WHY" ;;
        esac
      fi
      if [ "$tool" = "Grep" ]; then
        case "$(field '.tool_input.glob')" in
          *..*|/*|*[\{,]/*) deny "$atype: a Grep glob that climbs out of the tree or names an absolute path. $WHY" ;;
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

# THE SHELL GUARD IS A SEATBELT, NOT A JAIL. A denylist over shell text cannot be
# complete (a variable holding "docker", a project recipe that stops services, a
# script file written then run). It closes the forms an agent reaches for by
# accident or by habit: quoting, backslashes, tabs, `bash -c`/`sh -c`/`eval`
# payloads, `$(...)` and backticks, wrappers (env, nohup, sudo, timeout,
# caffeinate, xargs, find -exec), absolute paths to the binary. The rest is the
# agent definition's job, and the report's isolation line says so.
verdict="$(node -e '
  const raw = process.argv[1];
  // Quotes, backslashes and tabs are removed, so `"docker" compose down`,
  // `\docker stop`, `bash -c "docker stop pg"` all read as plain words.
  const flat = raw.replace(/\\(.)/g, "$1").replace(/["\x27]/g, " ").replace(/\t/g, " ");
  const segs = flat.split(/\|\||&&|\$\(|[;&|\n()`{}]/).map((s) => s.trim()).filter(Boolean);
  const CLI = /^(docker|podman|docker-compose|podman-compose|nerdctl|colima|orb|orbctl|limactl)$/;
  const VERB = /^(stop|rm|rmi|kill|down|prune|restart|recreate|--force-recreate|--renew-anon-volumes|pause|delete|destroy|reset)$/;
  const base = (t) => t.split("/").pop();
  for (const seg of segs) {
    const w = seg.split(/\s+/).filter(Boolean), b = w.map(base);
    const ci = b.findIndex((x) => CLI.test(x));
    if (ci >= 0 && b.slice(ci + 1).some((x) => VERB.test(x))) { console.log("container:" + seg); process.exit(0); }
    const br = b.indexOf("brew");
    if (br >= 0 && b[br + 1] === "services" && /^(stop|restart|kill|cleanup)$/.test(b[br + 2] || "")) { console.log("service:" + seg); process.exit(0); }
    if (b.includes("launchctl") && b.some((x) => /^(stop|unload|bootout|kill|remove|disable)$/.test(x))) { console.log("service:" + seg); process.exit(0); }
    if (b.includes("osascript") && /quit/i.test(seg) && /docker|orbstack|colima|postgres|mail/i.test(seg)) { console.log("service:" + seg); process.exit(0); }
    if (b.includes("git") && !/^(command -v|which|type) git$/.test(b.join(" "))) { console.log("git:" + seg); process.exit(0); }
    if (b.some((x) => x === "pkill" || x === "killall")) { console.log("pkill:" + seg); process.exit(0); }
    const k = b.indexOf("kill");
    if (k >= 0) {
      const args = w.slice(k + 1).filter((x) => !/^-(\d+|[A-Z]+|s)$/.test(x) && !/^[A-Z]+$/.test(x));
      if (!args.length || !args.every((x) => /^\d+$/.test(x))) { console.log("kill:" + seg); process.exit(0); }
    }
    const c = b.findIndex((x) => x === "cd" || x === "pushd");
    if (c >= 0) console.log("cd:" + (w[c + 1] || "~"));
  }
' "$cmd" 2>/dev/null)" || verdict=""
[ -n "$verdict" ] || exit 0
while IFS= read -r v; do
  what="${v#*:}"
  case "$v" in
    container:*) deny "product-live may not stop, remove, kill, take down, prune, restart or recreate containers, volumes, networks or the VM that runs them: '$what'. The live arm only adds its own database and server, and sweap-product-check sweep removes exactly those." ;;
    service:*) deny "product-live may not stop a shared service or the app that runs it: '$what'." ;;
    git:*) deny "product-live may not run git: the tree has no history on purpose, and the primary checkout's history is the project's record of what was already found. $WHY" ;;
    pkill:*) deny "product-live stops only the processes it started; pkill and killall can kill anyone's." ;;
    kill:*) deny "product-live may kill only numeric pids it started (kill <pid>), never a pid computed in the line: '$what'. The sweep stops what the arm recorded." ;;
    cd:*)
      d="$what"
      case "$d" in "~"*) d="$HOME${d#\~}" ;; esac
      inside "$d" || deny "product-live may not cd to '$what': it is outside the check's tree and output directory. $WHY" ;;
  esac
done <<EOF_V
$verdict
EOF_V
exit 0
