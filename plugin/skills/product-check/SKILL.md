---
name: product-check
description: Check the whole product on the default branch, from the roles the human picks, for problems no per-screen or per-PR check sees. These are a missing capability, a navigation or information-architecture defect, lost context, flows of one kind that end in different places, a destructive action without a confirmation, a business-rule gap, and a role or permission surprise. Three independent arms (a code task walkthrough, a navigation-structure review, and a live task test on a throwaway local copy when the project supports one) are merged and verified into one ranked report. Use when the human runs /sweap:product-check, or asks for a product check, a product-level or navigation review of the whole app, or what to fix before go-live. Only when the human is in this conversation; never in a subagent, a workflow stage, or a sweap:run implementer, reviewer or fixer.
argument-hint: "[roles]"
---

# product-check: what the whole product gets wrong

Every check in the pipeline judges one screen or one diff. A product can pass all of them and
still have no way to end a session, a record that cannot reach its own appointments, or two
menu entries for one thing. Those problems sit between screens, or are an absence, so no
single screen shows them. This skill looks at the whole product the way its users meet it.

The one measured run (consumer A, months of milestones, no product-level pass before) took
about 35 minutes and 135k output tokens. It found 63 distinct problems, 52 on no earlier list,
about 85% of a sample true in code. The live arm alone found most of the data-safety,
business-rule and role problems. One claimed go-live blocker was false, so §4 verifies all.

It is **offered, never mandated**: `/sweap:handoff` offers it at the release hand-off. When the
last three reports under `<backlog.dir>product-checks/` each say `major: 0`, the offer stops.
If a `/sweap:walkthrough` is planned, run it first, because this report would prime the walker.
This skill never edits code and never writes or changes an item file.

## 1. Roles and tasks

