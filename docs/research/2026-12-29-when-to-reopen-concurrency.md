# When to reopen running work concurrently (2026-12-29)

**Question.** Runs give good quality but low quantity. Anthropic rates PRs for risk; could sweap rate items or
milestones for risk and run the low-risk ones at the same time?

**Answer: not now.** All three forms were killed 3–0 in a research-and-refute round:
- two low-risk items in flight in one run;
- two milestones at once;
- a side lane for bookkeeping PRs.

This memo records why, and what would have to change before the question is worth asking again.

## Why not now (consumer A, 2026-11-09..12-29, 1,200 h; measured, re-verified by a fresh agent)

- **Runs fill 23% of the calendar.** The rest:
  - waiting on the human with items open: 46% (hand-offs 19%, blocked 18%, merge hand-backs 9%);
  - milestone boundaries: 22%;
  - infrastructure: 8%.

  Concurrency can only shorten the 23%. Two items in flight is worth about +6–11% a week at best, and a
  risk-filtered pair about +3.5%: the low-risk class is 28% of items, and they are the short ones.
- **The CI host is the limit inside a run.** Waiting on CI is 54–59% of run time. CI runs on two Docker runners on
  the same laptop as the runs, and cancellations rise when another session is active.
- **A risk label is a weak scheduler.**
  - In consumer A, low-risk follow-ups did better than other items, but within the same diff-size band the gap
    mostly closes; in another consumer it reverses.
  - Item Surfaces name a median 63% of the non-test files an item actually touches, so they can't predict overlap.
  - Replaying consumer A's history, 14% of item pairs with no declared dependency would have conflicted.
  - Coupled parallel work loses quality: ParallACT (arXiv 2611.00314), pairs built to conflict, scored 16% run in
    parallel against 54% with a serial hand-off.
- **Nobody schedules by risk.** No practitioner scheme or platform in the round uses a risk rating to decide what runs
  concurrently. Anthropic's tiers (claude.dev, 2026-10-15) set how many humans must approve a PR (0/1/2); its merge
  queue still merges one change at a time. sweap's per-PR loop already has no human in it.
- **History.** Coordinator mode was built on 2026-07-19, demoted on measurement (PR 18: about 17% of transitions had
  two items in flight together, +9.4% at width 2) and removed (PR 57, 0.29.0). Overlapping the CI wait with the next
  item was killed 3–0 (2026-12-26), and two items in flight 2–1 (2026-12-29).

## Reopen only when all four hold

1. **CI no longer shares the host with the runs**, and it has a second e2e runner. Starvation re-arms are under about
   10% of merge-wait fix rounds for a month. In consumer A they were 48 of 85 (2026-11-01..12-26).
2. **Much more independent work is ready at once.** This is measured retrospectively, as the share of merges that had
   a co-runnable item with no security tag and disjoint non-test files. Today it is 48 of 156 (31%). A pick-time check
   cannot do this: no current item carries `lane:`, and a merge-tree check needs diffs that don't exist yet.
3. **PRs arrive at about 4 an hour inside a run**, PR 18's second condition. Today it is about 1 an hour.
4. **A quality measure counts fix-forwards, not only reverts**: follow-ups and fixes that land on an item's code within
   a few weeks of its merge. Reverts are blind: in a 2026-12-17 study of 84,589 PRs, about 1 in 100 bad agent merges
   was reverted, and the rest were fixed forward. Consumer A has 0 reverts in 838 commits. This measure is not built,
   so until it is, this condition fails.

## If it is reopened

- Serialize by hot file and `lane:`, never by a risk label. An exemption the agent grants itself becomes the default
  route (playbook, the `ui` exemption). The text a PR's author writes can steer a classifier, and the author here is
  the agent; Anthropic's own docs advise "a rule that reads no classifier" on paths that matter.
- Two runs on one checkout break today:
  - Resume adopts the other run's open PRs;
  - both runs take the same follow-ups;
  - there is one run file;
  - audit-gate freezes every other milestone's item PRs the moment one milestone completes unaudited.
