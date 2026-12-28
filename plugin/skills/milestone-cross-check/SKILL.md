---
name: milestone-cross-check
description: Completeness critic for a milestone's drafted item files. Use AFTER /sweap:roadmap's interactive decide phase has produced draft items and BEFORE writing them under backlog.dir (roadmap/). Reviews the draft against a fixed lens and surfaces ONLY the net-new forks/gaps the brainstorm missed — it does NOT rewrite items or expand scope; it flags gaps for the human to resolve. Distilled from the product-management write-spec lens (non-goals, persona coverage, success signals, open questions).
---

# Milestone cross-check

The second half of a milestone brainstorm. Phase 1 (`/sweap:roadmap`'s interactive
decide phase) *decides* — it locks the core with the human
answering one question at a time. This skill is the *completeness critic* that
catches what a decisive pass skips: it reads the drafted items with a fresh,
breadth-oriented lens and reports the forks the brainstorm never raised.

It exists because a single decisive pass is fast but leaves blind spots — the
same reason the milestone audit pairs finders with refuters. For example: a
brainstorm can lock a time-triggered feature's core well yet never raise how it
behaves across timezones and daylight-saving boundaries; an independent breadth
pass surfaces exactly that fork.

## How to run it

Run this as a **fresh-context pass** — ideally dispatch it as a subagent so the
critique is independent of the brainstorm's own reasoning (a critic that shares
the author's context inherits the author's blind spots).

