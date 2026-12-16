---
name: product-check
description: Check the whole product on the default branch, from the roles the human picks, for problems no per-screen or per-PR check sees. These are a missing capability, a navigation or information-architecture defect, lost context, flows of one kind that end in different places, a destructive action without a confirmation, a business-rule gap, and a role or permission surprise. Three independent arms (a code task walkthrough, a navigation-structure review, and a live task test on a throwaway local copy when the project supports one) are merged and verified into one ranked report. Use when the human runs /sweap:product-check or asks to run a product check of the whole app. Only when the human is in this conversation; never in a subagent, a workflow stage, or a sweap:run implementer, reviewer or fixer.
argument-hint: "[roles]"
---

# product-check: what the whole product gets wrong

Every check in the pipeline judges one screen or one diff. Some problems sit between screens,
or are an absence (a capability nobody built, a path that only goes one way), so no single
screen shows them. This skill looks at the whole product the way its users meet it.

It has run twice on one project, the second time end to end with this text: 35–45 minutes
each, about 780k subagent tokens in the second, mostly the live arm's. The first found 63
problems (52 on no earlier list; 8 of 59 sampled claims were deliberate choices; one claimed
go-live blocker was false). The second found 58 (21 verified critical or major, 10 deliberate
choices turned into questions). The live arm alone found most data-safety, business-rule and
role problems. §4 verifies every major finding for that reason.

It is **offered, never mandated**: `/sweap:handoff` offers it at the release hand-off. When the
last three reports under `<backlog.dir>product-checks/` each say `major: 0`, the offer stops.
If a `/sweap:walkthrough` is planned, run it first, because this report would prime the walker.
This skill never edits code and never writes or changes an item file.

## 1. Roles and tasks

1. Check out the default branch's tip in `<scratch>`, a directory outside the repo (the
   session's scratchpad or a temp directory), leaving the human's refs and worktrees alone:

       rm -rf <scratch>/product-check && git clone --shared <repo> <scratch>/product-check
       cd <scratch>/product-check && git fetch "$(git -C <repo> remote get-url origin)" <default> && git checkout --detach FETCH_HEAD

   Record the commit. All three arms read this checkout, and §6 deletes it.
2. Find the roles in the code (permission checks, role enums) and in the docs. Ask which ones
   matter (AskUserQuestion, multi-select). An argument naming roles answers this.
3. Derive the **top 10–15 tasks per role** from the product docs (README, CLAUDE.md, `docs/`),
   the surface contract (`ui-design` skill §2), and the backlog file's milestone heading lines
   (`grep '^#'`, not the text under them). Never use discovered notes, audits or earlier
   product-check reports here. Each task has a role, a goal in the user's words, and a start:
   signed out (the sign-in page or an email) for arriving, otherwise the home screen after
   sign-in or where the previous task left them. It is done when the goal is reached and the
   user is back where they started. The coverage rule is fixed, general method, the same for
   every project: a session's life (arrive, leave, hand the machine to a colleague) and each
   main object's life (create, find, change, undo or remove).
