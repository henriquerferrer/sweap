# sweap

A Claude Code plugin that turns a roadmap into merged pull requests. You write the backlog and answer the questions that need a human; sweap drives each item through implementation, review, CI and merge, and refuses to merge anything that isn't green.

## How it works

`/sweap:roadmap` turns a goal into item files. `/sweap:run` then drains them one at a time through a script, not a long-lived agent:

1. **Scope:** recompute what is runnable, because every merge changes that.
2. **Implement:** a fresh agent per item, which exits once its branch is committed.
3. **Review:** a fresh reviewer, plus a security reviewer when the item is tagged for one.
4. **Merge:** a small watcher drives `sweap-merge` until it reaches a terminal state.
5. **Fix:** a fresh fixer per failure, with every earlier attempt in hand.

Hooks enforce the rules mechanically. `pre-merge-gate.sh` denies a merge when the PR's checks aren't all green or its head is behind its base, so an agent can't talk its way past a red build. When a milestone completes, `/sweap:milestone-audit` runs an adversarial cross-feature audit, and a gate blocks further merges until a valid audit record lands.

## Decisions worth reading

Each of these started as something that went wrong or a claim that needed testing:

- [**The merge gate is a hook, not an instruction.**](plugin/hooks/pre-merge-gate.sh) A `gh pr checks | tail` pipe once hid a failed e2e run and a broken PR reached main. A pipe returns `tail`'s exit code, so no prompt could have fixed that.
- [**The loop lives in a script.**](docs/research/2026-09-22-run-cost-and-24-7.md) Measuring one run showed that long-lived agents waiting on CI paid half its cost in cache rewrites. The script now holds the loop, and agents hold context only while they work.
- [**Did review actually catch anything?**](docs/research/2026-10-24-f13-attribution/README.md) Tracing a milestone's audit findings back to their PRs showed which review catches were fixed and which leaked, and led to a fix in the run loop.

Most ideas don't survive here. Proposals go through hostile review by three independent agents before anything is built. [`docs/`](docs/README.md) has the full record, including what was killed and why.

## In real use

sweap runs on three of my projects, called consumer A, B and C in these docs. In one consumer A milestone run it merged 15 PRs in 22.5 hours, and 14 of them passed CI on the first try.

## Known limitations

- **Claude Code only.** It depends on Claude Code's hooks and Workflow tool.
- **One item at a time, by design.** Parallel lanes were tried and removed: two reviewers or two gate runs in one worktree destroy each other's databases.
- **No hosted CI for sweap itself.** A green `./test.sh` is the merge bar.
- **A human still answers real decisions.** Items marked `attended` wait for you, and a run stops rather than guess.

Built with Claude Code, so commits carry a co-author trailer. This history was migrated from a private repository in 2026: commit dates are original, while pull request dates show the migration.

## Install

### Once Per Machine
Add the sweap marketplace to Claude Code:
```
/plugin marketplace add henriquerferrer/sweap
```

### Per Project
Install sweap in your current project:
```
/plugin install sweap
/sweap:init
```

This initializes the agentic-dev loop, enabling per-feature isolation and automated gating. It ends with `sweap-setup check`, which lists what is still left and whether it is yours or the session's to do.

### Alerts on your phone (optional)