Give the critic: the drafted milestone items, plus the real repo context it must
check against —
- the backlog (the `ROADMAP.md` index + prior milestones' item files under
  `roadmap/`; the item schema lives in the playbook's "Backlog format" section),
- the project's role/permission definitions (the actual role/permission matrix),
- the shipped data model and prior specs (the entities the new milestone
  interacts with),
- the committed test suite (lens 6 greps it),
- the stack decision from the decide phase (what the human chose, that they
  delegated it, that the open toolchain PR answered it, or that the repo already
  has one, from its paths or its justfile recipes; lens 11 reads it),
- for a milestone with product-visible UI: the surface contract, the route
  manifest and the navigation component (lens 10 answers from them).

## The lens — check every item against each

1. **Non-goals / explicit deferrals.** What is deliberately OUT of this
   milestone, and is it *written down* with a one-line rationale? Unstated
   scope cuts become bucket-3 audit findings later. (PM `write-spec` lens.)
2. **Role / persona coverage.** For every role the project defines (e.g. owner,
   admin, and lower-privileged member roles), is its access to each new
   capability decided — including the *negative* (who is denied / 403'd)? A
   brainstorm that omits a role silently under- or over-permissions it.
3. **Locale / timezone / clock.** Anything time- or locale-dependent: is
   storage vs. display timezone decided? Is time-triggered behaviour testable
   with an injectable clock rather than wall-clock waiting?
4. **Data lifecycle & cross-feature interaction.** How do the new entities
   interact with *already-shipped* milestones under archive / delete / cascade /
   concurrency? Cross-feature interactions are what per-PR review structurally
   can't see and what the milestone audit later pays to find — cheaper to catch
   here. (Concurrency races frequently hide exactly here.)
5. **Edge-case policies.** Overlap, empty/null states, duplicates,
   simultaneous mutation, idempotency of any retry/scan. Is each decided or
   silently assumed?
6. **Acceptance-criteria testability.** Is every AC an observable, deterministic
   assertion at the layer that can fail for it — a rule (permission, tenancy,
   state machine) against the handler or lib function, a journey / a11y / focus /
   race in the browser — with concrete role + action + outcome (a journey that
   crosses screens says where the task starts and where it lands, and that Back
   or close returns to the start unless the contract names the exception), incl. the
   negative / unauthorized case, or is any of them vague / wall-clock-dependent /
   unassertable? And is it testable at THIS item: every field, route or control
   the AC exercises is introduced by this item, by one in its `depends_on`
   closure, or already shipped — above all, not by a later item its own
   Out-of-scope names. Otherwise it goes to the first item whose closure holds
   them all (F13.7's archive-count clause needed F13.9's `service_id` and
   F13.10's picker, both its dependents; it blocked a run until moved). And
   does any AC, Interfaces line or stated limit contradict another — or itself —
   within the same item? (An AC required the form to report a failed send while
   the item's Interfaces ran the send after the response and forbade telling
   real addresses from unknown ones; it blocked a run until answered.) And does
   a committed test assert the behavior this item changes? Grep the tests for
   the functions, routes and copy its Surface names: an implementer may not
   rewrite a test the item never mentions, so each conflict blocks the run until
   the human answers (four blocks on three items in one milestone). List each as
   `<test path>: <what it asserts>` and ask whether it may change; permission is
   the human's to give, and the answer goes in the item. A list the draft itself
   gives of tests that "pass unedited" is a claim like any other: open each test
   and check its SETUP — the locators, stubs, fixtures and data it creates before
   acting — against what the item replaces or now refuses. One the design breaks
   goes in the same question (four blocks open at once in one milestone were tests
   an item had listed as passing unedited).
7. **Scope tiering.** Is anything marked core (P0 / `[todo]`) that is really
   cuttable (should be split to a later item), or vice versa? Over-scoped first
   items break the 10–25-turn budget.
8. **Success signal (light).** One line per milestone: how would we know this
   shipped *well* — the behavioural signal, not a vanity metric. Not a full
   metrics suite; just a sanity check that the milestone has a point.
9. **Human dependencies & hand-offs.** Does any item assume something no agent
   can produce — a credential, an account or paid subscription, a live domain,
   hardware, a legal identity, a third-party approval, a taste call — or a change
   under `.github/`, which an unattended implementer may not make? For each:
   is it its own `status: attended` item file with a `handoff:` task, or did it
   evaporate into an `- **Out of scope:**` bullet? An exclusion written *because
   it needs a human* is a deletion, not a hand-off — invisible to lint, the
   frontier, the board and milestone completeness, so the milestone will report
   itself complete with that work never done. Also flag a hand-off authored with
   dependencies that were avoidable: those serialize the whole run behind one
   person instead of being startable on day one.

10. **Cross-screen invariants (UI-heavy milestones, and any milestone that adds
    a route, a nav entry or a flow).** For each route, nav entry or flow it adds:
    is it a new destination or a view of one that exists (a calendar and a list
    of the same appointments became two nav entries), how is it reached and
    left, and where does save land? Answer from the contract; an answer the
    contract does not give is a fork. If the milestone
    touches multiple product-visible screens: is there a decided **surface
    contract** — the invariants every screen shares (page shell, width system,
    control-height scale, sticky regions, overlay-vs-route navigation model,
    breakpoints, state coverage) — or is each screen's composition left to
    whoever implements it? And is the work **cut by invariant or by screen**? A
    per-screen cut is the specific failure this lens exists to catch: each item
    passes its own review and the screens still do not match each other, because
    every UI gate judges one screen at a time. Flag, too, when no item builds the
    enforcing mechanism — a contract whose clauses are checked by a diff-scoped
    lint rather than by a test enumerating the route inventory will not survive
    the next milestone. (See `docs/research/2026-08-19-cross-screen-consistency.md`.)
11. **Stack.** Only when the brief records no stack decision AND `sweap-setup stack-state`'s second line is `ask: yes (…)`: flag the stack as a fork; recommend from the product's needs, never from habit.

## Output

A compact list of **net-new** findings only — do not restate what the brainstorm
already decided. For each:

> **[lens category] — affects `Fx.y`** — the specific missed fork, stated as a
> question, with a **recommended default** so the human can resolve it fast.

Then a one-line verdict: `Ready to write` (no blocking gaps) or
`Resolve N forks first` (list the item IDs).

## Hard rules

- **Flag, don't fix.** Surface gaps; never rewrite items, never pick a scope
  decision yourself, never expand the milestone. Every fork goes back to the
  human — this is direction-loop work, interactive-only, same as brainstorming.
- **Net-new only.** If the brainstorm already resolved something, don't relitigate it.
- **Recommend a default** for each fork so resolving is one word, not an essay.