4. Show the list and let the human edit it. Tasks are the only input this project gives the
   arms. **Nothing from this project's history reaches a prompt**: no earlier findings, no
   suspected defects (the human's included), no notes, no audits. A problem the human
   suspects goes to no arm: check it yourself in §4, marked as theirs.

## 2. Can the live arm run here?

Arm C runs only when ALL of these hold. Otherwise skip it and name what is missing:
- the `demo` skill's §1 harness: a Playwright e2e package, and a way to bring the app up
  **locally with throwaway data** (the config's `webServer`, or the `verify.e2e` recipe);
- **per-run isolation from that harness**: its own database or container per run (a run id
  or database name the project's own script creates and drops), an unused port, and fake
  mail, SMS and billing (a local mail catcher, fake providers). It does not pass when the
  harness uses the dev database, or one fixed database that a live `sweap:run` could share;
- local pages only. Never staging or production.

Before dispatch, check that the services the harness needs are running; if one is not, ask
the human before starting it. Never stop, recreate or prune an existing container. Native
mobile apps are not supported yet.

## 3. Dispatch the arms

Launch the arms as independent subagents in one message, so they run in parallel. Each
prompt carries only:
- the checkout path;
- the roles and the task list;
- its method below, verbatim;
- an output path in `<scratch>`;
- for arm C, §2's limits verbatim, plus: never start a missing service, stop and report it;
- the read ban: read the code, the docs and the surface contract; do not read the backlog
  directory, the backlog file, audits, `docs/research` or earlier product-check reports;
- the finding format: task and step, role, what happens, where (file:line or a screenshot),
  severity (critical, major or minor), and how it is known (**seen**, **read in code** or
  **inferred**). A choice the code or contract calls deliberate is reported, marked
  `deliberate?`. Nothing is written in the checkout except arm C's throwaway state.

The methods are fixed, general usability method (cognitive walkthrough, graph checks,
Nielsen, NN/g, Krug), the same for every project. Counts compare across runs only under the
same method, so do not add a check for this project, or a hint drawn from its history.

**A. Code task walkthrough.** Walk each task step by step from where the user starts, reading
the route and component code. At each step answer: what is visible, and which action the
user takes; will they try it, see the control, connect it to their goal, and see that it
worked; what opens, over which screen, and what stays behind it while it is open; where
save, close and an error land; how they get back (Back, a breadcrumb, close, the nav). A
step with no control for it is a finding.

**B. Structure review.** Build the navigation graph from the code: every route and nav entry
(rail, menus, tabs, home cards); every link, navigate call, redirect and href, with file:line;
for each overlay or child route, the screen rendered behind it; for each create or edit flow,
where save and close go.

A link that renders only under a condition (after a save, for one role, when data exists)
is a conditional edge. Read the condition before counting it as a path, and never count it
as a standing one. Then check the graph for screens reachable only by typing a URL, dead ends,
one-way links between related objects, two entries to the same thing, an opener that changes
the screen behind it, flows of one kind that end in different places, and what the shell
lacks on every screen (who is signed in, the account, a way to leave, help, search).

Then apply Nielsen's 10 heuristics, the NN/g menu-design checklist and Krug's trunk test to
each top-level screen. Output: a site map, the checks table, then the findings.

**C. Live task test** (only when §2 passed).
- **Set up.** Install dependencies in the checkout. Create a per-run database with the
  project's own script and a fresh run id. Take the environment from the e2e config, with an
  unused port (strict, so a busy port fails instead of moving), the fakes, and rate limits off
  where the e2e config turns them off. Start the app the way the e2e config's `webServer`
  does (a dev or a preview server).
- **Drive.** Use one small Playwright script per task step, run on headless Chromium from the
  project's installed `@playwright/test`. Keep cookies per user, and log console errors and
  HTTP responses of 400 or above. Read codes and invitations from the local mail catcher,
  filtered by this run's addresses.
- **Seed** through the UI as each role would: sign up, invite the other roles, create the
  objects. Use the declared `test.seed` only if it takes the per-run database from the
  environment; otherwise seed through the UI. Seed enough rows that lists pass one page,
  because a list of five hides caps and paging.
- **Test.** Start where the user starts, and click: never deep-link inside a task.
  Screenshot every step. Mid-task, refresh, press Back, and open the step's URL directly.
  Try the destructive actions the task meets (remove, cancel, a conflict with existing data),
  and note whether there is a confirmation and an undo. Anything not on screen (a message
  sent, a job queued) is **inferred**. A flow a fake cannot finish is **not runnable**: say
  where it stopped.
- **Budget.** Run every task once at desktop width, every role at least once, and the top
  five tasks again at 390 px. When time runs short, cut by task priority, and list what was
  cut.
- **Clean up.** Stop the server, drop the run database through the project's script, and
  delete the run's state. Delete nothing from the mail catcher.
- **Output:** the setup used, a task log (task, role, path, result, screenshot), the tasks
  cut or not runnable, then the findings.

## 4. Merge and verify (here, in this conversation)

1. Dedupe by root cause, and keep which arms found each problem.
2. **Set the final severity yourself** where the arms disagree; it decides `major:`. Then
   **verify every critical or major finding and every go-live claim**, not a sample: open the
   code at file:line or the screenshot. Mark each one:
   - **true**;
   - **false**: drop it, and count it;
   - **deliberate**: the code, the contract or a spec says it was chosen. It becomes a
     question for the human, not a defect;
   - **misleading**: the behaviour was chosen, but it is shown or described wrongly. The
     display is a verified finding, and the behaviour is a question if it is in doubt.

   An **inferred** claim is verified in code or dropped, because the backend may handle what
   the screen does not show. Verify the minor findings that reach the top list too.
3. Rank by severity × frequency: who meets it, and how often.
4. **Before go-live** holds two kinds of entry: each verified finding with a harm class (the
   harm bar in `/sweap:milestone`: security, data-loss, wrong-data, outage), and each
   decision that must be made before real users arrive.

## 5. Report

Show the report. Write it to `<backlog.dir>product-checks/<YYYY-MM-DD>.md` only if the human
agrees. Frontmatter:

    date: <YYYY-MM-DD>
    commit: <sha checked>
    roles: [<role>, ...]
    tasks: <unique tasks>
    pairs: <role-task pairs>
    major: <verified critical + major findings>
    arms: code <found>/<unique>/<verified>, structure <f>/<u>/<v>, live <f>/<u>/<v> | live skipped: <what is missing>

**found** is the arm's own findings, **unique** the merged problems no other arm found, and
**verified** the arm's critical or major findings checked true (deliberate ones not counted).
These counts are how the yield is judged across runs.

The body: **Top 15** (rank, problem, who meets it and how often, evidence, arms), **Before
go-live**, **Questions for you** (the deliberate items and the decisions), **Everything
else** (one line each), **Not runnable** (what a fake could not finish, what arm C cut), and
**Dropped** (the false findings, and which arm made each).

## 6. What happens to the findings

If the human declines the report, nothing is filed. Otherwise:
- **Show the verified harm-class findings as a list. The human confirms or drops each.** File
  every confirmed one as its own gap note, from the landing worktree's root:
  `sweap-note discovered "<title>" gap "<item id>" "harm: <class> — <who is harmed, by what steps>. <what is wrong, file:line, what done looks like>" "/sweap:product-check, confirmed by the human"`.
  The kind is `gap` even when no spec promised the behaviour: only gap notes reach
  `/sweap:milestone`'s harm triage, and direction notes wait for `/sweap:roadmap`. `<item id>`
  is the item that shipped the surface (`git log` on the file, its PR, the PR's item), else
  the `launch: true` item.
- **The human picks the rest in this session.** Each picked cluster gets at most one
  `direction` note, listing its findings and the report path, for the next `/sweap:roadmap`.
  A new want goes through `/sweap:idea` in their words. What nobody picks stays in the report.
- **Never file the whole list as notes.** An agent-filed note with no harm class is parked,
  and that is where findings like these went before.
- **Land them.** After `git fetch origin`, use a landing worktree:
  `git worktree add -b chore/product-check-<date> <scratch>/product-check-land origin/<default>`.
  Write the report and the notes there, and open one PR, `chore(backlog): product check
  <date> — <n> note(s)`. It is not an item change, so it lands during audit debt on the
  roadmap-only lane.
- **Delete the scratch checkout** (`rm -rf <scratch>/product-check`). Then, from the landing
  worktree, run `sweap-merge watch <n>`.

Never fix anything in this session. Fixes are items.
