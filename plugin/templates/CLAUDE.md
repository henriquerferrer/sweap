# <project> — agent instructions

<!-- sweap:begin -->
**Read the sweap playbook's Run core (its first section, down to the
`run-core:end` marker) before any feature work:** the hard rules, the per-item
loop, the merge path and how to resume. The rest of the playbook is reference —
read a section when its situation arrives. Specs live in
`docs/superpowers/specs/`, plans in `docs/superpowers/plans/`. Backlog:
`ROADMAP.md` (index) + `roadmap/` (one file per item).

## sweap config (read by pipeline commands — override only what differs)
```
verify.typecheck: just typecheck           # the justfile recipe holds the stack's command (e.g. tsc --noEmit / mypy . / cargo check)
verify.lint:      just lint
verify.e2e:       just ci-local            # what CI runs as the authoritative merge gate: the FULL suite (unit+integration+e2e). Locally, run only the part your change touches.
backlog.file:     ROADMAP.md
backlog.dir:      roadmap/                  # one file per item — see playbook "Backlog format"
backlog.prefix:   F                        # one or more comma-separated prefixes, e.g. `F` or `F, DS`
# services.up:    just services-up          # uncomment only if you have local test services
# test.url:       http://localhost:3000     # where a hand-run acceptance pass opens the app; never production
# test.seed:      just seed-test            # the ONE command allowed to create test data (the product check's live arm uses it on its throwaway copy)
audit.lenses:     default
audit.baseline:   []
review.dimensions: security, ui, migration
review.focus:     # project-specific things the PR reviewer must check, in this project's own vocabulary (helper names, invariants, entry points). Read by .github/workflows/claude-review.yml, which is sweap-managed — this line is where project content goes instead of into the workflow.
# ui.contract:    docs/ui/surface-contract.md  # uncomment for UI-heavy projects — see ui-design skill §2
# setup.waive:    review-secret — <why>     # `sweap-setup check` prints a waived fact as WAIVED with the reason, on every run
notify:           push
turns.default:    160
```

## Standing preferences — treat as already answered, do not re-ask
- Always work in an isolated worktree/branch; never implement on `main`.
- Finishing a branch: open a PR by default. Never discard work autonomously.
- Merging an unblocked PR whose gate is green is pre-authorized — do not ask.
  Never pass `--admin`/`--repo`/`-R`; never disable or weaken the gate.
- Plan execution: `/sweap:run` (the script holds the loop; continuous, no check-ins).
- TDD, no exceptions in product code. The implementer's report MUST include TDD
  Evidence: the RED (failing) output and the GREEN (passing) output, pasted.
  Never modify a test to make it pass; never skip/quarantine silently.
- Do not rationalize skipping a code review ("nothing to review", "trivial
  adapter"). Every task gets its fresh-context review.
- When blocked or ambiguous in an unattended run: escalate, don't guess —
  record the question in the item file's `blocked:` key (status: blocked),
  notify, move to the next item. NEVER create a `status: attended` item or
  transition one into it — hand-offs are the human's own planned work, authored
  only in `/sweap:roadmap`. Relabelling stuck work as human work is forbidden (and
  mechanically checked by the audit gate).
- Honor each backlog item's `review-dimensions` tags.
- Only when the human is answering in this conversation (never in an
  unattended run): a decision question gives options as what a user would see
  and ends with the **explain** line; see the `explain` skill.
- At the end of an autonomous run: notify with merged-PRs + blocked-items +
  open-hand-offs (`status: attended`) summary.
<!-- sweap:end -->

## CI

CI uses GitHub Actions. Every job runs as `just <recipe>` — both locally and in
CI use the same commands. The `justfile` and `.github/workflows/*.yml` in this
repo are scaffolded from a template with `# <fill in for your stack>` stubs;
this section documents the convention those stubs must honor once filled in.

### Reproduce a CI failure locally

```bash
just ci-replay <job-name>   # e.g. just ci-replay test
just ci-local               # run the entire pipeline locally
```

### Read CI status from outside the runner

Each CI job emits a JSON status block to its step summary with shape:

```json
{
  "job": "<job-name>",
  "status": "success | failure | cancelled",
  "annotations": [{"file": "...", "line": 0, "level": "...", "message": "..."}],
  "repro": "just ci-replay <job-name>",
  "next_action": "..."
}
```

To read the status of a CI run without scraping logs:

```bash
gh run view <run-id> --json jobs
gh api repos/OWNER/REPO/actions/runs/<run-id>/jobs
```

The block is emitted by `.github/scripts/ci-status.sh <job> <status>` (per-job)
and aggregated by `.github/scripts/ci-summary.sh` (run-level). Both are
project-owned: `/sweap:init` creates them whenever they are absent and never
overwrites them. They
are stack-independent: `annotations` ships empty, and a project whose lint or
test tool writes a machine-readable report can fill it in.

### Available `just` recipes

- `lint`, `typecheck`, `test`, `e2e` — individual checks (fill in per your stack)
- `ci-local` — run the full pipeline locally
- `ci-replay <job>` — re-run a single job

### Conventions

- All jobs run with `NO_COLOR=1`, `FORCE_COLOR=0`, `CI=true` to keep logs
  agent-parseable.
- Jobs run independently so a failure in one doesn't cancel the others —
  every gate reports its own result in the same pass.
- Third-party actions are pinned to 40-char SHAs; keep them updated on a
  schedule (e.g. Renovate/Dependabot).
