---
name: product-check
description: The attended front door to sweap's product check, which checks the whole product on the default branch, from its users' roles, for problems no per-screen or per-PR check sees (a missing capability, a navigation or information-architecture defect, lost context, flows of one kind that end in different places, a destructive action without a confirmation, a business-rule gap, a role or permission surprise). The check runs unattended at every milestone end through /sweap:milestone-audit; this skill launches the same workflow by hand, lands its report, and walks its questions with the human. Use when the human runs /sweap:product-check or asks to run a product check of the whole app.
argument-hint: "[milestone] [roles]"
---

# product-check: what the whole product gets wrong

Every other check in the pipeline judges one screen or one diff. Some problems sit between
screens, or are an absence (a capability nobody built, a path that only goes one way), so no
single screen shows them. The product check looks at the whole product the way its users meet
it: a code task walkthrough, a navigation-structure review and, when the project's e2e harness
gives a throwaway local copy, a live task test, each verified, merged by root cause and compared
with the last check.

**It runs by itself.** At every milestone end the milestone goal runs `/sweap:milestone-audit`,
which launches the `sweap:product-check-workflow` after the audit's own workflow returns. This
skill is for running it outside that: before a release, after a by-hand change, or when the
human wants to watch one. It launches the same workflow. The method lives in
`workflows/product-check.js` and its agents (`product-arm`, `product-live`, `product-stage`);
this file does not restate it, so the two cannot drift.

It never edits code and never writes or changes an item file. Fixes are items.

## 1. Launch

1. **Milestone and commit.** The argument names the milestone, else take the most recently
   completed one (`sweap-product-check milestones` lists them). Pin the commit:
   `git fetch origin && git rev-parse origin/<default>`.
2. **Already checked?** The workflow returns `already-done` for a milestone and commit it has
   a finished report for, in its state directory or committed. To check the same commit again,
   the human says so, and you pass `recheck: true`.
3. **Roles.** An argument naming roles keeps only those. Otherwise offer the roles in the code
   (AskUserQuestion, multi-select) and pass the picked ones; "all" passes none.
4. Launch it, args as an object:
   `Workflow({name: "sweap:product-check-workflow", args: {milestone: "<M>", sha: "<40 hex>", launched_by: "hand", roles: [...], recheck: false}})`.
   Say the run id. If the session or the run dies, **resume it by run id**
   (`resumeFromRunId`), never a fresh launch: a fresh one re-runs a 45-minute live arm and its
   preflight sweeps what the dead one left.

Nothing the human suspects goes into the launch: the arms get the tree, the roles and the task
list, never a hint. A problem the human suspects is checked by you, in this session, after the
report, and marked as theirs.

## 2. When it returns

It returns `report`, `partial` (an arm was lost, or the live arm only partly ran), `no-surface`,
`already-done` or `stopped` with a reason. Show the report (`state_dir`/report.md): the
frontmatter's live status and counts, then Introduced, Regressed, Newly seen, Still open, Fixed,
and Questions for you. A `stopped` run has no report: say the reason and stop.

## 3. Land it

From the primary checkout: `sweap-product-check land <state_dir>`. It opens one PR on
`chore/product-check-<M>-<sha7>` with the report under `<backlog.dir>product-checks/`, the saved
task list and one note per problem the workflow chose to file, deduped by each note's
`product_check_key:` against `discovered/`, `discovered/archive/` and other open product-check
PRs. Then `sweap-merge watch <n>`.

- **During audit debt it waits.** A check launched by the audit (`launched_by: audit`) lands
  only after that milestone's audit record is on the default branch: before it, CI's audit gate
  reds every PR. `land` exits 3 and says so; the next `/sweap:milestone` kickoff lands it. A
  by-hand check does not wait, but a PR opened during debt still sits red until the record lands.
- **What becomes a note** is the workflow's filing rule, not this session's: a verified defect
  in built behaviour with the class security or data-loss, or wrong-data that git shows this
  milestone introduced or regressed, is a `gap` note for the kickoff's harm triage. Every other
  verified critical or major problem and every "is this deliberate?" question is a `direction`
  note marked `review: required`. Minor findings stay in the report. A missing capability is
  never a gap note, whatever harm it causes: building it is the human's call.

## 4. Walk the questions now

The notes exist on the default branch only once the land PR has merged: wait for
`sweap-merge watch` to say merged, `git pull --ff-only`, then do what the kickoff would only
list: take the open `direction` notes that carry `product_check_key:` and give each one of the
four answers in `/sweap:roadmap` (fix now, a named future milestone, deliberate, drop), as ONE
batched list. If the PR cannot merge yet (audit debt), say so and leave the walk to
`/sweap:roadmap`. Their answers land through
that command's PR, not this one's. A note nobody answers stays open and is listed at every
kickoff until someone does.

## 5. The task list is theirs to edit

The saved core lives in `<backlog.dir>product-checks/tasks.md`: a role list, a goal in the
user's words, where the user starts, a priority. The human may edit it in any PR; a goal moved
under `## Dropped` is never re-added. Never write a finding, an item id or a file path into it:
the workflow refuses such a line, because a task that names a known problem primes every arm
that reads it.

Never fix anything in this session.
