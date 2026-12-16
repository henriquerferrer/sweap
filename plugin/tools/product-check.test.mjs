// product-check.test.mjs — the product-check skill's guards. The skill is prose run by a
// human-attended session, so what can be pinned here is where it may run, where it is
// offered, and the properties its safety and its yield depend on. Where possible a test pins
// a property of a section (what it must and must not contain), not one sentence. Whether a
// run finds anything is witnessed in a real project, not here.
// Run: node --test plugin/tools/product-check.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => readFileSync(join(PLUGIN, ...p), "utf8");
const md = read("skills", "product-check", "SKILL.md");
const flat = (s) => s.replace(/\s+/g, " ");
// The text of "## <n>." up to the next "## " heading, whitespace-flattened.
const section = (n) => {
  const i = md.indexOf(`\n## ${n}.`);
  assert.ok(i >= 0, `section ${n} exists`);
  const j = md.indexOf("\n## ", i + 1);
  return flat(md.slice(i, j < 0 ? undefined : j));
};
const sentences = (s) => s.split(/(?<=[.;:])\s+/);
// Every sentence of `text` that mentions `what` must also forbid or limit it.
const onlyForbidden = (text, what, label) => {
  for (const s of sentences(text)) if (what.test(s)) assert.match(s, /\b(never|not|no|nothing|only)\b/i, `${label}: "${s.trim()}"`);
};
const ok = (cond, msg) => assert.ok(cond, msg); // short messages, never a dump of the file