When a run stops, waits for you or finishes, sweap shows a desktop notification.
To get it on your phone too, open `/sweap:board` and choose **Turn on phone
alerts** at the foot of the Overview. It gives you a private name to subscribe to
in the free [ntfy](https://ntfy.sh) app, and a button to send a test. The alert
says what kind of thing happened and never which project. sweap sends nothing
until you turn this on.

For anything else (a chat, a script), put an executable at
`~/.config/sweap/notify`. sweap calls it with the repo name, a headline and one or
two sentences, and sends no phone alert of its own.

### Mobbin, for UI work (optional)

sweap bundles the [Mobbin](https://mobbin.com) MCP server, which its UI skill
uses to look up reference screens before building one. The server is configured
as soon as the plugin is enabled, but it needs a Mobbin account: run `/mcp`,
pick the Mobbin server (listed as `plugin:sweap:mobbin`) and sign in, once per
machine.

Skip the sign-in if you don't build UI or don't have an account. The server then
exposes no tools: each session makes one unauthenticated request to
`api.mobbin.com`, and the UI skill records `Mobbin unavailable` and carries on
with its other checks.

If you already have a Mobbin server of your own at the same URL, Claude Code
keeps yours and drops the bundled one. Name it `mobbin` so the UI critic can use
it.

### Commands on your PATH

While the plugin is enabled, Claude Code adds `plugin/bin/` to the Bash tool's
PATH, so a session (and you, in a session's terminal) can run these by name:

| Command | What it does |
| --- | --- |
| `sweap-merge watch <n>` / `sweap-merge status [<n>]` | The merge driver: waits on the base branch's expected checks pinned to the head, runs the merge gate, merges, runs the post-merge hooks |
| `sweap-merge rerun <n> --reason "<why>"` | A hand rerun of a failed PR's red run, recorded in the PR's state file (one per head SHA and workflow, ever; refused when the base tip is red on the same workflow); a rerun that turns green files a `flaky:` discovered note, once per workflow (later occurrences stay in the state files). Prints one line: `pending` (recorded, exit 0), `refused` (nothing written, exit 1), `failed` (issued but not all, or not recorded, exit 1); a missing `--reason` is a usage error (exit 2) |
| `sweap-roadmap-lint <file>` | The per-item spec gate — a failing `todo` item is not runnable |
| `sweap-stranded` | Lists not-merged branches carrying backlog files nothing will land |
| `sweap-note discovered …` / `sweap-note idea …` | Writes a discovered note / an idea into the capture inboxes |
| `sweap-playbook` / `sweap-playbook --run-core` | The playbook's path — the project's vendored `docs/agentic-loop-playbook.md` when it has one, else the installed plugin's — or its Run core (the top of the file down to `run-core:end`); what run agents read instead of searching the disk for it |
| `sweap-frontier` | The runnable `todo` items in drain order, as JSON (what `/sweap:run` picks from, recomputed before every item) |
| `sweap-fleet` | Can the self-hosted runner fleet run this repo's CI (`ok` / `fleet-down` / `unknown`, with the missing label sets and runner versions retiring within a week), as JSON. Exit 1 on `fleet-down` |
| `sweap-setup check [--offline]` | One line per setup fact (scaffolded files, managed files against the plugin and against the default branch, allowlist, `verify.*`, unfilled stubs, CI scripts, required check, `GITHUB_TOKEN`, review secret, plugin version): `PASS` / `FAIL` / `WARN` / `UNKNOWN` / `WAIVED` / `N/A`, each `FAIL` tagged `[agent]` or `[owner]`. Exit 1 only on a `FAIL`; a network failure is `UNKNOWN`. `setup.waive: <fact> — <reason>` in the sweap config prints a fact as `WAIVED`. A Workflow-tool launch of `sweap:run` is refused while `--offline` has a `FAIL` (a hook); a relaunch of a milestone that already started is refused only on an `[agent]` `FAIL` |
| `sweap-setup github` | Makes `audit-gate` a required check pinned to the GitHub Actions app, in one ruleset sweap owns, where GitHub allows it (the repo comes from `origin`); `N/A` on a private Free repo, `DEFERRED` until `audit-gate.yml` is on `main`. It records its outcome, and the next session start after the scaffold PR merges runs it again by itself, so the check is set automatically. Also reports whether the default `GITHUB_TOKEN` is read-only. Exit 0 PASS / N/A / DEFERRED / WAIVED, 1 FAIL, 2 UNKNOWN |
| `sweap-setup stack-state` | Does this repo have a stack yet, in two lines. Line 1, the evidence: `present (<n> files): <paths>` when some file git lists (tracked or untracked, not ignored) is stack evidence (a known manifest, lockfile or build file, or a source-code file, anywhere outside dot-folders, the scaffold's own files and the backlog), else `none`. Line 2, the verdict, from the justfile (its `import`s and `mod`s read in) whenever there is one: `ask: yes (stubs: <recipes>)` while a gate recipe (lint, typecheck, test, e2e) or a recipe it depends on is a stub (a template line, an echo-only body, or a bare `exit 1`), `ask: yes (missing: <recipes>)` for a gate recipe it lacks (CI runs every one), `ask: yes (unreadable import: <path>)`, else `ask: no (recipes filled)`; with no justfile at all, line 1 decides (`ask: yes (no stack evidence)` / `ask: no (stack present)`). A gate with nothing to run is filled by a body of `true` under `# not applicable: <reason>`. `/sweap:roadmap` lists the toolchain PRs, fast-forwards the checkout, and asks the stack as its last decide question exactly on `ask: yes` with no toolchain PR open (code decides, never the model), with whole-stack options, "Keep <stack> (<paths>)" first when the files hold the product's own code, and no house tools; once it is answered, it lands the toolchain in its own human-merged PR before the plan PR. Exit 0; `unknown (<why>)`, exit 1, outside a git repo |

The scaffold allowlists every sweap command (these, plus `sweap-product-check`
and the demo skill's `sweap-film`) as `Bash(<name>:*)` in your
project's `.claude/settings.json` `permissions.allow`, merging into what is
there and never removing anything. A command with a deny or ask rule of yours
is left alone, which is how you keep one prompted. Without the rule the driver
prompts while `Bash(gh pr merge:*)` does not, and a run routes around the
driver; a headless session denies it outright. These are the plugin's only model-facing entry
points: `${CLAUDE_PLUGIN_ROOT}` is exported for *hook* execution only and is
unset in a model-issued Bash call, so it cannot be used in a launch line.

## Testing

sweap has no hosted CI, so a green `./test.sh` is the merge
bar — run it before every PR:

```sh
./test.sh            # everything, with each suite's output
./test.sh --quiet    # header, PASS/FAIL lines and the summary only
```

It runs every `plugin/hooks/*.test.sh` suite serially with per-suite timings,
`node --test plugin/tools/*.test.mjs plugin/workflows/*.test.mjs` (file globs —
Node 21+ rejects a bare directory), and `shellcheck -S warning` over the hooks
and `plugin/bin/` when shellcheck is installed (skipped with a message
otherwise). Expect ~3-4
minutes; `pre-merge-gate.test.sh` is the slow one (it sleeps through real
gh-timeout paths), which is what the per-suite seconds are for. Run one suite
alone with `bash plugin/hooks/<x>.test.sh` or
`node --test plugin/tools/sweap-board.test.mjs`.

## License

MIT
