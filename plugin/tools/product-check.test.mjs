// product-check.test.mjs — the product check's unattended guarantees, as the
// commands, the skill and the playbook state them. The workflow's own behaviour
// is tested in workflows/product-check.test.mjs and the landing in
// tools/sweap-product-check.test.mjs; this file pins the wiring prose: who
// launches it, when the milestone counts as done, what is never waited on, how
// notes are answered, and what was removed (the by-hand-only rule, the
// "three reports with major: 0" auto-stop).
// Run: node --test plugin/tools/product-check.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => readFileSync(join(PLUGIN, ...p), "utf8");
const flat = (s) => s.replace(/\s+/g, " ");
const md = read("skills", "product-check", "SKILL.md");
const MS = flat(read("commands", "milestone.md"));
const MA = flat(read("commands", "milestone-audit.md"));
const RM = flat(read("commands", "roadmap.md"));
const WT = flat(read("commands", "walkthrough.md"));
const HO = flat(read("commands", "handoff.md"));
const BOOK = flat(read("playbook", "agentic-loop-playbook.md"));
const ok = (cond, msg) => assert.ok(cond, msg);

test("the milestone goal's definition of done includes the product check's RETURN, in any state, and never its PR", () => {
  const goal = MS.slice(MS.indexOf("**Milestone + debt**"), MS.indexOf("That stop condition names the follow-ups"));
  const a = goal.slice(goal.indexOf("(A)"), goal.indexOf("(B)"));
  ok(/the product check it launches has returned in any state \(a report, a partial report, or stopped with its reason\) with its run id recorded in \.claude\/sweap-run\.md/.test(a), "clause (A) names the check's return and its run id");
  ok(!/product check[^.;]*(merged|landed|PR)/i.test(a), "clause (A) never waits on the check's PR");
  ok(/resume that check by its run id, never relaunch it fresh, and never wait on its PR/.test(goal), "How: resume by run id, no PR wait");
  ok(/it never gates the milestone, a stopped or partial check still ends it, and its report PR lands later/.test(MS), "the non-negotiable paragraph says it never gates");
});

test("/sweap:milestone-audit launches it after its own Workflow returns, on the audit's commit, idempotently, and lands it only after the record", () => {
  const sec = MA.slice(MA.indexOf("## The product check"), MA.indexOf("Post a summary quoting"));
  ok(sec.length > 500, "the section exists");
  ok(/When the audit Workflow has returned/.test(sec), "after the audit workflow");
  ok(/Workflow\(\{name: "sweap:product-check-workflow", args: \{milestone: "<id>", sha: "<the head of the range the audit returned>", audit_findings: \[\{title, file\} of every confirmed finding\], launched_by: "audit"\}\}\)/.test(sec), "the launch, args as an object");
  ok(/resume that run\*\* \(`resumeFromRunId`\) instead of launching; never a fresh relaunch/.test(sec), "resume, never relaunch");
  ok(/append `product_check: <milestone> <sha7> <run id>`/.test(sec), "the run id is recorded");
  ok(/Do not wait for it\./.test(sec), "never waited on");
  ok(/Land its report after the record/.test(sec) && /sweap-product-check land <state_dir>/.test(sec) && /exits 3 while the record is not on the default branch/.test(sec), "landing order");
  ok(/never filed twice — that is what `audit_findings` is for/.test(sec), "dedupe against the audit on the same commit");
  ok(/do not create that file — its presence tells the hooks a run is active/.test(sec), "outside a run, no run file is created");
  // Launched before triage, so it runs while the session triages.
  ok(MA.indexOf("launch the product check as soon as the Workflow returns") < MA.indexOf("Once the Workflow returns, **triage every confirmed finding**"), "launched before triage");
});