1. Check out the default branch's tip in a scratch directory outside the repo, leaving the
   human's checkout alone: `git fetch origin && git worktree add --detach <scratch>/product-check
   origin/<default>`. Record the commit. All three arms read this checkout; §6 removes it.
2. Find the roles in the code (permission checks, role enums) and the docs. Ask which ones
   matter (AskUserQuestion, multi-select). An argument naming roles answers this.
3. Derive the **top 10–15 tasks per role** from the product docs (README, CLAUDE.md, `docs/`),
   the surface contract (`ui-design` skill §2) and the shipped milestones' titles. Never use
   discovered notes, audits or earlier product-check reports here. Each task has the role,
   the goal in the user's words, and where the user starts: the home screen after sign-in, or
   the screen the previous task left them on. It is done when the goal is reached and the
   user is back where they started. Cover a session's life (arrive, leave, hand the machine
   to a colleague) and each main object's life (create, find, change, undo or remove).
4. Show the list and let the human edit it. **This is the only priming allowed: tasks, never
   suspected defects.** If the human names a problem they suspect, keep it out of every
   prompt and check it yourself in §4, marked as theirs.

## 2. Can the live arm run here?

Arm C runs only when ALL of these hold. Otherwise skip it and name what is missing:
- the `demo` skill's §1 harness: a Playwright e2e package, and a way to bring the app up
  **locally with throwaway data** (the config's `webServer`, or the `verify.e2e` recipe);
- **per-run isolation from that harness**: its own database or container per run (a run id
  or database name the project's own script creates and drops), an unused port, and fake
  mail, SMS and billing (a local mail catcher, fake providers). A harness that uses the dev
  database, or one fixed database a live `sweap:run` could share, does not pass;
- local pages only. Never staging or production.

Never stop, recreate or prune an existing container. If the harness needs a service that is
not running, ask before starting it. Native mobile apps are not supported yet.

## 3. Dispatch the arms

Launch the arms as independent subagents in one message, so they run in parallel. Each
prompt carries only:
- the checkout path;
- the roles and the task list;
- its method below, verbatim;
- an output path in the scratch directory;
- these rules:
  - read the code, the docs and the surface contract. Do not read the backlog directory,
    audits, `docs/research` or earlier product-check reports;
  - report each problem with its task and step, the role, what happens, where (file:line or
    a screenshot), severity (critical, major or minor), and how it is known: **seen**,
    **read in code**, or **inferred**;
  - report a choice the code or the contract calls deliberate anyway, marked `deliberate?`;
  - write nothing in the checkout except arm C's throwaway state.

**Never put a suspected defect, an earlier finding, or a hint of what to look for in a
prompt.** An arm told where to look finds what it was told, and its count then says nothing.

**A. Code task walkthrough.** Walk each task step by step from where the user starts, reading
the route and component code. At each step answer:
- what is visible, and which action the user takes;
- will they try it, will they see the control, will they connect it to their goal, and will
  they see that it worked;
- what opens, over which screen, and what stays behind it while it is open;
- where save, close and an error land;
- how they get back (Back, a breadcrumb, close, the navigation).

A step with no control for it is a finding.

**B. Structure review.** Build the navigation graph from the code:
- every route and every nav entry (rail, menus, tabs, home cards);
- every link, navigate call, redirect and href, with file:line;
- for each overlay or child route, the screen rendered behind it;
- for each create or edit flow, where save and close go.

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
  where the e2e config turns them off. Start the dev server.
- **Drive.** Use one small Playwright script per task step, run on headless Chromium from the
  project's installed `@playwright/test`. Keep cookies per user, and log console errors and
  HTTP responses of 400 or above. Read codes and invitations from the local mail catcher.
- **Seed** through the UI as each role would: sign up, invite the other roles, create the
  objects. Or use the declared `test.seed`. Seed enough rows that lists pass one page, because
  a list of five hides caps and paging.
- **Test.** Do each task as each role it belongs to, at desktop width and at 390 px. Start
  where the user starts, and click: never deep-link inside a task. Screenshot every step.
  Mid-task, refresh, press Back, and open the step's URL directly. Try the destructive actions
  and conflicts the task meets (remove, cancel, overlap), and note whether there is a
  confirmation and an undo. Anything not on screen (a message sent, a job queued) is
  **inferred**.
- **Clean up.** Stop the server, drop the run database through the project's script, delete
  the run's state, and delete only this run's mail.
- **Output:** the setup used, a task log (task, role, path, result, screenshot), then the
  findings.

## 4. Merge and verify (here, in this conversation)

1. Dedupe by root cause, and keep which arms found each problem.
2. **Verify every critical or major finding and every go-live claim**, not a sample: open the
   code at file:line or the screenshot. Mark each one:
   - **true**;
   - **false**: drop it, and count it;
   - **deliberate**: the code, the contract or a spec says it was chosen. It becomes a
     question for the human, not a defect.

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
    tasks: <n>
    major: <verified critical + major findings>
    arms: code <found>/<unique>/<verified>, structure <f>/<u>/<v>, live <f>/<u>/<v> | live skipped: <what is missing>

The body: **Top 15** (rank, problem, who meets it and how often, evidence, arms), **Before
go-live**, **Questions for you** (the deliberate items and the decisions), **Everything else**
(one line each), and **Dropped** (the false findings, and which arm made each).

`major:` and the arm counts are how the yield is judged across runs.

## 6. What happens to the findings

- **Each verified harm-class finding becomes its own gap note:**
  `sweap-note discovered "<title>" gap "<item id>" "harm: <class> — <who is harmed, by what steps>. <what is wrong, file:line, what done looks like>" "/sweap:product-check, confirmed by the human"`.
  `<item id>` is the item that shipped the surface: `git log` on the file gives the PR, and
  the PR gives the item. With none, use the `launch: true` item. Then `/sweap:milestone`
  triages the note against the harm bar.
- **The human picks the rest in this session.** Each picked cluster gets at most one
  `direction` note, listing its findings and the report path, for the next `/sweap:roadmap`.
  A new want goes through `/sweap:idea` in their words. What nobody picks stays in the report.
- **Never file the whole list as notes.** An agent-filed note with no harm class is parked,
  and that is where findings like these went before.
- Land the report and the notes as one PR, `chore(backlog): product check <date> — <n>
  note(s)`, from a worktree on the default branch. It is not an item change, so it lands
  during audit debt on the roadmap-only lane. Merge it with `sweap-merge watch <n>`.
- Remove the checkout: `git worktree remove --force <scratch>/product-check`.

Never fix anything in this session. Fixes are items.
