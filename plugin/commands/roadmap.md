---
description: "Brainstorm the next milestone into item files under roadmap/ (decide → cross-check → reconcile, then merge + clean up autonomously)."
argument-hint: "[milestone] — defaults to the next unspecced milestone"
---

Read `CLAUDE.md`, `${CLAUDE_PLUGIN_ROOT}/playbook/agentic-loop-playbook.md`, and
the backlog first — `backlog.file` (the index) plus the item files under
`backlog.dir` (see the playbook's "Backlog format (file-per-item)" section).
**Legacy pre-flight:** if `backlog.file` still contains item headers
(`### … [todo]`-style), run the one-time migration defined there (one PR
through the gate) before anything below.

Resolve the milestone:
- Read `backlog.prefix` from the `## sweap config` block in `CLAUDE.md` (default
  `F`) as a comma-separated LIST of one or more milestone-tag prefixes (e.g. `F`
  or `F, DS`) — the milestone arg (below) names which one this milestone uses;
  when authoring a brand-new milestone with no arg, default to the first
  listed prefix.
- Run `bash "$([ -f .github/scripts/audit-gate.sh ] && echo .github/scripts/audit-gate.sh || echo "${CLAUDE_PLUGIN_ROOT}/hooks/audit-gate.sh")" --check`
  from the repo root — the repo's VENDORED gate when present, falling back to
  the plugin's. Always prefer the vendored copy: it is the exact script CI runs,
  while `${CLAUDE_PLUGIN_ROOT}` points at whatever plugin build this session
  resolved and can lag a record-format change. A pre-flight that disagrees with
  CI is worse than none — it trains you to wave off `FAIL:` lines.
 A `DEFERRED:` line is not debt — the state you are in is what completed that
  milestone, so its audit is due but could not yet have run. Land it, then
  `/sweap:milestone-audit` that milestone before drafting the next one.
 A `FAIL: hand-off <id> ...` line is not debt either — it means an item was
  transitioned into `status: attended` rather than authored as one. Fix that
  item (archive-and-re-author) before drafting; no audit discharges it.
 Other `FAIL:` lines mean audit debt — do NOT draft the next milestone's
  items on top of an unaudited one; surface the debt and stop at that
  boundary (the merge gate would refuse the milestone PR anyway).
 `AGING:` lines are not debt and never fail: they are the open blocked
  questions and how many boundaries each has survived. They are step 0's
  input — carry them there, don't just print them.
- The first argument if given (e.g. `F3` or `DS4`, naming its prefix
  explicitly); otherwise the next milestone from the index's "Later milestones"
  sketch that has **no item files yet** under `backlog.dir` (the next one to
  author), using the default prefix above.

**Step 0 — work the blocked queue, BEFORE the brainstorm.** A milestone boundary
is the one moment a direction call is already being made and new work is already
being scoped, and it is where blocked questions leak: they are surfaced in three
read-only places and drained in none, so they survive whole milestones unasked
(`docs/research/2026-08-16-blocked-question-queue.md`). The `AGING:` lines the
pre-flight gate just printed are this step's input. Keep it a **separate step**:
answering accumulated questions inside the new milestone's narrative anchors them
to it, and the two are different modes.

1. Read every `status: blocked` item file, for any configured prefix.
2. **Triage** each into one of three, using `/sweap:unblock`'s classification (read
   that command's step 2 — the same rules apply here):
   - *premise invalidated* by shipped code — propose closing, **with the
     evidence**;
   - *both branches produce the same item file* (the double-turn test) — propose
     closing with the default, showing the two identical simulations;
   - *a direction call* — prepare it; **never answer it yourself**.
   Propose the first two categories as **one batch confirmation** — they are
   evidence, not decisions, and cost the human a single yes.
3. **Rank** what remains: most transitively-gated not-yet-done items first, then
   highest `carried:`, then oldest.
4. **Ask at most three**, one at a time, Socratically — *plus every item at
   `carried: ≥2`, which is mandatory*. The cap is deliberate: dumping the whole
   queue at a boundary gets it satisficed (clinical-decision-support override
   rates run 49–96%), and a rubber-stamped answer is worse than an unanswered
   question because it leaves a record saying it was answered. The human can ask
   for more. Each question is written and ends as `/sweap:unblock` step 2 says (plain
   options, the **explain** line, and the live page first when the options can
   be shown).
5. **`carried: ≥2` is asked, not offered.** The brainstorm does not start until
   each such item is answered, defaulted on the human's explicit say-so (recorded
   as an answer, marked `(default taken)`), or dropped with a `dropped_reason:`.
   Its `> **RECOMMENDATION:**` note has by then been in the file for a full
   boundary, so the deadline never springs a fresh proposal on anyone.