test("the skill is named product-check and runs only with the human in the conversation", () => {
  ok(md.startsWith("---\nname: product-check\n"), "name");
  const desc = (md.match(/^description: (.*)$/m) || [])[1] || "";
  for (const w of [/\/sweap:product-check/, /only when the human is in this conversation/i, /never in a subagent/i, /workflow stage/, /sweap:run implementer, reviewer or fixer/]) ok(w.test(desc), `description: ${w}`);
  ok(!/go-live/i.test(desc), "the trigger must not fire on a casual go-live question");
  ok(!/~\/\.claude|CLAUDE_PLUGIN_ROOT|\/Users\//.test(md), "no path the session cannot see");
  ok(md.trimEnd().split("\n").length <= 200, "keep the skill short enough to be read whole");
});

test("no command file beside it: plugin skills already answer /sweap:<name>, and a same-named command would collide", () => {
  ok(!existsSync(join(PLUGIN, "commands", "product-check.md")), "commands/product-check.md exists");
});

test("nothing unattended starts it: no command but the hand-off, no agent, workflow or run-core text names it", () => {
  const files = (d, ext) => readdirSync(join(PLUGIN, d)).filter((f) => f.endsWith(ext) && !f.includes(".test."));
  for (const f of files("commands", ".md")) if (f !== "handoff.md") ok(!/product-check/.test(read("commands", f)), `commands/${f} names it`);
  for (const f of files("agents", ".md")) ok(!/product-check/.test(read("agents", f)), `agents/${f} names it`);
  for (const f of files("workflows", ".js")) ok(!/product-check/.test(read("workflows", f)), `workflows/${f} names it`);
  const book = read("playbook", "agentic-loop-playbook.md");
  const end = book.indexOf("<!-- run-core:end -->");
  ok(end > 0 && !/product-check/.test(book.slice(0, end)), "the run core must not name it");
});

test("the release hand-off only offers it, once, and stops after three reports with no major issue", () => {
  const paras = read("commands", "handoff.md").split(/\n\s*\n/).filter((p) => /product-check/.test(p)).map(flat);
  assert.equal(paras.length, 1, "one paragraph names it");
  const p = paras[0];
  for (const w of [/release itself/, /\boffer\b/i, /\bonce\b/, /"no" is fine/, /last three reports under `<backlog\.dir>product-checks\/` each say `major: 0`/]) ok(w.test(p), `handoff: ${w}`);
  ok(!/without asking|automatically|unattended|\bmust run\b|\brun it\b/i.test(p), "an offer, never a run");
  ok(/major: <verified critical \+ major findings>/.test(section(5)), "report carries major:");
  ok(/last three reports .* each say `major: 0`, the offer stops/.test(flat(md)), "the skill states its own retirement");
});

test("nothing from the project's history reaches a prompt, and the arms carry the read ban", () => {
  const s1 = section(1), s3 = section(3);
  ok(/Nothing from this project's history reaches a prompt/.test(s1), "history rule");
  for (const w of [/earlier findings/, /suspected defects \(the human's included\)/, /no notes/, /no audits/]) ok(w.test(s1), `history rule names ${w}`);
  onlyForbidden(s1, /discovered notes|audits|earlier product-check reports|suspect/, "§1");
  // What each prompt carries: tasks and method, never history.
  const carries = s3.slice(s3.indexOf("prompt carries only"), s3.indexOf("The methods are fixed"));
  ok(carries.length > 50, "the carries list exists");
  for (const w of [/the roles and the task list/, /its method below, verbatim/, /§2's limits verbatim/]) ok(w.test(carries), `carries ${w}`);
  ok(!/suspect|finding (from|of) |earlier|discovered|notes/i.test(carries.replace(/do not read[^;]*;/, "")), "no history in a prompt");
  const ban = (carries.match(/do not read([^;]*);/) || [])[1] || "";
  for (const w of [/backlog directory/, /backlog file/, /audits/, /earlier product-check reports/]) ok(w.test(ban), `read ban: ${w}`);
  ok(/fixed, general usability method/.test(s3), "arm methods are fixed general method");
  ok(/coverage rule is fixed, general method/.test(s1), "coverage rule is fixed general method");
});

test("the live arm is local, isolated, faked, and never touches what it did not start", () => {
  const s2 = section(2), s3 = section(3), sc = s3.slice(s3.indexOf("C. Live task test"));
  for (const w of [/per-run isolation/, /its own database or container per run/, /unused port/, /fake mail, SMS and billing/, /local pages only/i, /Never staging or production/, /Never stop, recreate or prune an existing container/, /ask the human before starting it/, /does not pass when the harness uses the dev database/]) ok(w.test(s2), `§2: ${w}`);
  for (const [t, l] of [[s2, "§2"], [sc, "arm C"]]) {
    onlyForbidden(t, /staging|production/, `${l} staging`);
    onlyForbidden(t, /dev database|shared database/, `${l} dev database`);
    onlyForbidden(t, /stop, recreate|prune/, `${l} containers`);
  }
  ok(/never start a missing service, stop and report it/.test(s3), "arm C cannot start a service");
  ok(/`test\.seed` only if it takes the per-run database from the environment; otherwise seed through the UI/.test(sc), "seed tied to the per-run db");
  ok(/Delete nothing from the mail catcher/.test(sc), "mail untouched");
  ok(/filtered by this run's addresses/.test(sc), "mail filtered");
  ok(/drop the run database/.test(sc), "cleanup");
  ok(/\*\*Budget\.\*\*.*list what was cut/.test(sc), "budget");
  ok(/Read the condition before counting it as a path/.test(s3), "conditional edges");
});

test("every critical or major finding and every go-live claim is verified, never a sample", () => {
  const s4 = section(4);
  ok(/verify every critical or major finding and every go-live claim/i.test(s4), "verify rule");
  ok(!/sample|spot-check|a few/i.test(s4.replace("not a sample", "")), "no sampling in §4");
  ok(/\*\*inferred\*\* claim is verified in code or dropped/.test(s4), "inferred claims");
  for (const v of ["true", "false", "deliberate", "misleading"]) ok(s4.includes(`**${v}**`), `verdict ${v}`);
  ok(/Set the final severity yourself/.test(s4), "severity owner");
});

test("the report carries the yield counts, defined", () => {
  const s5 = section(5);
  for (const k of ["date:", "commit:", "roles:", "tasks: <unique tasks>", "pairs: <role-task pairs>", "major:", "arms: code <found>/<unique>/<verified>, structure", "live skipped:"]) ok(s5.includes(k), `frontmatter ${k}`);
  for (const w of [/\*\*found\*\* is/, /\*\*unique\*\* the merged problems no other arm found/, /\*\*verified\*\* the arm's critical or major findings checked true/, /Not runnable/, /Dropped/, /only if the human agrees/]) ok(w.test(s5), `§5: ${w}`);
});

test("only verified harm-class findings the human confirms become gap notes; nothing else is filed wholesale", () => {
  const s6 = section(6);
  ok(/If the human declines the report, nothing is filed/.test(s6), "declined report files nothing");
  const confirm = s6.search(/The human confirms or drops each/);
  const note = s6.indexOf("sweap-note discovered");
  ok(confirm >= 0 && note > confirm, "the human confirms before any note is filed");
  const before = s6.slice(0, note);
  ok(/verified harm-class findings/.test(before), "verified + harm-class qualifier");
  ok(/every confirmed one/.test(before), "only confirmed ones");
  ok(!/\bor not\b|every finding|all findings|unverified/i.test(before), "never every finding");
  ok(/sweap-note discovered "<title>" gap "<item id>" "harm: <class>/.test(s6), "note shape");
  ok(/only gap notes reach `\/sweap:milestone`'s harm triage/.test(s6), "why gap");
  ok(/\*\*Never file the whole list as notes\.\*\*/.test(s6), "no wholesale filing");
  ok(/at most one `direction` note/.test(s6), "one direction note per cluster");
  // The scratch checkout is gone before the watcher starts, and the PR lands from its own worktree.
  const rm = s6.indexOf("rm -rf <scratch>/product-check"), watch = s6.indexOf("sweap-merge watch");
  ok(rm >= 0 && watch > rm, "scratch removed before the watch");
  ok(/git worktree add -b chore\/product-check-<date> <scratch>\/product-check-land/.test(s6), "landing worktree");
  // Nothing in this session fixes code.
  ok(/Never fix anything in this session\./.test(s6), "never fix");
  ok(md.split("\n").every((l) => !/\b(may|can|allowed to) (fix|edit)\b|one-line fix/i.test(l)), "no permission to fix");
  // The scratch checkout leaves the human's refs and worktree list alone.
  ok(/git clone --shared <repo> <scratch>\/product-check/.test(section(1)), "clone, not worktree");
  ok(!/git worktree add/.test(section(1)), "§1 adds no worktree");
});
