// product-check.test.mjs — the product-check skill's guards. The skill is prose run by a
// human-attended session, so what can be pinned here is where it may run, where it is
// offered, and the rules its yield depends on. Whether a run finds anything is witnessed in
// a real project, not here.
// Run: node --test plugin/tools/product-check.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = join(PLUGIN, "skills", "product-check", "SKILL.md");
const md = readFileSync(SKILL, "utf8");
const read = (...p) => readFileSync(join(PLUGIN, ...p), "utf8");

test("the skill is named product-check and runs only with the human in the conversation", () => {
  assert.match(md, /^---\nname: product-check\n/);
  assert.match(md, /\/sweap:product-check/);
  assert.match(md, /Only when the human is in this conversation; never in a subagent, a workflow stage, or a sweap:run implementer, reviewer or fixer\./);
  assert.ok(!/~\/\.claude|CLAUDE_PLUGIN_ROOT/.test(md), "the skill must not depend on a path the session cannot see");
  assert.ok(md.split("\n").length <= 180, "keep the skill short enough to be read whole");
});

test("no command file beside it: plugin skills already answer /sweap:<name>, and a same-named command would collide", () => {
  assert.ok(!existsSync(join(PLUGIN, "commands", "product-check.md")));
});

test("nothing unattended starts it: no workflow, agent or run-core text names it", () => {
  const names = (d, ext) => readdirSync(join(PLUGIN, d)).filter((f) => f.endsWith(ext) && !f.includes(".test."));
  for (const f of names("workflows", ".js")) assert.ok(!/product-check/.test(read("workflows", f)), `workflows/${f}`);
  for (const f of names("agents", ".md")) assert.ok(!/product-check/.test(read("agents", f)), `agents/${f}`);
  const book = read("playbook", "agentic-loop-playbook.md");
  const core = book.slice(0, book.indexOf("<!-- run-core:end -->"));
  assert.ok(core.length > 0 && !/product-check/.test(core), "the run core must not name it");
});

test("the release hand-off offers it once, and stops after three reports with no major issue", () => {
  const h = read("commands", "handoff.md");
  assert.match(h, /When the hand-off is the release itself, also offer `\/sweap:product-check`/);
  assert.match(h, /unless the last three reports under `<backlog\.dir>product-checks\/` each say `major: 0`/);
  assert.match(md, /major: <verified critical \+ major findings>/);
  assert.match(md, /`<backlog\.dir>product-checks\/<YYYY-MM-DD>\.md` only if the human\s+agrees/);
});

test("the arm prompts carry tasks and method only, never a suspected defect", () => {
  assert.match(md, /\*\*This is the only priming allowed: tasks, never\s+suspected defects\.\*\*/);
  assert.match(md, /\*\*Never put a suspected defect, an earlier finding, or a hint of what to look for in a\s+prompt\.\*\*/);
  assert.match(md, /Do not read the backlog directory,\s+audits, `docs\/research` or earlier product-check reports/);
});

test("the live arm is gated and local; a conditional link is read before it counts", () => {
  assert.match(md, /the `demo` skill's §1 harness/);
  assert.match(md, /\*\*per-run isolation from that harness\*\*/);
  assert.match(md, /Never staging or production\./);
  assert.match(md, /Never stop, recreate or prune an existing container\./);
  assert.match(md, /Read the condition before counting it as a path/);
});

test("every major finding and go-live claim is verified; only harm-class findings become gap notes", () => {
  assert.match(md, /\*\*Verify every critical or major finding and every go-live claim\*\*, not a sample/);
  assert.match(md, /sweap-note discovered "<title>" gap "<item id>" "harm: <class>/);
  assert.match(md, /\*\*Never file the whole list as notes\.\*\*/);
  assert.match(md, /at most one\s+`direction` note/);
  assert.match(md, /Never fix anything in this session\./);
});
