---
description: See where this project stands (what is left before launch, what was audited, what waits for you) and the live run, in a read-only viewer.
argument-hint: "[--summary] [--port N] [--no-open] — defaults: 7878, opens the browser; --summary prints the Overview here instead"
---

Start the **read-only** board viewer for the current project:

```bash
node "${CLAUDE_PLUGIN_ROOT}/tools/sweap-board.mjs" --project "$PWD" $ARGUMENTS
```

With `--summary` it prints the Overview as text and exits: show that output to
the human as it is.

It binds to `127.0.0.1` only, serves a live page and refreshes itself by
polling. The page has two tabs.

**Overview** answers "where is this project?": how many roadmap steps are left
before the launch item (the one carrying `launch: true`), whose each step is,
milestone work no audit has covered (fixes made after an audit are not audited
again, and it does not count them), what else waits for the human, and one row per
milestone with its follow-ups folded into it. It counts merged work and says so:
sweap does not know what is deployed. If no item carries `launch: true`, offer to
add it to the right one through a PR; never pick it for them.

**Run** leads with the **running-milestone card** — which milestone
this run is executing, its goal line from the index, progress, what is in flight
right now, what is ready next, and the hand-offs and blocked questions standing
between it and done, with the audit's verdict at the foot. Below it: frontier /
in-flight / merge queue / hand-offs / blocked, then the backlog (the running
milestone marked), the idea inbox, the **discovered inbox** (notes captured
mid-run — `gap` is triaged at the next `/sweap:milestone`, `direction` waits for
`/sweap:roadmap`), **roadmap changes sitting on branches** (from
`hooks/stranded-roadmap.sh`: a rider on an open PR is shown plainly; a branch
whose PR is closed or that never had one is flagged as stranded, with a note
at the top — nothing is scheduled to land those files), and the dependency
graph.

The card prefers `.claude/sweap-run.md` — what `/sweap:milestone` actually resolved,
including the run *shape* nothing else records. Absent (a run started before
that file existed, or hand-driven work), it **derives** the milestone from what
is in flight, or names the next runnable one, and says on its face which of the
three it did. An inference must never be readable as a fact.

It is **read-only against all pipeline state** — item files, the roadmap index,
`.claude/sweap-run.md`, `git worktree list`, `gh pr list`, `.claude/sweap-board.md`
(annotation only), `audit-gate.sh --check` for the card's audit line (the
repo's vendored copy when present, else the plugin's; `--check` reports, and its
only write is a temp dir it removes), and `stranded-roadmap.sh` (diffs local
refs, fetches nothing, writes nothing).

The foot of the Overview offers **phone alerts**: optional, off by default. Turning
them on writes one settings file outside every project, `~/.config/sweap/phone`,
and from then on a run that stops, needs the human or finishes also sends a short
[ntfy](https://ntfy.sh) alert that names no project.

In the project, its ONLY write is create-only idea capture: the Ideas form writes *new* files under `<backlog.dir>ideas/` (triaged later by `/sweap:roadmap`).
Those files land UNTRACKED — the form is an HTTP POST with no Claude session
behind it, so nothing can open a PR for them at capture time. They are picked up
by the sweep rule (playbook, End-of-run hygiene): the next gated PR any session
opens carries them. If you capture from the board and then stop working, run
`/sweap:idea` (or any command that opens a PR) to get them onto `origin`.
It never edits or deletes anything and never touches items, the board, or the
pipeline, so it is safe to leave running during an autonomous run.
Stop it with Ctrl-C.