test("the kickoff lands what a dead session left, warns on a loose filing rule, and lists product-check direction notes every time without blocking", () => {
  ok(/Run `sweap-product-check pending`/.test(MS) && /Land each one with `sweap-product-check land <dir>`/.test(MS), "kickoff lands pending reports");
  ok(/exit 3 means that milestone's audit record is not on the default branch yet — skip it/.test(MS), "kickoff respects the landing order");
  ok(/`sweap-product-check stats`/.test(MS) && /over ~10% of decided product-check notes were dropped or parked/.test(MS), "promote/decline telemetry");
  const dn = MS.slice(MS.indexOf("**Product-check direction notes**"), MS.indexOf("Notes with no resolvable target"));
  for (const w of [/are never parked and never triaged here/, /List them at every kickoff/, /until a human decides each one/, /as ONE batched list/, /A non-interactive kickoff lists them, decides nothing, and goes on/, /They never hold the run/]) ok(w.test(dn), `kickoff: ${w}`);
  // The harm-bar pass over un-tagged follow-ups leaves a human-approved one alone.
  const pass = MS.slice(MS.indexOf("**The same pass, over follow-ups already in the backlog**"), MS.indexOf("**The product check's results"));
  ok(/`approved_by: human`/.test(pass), "the harm-bar pass skips approved_by: human");
  // Direction notes are still listed with the others, not triaged.
  ok(/every `kind: direction` note, and every note the board lib reports as `kind: unknown` are NOT triaged here/.test(MS));
});

test("/sweap:roadmap offers exactly four answers per product-check note, and each one ends the note", () => {
  const sec = RM.slice(RM.indexOf("**Product-check notes**"), RM.indexOf("A note the human does not answer stays open"));
  for (const w of [/\*\*Fix now\*\* → a follow-up item/, /`approved_by: human`/, /\*\*In a named future milestone\*\*/, /\*\*Deliberate\*\* → write one line into the project's surface contract/, /\*\*Drop\*\* → archive the note `declined: dropped/]) ok(w.test(sec), `roadmap: ${w}`);
  ok(/ONE batched list/.test(sec));
  ok((sec.match(/archive the note|Archive the note/g) || []).length === 4, "every answer archives the note");
});

test("the skill is the attended front door: it launches the workflow and restates none of its method", () => {
  ok(md.startsWith("---\nname: product-check\n"), "name");
  ok(/Workflow\(\{name: "sweap:product-check-workflow"/.test(md), "launches the workflow");
  ok(/launched_by: "hand"/.test(md));
  ok(/\*\*resume it by run id\*\*/.test(md));
  ok(!/Nielsen|cognitive walkthrough questions|trunk test|NN\/g|390 px|Seed enough rows/i.test(md), "the method lives in the workflow, not here");
  ok(!/three reports|major: 0|offer stops/i.test(md), "no auto-stop streak");
  ok(!/kind is `gap` even when no spec promised/.test(md), "no gap note without a promise");
  ok(!/lands during audit debt/.test(md) && /During audit debt it waits/.test(md), "it does not claim to land during debt");
  ok(/A missing capability is never a gap note/.test(flat(md)), "missing capability is never autonomous scope");
  ok(md.trimEnd().split("\n").length <= 120, "short enough to read whole");
  ok(!/~\/\.claude|CLAUDE_PLUGIN_ROOT|\/Users\//.test(md), "no path the session cannot see");
  ok(!existsSync(join(PLUGIN, "commands", "product-check.md")), "no same-named command beside the skill");
});

test("the 'never unattended' rule is gone everywhere, and nothing asks for a streak", () => {
  for (const [name, text] of [["skill", md], ["handoff", HO], ["playbook", BOOK]]) {
    ok(!/never in a subagent, a workflow stage/.test(text), `${name} still forbids the unattended path`);
    ok(!/interactive only[^|]*product-check|product-check[^|]*interactive only/i.test(text), `${name} still says interactive only`);
    ok(!/last three reports|major: 0/.test(text), `${name} still has the streak`);
  }
});

test("the walkthrough and the go-live hand-off read the latest report", () => {
  ok(/`sweap-product-check latest <M>` prints its path/.test(WT), "walkthrough reads it like the audit record");
  ok(/Say how many findings the audit and the product check already booked/.test(WT));
  ok(/show the product check's \*\*Before go-live\*\* list: `sweap-product-check latest`/.test(HO), "go-live hand-off shows Before go-live");
});

test("the playbook describes the unattended check where it describes milestone end, notes and triage", () => {
  const sec = BOOK.slice(BOOK.indexOf("### Product check (after the audit workflow, every milestone)"), BOOK.indexOf("### UI audit"));
  for (const w of [/launches it after the audit workflow returns/, /never gates and its PR is never waited on/, /resumed by run id, never relaunched fresh/, /`review: required`/, /never parked, listed at every kickoff/, /closes it only on code evidence/, /is not withheld; the report's `isolation:` line says so/, /`ran`, `partial`, `degraded` or `skipped`/]) ok(w.test(sec), `playbook: ${w}`);
  ok(/The product check files its own notes, one per problem, with a `product_check_key:`/.test(BOOK), "the run core's discovered-work rule knows the key");
});

test("every agent the workflow addresses exists, and no command but the front door, the audit, the kickoff, roadmap, walkthrough and hand-off names it", () => {
  const wf = read("workflows", "product-check.js");
  for (const a of (wf.match(/const PC_AGENTS = \{([^}]*)\}/) || [])[1].match(/'([a-z-]+)'/g).map((x) => x.slice(1, -1))) ok(existsSync(join(PLUGIN, "agents", `${a}.md`)), `agents/${a}.md`);
  const allowed = new Set(["milestone.md", "milestone-audit.md", "roadmap.md", "walkthrough.md", "handoff.md"]);
  for (const f of readdirSync(join(PLUGIN, "commands")).filter((x) => x.endsWith(".md"))) {
    if (!allowed.has(f)) ok(!/product-check|product check/i.test(read("commands", f)), `commands/${f} names the product check`);
  }
});