6. **Everything left unresolved carries.** Increment `carried:`, append
   `> **CARRIED (YYYY-MM-DD):** unanswered through <milestone>.` under
   `## Notes`, and add `> **RECOMMENDATION (YYYY-MM-DD):** <default> —
   <rationale>` if the item has none yet. Then state the skip and its cost in one
   line and move on.

Below `carried: 2` this is a **soft** gate — surface, offer, record the skip —
unlike the audit-debt check above it, which is hard. Audit debt is never
legitimately deferrable; a direction call is, up to a point, and that point is
what `carried:` measures. Answered items flip `blocked → todo` with a spec
authored (or to `done` when the answer produces no work) exactly as `/sweap:unblock`
defines, and then rejoin the frontier like any other item — that is how a
question you answer here gets built in the next `/sweap:milestone` run. All of step 0's
writes ride in the milestone PR the brainstorm produces; do not open a second one.

Run the **milestone brainstorm** exactly as the playbook's "Milestone brainstorm"
section defines it. The three decision phases (decide, cross-check, reconcile)
are interactive, direction-loop work; the human's direction call ends at
reconcile, and the items are then written and merged through the gate by a
mandatory, fully autonomous 4th step (merge + clean up) — no further human
review is asked for:

1. **Decide** — with the human. The order of this command is fixed: decide
   (the stack, when it is asked, is its last question) → cross-check →
   reconcile → the toolchain PR (only when the stack was asked) → the plan PR.
   Socratic, ONE question at a time; ground it in the real repo (the backlog — index + item
   files, the project's core domain modules, prior specs and design docs).
   Read before you ask: never ask what the repo already answers. Show, don't
   tell: a question whose options differ in something a product user would see
   goes on the `explain` skill's live page first, unasked (the skill's "When to
   show" trigger), and every question ends with the **explain** line
   (`/sweap:unblock` step 2).
   Lock the core decisions and draft items (after the stack question, when
   there is one: the end of this step) in the item-file format (frontmatter
   + Spec/Acceptance body — the playbook's "Backlog format (file-per-item)"
   section). Before drafting, surface any outstanding audit follow-ups
   (unblocked `status: todo` item files with `followup_of:` set, for any
   configured prefix) as read-only context, so the
   new milestone isn't authored blind to pending fixes on the same surface.
   (A frontmatter scan — no header matching needed.) This scan covers pending
   *fixes* only; pending *questions* are step 0's job and are already resolved
   or carried by the time you get here. Do NOT drain or reschedule
   them here — `/sweap:roadmap` stays a pure direction-loop command; execution
   scheduling is `/sweap:milestone`'s job.
   Likewise surface every **`status: deferred`** item with its `premise:` — parked
   work only a human un-parks (playbook "Deferred items"): flip it to `todo` with a
   real spec, re-spec it, or drop it; never archive a follow-up an audit record
   names.
   And the **idea inbox** (`<backlog.dir>ideas/*.md`): every idea gets one of
   two answers this session — the item(s) it becomes, here or in a named
   milestone (write a spec; never copy the idea verbatim), or a drop with the
   human's reason. "Not now" is no answer: the idea stays and is asked again.
   And the **discovered inbox** (`<backlog.dir>discovered/*.md`): every
   `kind: direction` note is THIS command's to decide — it is a scope question
   a worker correctly refused to answer alone mid-run — and any `kind: gap`
   note `/sweap:milestone` left for you (no resolvable milestone, or you filed it and it
   has no harm class) waits here too.
   Each becomes an item, a line in an item's spec, or a `declined:` — never
   silently nothing.
   **Product-check notes** (`product_check_key:` in the frontmatter, `review:
   required` on the direction ones) come from the unattended product check that
   runs at every milestone end; its report is under
   `<backlog.dir>product-checks/`. Offer them as ONE batched list, each with
   exactly these four answers, and do what the answer says:
   - **Fix now** → a follow-up item: mint the id with `nextItemId` against the
     note's `milestone_hint:`, `status: todo`, `followup_of: <that milestone>`,
     `approved_by: human` (so the kickoff's harm-bar pass never parks what a
     human approved), `harm:` and `## Harm` only when the problem has a class,
     and a real Spec and Acceptance written from the note. It drains
     debt-first at the next `/sweap:milestone`. Archive the note
     `promoted_to: <id>`.
   - **In a named future milestone** → an item in that milestone (`nextItemId`
     against it), no `followup_of:`; archive the note `promoted_to: <id>`.
   - **Deliberate** → write one line into the project's surface contract
     (`ui.contract`, default `docs/ui/surface-contract.md`; create a
     `## Deliberate choices` section if it has none) naming the behaviour and
     why it was chosen; the next check reads that section and holds the
     problem as `deliberate`, so it is never asked again. Archive the note
     `declined: deliberate — <contract path>`.
   - **Drop** → archive the note `declined: dropped — <the human's reason>`.
   A note the human does not answer stays open; the next check updates it
   instead of filing a second one, and every kickoff lists it again.
   **Ask, explicitly, what in this milestone is NOT an agent's to do** —
   credentials, an account, hardware, a legal identity, a third-party approval,
   a taste call. Every answer becomes its own `status: attended` item file with
   a `handoff:` task and a `## Hand-off` section (the playbook's "Attended
   items"), authored HERE and nowhere else: hand-offs may be authored, never
   transitioned into, and `audit-gate.sh --check` enforces that. This question
   is load-bearing, because the default failure is silent — the human part gets
   scoped OUT of an item into an `- **Out of scope:**` bullet and lands nowhere,
   which is a deletion rather than a hand-off. An Out-of-scope bullet that
   excludes work *because it needs a human* must name the attended item it moved
   to. Give hand-offs as few dependencies as possible so they are startable on
   day one instead of serializing the run behind one person. If one of them is
   the release that puts the project in front of its users, give it
   `launch: true` (one item per project): the board's Overview counts the steps
   left before it, and never guesses which item it is.
   **If the milestone is UI-heavy, lock the surface contract here** — the
   cross-screen invariants every screen must share (page shell, container/card
   width system, control-height scale, sticky regions, the navigation model —
   overlay or route, and each flow's openers and where save and close land
   (`ui-design` §2) — breakpoints, required state coverage), plus its named
   exceptions. Three clauses are cheap and routinely skipped: the **archetype
   label** per feature area, taken from the `ui-design` §3 table (a structure —
   never a reference app, never a screenshot comparison), the **designated
   internal exemplar**, and the **committed aesthetic in words**. All three are
   lines of text in the contract the human is already reviewing; do not turn any
   of them into a separate question or a visual pick. Answer the last two
   honestly, because each empty answer obliges an item: `no committed aesthetic
   yet` means the project has no design system, so author the aesthetic direction
   as an attended taste call whose *Done when* is committed tokens plus that line
   filled in (`ui-design` §1); `no exemplar yet` means authoring one
   exemplar-establishing item — a single real route, sequenced ahead of the
   invariant items, that every later screen is judged against (`ui-design` §2).
   This is direction-loop work by
   construction: it is a taste call with app-wide reach, and settling it
   item-by-item means whichever item merges first becomes the de facto standard.
   Two consequences for the drafting that follows, both load-bearing:
   - **Cut the milestone by invariant, not by screen.** One item per invariant
     applied across the whole route inventory — shell, width system, control
     conventions, navigation model, sticky frame, responsive pass — so each
     item's acceptance criterion is a cross-screen assertion rather than a
     screenshot. One-item-per-screen re-applies the same per-screen unit that
     let the screens drift apart in the first place. "Mobile friendly" and
     "feels high end" are dimensions applied to everything, never screens.
   - **One item builds the mechanism.** The contract's deterministic clauses
     need checks that ENUMERATE the route inventory (a table-driven test over
     the route manifest), not a diff-scoped lint — otherwise the next milestone
     drifts again, since a lint only ever sees screens someone touched. Author
     that item explicitly; it is what the milestone leaves behind.
   The UI spot-check itself is a taste call like any other: author it as its own
   `status: attended` item, dependency-free, whose *Done when* is that each
   finding has become a contract clause plus its check — not a prose write-up.
   **The stack comes last.** Run `sweap-setup stack-state` (a plugin command on
   the Bash PATH). On `present (<n> files): <paths>` the repo already has a
   stack: name it in one line from those paths and ask nothing. On `none`, first
   look for an open toolchain PR (`gh pr list --head sweap/toolchain --state
   open`): if there is one, the stack was already answered; name it from that
   PR's body and ask nothing. Otherwise the stack is the LAST decide question,
   asked after every other one and before any item is drafted: ONE
   `AskUserQuestion` whose options are each a whole stack, covering only the
   parts this product needs (language and framework, package manager and repo
   shape, lint and format, hosting only if the product is hosted), with the unit
   and e2e tools named inside each option, never asked apart. The recommended
   option comes first, its reason tied to what this decide phase settled about
   the product; every option names its trade-off, and the question says, as a
   fact and not a preference, which options keep `/sweap:demo` working (it films
   through a Playwright e2e package). Each pick says where it came from: the
   product's need (for a part the product leaves open, what the chosen
   framework sets up itself), what the repo already holds, or the person's own
   instructions (a preference they wrote down is theirs: honour it and say so).
   sweap has no preferred tools: never recommend from habit, and never suggest
   writing preferences down. "You pick" is an answer: take the recommendation
   and say in the toolchain PR that it was delegated. Any `unknown (…)` output:
   stop and report the reason it gives.
2. **Cross-check** — dispatch a fresh-context critic via the
   `milestone-cross-check` skill. Its brief carries the stack decision: the
   stack the human chose (or "asked; the human delegated: <stack>"), or "the
   repo already has one: <paths>", so the critic never asks it again. Report ONLY the net-new forks the brainstorm
   missed, each with a recommended default. Flag; never rewrite or expand scope.
3. **Reconcile** — after the human answers the forks, write one item file per
   drafted item under `backlog.dir`,
   archive every answered idea through the lib —
   `archiveIdea(projectDir, backlogDir, <file>, { promotedTo: <id>[, <id>] })` or
   `{ declined: <the human's reason> }` — so the idea carries its answer (unanswered
   ideas stay put, and any that are still UNTRACKED get committed where they sit:
   this PR is the backstop for ideas captured by the board's Ideas form, which
   writes over HTTP with no session and so can never open a PR of its own),
   archive every triaged discovered note through the lib —
   `archiveDiscovered(projectDir, backlogDir, <file>, { promotedTo: <id> })` for
   one that became an item, `{ declined: <reason> }` for one that did not — so
   the note carries where it went (untriaged notes stay put; untracked ones
   get committed where they sit, same backstop),
   update the index's milestone list (move the
   milestone out of "Later milestones"), and run
   `sweap-roadmap-lint <file>` on every new item
   file — fix failures before the PR opens (authoring and dispatch share one
   spec gate). All of it lands as one PR through the gate.
   **When the stack was asked, the toolchain lands first, in its own PR**, on
   the branch `sweap/toolchain` (a re-run finds it there), opened after
   reconcile, since a reconcile answer can still change what the product needs.
   Its body names the chosen stack and where each pick came from. It holds the
   chosen stack's manifest and lockfile, its lint, typecheck and test config,
   the justfile recipes, the ci.yml toolchain steps, the framework's own starter
   file(s) and one real smoke test per recipe it fills, so lint, typecheck,
   test and e2e go green honestly. No product feature, and no flag that passes
   on zero tests (`--passWithNoTests`, `--pass-with-no-tests`,
   `passWithNoTests: true`). Open the plan PR only once it is on main: until
   then the plan PR's CI runs the stubs and cannot go green. It touches
   `.github/`, so a human merges it (the plan PR still merges without one,
   step 4): run `sweap-merge watch <n>`, which checks everything else and then
   denies with the exact `!` merge line; give the human that line, and once it
   lands run `sweap-merge watch <n>` again, which sees the merge and cleans up.
4. **Merge + clean up** — the direction call is fully spent at reconciliation, so
   take the milestone PR to the end autonomously: watch the gate and **merge on
   green** (CI + the `review` verdict both green; never override `needs-work` —
   fix and re-push). Do NOT ask the human to review the write-up. Then run
   **end-of-run hygiene, always** (mandatory, never skipped — see the playbook):
   `sweap-merge watch <n>` — the merge path, never a bare `gh pr merge` (and never
   `--delete-branch`: in a worktree flow the branch is always checked out, so gh's
   local delete aborts and never removes the remote). The `post-merge-cleanup`
   hook then removes the worktree, the local
   branch, and the origin branch automatically; confirm none linger
   (`git worktree list`, `git branch`, `git branch -r`) and if any do, finish by
   hand: `git worktree remove` → `git branch -D` → `git push origin --delete`.

Stop after the milestone PR is **merged and cleaned up**. Do not start
implementing — that's a separate `/sweap:milestone` run.
