// ui-audit-brief.test.mjs — the Tier-2 UI audit is launched from four places,
// and before 0.61.0 they disagreed (three triggers, five or six lenses, a
// majority panel in one and auto-fold in another). The brief the session hands
// its one delegate is now the same words in every place: each launch place
// carries it once between `<!-- ui-audit-brief -->` markers, and they must
// match byte for byte once whitespace is folded.
// Run: node --test plugin/tools/ui-audit-brief.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => readFileSync(join(PLUGIN, ...p), "utf8");
const flat = (s) => s.replace(/\s+/g, " ").trim();
const PLACES = [
  ["skills", "ui-design", "SKILL.md"],
  ["commands", "milestone-audit.md"],
  ["commands", "milestone.md"],
  ["playbook", "agentic-loop-playbook.md"],
];
const OPEN = "<!-- ui-audit-brief -->";
const CLOSE = "<!-- /ui-audit-brief -->";
const briefs = (text) => [...text.matchAll(/<!-- ui-audit-brief -->([\s\S]*?)<!-- \/ui-audit-brief -->/g)].map((m) => flat(m[1]));

test("every launch place carries the delegate brief exactly once, and the four are identical", () => {
  const found = PLACES.map((p) => {
    const b = briefs(read(...p));
    assert.equal(b.length, 1, `${p.join("/")}: one marked brief`);
    return b[0];
  });
  for (let i = 1; i < found.length; i++) assert.equal(found[i], found[0], `${PLACES[i].join("/")} differs from ${PLACES[0].join("/")}`);
});

test("no other plugin file carries a copy that could drift", () => {
  const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
  const places = new Set(PLACES.map((p) => join(PLUGIN, ...p)));
  for (const f of walk(PLUGIN).filter((f) => /\.(md|js|mjs|sh)$/.test(f) && !f.endsWith(".test.mjs"))) {
    if (places.has(f)) continue;
    const t = readFileSync(f, "utf8");
    assert.ok(!t.includes(OPEN) && !t.includes(CLOSE), `${relative(PLUGIN, f)} has a brief marker outside the four launch places`);
  }
});

test("the brief says what the round decided", () => {
  const b = briefs(read(...PLACES[0]))[0];
  for (const [what, re] of [
    ["one background agent, not critic by critic", /ONE background agent, never critic by critic from the session/],
    ["capture in its own nested agent", /Capture in a nested agent of your own/],
    ["a durable <M>-<sha7> pack, reused", /ui-audits\/<M>-<sha7>\/` \(reuse what a relaunch finds there\)/],
    ["an action/focus log", /action\/focus log/],
    ["visual lenses only on changed screens", /Visual lenses only on the screens <M> changed/],
    ["no axe pass", /no axe pass/],
    ["harm-bar triage", /Triage by the harm bar/],
    ["one check, only for would-be items", /Check once only the findings that would become items/],
    ["run it when behavioural, else one read-only seat", /by running them when the claim is behavioural and a prover can, else one read-only ui-critic seat/],
    ["parked go unchecked", /parked findings go unchecked/],
    ["the delegate writes ui-fragment.md; the session merges its frontmatter and appends its blocks", /`ui-fragment\.md`[\s\S]*Merge the fragment's frontmatter lines into the record's and append its blocks; never retype it/],
  ]) assert.match(b, re, what);
});

test("one trigger everywhere, no auto-fold, no majority panel", () => {
  const ms = flat(read("commands", "milestone.md"));
  assert.ok(!/`review\.dimensions` tags include `ui`/.test(ms), "the config-set trigger is gone (it fired on every milestone)");
  assert.match(ms, /When an item of the milestone carries `review-dimensions: ui` \(the one trigger/);
  assert.match(ms, /plus its UI audit when a <MILESTONE> item carries review-dimensions: ui/);
  const s8 = flat(read("skills", "ui-design", "SKILL.md").split("## 8. ")[1].split("## 9. ")[0]);
  assert.match(s8, /an item of the milestone carries `review-dimensions: ui`\*\*\. That is the one trigger/);
  assert.ok(!/auto-fold|majority/i.test(s8), "§8 neither auto-folds nor runs a majority panel");
  assert.match(s8, /Triage by the harm bar/);
  const book = flat(read("playbook", "agentic-loop-playbook.md"));
  const ui = book.slice(book.indexOf("### UI audit"), book.indexOf("## One item at a time"));
  assert.ok(!/auto-fold|majority-survives/i.test(ui));
  const critic = flat(read("agents", "ui-critic.md"));
  assert.ok(!/majority-surviv|survive a \*\*majority\*\*/.test(critic), "the critic's refuter mode is the one check, not a vote");
});

test("the run's docs say a launch is refused on a FAIL, a started milestone's relaunch only on an [agent] FAIL, and never advertise resumes", () => {
  const ms = flat(read("commands", "milestone.md"));
  const book = flat(read("playbook", "agentic-loop-playbook.md"));
  assert.match(ms, /the run refuses to start while `sweap-setup check --offline` has a FAIL/);
  assert.match(ms, /Once the milestone has started, a relaunch is refused only on an `\[agent\]` FAIL/);
  assert.ok(!/resumeFromRunId[^.]*never refused|resume[^.]*is never refused/.test(ms), "milestone.md does not advertise resumes as a way past the refusal");
  const goals = [...read("commands", "milestone.md").matchAll(/```\n(\/goal [\s\S]*?)```/g)].map((m) => flat(m[1]));
  assert.equal(goals.length, 3);
  for (const g of goals) {
    assert.match(g, /A launch refused by sweap's setup check has not started: fix the \[agent\] lines its reason lists, then launch again with the same args/);
    assert.match(g, /stopped, or its launch was refused, on a cause you cannot clear/);
  }
  assert.match(book, /A launch is refused while setup has a FAIL:\*\* a PreToolUse hook \(`hooks\/run-kickoff-check\.sh`\)/);
  assert.match(book, /once a milestone has started its relaunch is refused only on an `\[agent\]` line/);
  assert.ok(!/resume[^.]*never refused|never strands a live run/.test(book), "the playbook neither advertises resumes nor claims a live run is never stranded");
});

// 0.63.0: the build loop and the hard gate name the native path without naming
// a tool. The escape (no driver on this host) is scoped to a native screen, so a
// web screen still has to be rendered.
test("ui-design: the axe gate and the render step say what a native screen does, and only a native screen may skip the render", () => {
  const ui = flat(read("skills", "ui-design", "SKILL.md"));
  const loop = ui.slice(ui.indexOf("## 4. Tier-1 build loop"), ui.indexOf("## 5. Multi-dimensional rubric"));
  assert.ok(loop.includes("visual grounding is mandatory; never self-critique from the code alone."), "the web sentence stays");
  assert.ok(loop.includes("A native screen: render it with the platform's own driver; if this host has none, say so in the PR with the reason `ui.skipped` would take."), "§4 native sentence");
  assert.equal((loop.match(/say so in the PR/g) || []).length, 1, "one escape, inside the native sentence");
  const gate = ui.slice(ui.indexOf("## 6. Deterministic hard gate"), ui.indexOf("## 7. Enforcement split"));
  assert.ok(gate.includes("- axe accessibility scan clean (in a browser; on native, the platform's own accessibility audit; if the platform has none, say so in the PR)."), "§6 axe bullet");
});
