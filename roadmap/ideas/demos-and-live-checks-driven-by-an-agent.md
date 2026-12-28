---
title: Demos and live checks driven by an agent, not only by scripted browser tours
created: 2026-12-27T23:00:00.000Z
---

The maintainer's direction, for later, not now. LLM agents can already drive browsers, simulators and whole computers, and they keep improving. /sweap:demo and the product check's live arm could let an agent drive the product on any stack, instead of only replaying scripted Playwright tours against a web page. An agent driver is stack-agnostic by nature. It is the one route found that keeps sweap from favouring web stacks without shipping a tool for each platform: the 2026-12-27 round killed per-stack drivers, a project-supplied recorder contract and code-only checks, all 6–0.

**Design shape:** split each run-the-product feature into three jobs.
- **Drive:** from scripts to an agent. The live arm already has an agent write its own steps; only its hands are browser-bound.
- **Record:** the platform's own recorder (browser video, simulator recorder, Android screen recorder, desktop screen capture). These were reliable in the round's probes, and the demo's ffmpeg back end already turns their output into an MP4 and a contact sheet.
- **Judge:** whoever consumes the output, which sets the order.
  - The demo goes first: a person watches it and no gate trusts it, so an agent's mistake is visible and costs nothing. A good version has the agent drive live to author the tour, then replays the tour for the film, so the film can be reproduced.
  - The live arm goes later: its findings become items, so false alarms cost work.

**Not yet, because:**
- Claude Code's computer use, browser extension and simulator pane need an interactive session; none runs non-interactively.
- Agents still report steps as done that failed (one mobile driver mis-tapped in 1 of 2 runs and reported success).
- Agent bug-report precision in recent papers is about 31–72%.

**Until then:** add no new browser-only assumptions, and keep each feature's "hands" in wording that can be swapped.

**Reopen when any one holds:**
- agent driving of a desktop, simulator or browser works non-interactively;
- a witness shows an agent driving a real app through a set of tours with no false "done";
- a non-web project asks for a demo or a live check.

The narrower route in demo-for-native-mobile-apps.md (a simulator recorder plus a scripted mobile driver) stays as written.
