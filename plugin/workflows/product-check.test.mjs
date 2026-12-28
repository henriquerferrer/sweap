// product-check.test.mjs — the unattended product check's guarantees.
//
// Run: node --test plugin/workflows/product-check.test.mjs
//
// The workflow cannot be imported (it runs against injected globals with
// top-level returns), so two levels, as for milestone-audit: the PURE block is
// extracted and called directly, and the whole script runs against a stub
// runtime whose parallel()/pipeline() clone what crosses them, as the real one
// does. Whether a run finds anything is witnessed in a real project, not here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, "..");
const SRC = readFileSync(join(HERE, "product-check.js"), "utf8");
const pureSrc = SRC.match(/\/\/ PURE-START[^\n]*\n([\s\S]*?)\/\/ PURE-END/);
assert.ok(pureSrc, "the PURE block markers exist");
const PURE = new Function(`${pureSrc[1]}; return { parseArgs, lintTasks, rotateTasks, pairsOf, renderTasks, applyVerdicts, majorsToVerify, liveStatus, keepLiveFindings, mergeCoverage, applyDiff, fileAction, armStats, stateCounts, renderReport, notifyText, oneLine };`)();

// --- the stub runtime ----------------------------------------------------------
const SHA = "a".repeat(40), PREV = "b".repeat(40);
const F = (what, severity = "major", extra = {}) => ({ task: "T1", role: "owner", step: "1", what, where: "src/a.ts:1", severity, how: "read", deliberate: false, ...extra });
const preflight = (over = {}) => ({
  already: false, already_report: "", running: "", tasks_blob: "", deliberate: [], primary: "/p", default_branch: "main", sha: SHA, date: "2026-12-19",
  backlog_dir: "roadmap/", dir: "/s/app/product-checks/F1-aaaaaaa", swept: [], excluded: ["roadmap/"],
  surface: "ui", surface_reason: "", final: false, docs: "README.md",
  live: { ok: true, kind: "ok", reason: "", services_up: "just up", harness: "playwright in e2e/", port: 3999 },
  prev: { sha: "", open: [], closed: [], open_count: 0, cut: [], dropped_goals: [], live_status: "", live_kind: "" },
  ...over,
});
const goodC = (findings = [], over = {}) => ({ findings, setup: "s", attempt: "1700000000", port: 3999, canary: { page_served: true, signup: true, first_step: null, mail_read: true }, pairs_run: 4, pairs_total: 4, tasks_run: ["T1", "T2"], tasks_cut: [], not_runnable: [], stopped_early: null, ...over });
const allTrue = (prompt) => ({ verdicts: [...prompt.matchAll(/^\[(\d+)\] \((\w+)/gm)].map((m) => ({ index: Number(m[1]), verdict: "true", severity: m[2], evidence: "src/a.ts:1 quoted" })) });

const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
const runCheck = async ({ args = { milestone: "F1", sha: SHA, launched_by: "audit", audit_findings: [] }, answers = {} } = {}) => {
  const calls = [];
  let bundle = null;
  const defaults = {
    preflight: () => preflight(),
    tasks: () => ({ roles: ["owner", "staff"], first_run: true, tasks: [{ id: "T1", roles: ["owner"], goal: "sign up", start: "sign-in page", priority: 1, source: "drafted" }, { id: "T2", roles: ["owner", "staff"], goal: "book a session", start: "home", priority: 2, source: "drafted" }] }),
    "arm A": () => ({ findings: [] }),
    "arm B": () => ({ findings: [] }),
    "arm C": () => goodC(),
    verify: (p) => allTrue(p),
    merge: (p) => ({ problems: [...p.matchAll(/^([ABC]\d+) \(/gm)].map((m) => ({ title: `problem ${m[1]}`, severity: "major", class: "none", kind: "defect", members: [m[1]], who: "owner", where: "src/a.ts:1", evidence: "e" })), dropped: [] }),
    diff: () => ({ prev_entries_read: 0, problems: [], prev: [] }),
    dedupe: () => ({ duplicates: [] }),
    write: (p) => { bundle = JSON.parse(p.slice(p.indexOf("\n\n") + 2)); return `unpack printed:\nwritten ${p.match(/unpack (\S+) /)[1]}/report.md`; },
    cleanup: () => "cleaned",
    "salvage C": () => null,
  };
  const agent = async (prompt, opts) => {
    calls.push({ label: opts.label, agentType: opts.agentType, prompt, schema: opts.schema });
    const k = opts.label.startsWith("verify") ? "verify" : opts.label;
    const fn = answers[k] ?? answers[opts.label] ?? defaults[k];
    if (!fn) throw new Error(`unexpected dispatch ${opts.label}`);
    const v = fn(prompt, opts);
    if (v instanceof Error) throw v;
    return v;
  };
  const settle = async (p) => { try { return structuredClone(await p); } catch { return null; } };
  const parallel = async (thunks) => Promise.all(thunks.map((t) => settle(Promise.resolve().then(t))));
  // Each stage's result crosses a boundary: clone it between stages too.
  const pipeline = async (items, ...stages) => Promise.all(items.map((it, i) => settle(stages.reduce((acc, st) => acc.then((v) => st(structuredClone(v), it, i)), Promise.resolve(it)))));
  const logs = [];
  const out = await new AsyncFn("args", "agent", "parallel", "pipeline", "phase", "log", SRC.replace(/^export const meta/m, "const meta"))(args, agent, parallel, pipeline, () => {}, (m) => logs.push(m));
  return { out, calls, labels: calls.map((c) => c.label), bundle, logs };
};

// --- order, idempotency, cleanup ----------------------------------------------
test("stage order: preflight first, arms after tasks, the report written before cleanup, cleanup last", async () => {
  const { out, labels } = await runCheck({ answers: { "arm A": () => ({ findings: [F("no way back from the invoice")] }) } });
  assert.equal(out.status, "report");
  assert.equal(labels[0], "preflight");
  assert.equal(labels[1], "tasks");
  const at = (l) => labels.indexOf(l);
  for (const l of ["arm A", "arm B", "arm C"]) assert.ok(at(l) > at("tasks"), `${l} after tasks`);
  assert.ok(at("verify A") > at("arm A"), "an arm's claims are verified after it returns");
  assert.ok(at("merge") > at("verify A"), "merge after verify");
  assert.ok(at("write") > at("merge"));
  assert.equal(labels[labels.length - 1], "cleanup", "cleanup is the last stage");
  assert.ok(at("write") < at("cleanup"));
});

test("preflight sweeps what earlier attempts left BEFORE it creates anything, and the tree is a git archive with no backlog", async () => {
  const { calls } = await runCheck();
  const p = calls[0].prompt;
  const sweep = p.indexOf("SWEEP FIRST"), mk = p.indexOf("CLAIM THIS CHECK"), tree = p.indexOf("BUILD THE ARMS' TREE");
  assert.ok(sweep > 0 && sweep < mk && mk < tree, "sweep, then claim the check, then the tree");
  assert.match(p, /`sweap-product-check sweep-all STATE --except dir`/);
  assert.match(p, /`sweap-product-check begin dir F1 <sha> true`/);
  assert.match(p, /If it exits 4, another attempt of this check is running/);
  assert.match(p, /git -C P archive <sha> \| tar -x -C dir\/tree/);
  assert.doesNotMatch(p, /git clone|worktree add/, "no clone: a clone carries the history");
  for (const w of ["the backlog dir", "the backlog file", "audits", "discovered", "product-checks", "docs/research", "CLAUDE.md", "symlink"]) assert.ok(p.includes(w), `the tree excludes ${w}`);
  assert.match(p, /Never stop, recreate or prune a container|never stop, recreate or prune/i);
  assert.doesNotMatch(p, /ask the human/i, "nothing an unattended agent reads says ask the human");
});

test("idempotent per (milestone, sha): a finished check returns at once and dispatches nothing else", async () => {
  const { out, labels } = await runCheck({ answers: { preflight: () => preflight({ already: true, already_report: "/s/app/product-checks/F1-aaaaaaa/report.md" }) } });
  assert.equal(out.status, "already-done");
  assert.deepEqual(labels, ["preflight"]);
  assert.match(SRC, /After a crash, resume it by run id \(resumeFromRunId\); never relaunch it fresh/);
});

test("the check never throws: a bad launch, a dead preflight and a wrong commit each return stopped with a reason", async () => {
  const bad = await runCheck({ args: '{"milestone": ' });
  assert.equal(bad.out.status, "stopped");
  assert.match(bad.out.reason, /pass args as an object/);
  const dead = await runCheck({ answers: { preflight: () => null } });
  assert.equal(dead.out.status, "stopped");
  assert.match(dead.out.reason, /preflight/);
  const wrong = await runCheck({ answers: { preflight: () => preflight({ sha: "c".repeat(40) }) } });
  assert.equal(wrong.out.status, "stopped");
  assert.match(wrong.out.reason, /not the pinned/);
  const quoted = await runCheck({ args: { milestone: '"F1"', sha: SHA } });
  assert.equal(quoted.out.status, "report", "a milestone typed with its own quotes is unquoted");
});

test("a dead arm still yields a partial report, written to the state dir", async () => {
  const { out, bundle } = await runCheck({ answers: { "arm A": () => null, "arm B": () => ({ findings: [F("the menu has two entries for one thing")] }) } });
  assert.equal(out.status, "partial");
  assert.deepEqual(out.lost_arms, ["A"]);
  assert.ok(bundle, "the bundle was written");
  assert.match(bundle.report, /^arms: code lost, structure 1\/1\/1, live 0\/0\/0$/m);
  assert.match(bundle.report, /- arm A \(code\) returned nothing/);
  assert.equal(bundle.status.finished, true);
  assert.equal(bundle.status.status, "partial");
  // All three dead: still a report, still finished, never a throw.
  const all = await runCheck({ answers: { "arm A": () => null, "arm B": () => new Error("overloaded"), "arm C": () => null } });
  assert.equal(all.out.status, "partial");
  assert.equal(all.bundle.status.finished, true);
});

test("no product surface: one-line report, status no-surface, not partial and not red", async () => {
  const { out, labels, bundle } = await runCheck({ answers: { preflight: () => preflight({ surface: "none", surface_reason: "a CLI with no screens", live: { ok: false, kind: "no-surface", reason: "no surface", harness: "", port: 0 } }) } });
  assert.equal(out.status, "no-surface");
  assert.deepEqual(labels, ["preflight", "write", "cleanup"]);
  assert.match(bundle.report, /has no product surface/);
  assert.match(bundle.report, /^status: no-surface$/m);
});

// --- the live arm ------------------------------------------------------------------
test("live skipped: arm C is never dispatched, and the reason is in the report", async () => {
  const { labels, bundle, out } = await runCheck({ answers: { preflight: () => preflight({ live: { ok: false, kind: "environment", reason: "docker did not come up; run: just up", harness: "", port: 0 } }) } });
  assert.ok(!labels.includes("arm C"));
  assert.equal(out.live, "skipped");
  assert.match(bundle.report, /^live: skipped \(docker did not come up; run: just up\)$/m);
  assert.equal(out.status, "report", "a skipped live arm is a report, not a failure");
});

test("degraded and partial live runs file no arm-C-only gap note; a failed canary files nothing at all", async () => {
  const secC = (task = "T1") => F("another account's records are listed", "critical", { how: "seen", where: "live/T3.png", task });
  const mergeSec = (p) => ({ problems: [...p.matchAll(/^([ABC]\d+) \(/gm)].map((m) => ({ title: `leak ${m[1]}`, severity: "critical", class: "security", kind: "defect", members: [m[1]], who: "staff", where: "x", evidence: "e" })), dropped: [] });
  for (const [name, c, want] of [
    ["under half the pairs", () => goodC([secC()], { pairs_run: 1, pairs_total: 4 }), "degraded"],
    ["a service went down after the finding's task", () => goodC([secC("T1")], { stopped_early: { at_task: "T2", why: "postgres down" } }), "partial"],
  ]) {
    const { out, bundle } = await runCheck({ answers: { "arm C": c, merge: mergeSec } });
    assert.equal(out.live, want, name);
    const n = bundle.notes.find((x) => x.cls === "security");
    assert.equal(n.action, "direction", `${name}: an arm-C-only finding from a ${want} live arm is a direction note, never a gap`);
    assert.match(n.why, /only the live arm saw it/);
  }
  // A failed canary: nothing the live arm said stands. Not merged, not filed, not in the ledger.
  const canary = await runCheck({ answers: { "arm C": () => goodC([secC(), F("booking page 500s", "critical", { task: "T2" })], { canary: { page_served: false, signup: false, mail_read: false } }), merge: mergeSec } });
  assert.equal(canary.out.live, "degraded");
  assert.equal(canary.bundle.notes.filter((n) => n.action !== "none").length, 0, "a broken environment is never filed as product bugs");
  assert.match(canary.bundle.report, /^open: 0$/m);
  assert.match(canary.bundle.report, /- live finding not used · T1 · .* · the canary failed/);
  // Stopped early: what was logged at or after the stop is set aside, what came before stands.
  const late = await runCheck({ answers: { "arm C": () => goodC([secC("T1"), F("late one", "critical", { task: "T2" })], { stopped_early: { at_task: "T2", why: "postgres down" } }), merge: mergeSec } });
  assert.equal(late.bundle.notes.filter((n) => n.action !== "none").length, 1);
  assert.match(late.bundle.report, /- live finding not used · T2 · late one · logged at or after T2/);
  // The same finding with the live arm fully run IS a gap.
  const ran = await runCheck({ answers: { "arm C": () => goodC([secC()]), merge: mergeSec } });
  assert.equal(ran.out.live, "ran");
  assert.equal(ran.bundle.notes.find((x) => x.cls === "security").action, "gap");
});

test("a dead live arm is salvaged from its log and reported partial", async () => {
  const { out, labels, calls } = await runCheck({ answers: { "arm C": () => null, "salvage C": () => goodC([F("cancel has no confirmation", "major", { how: "seen" })], { stopped_early: { at_task: "T2", why: "died" } }) } });
  assert.ok(labels.includes("salvage C"));
  assert.equal(out.live, "partial");
  assert.match(calls.find((c) => c.label === "salvage C").prompt, /arm-c\.log/);
  assert.equal(calls.find((c) => c.label === "salvage C").agentType, "sweap:product-arm", "salvage is a read-only reader");
});

test("arm C's prompt carries the live rules: attempt suffix from the shell, continue from the log, recorded resources, canary, liveness, caffeinate, port, timeout", async () => {
  const { calls } = await runCheck();
  const c = calls.find((x) => x.label === "arm C").prompt;
  for (const w of [/date \+%s/, /arm-c\.log exists/, /continue after the last task/, /sweap-product-check sweep \S+ --keep-tree/, /sweap-product-check record \S+ drop/, /sweap-product-check record \S+ pid/, /the tree has no \.git/, /CANARY before any task/, /LIVENESS before each task/, /caffeinate -i/, /port 3999/, /explicit timeout/, /never deep-link/, /delete nothing from it/, /cut from the end of the list/]) assert.match(c, w);
  assert.doesNotMatch(c, /ask the human/i);
  const agent = readFileSync(join(PLUGIN, "agents", "product-live.md"), "utf8");
  for (const w of [/Never stop, recreate, restart or prune/, /records in the past, the present and the future/, /owned by or assigned to someone other/, /constraint or exception set over records that already exist/, /duplicates/, /never create through an API or a script a step the task itself tests/]) assert.match(agent, w);
  assert.doesNotMatch(agent, /ask the human/i);
});

test("cut tasks rotate: what the last run cut goes first", async () => {
  const { calls } = await runCheck({ answers: { preflight: () => preflight({ prev: { ...preflight().prev, sha: PREV, cut: ["T2"], open_count: 0 } }) } });
  const c = calls.find((x) => x.label === "arm C").prompt;
  assert.ok(c.indexOf("1. T2") >= 0 && c.indexOf("2. T1") > c.indexOf("1. T2"), "T2, cut last time, is first now");
  const { rotateTasks } = PURE;
  const t = [{ id: "T1", priority: 1 }, { id: "T2", priority: 2 }, { id: "T3", priority: 3 }];
  assert.deepEqual(rotateTasks(t, ["T3"]).map((x) => x.id), ["T3", "T1", "T2"]);
  assert.deepEqual(rotateTasks(t, []).map((x) => x.id), ["T1", "T2", "T3"]);
});

// --- neutrality ------------------------------------------------------------------
test("nothing from the project's history reaches an arm: no earlier findings, no audit findings, no task line that quotes one", async () => {
  const prev = { ...preflight().prev, sha: PREV, path: "r", open: [{ key: "pc-bbbbbbb-1", severity: "major", cls: "none", title: "SECRET-EARLIER-TITLE", where: "src/old.ts:9" }], open_count: 1 };
  const { calls, bundle } = await runCheck({
    args: { milestone: "F1", sha: SHA, audit_findings: [{ title: "SECRET-AUDIT-TITLE", file: "src/z.ts" }] },
    answers: {
      preflight: () => preflight({ prev }),
      tasks: () => ({ roles: ["owner"], first_run: false, tasks: [
        { id: "T1", roles: ["owner"], goal: "sign up", start: "sign-in page", priority: 1, source: "saved" },
        { id: "T2", roles: ["owner"], goal: "check pc-bbbbbbb-1 is gone", start: "home", priority: 2, source: "extra" },
        { id: "T3", roles: ["owner"], goal: "open the invoice in src/billing/Invoice.tsx", start: "home", priority: 3, source: "extra" },
        { id: "T4", roles: ["owner"], goal: "redo what F13.4 shipped", start: "home", priority: 4, source: "extra" },
      ] }),
      diff: () => ({ prev_entries_read: 1, problems: [], prev: [] }),
    },
  });
  for (const c of calls.filter((x) => /^(arm|verify|merge|salvage)/.test(x.label))) {
    assert.doesNotMatch(c.prompt, /SECRET-EARLIER-TITLE|pc-bbbbbbb-1|SECRET-AUDIT-TITLE|src\/old\.ts|F13\.4|Invoice\.tsx/, `${c.label} carries history`);
    assert.match(c.agentType, /product-(arm|live)$/, `${c.label} runs as a guarded reader`);
  }
  assert.match(bundle.report, /task refused · check pc-bbbbbbb-1 is gone · quotes a finding key/);
  assert.match(bundle.report, /task refused · .*quotes a file path/);
  assert.match(bundle.report, /task refused · redo what F13\.4 shipped · quotes an item id/);
  const tasksPrompt = calls.find((c) => c.label === "tasks").prompt;
  assert.match(tasksPrompt, /never write what a task should produce/i, "no expected results drawn from item specs");
  assert.match(tasksPrompt, /Never read item files/);
});

test("lintTasks: refuses finding keys, item ids, file paths and dropped goals; keeps plain goals and routes", () => {
  const { lintTasks } = PURE;
  const t = (goal, start = "home") => ({ id: "T", roles: ["owner"], goal, start, priority: 1 });
  const r = lintTasks([t("sign up"), t("go to /settings/team and invite someone"), t("see pc-abc1234-2"), t("F2.3 flow"), t("edit app/routes/x.tsx"), t("hit api.ts:40"), t("Hand The Machine over!"), t("open the menu", "src/App.vue")], ["hand the machine over"]);
  assert.deepEqual(r.kept.map((x) => x.goal), ["sign up", "go to /settings/team and invite someone"]);
  assert.deepEqual(r.refused.map((x) => x.why), ["quotes a finding key", "quotes an item id", "quotes a file path", "quotes a source file", "the human dropped this goal", "quotes a file path"]);
});

test("every stage runs as a sweap plugin agent, never the default toolset", async () => {
  const { calls } = await runCheck({ answers: { "arm A": () => ({ findings: [F("x")] }) } });
  for (const c of calls) assert.match(String(c.agentType), /^sweap:product-(arm|live|stage)$/, `${c.label}: ${c.agentType}`);
  const want = { "arm A": "product-arm", "arm B": "product-arm", "arm C": "product-live", "verify A": "product-arm", merge: "product-arm", preflight: "product-stage", tasks: "product-stage", write: "product-stage", cleanup: "product-stage" };
  for (const [l, a] of Object.entries(want)) assert.equal(calls.find((c) => c.label === l).agentType, `sweap:${a}`, l);
  // The resolver never falls back to no agent type.
  const resolver = SRC.slice(SRC.indexOf("const callAs ="), SRC.indexOf("const STATE_ROOT"));
  assert.doesNotMatch(resolver, /agentType:\s*(undefined|null|''|"")/);
});

test("an unresolvable agent type stops the check with a reason, after trying the scoped then the bare name", async () => {
  const seen = [];
  const { out } = await runCheck({ answers: { preflight: (p, o) => { seen.push(o.agentType); return new Error(`agent type '${o.agentType}' not found. Available agents: claude`); } } });
  assert.deepEqual(seen, ["sweap:product-stage", "product-stage"]);
  assert.equal(out.status, "stopped");
  assert.match(out.reason, /no agent type resolves to product-stage/);
});

// --- verification by index, merge coverage, counts in script ---------------------
test("verdicts are applied by the index the verifier names, across cloned pipeline stages", async () => {
  const findings = [F("zero", "major"), F("one", "minor"), F("two", "critical"), F("three", "major")];
  // Reversed order, one missing (index 3): it stays unverified, never true.
  const verify = () => ({ verdicts: [{ index: 2, verdict: "false", severity: "critical", evidence: "guarded at a.ts:4" }, { index: 0, verdict: "true", severity: "minor", evidence: "a.ts:1" }] });
  const { bundle } = await runCheck({ answers: { "arm B": () => ({ findings }), verify } });
  assert.match(bundle.report, /^arms: code 0\/0\/0, structure 4\/1\/1, live 0\/0\/0$/m, "verified counts the true claim at its claimed severity, even though it was lowered to minor");
  assert.match(bundle.report, /- B3 · false · two · guarded at a\.ts:4/);
  assert.match(bundle.report, /- B4 · unverified \(the verifier gave no verdict\) · three/);
  const { applyVerdicts } = PURE;
  const before = structuredClone(findings);
  const applied = applyVerdicts(findings, structuredClone(verify().verdicts));
  assert.deepEqual(findings, before, "the arm's own list is untouched");
  assert.deepEqual(applied.map((f) => f.status), ["true", "minor", "false", "unverified"]);
  assert.equal(applied[0].severity, "minor");
  assert.equal(findings[0].status, undefined, "the arm's own list is never written onto");
});

test("merge coverage: a verified claim the merge agent left out becomes its own problem; nothing is lost", async () => {
  const findings = [F("a"), F("b"), F("c")];
  const merge = () => ({ problems: [{ title: "a and b", severity: "major", class: "none", kind: "defect", members: ["A1", "A2", "Z9"], who: "o", where: "w", evidence: "e" }], dropped: [] });
  const { bundle, logs } = await runCheck({ answers: { "arm A": () => ({ findings }), merge } });
  assert.ok(logs.some((l) => /left out 1 verified claim.*A3/.test(l)));
  assert.match(bundle.report, /· c · src\/a\.ts:1 · arms A · .*unmerged/);
  const { mergeCoverage } = PURE;
  const pool = [{ id: "A1", arm: "A", status: "true", severity: "critical", what: "x" }, { id: "B1", arm: "B", status: "deliberate", severity: "major", what: "y" }];
  const m = mergeCoverage({ problems: [{ title: "t", severity: "minor", class: "bogus", kind: "defect", members: ["A1"] }, { title: "q", severity: "major", class: "none", kind: "defect", members: ["B1"] }], dropped: [] }, pool);
  assert.equal(m.problems[0].severity, "critical", "a merge cannot quietly lower a problem below its worst verified member");
  assert.equal(m.problems[0].cls, "none", "an unknown class is none");
  assert.equal(m.problems.find((p) => p.title === "q").kind, "question", "all-deliberate members make a question");
  const dead = mergeCoverage(null, pool);
  assert.equal(dead.problems.length, 2, "a dead merge agent leaves every verified claim as its own problem");
});

test("counts are the script's: the frontmatter matches the lists, and no agent schema returns a count the report prints", async () => {
  const prev = { ...preflight().prev, sha: PREV, path: "r", open: [
    { key: "pc-bbbbbbb-1", severity: "major", cls: "none", kind: "defect", hold: "", title: "old one", where: "a" },
    { key: "pc-bbbbbbb-2", severity: "major", cls: "none", kind: "defect", hold: "", title: "old two", where: "b" },
  ], closed: [{ key: "pc-ccccccc-1", title: "fixed once" }], open_count: 2 };
  const { bundle } = await runCheck({ answers: {
    preflight: () => preflight({ prev }),
    "arm A": () => ({ findings: [F("same as old one"), F("came back"), F("brand new"), F("also new, old code"), F("is the menu deliberate?", "major", { deliberate: true })] }),
    verify: (p) => ({ verdicts: allTrue(p).verdicts.map((v) => (v.index === 4 ? { ...v, verdict: "deliberate" } : v)) }),
    diff: () => ({ prev_entries_read: 2, problems: [
      { index: 0, prev_key: "pc-bbbbbbb-1", state: "matched", evidence: "same" },
      { index: 1, prev_key: "pc-ccccccc-1", state: "matched", evidence: "back" },
      { index: 2, prev_key: "", state: "introduced", evidence: "git show PREV:src/a.ts: no such function" },
      { index: 3, prev_key: "", state: "newly-seen", evidence: "present at PREV" },
    ], prev: [{ key: "pc-bbbbbbb-2", code_shows_fix: true, evidence: "src/b.ts:3 now confirms" }] }),
  } });
  const fm = Object.fromEntries(bundle.report.split("\n---\n")[0].split("\n").slice(1).map((l) => [l.split(":")[0], l.slice(l.indexOf(":") + 1).trim()]));
  assert.equal(fm.still_open, "1");
  assert.equal(fm.regressed, "1");
  assert.equal(fm.introduced, "1");
  assert.equal(fm.newly_seen, "1");
  assert.equal(fm.fixed, "1");
  assert.equal(fm.questions, "1");
  assert.equal(fm.diff, `against ${PREV}`, "the diff held: a question is not counted as new");
  assert.equal(fm.open, "5", "four open problems and the open question: questions are in the ledger too");
  assert.match(bundle.report, /^- pc-f1-aaaaaaa-\d+ · major · none · question · - · /m, "the question's ledger line says question");
  assert.deepEqual(bundle.status.counts, { introduced: 1, regressed: 1, newly_seen: 1, still_open: 1, fixed: 1, questions: 1 });
  // The report leads with the diff states, then questions.
  const order = ["## Introduced", "## Regressed", "## Newly seen", "## Still open", "## Fixed", "## Questions for you"].map((h) => bundle.report.indexOf(h));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order[0] > 0);
  // No schema hands the script a number it prints as a count.
  for (const [name, schema] of [...SRC.matchAll(/const ([A-Z_]+) = \{\n  type: 'object'/g)].map((m) => [m[1], null])) {
    const body = SRC.slice(SRC.indexOf(`const ${name} = {`), SRC.indexOf("\n}\n", SRC.indexOf(`const ${name} = {`)));
    assert.doesNotMatch(body, /\b(introduced|regressed|newly_seen|still_open|fixed|questions|found|unique|verified)_?(count)?: \{ type: 'integer'/, `${name} asks an agent for a count`);
  }
});

// --- diff -------------------------------------------------------------------------
test("fixed only on code evidence; a mismatched ledger read fails the diff; a flood of new against a prior fails it", () => {
  const { applyDiff } = PURE;
  const prev = { sha: PREV, open: [{ key: "k1", severity: "major", title: "t1" }, { key: "k2", severity: "major", title: "t2" }, { key: "k3", severity: "major", title: "t3" }], closed: [], open_count: 3 };
  const d = applyDiff([], prev, { prev_entries_read: 3, problems: [], prev: [
    { key: "k1", code_shows_fix: true, evidence: "a.ts:3 guard added" },
    { key: "k2", code_shows_fix: true, evidence: "" },
    { key: "k3", code_shows_fix: false, evidence: "not seen" },
  ] }, "aaaaaaa", "F1");
  assert.deepEqual(d.earlier.map((e) => e.state), ["fixed", "not-seen", "not-seen"], "not seeing it, or claiming a fix with no code, is not fixed");
  assert.equal(d.failed, "");
  assert.match(applyDiff([], { ...prev, open_count: 5 }, { prev_entries_read: 3, problems: [], prev: [] }, "a").failed, /report says open: 5/);
  assert.match(applyDiff([], prev, { prev_entries_read: 0, problems: [], prev: [] }, "a").failed, /read 0 earlier open findings/);
  assert.match(applyDiff([], prev, null, "a").failed, /returned nothing/);
  const ps = [{ severity: "major" }, { severity: "major" }, { severity: "major" }];
  const flood = applyDiff(ps, prev, { prev_entries_read: 3, problems: ps.map((_, i) => ({ index: i, prev_key: "", state: "introduced", evidence: "git" })), prev: [] }, "a");
  assert.match(flood.failed, /3 of 3 problems came out new/);
  // Baseline: no earlier check, everything newly seen, never "introduced".
  const base = applyDiff(ps, { sha: "", open: [], closed: [] }, null, "abc1234", "F2.x");
  assert.deepEqual(base.problems.map((p) => p.state), ["newly-seen", "newly-seen", "newly-seen"]);
  assert.deepEqual(base.problems.map((p) => p.key), ["pc-f2x-abc1234-1", "pc-f2x-abc1234-2", "pc-f2x-abc1234-3"]);
  assert.equal(base.failed, "");
  // "introduced" with no git evidence is newly seen; a key the prior never had is a new problem.
  const r = applyDiff([{ severity: "major" }, { severity: "major" }], prev, { prev_entries_read: 3, problems: [{ index: 0, prev_key: "", state: "introduced", evidence: "" }, { index: 1, prev_key: "nope", state: "matched", evidence: "x" }], prev: [] }, "a");
  assert.deepEqual(r.problems.map((p) => p.state), ["newly-seen", "newly-seen"]);
  // Worse: the severity rose against the open finding it matched.
  const w = applyDiff([{ severity: "critical" }], prev, { prev_entries_read: 3, problems: [{ index: 0, prev_key: "k1", state: "matched", evidence: "x" }], prev: [] }, "a");
  assert.equal(w.problems[0].worse, true);
  assert.equal(w.problems[0].key, "k1", "a matched problem keeps its key");
});

// --- the filing matrix (the maintainer's decision 2) -------------------------------
test("a failed diff files nothing and closes nothing; it carries the last ledger and adds its new problems as unconfirmed", async () => {
  const prev = { ...preflight().prev, sha: PREV, path: "r", open: [{ key: "pc-bbbbbbb-1", severity: "critical", cls: "data-loss", kind: "defect", hold: "", title: "old", where: "a" }], closed: [], open_count: 1 };
  const { bundle } = await runCheck({ answers: {
    preflight: () => preflight({ prev }),
    "arm A": () => ({ findings: [F("same orphans", "critical")] }),
    merge: () => ({ problems: [{ title: "orphans", severity: "critical", class: "data-loss", kind: "defect", members: ["A1"], who: "o", where: "w", evidence: "e" }], dropped: [] }),
    diff: () => ({ prev_entries_read: 0, problems: [], prev: [{ key: "pc-bbbbbbb-1", code_shows_fix: true, evidence: "x.ts:1" }] }),
  } });
  assert.match(bundle.report, /^diff: failed \(the Diff agent read 0 earlier open findings, preflight counted 1\)$/m);
  assert.ok(bundle.notes.every((n) => n.action === "none"), "nothing filed, nothing closed");
  const open = bundle.report.split("## Open findings")[1].split("\n").filter((l) => /^- pc-/.test(l));
  assert.deepEqual(open, ["- pc-bbbbbbb-1 · critical · data-loss · defect · - · old · a", "- pc-f1-aaaaaaa-1 · critical · data-loss · defect · unconfirmed · orphans · w"]);
});

test("the noise trip converges: a tripped run teaches the ledger its problems, so the next run matches them", async () => {
  // The Diff stub matches by title against whatever ledger preflight hands it, as the real agent does.
  const titleDiff = (prevOpen) => (prompt) => {
    const now = [...prompt.matchAll(/^\[(\d+)\] \w+ · (.*?) · /gm)].map((m) => ({ i: Number(m[1]), title: m[2] }));
    return { prev_entries_read: prevOpen.length, problems: now.map(({ i, title }) => { const o = prevOpen.find((x) => x.title === title); return { index: i, prev_key: o ? o.key : "", state: o ? "matched" : "newly-seen", evidence: "" }; }), prev: [] };
  };
  const titles = ["old 1", "old 2", "old 3", "old 4", "new 1", "new 2", "new 3", "new 4", "new 5"];
  const arm = () => ({ findings: titles.map((t) => F(t)) });
  const merge = (p) => ({ problems: [...p.matchAll(/^(A\d+) \(major, true, read\) owner · T1: (.*?) — /gm)].map((m) => ({ title: m[2], severity: "major", class: "none", kind: "defect", members: [m[1]], who: "o", where: "w", evidence: "e" })), dropped: [] });
  let prevOpen = [1, 2, 3, 4].map((i) => ({ key: `pc-f0-bbbbbbb-${i}`, severity: "major", cls: "none", kind: "defect", hold: "", title: `old ${i}`, where: "w" }));
  const fails = [];
  const shas = ["c", "d", "e"].map((c) => c.repeat(40));
  for (const [run, sha] of shas.entries()) {
    const prev = { ...preflight().prev, sha: run ? shas[run - 1] : PREV, path: "r", open: prevOpen, closed: [], open_count: prevOpen.length };
    const { bundle } = await runCheck({ args: { milestone: `F${run + 1}`, sha }, answers: { preflight: () => preflight({ sha, prev }), "arm A": arm, merge, diff: titleDiff(prevOpen) } });
    fails.push(/^diff: failed/m.test(bundle.report));
    prevOpen = bundle.report.split("## Open findings")[1].split("\n").filter((l) => /^- pc-/.test(l)).map((l) => { const [key, severity, cls, kind, hold, title, where] = l.slice(2).split(" · "); return { key, severity, cls, kind, hold: hold === "-" ? "" : hold, title, where }; });
  }
  assert.deepEqual(fails, [true, false, false], "trips once, then converges");
  assert.equal(prevOpen.length, 9, "every problem is in the ledger once");
  assert.ok(prevOpen.every((o) => o.hold === ""), "a match clears unconfirmed");
});

test("the live arm's pair total is the script's, not the arm's", async () => {
  const { out } = await runCheck({ answers: { "arm C": () => goodC([], { pairs_run: 2, pairs_total: 2 }) } });
  assert.equal(out.live, "ran", "2 of the 3 role-task pairs is not under half");
  const low = await runCheck({ answers: { "arm C": () => goodC([], { pairs_run: 1, pairs_total: 1 }) } });
  assert.equal(low.out.live, "degraded", "1 of 3 pairs is under half, whatever the arm says its total was");
});

test("filing matrix: one row per rule", () => {
  const { fileAction } = PURE;
  const p = (o) => ({ severity: "major", kind: "defect", cls: "none", state: "newly-seen", arms: ["A"], key: "k", ...o });
  const ran = { live: "ran", diffFailed: false, inAudit: new Set() };
  const rows = [
    ["security, pre-existing", p({ cls: "security", state: "still-open" }), ran, "gap"],
    ["data-loss, baseline", p({ cls: "data-loss", state: "newly-seen" }), ran, "gap"],
    ["wrong-data, introduced", p({ cls: "wrong-data", state: "introduced" }), ran, "gap"],
    ["wrong-data, regressed", p({ cls: "wrong-data", state: "regressed" }), ran, "gap"],
    ["wrong-data, pre-existing", p({ cls: "wrong-data", state: "newly-seen" }), ran, "direction"],
    ["wrong-data, still open", p({ cls: "wrong-data", state: "still-open" }), ran, "direction"],
    ["missing capability with a harm class", p({ cls: "security", kind: "missing-capability" }), ran, "direction"],
    ["outage", p({ cls: "outage", state: "introduced" }), ran, "direction"],
    ["no class, major", p({}), ran, "direction"],
    ["a question", p({ kind: "question", severity: "minor" }), ran, "direction"],
    ["minor", p({ severity: "minor", cls: "security" }), ran, "none"],
    ["live-only security, live partial", p({ cls: "security", arms: ["C"] }), { ...ran, live: "partial" }, "direction"],
    ["live-only security, live degraded", p({ cls: "security", arms: ["C"] }), { ...ran, live: "degraded" }, "direction"],
    ["live and code security, live partial", p({ cls: "security", arms: ["A", "C"] }), { ...ran, live: "partial" }, "gap"],
    ["live-only security, live ran", p({ cls: "security", arms: ["C"] }), ran, "gap"],
    ["wrong-data introduced, diff failed", p({ cls: "wrong-data", state: "introduced" }), { ...ran, diffFailed: true }, "none"],
    ["security, diff failed", p({ cls: "security", state: "introduced" }), { ...ran, diffFailed: true }, "none"],
    ["in the audit already", p({ cls: "security" }), { ...ran, inAudit: new Set(["k"]) }, "none"],
  ];
  for (const [name, prob, ctx, want] of rows) assert.equal(fileAction(prob, ctx).action, want, name);
});

test("the notes plan: one note per problem, harm text on gaps, review flag on directions via the tool, closes only for fixed", async () => {
  const { bundle } = await runCheck({ answers: {
    "arm A": () => ({ findings: [F("deletes a client with no confirmation", "critical"), F("no sign-out anywhere")] }),
    merge: () => ({ problems: [
      { title: "delete has no confirmation", severity: "critical", class: "data-loss", kind: "defect", members: ["A1"], who: "admin, weekly", where: "src/x.ts:3", evidence: "e" },
      { title: "no sign-out", severity: "major", class: "security", kind: "missing-capability", members: ["A2"], who: "everyone", where: "shell", evidence: "e" },
    ], dropped: [] }),
  } });
  const gap = bundle.notes.find((n) => n.action === "gap"), dir = bundle.notes.find((n) => n.action === "direction");
  assert.match(gap.body, /^harm: data-loss — admin, weekly\./);
  assert.match(dir.why, /missing capability/);
  assert.equal(bundle.notes.filter((n) => n.action !== "none").length, 2, "one note per problem");
  assert.ok(bundle.notes.every((n) => n.key && n.milestone === "F1" && n.sha7 === SHA.slice(0, 7)));
});

test("the audit on the same commit dedupes: a problem it holds is reported, not filed", async () => {
  const { bundle, calls } = await runCheck({
    args: { milestone: "F1", sha: SHA, audit_findings: [{ title: "orphaned rows after delete", file: "src/x.ts" }] },
    answers: {
      "arm A": () => ({ findings: [F("delete leaves the client's sessions", "critical")] }),
      merge: () => ({ problems: [{ title: "orphans", severity: "critical", class: "data-loss", kind: "defect", members: ["A1"], who: "o", where: "w", evidence: "e" }], dropped: [] }),
      dedupe: (p) => ({ duplicates: [{ key: p.match(/^(pc-[\w-]+) · /m)[1], held_by: "audit", match: "orphaned rows after delete" }] }),
    },
  });
  assert.match(calls.find((c) => c.label === "dedupe").prompt, /orphaned rows after delete/);
  assert.equal(bundle.notes[0].action, "none");
  assert.match(bundle.notes[0].why, /audit holds it/);
  assert.match(bundle.report, /^- pc-f1-aaaaaaa-1 · critical · data-loss · defect · audit F1 · orphans · w$/m, "the hold is written into the ledger");
});

// --- telemetry and notifications ---------------------------------------------------
test("yield and noise per arm are in the report, and the isolation level is stated honestly", async () => {
  const { bundle } = await runCheck({ answers: { "arm A": () => ({ findings: [F("x"), F("y", "minor")] }), verify: (p) => ({ verdicts: allTrue(p).verdicts.map((v) => ({ ...v, verdict: "false" })) }) } });
  assert.match(bundle.report, /\| code \| 2 \| 0 \| 0 \| 1 \| 0 \| 1 \|/);
  assert.match(bundle.report, /^isolation: tree \+ guard \(shell guard is a seatbelt, not a jail\)$/m, "read off the agent types that ran");
  assert.match(bundle.report, /Not withheld: auto-memory and the session's own user messages/);
  assert.match(bundle.report, /that is a seatbelt, not a jail/);
  const { isolationOf } = new Function(`${pureSrc[1]}; return { isolationOf };`)();
  assert.equal(isolationOf({ arm: "sweap:product-arm", live: "product-live" }, true), "tree + guard (shell guard is a seatbelt, not a jail)");
  assert.equal(isolationOf({ arm: "sweap:product-arm" }, true), "tree + guard for the readers; live arm unguarded");
  assert.equal(isolationOf({}, false), "tree only (the guarded agents did not run)");
});

test("two non-ran live arms in a row, and the final milestone, notify; a missing harness does not", () => {
  const { notifyText } = PURE;
  const sk = { status: "skipped", kind: "environment", reason: "docker down" };
  assert.match(notifyText({ live: sk, prevLive: { status: "degraded", kind: "environment" }, servicesUp: "just up", notes: [], milestone: "F1" }), /did not run twice in a row.*just up/);
  assert.equal(notifyText({ live: sk, prevLive: { status: "ran", kind: "ok" }, notes: [], milestone: "F1" }), null);
  assert.equal(notifyText({ live: { status: "skipped", kind: "no-harness" }, prevLive: { status: "skipped", kind: "no-harness" }, notes: [], milestone: "F1" }), null);
  assert.match(notifyText({ live: { status: "ran" }, prevLive: {}, final: true, notes: [{ action: "direction" }, { action: "none" }], milestone: "F9" }), /F9 is the last milestone: 1 product check note wait/);
});

// A product with no sign-up is not a broken environment. signup mirrors
// mail_read: null only when the product has none, and then the first task's first
// step stands in for it. false always fails; so does null without that step.
test("the canary: signup null passes only when the first task's first step completed; false always fails", () => {
  const { liveStatus, keepLiveFindings } = PURE;
  const gate = { ok: true, kind: "ok" };
  const arm = (canary) => goodC([F("a finding", "major", { task: "T1" })], { canary: { page_served: true, mail_read: null, ...canary } });
  const cases = [
    [{ signup: null, first_step: true }, "ran", 1],
    [{ signup: null, first_step: false }, "degraded", 0],
    [{ signup: null }, "degraded", 0],
    [{ signup: false, first_step: true }, "degraded", 0],
    [{ signup: true, first_step: null }, "ran", 1],
  ];
  for (const [c, status, kept] of cases) {
    const armC = arm(c);
    const live = liveStatus(gate, armC);
    assert.equal(live.status, status, JSON.stringify(c));
    assert.equal(keepLiveFindings(armC.findings, live, armC, ["T1", "T2"]).kept.length, kept, JSON.stringify(c));
  }
  assert.equal(liveStatus(gate, arm({ signup: null, first_step: false })).reason, "canary failed: first_step");
  // The waiver needs a run behind it, and it is never silent.
  const NO_SIGNUP = "sign-up: none, the product has no sign-up; the first task's first step completed";
  assert.deepEqual(liveStatus(gate, arm({ signup: null, first_step: true })), { status: "ran", kind: "ok", reason: NO_SIGNUP });
  assert.equal(liveStatus(gate, arm({ signup: true })).reason, "", "a real sign-up adds nothing");
  for (const over of [{ pairs_run: 0, pairs_total: 0, tasks_run: [] }, { pairs_run: 0, tasks_run: ["T1"] }, { pairs_run: 2, tasks_run: [] }]) {
    const armC = { ...arm({ signup: null, first_step: true }), ...over };
    const live = liveStatus(gate, armC);
    assert.equal(live.status, "degraded", JSON.stringify(over));
    assert.equal(live.reason, "canary failed: first_step", JSON.stringify(over));
    assert.equal(keepLiveFindings(armC.findings, live, armC, ["T1", "T2"]).kept.length, 0, JSON.stringify(over));
  }
  const cut = liveStatus(gate, { ...arm({ signup: null, first_step: true }), stopped_early: { at_task: "T2", why: "server died" } });
  assert.equal(cut.status, "partial");
  assert.ok(cut.reason.endsWith(`; ${NO_SIGNUP}`), cut.reason);
  assert.equal(liveStatus(gate, arm({ signup: false })).reason, "canary failed: signup");
  assert.equal(liveStatus(gate, arm({ signup: true, page_served: false, mail_read: false })).reason, "canary failed: page_served, mail_read");
});

test("the canary's words: the first page a user meets, sign-up and mail each null only when the product has none; the gate asks only for what the product keeps and uses", async () => {
  const CANARY = "the first page a user meets is served; one sign-up completes (null only when the product has no sign-up; then the first task's first step completes); one mail is read (null only when it sends none)";
  const { calls } = await runCheck();
  const c = calls.find((x) => x.label === "arm C");
  assert.ok(c.prompt.includes(`CANARY before any task: ${CANARY}.`), "arm C's prompt");
  const agent = readFileSync(join(PLUGIN, "agents", "product-live.md"), "utf8").replace(/\s+/g, " ");
  assert.ok(agent.includes(`Run the canary before any task: ${CANARY}.`), "product-live.md");
  const canary = c.schema.properties.canary;
  assert.deepEqual(canary.properties.signup, { type: ["boolean", "null"], description: "null only when the product has no sign-up" });
  assert.deepEqual(canary.properties.first_step.type, ["boolean", "null"]);
  assert.ok(canary.required.includes("first_step"));
  const pre = calls.find((x) => x.label === "preflight").prompt;
  assert.ok(pre.includes("per-run isolation for the data the product keeps, when it keeps any ("), "gate: isolation only for the data it keeps");
  assert.ok(pre.includes("fakes for the mail, SMS and billing it uses, when it uses any ("), "gate: fakes only for what it uses");
});

test("a waived sign-up reaches the report: the live: line says so and its findings stand", async () => {
  const { bundle, out } = await runCheck({ answers: { "arm C": () => goodC([F("booking page 500s", "major", { task: "T2", how: "seen" })], { canary: { page_served: true, signup: null, first_step: true, mail_read: null } }) } });
  assert.equal(out.live, "ran");
  assert.match(bundle.report, /^live: ran \(sign-up: none, the product has no sign-up; the first task's first step completed\)$/m);
  assert.doesNotMatch(bundle.report, /^open: 0$/m, "the live arm's finding stands");
});

test("the live arm's own orders ask for a database, mail and fakes only when the product has them", async () => {
  const { calls } = await runCheck();
  const c = calls.find((x) => x.label === "arm C").prompt;
  for (const w of [
    "When the product keeps data, create the per-run database with the project's own script.",
    "LIVENESS before each task: the server answers; the database is reachable, when the product keeps data; the mail catcher answers, when it sends mail. A product with no database or no mail has nothing more to probe, and that is never a reason to stop.",
    "When the product sends mail, read codes and invitations from the mail catcher",
  ]) assert.ok(c.includes(w), w);
  assert.doesNotMatch(c, /the database is reachable, the mail catcher answers/);
  const pre = calls.find((x) => x.label === "preflight");
  assert.ok(pre.prompt.includes("the database create and drop scripts in list or dry-run mode, when the product keeps data;"), "step 8 dry-runs them only when there are any");
  assert.match(pre.schema.properties.live.properties.harness.description, /each only when the product keeps data, sends mail, or uses SMS or billing/);
  const agent = readFileSync(join(PLUGIN, "agents", "product-live.md"), "utf8").replace(/\s+/g, " ");
  for (const w of [
    "with its own port, plus its own database and fake mail, SMS and billing for whichever of those the product uses",
    "**Your own database, your own port, your own addresses** (a database only when the product keeps data, addresses only when it sends mail).",
    "Run a liveness probe before each task: the server answers; the database is reachable, when the product keeps data; the mail catcher answers, when it sends mail. A product with no database or no mail has nothing more to probe, and that is never a reason to stop.",
  ]) assert.ok(agent.includes(w), w);
});

// A check that exists only as a committed report (a fresh host or clone has no
// status.json) still says what kind of skip it was, so a standing no-harness is
// never counted as an environment miss.
test("live_kind is in the report's frontmatter, and the last check's kind falls back to it", async () => {
  const { bundle } = await runCheck({ answers: { preflight: () => preflight({ live: { ok: false, kind: "no-harness", reason: "no e2e harness", harness: "", port: 0 } }) } });
  assert.match(bundle.report, /^live: skipped \(no e2e harness\)\nlive_kind: no-harness$/m);
  const ran = await runCheck();
  assert.match(ran.bundle.report, /^live: ran\nlive_kind: ok$/m);
  const { calls } = await runCheck();
  const pre = calls.find((x) => x.label === "preflight");
  const FALLBACK = "live_kind from its status.json if there is one, else its report's `live_kind:` frontmatter line (\"\" when neither has one)";
  assert.ok(pre.prompt.includes(FALLBACK), "step 9 names the frontmatter fallback");
  assert.equal(pre.schema.properties.prev.properties.live_kind.description, "its status.json live_kind if there is one, else its report's `live_kind:` frontmatter line (\"\" when neither has one)");
  const { notifyText } = PURE;
  const now = { status: "skipped", kind: "environment", reason: "docker down" };
  assert.match(notifyText({ live: now, prevLive: { status: "skipped", kind: "" }, notes: [], milestone: "F2" }) || "", /did not run twice in a row/, "a report with no kind (written before 0.63) still counts as a miss");
  assert.equal(notifyText({ live: now, prevLive: { status: "skipped", kind: "no-harness" }, notes: [], milestone: "F2" }), null, "a kind read back from the frontmatter is a standing fact, said once");
});

test("the workflow's prompts and docs never ask a human: it runs unattended", () => {
  assert.doesNotMatch(SRC, /AskUserQuestion|ask the human|ask them/i);
  for (const a of ["product-arm.md", "product-live.md", "product-stage.md"]) assert.doesNotMatch(readFileSync(join(PLUGIN, "agents", a), "utf8"), /ask the human|AskUserQuestion/i, a);
});

// --- schemas and agents ------------------------------------------------------------
// The object literal that starts at `from` (an opening brace), strings skipped.
function literalAt(src, from) {
  let depth = 0, q = null;
  for (let i = from; i < src.length; i++) {
    const ch = src[i];
    if (q) { if (ch === "\\") i++; else if (ch === q) q = null; continue; }
    if (ch === "'" || ch === '"' || ch === "`") q = ch;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return src.slice(from, i + 1);
  }
  throw new Error("unbalanced literal");
}
test("every schema: required is a subset of properties, at every depth", () => {
  const schemas = [...SRC.matchAll(/const ([A-Z_]+) = \{ ?\n? *type: 'object'/g)].map((m) => [m[1], literalAt(SRC, SRC.indexOf("{", m.index))]);
  const names = schemas.map(([n]) => n);
  for (const n of ["PREFLIGHT", "TASKS", "FINDING", "ARM_OUT", "LIVE_OUT", "VERIFY", "MERGED", "DIFF", "DUP"]) assert.ok(names.includes(n), `schema ${n} found (${names})`);
  const env = `${pureSrc[1]}; const FINDING = ${schemas.find(([n]) => n === "FINDING")[1]};`;
  const walk = (s, path) => {
    if (!s || typeof s !== "object") return;
    if (s.required) for (const r of s.required) assert.ok(s.properties && r in s.properties, `${path}: required ${r} not in properties`);
    if (s.required) assert.equal(s.type === "object" || (Array.isArray(s.type) && s.type.includes("object")), true, `${path}: required on a non-object`);
    for (const [k, v] of Object.entries(s.properties || {})) walk(v, `${path}.${k}`);
    if (s.items) walk(s.items, `${path}[]`);
  };
  for (const [n, lit] of schemas) walk(new Function(`${env} return (${lit})`)(), n);
});

test("the arm agents are read-only or guarded, and withhold CLAUDE.md", () => {
  const fm = (f) => readFileSync(join(PLUGIN, "agents", f), "utf8").split("\n---\n")[0];
  const arm = fm("product-arm.md"), live = fm("product-live.md"), stage = fm("product-stage.md");
  assert.match(arm, /^tools: Read, Grep, Glob$/m);
  assert.match(arm, /^disallowedTools: Write, Edit, NotebookEdit, Bash$/m);
  for (const a of [arm, live]) assert.match(a, /^omitClaudeMd: true$/m);
  assert.doesNotMatch(stage, /omitClaudeMd/, "the bookkeeping stage needs the project's sweap config");
  const hooks = JSON.parse(readFileSync(join(PLUGIN, "hooks", "hooks.json"), "utf8"));
  const guard = hooks.hooks.PreToolUse.find((e) => /product-agent-guard\.sh/.test(e.hooks[0].command));
  assert.ok(guard, "the guard is registered");
  for (const t of ["Read", "Grep", "Glob", "Write", "Edit", "Bash"]) assert.ok(guard.matcher.split("|").includes(t), `guard matches ${t}`);
});

// --- end to end: a second run updates, never duplicates ----------------------------
test("dedupe across runs: run 2 matches run 1's open finding and the tool updates the note instead of filing a second", async () => {
  const { planNoteOps, applyNoteOps } = await import("../tools/sweap-product-check.mjs");
  const { loadDiscovered, loadDiscoveredArchive } = await import("../tools/sweap-board.lib.mjs");
  const dir = mkdtempSync(join(tmpdir(), "pc-dedupe-"));
  try {
    const arm = () => ({ findings: [F("a deleted client leaves sessions", "critical")] });
    const merge = () => ({ problems: [{ title: "orphans", severity: "critical", class: "data-loss", kind: "defect", members: ["A1"], who: "admin", where: "src/x.ts:3", evidence: "e" }], dropped: [] });
    const one = await runCheck({ answers: { "arm A": arm, merge } });
    applyNoteOps(dir, "roadmap/", planNoteOps({ open: [], archived: [] }, one.bundle.notes, { date: "2026-12-19", sha7: "aaaaaaa" }), 1);
    assert.equal(loadDiscovered(dir, "roadmap/").length, 1);
    // Run 2 reads run 1's open findings (as preflight would, from its report).
    const open = one.bundle.report.split("## Open findings")[1].split("\n").filter((l) => /^- pc-/.test(l)).map((l) => { const [key, severity, cls, title, where] = l.slice(2).split(" · "); return { key, severity, cls, title, where }; });
    assert.equal(open.length, 1);
    const sha2 = "d".repeat(40);
    const two = await runCheck({
      args: { milestone: "F2", sha: sha2 },
      answers: {
        preflight: () => preflight({ sha: sha2, prev: { sha: SHA, path: "r", open, closed: [], open_count: 1, cut: [], dropped_goals: [], live_status: "ran", live_kind: "ok" } }),
        "arm A": arm, merge,
        diff: (p) => ({ prev_entries_read: 1, problems: [{ index: 0, prev_key: open[0].key, state: "matched", evidence: "same cause" }], prev: [] }),
      },
    });
    assert.equal(two.bundle.notes[0].key, open[0].key, "the key is carried, not re-minted");
    const ops = planNoteOps({ open: loadDiscovered(dir, "roadmap/"), archived: loadDiscoveredArchive(dir, "roadmap/") }, two.bundle.notes, { date: "2027-01-02", sha7: "ddddddd" });
    assert.deepEqual(ops.map((o) => o.op), ["update"]);
    applyNoteOps(dir, "roadmap/", ops, 2);
    const notes = readdirSync(join(dir, "roadmap", "discovered")).filter((f) => f.endsWith(".md"));
    assert.equal(notes.length, 1, "one note, never two");
    assert.match(readFileSync(join(dir, "roadmap", "discovered", notes[0]), "utf8"), /## Seen again\n\n- 2027-01-02 ddddddd: still there\./);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- the hostile review's repros, kept as permanent tests -------------------------
const ledgerOf = (report) => report.split("## Open findings")[1].split("## Closed findings")[0].split("\n").filter((l) => /^- pc-/.test(l)).map((l) => { const [key, severity, cls, kind, hold, title, where] = l.slice(2).split(" · "); return { key, severity, cls, kind, hold: hold === "-" ? "" : hold, title, where }; });
const matchByTitle = (prevOpen) => (prompt) => {
  const now = [...prompt.matchAll(/^\[(\d+)\] \w+ · (.*?) · /gm)].map((m) => ({ i: Number(m[1]), title: m[2] }));
  return { prev_entries_read: prevOpen.length, problems: now.map(({ i, title }) => { const o = prevOpen.find((x) => x.title === title); return { index: i, prev_key: o ? o.key : "", state: o ? "matched" : "newly-seen", evidence: "" }; }), prev: [] };
};
const twoRuns = async (answers1, answers2 = answers1) => {
  const one = await runCheck({ answers: answers1 });
  const open = ledgerOf(one.bundle.report);
  const sha2 = "d".repeat(40);
  const prev = { ...preflight().prev, sha: SHA, path: "r", open, closed: [], open_count: open.length };
  const two = await runCheck({ args: { milestone: "F2", sha: sha2 }, answers: { ...answers2, preflight: () => preflight({ sha: sha2, prev, ...(answers2.pre || {}) }), diff: matchByTitle(open) } });
  return { one, two, open };
};
const questionRun = {
  "arm B": () => ({ findings: [F("two menu entries for one thing", "major", { deliberate: true })] }),
  verify: () => ({ verdicts: [{ index: 0, verdict: "deliberate", severity: "major", evidence: "src/menu.ts:3" }] }),
  merge: () => ({ problems: [{ title: "two menu entries for one thing", severity: "major", class: "none", kind: "question", members: ["B1"], who: "all", where: "src/menu.ts:3", evidence: "e" }], dropped: [] }),
};

test("R1/R1b: an unanswered question keeps its key and its one note across runs", async () => {
  const { planNoteOps } = await import("../tools/sweap-product-check.mjs");
  const { one, two } = await twoRuns(questionRun);
  const k1 = one.bundle.notes[0].key, k2 = two.bundle.notes[0].key;
  assert.equal(k2, k1, "the question is in the ledger, so run 2 matches it");
  assert.equal(two.bundle.notes[0].action, "direction");
  const ops = planNoteOps({ open: [{ productCheckKey: k1, file: "q.md", title: one.bundle.notes[0].title }] }, two.bundle.notes, { date: "d", sha7: "ddddddd" });
  assert.deepEqual(ops.map((o) => o.op), ["update"], "an update, never a second note");
});

test("R1: a question the human called deliberate is never asked again (archived, or a line in the surface contract)", async () => {
  const { planNoteOps } = await import("../tools/sweap-product-check.mjs");
  const { one, two } = await twoRuns(questionRun);
  const k1 = one.bundle.notes[0].key;
  const ops = planNoteOps({ open: [], archived: [{ productCheckKey: k1, declined: "deliberate — docs/ui/surface-contract.md" }] }, two.bundle.notes);
  assert.deepEqual(ops.map((o) => o.op), ["skip"]);
  // Even with no archived note to match (a fresh clone, a lost key), the contract line holds it.
  const fresh = await runCheck({ args: { milestone: "F1", sha: SHA, launched_by: "hand" }, answers: { ...questionRun, preflight: () => preflight({ deliberate: ["Two menu entries for the same screen are deliberate: one per role."] }), dedupe: (p) => { assert.match(p, /Two menu entries for the same screen are deliberate/); return { duplicates: [{ key: p.match(/^(pc-[\w-]+) · /m)[1], held_by: "deliberate", match: "line 1" }] }; } } });
  assert.equal(fresh.bundle.notes[0].action, "none");
  assert.match(fresh.bundle.notes[0].why, /held: deliberate/);
  assert.match(fresh.bundle.report, / · question · deliberate · two menu entries/);
});

test("R3/S2: two checks at one commit never mint the same key", () => {
  const { applyDiff } = PURE;
  const prev = { sha: SHA, open: [{ key: "pc-f1-aaaaaaa-1", severity: "major", title: "a" }, { key: "pc-f2-aaaaaaa-1", severity: "major", title: "b" }], closed: [{ key: "pc-f2-aaaaaaa-2", title: "c" }], open_count: 2 };
  const D = applyDiff([{ severity: "major" }, { severity: "major" }], prev, { prev_entries_read: 2, problems: [], prev: [] }, "aaaaaaa", "F2");
  const keys = [...D.problems.map((p) => p.key), ...D.earlier.map((e) => e.key), ...prev.closed.map((c) => c.key)];
  assert.equal(new Set(keys).size, keys.length, `duplicate keys: ${keys}`);
  assert.deepEqual(D.problems.map((p) => p.key), ["pc-f2-aaaaaaa-3", "pc-f2-aaaaaaa-4"], "numbers already in the ledger are skipped");
  assert.notEqual(applyDiff([{}], null, null, "aaaaaaa", "F1").problems[0].key, applyDiff([{}], null, null, "aaaaaaa", "F2").problems[0].key, "the milestone is in the key");
  assert.equal(PURE.lintTasks([{ id: "T", roles: ["o"], goal: "check pc-f2-aaaaaaa-3 is gone", start: "home" }]).refused[0].why, "quotes a finding key");
});

test("R8/S3: a no-surface verdict carries the ledger; it never wipes it", async () => {
  const prev = { ...preflight().prev, sha: PREV, path: "r", open: [{ key: "pc-f1-bbbbbbb-1", severity: "critical", cls: "data-loss", kind: "defect", hold: "", title: "orphans", where: "src/x.ts:3" }], closed: [{ key: "pc-f1-bbbbbbb-2", title: "gone" }], open_count: 1 };
  const { bundle, out } = await runCheck({ answers: { preflight: () => preflight({ surface: "none", surface_reason: "looks like a library", prev }) } });
  assert.match(bundle.report, /^open: 1$/m);
  assert.deepEqual(ledgerOf(bundle.report).map((o) => o.key), ["pc-f1-bbbbbbb-1"]);
  assert.match(bundle.report, /^- pc-f1-bbbbbbb-2 · gone$/m);
  assert.equal(out.written, true, "the no-surface path says whether its write landed");
});

test("R11/M43: a deliberate choice with a harm class is a question for the human, never a gap", async () => {
  const { bundle } = await runCheck({ answers: {
    "arm A": () => ({ findings: [F("any staff can read every client's notes", "critical", { deliberate: true })] }),
    verify: () => ({ verdicts: [{ index: 0, verdict: "deliberate", severity: "critical", evidence: "docs/ui/surface-contract.md:4" }] }),
    merge: () => ({ problems: [{ title: "shared notes", severity: "critical", class: "security", kind: "defect", members: ["A1"], who: "staff", where: "src/n.ts:1", evidence: "e" }], dropped: [] }),
  } });
  assert.equal(bundle.notes[0].action, "direction");
  assert.equal(PURE.fileAction({ severity: "critical", kind: "question", cls: "security", state: "introduced", arms: ["A"], key: "k" }, { live: "ran", inAudit: new Set() }).action, "direction");
  assert.equal(PURE.fileAction({ severity: "critical", kind: "question", cls: "data-loss", state: "newly-seen", arms: ["C"], key: "k" }, { live: "ran", inAudit: new Set() }).action, "direction");
});

test("R12/S5: a problem the audit held at M is not filed at M+1 either: the hold is in the ledger", async () => {
  const sec = { "arm A": () => ({ findings: [F("staff read other accounts' notes", "critical")] }), merge: () => ({ problems: [{ title: "cross-account notes", severity: "critical", class: "security", kind: "defect", members: ["A1"], who: "staff", where: "w", evidence: "e" }], dropped: [] }) };
  const { one, two } = await twoRuns(
    { ...sec, dedupe: (p) => ({ duplicates: [{ key: p.match(/^(pc-[\w-]+) · /m)[1], held_by: "audit", match: "authz finding 3" }] }) },
    { ...sec, dedupe: () => ({ duplicates: [] }) },
  );
  assert.equal(one.bundle.notes[0].action, "none");
  assert.equal(two.bundle.notes[0].action, "none", "the M+1 check inherits the hold");
  assert.match(two.bundle.notes[0].why, /held: audit F1/);
});

test("S10: the bundle carries a digest, and the tool computes the same one", async () => {
  const { digestOf } = await import("../tools/sweap-product-check.mjs");
  const wf = new Function(`${pureSrc[1]}; return digestOf;`)();
  for (const t of ["", "{}", JSON.stringify({ a: "é — ü", n: [1, 2, 3] }), "x".repeat(10000)]) assert.equal(wf(t), digestOf(t));
  const { calls, bundle } = await runCheck();
  const w = calls.find((c) => c.label === "write").prompt;
  const d = w.match(/sweap-product-check unpack \S+ (\S+)`/)[1];
  assert.equal(d, digestOf(JSON.stringify(bundle)), "the digest in the prompt is the bundle's");
});

test("S1/M40: tasks.md keeps a Dropped section, and the human's dropped goals reach the Tasks stage and stay out", async () => {
  const md = PURE.renderTasks("F1", "2026-12-19", [{ id: "T1", roles: ["owner"], goal: "sign up", start: "home", priority: 1 }], ["hand the machine over"]);
  assert.match(md, /\n## Dropped\n\n- hand the machine over\n/);
  assert.ok(md.indexOf("\n## Tasks\n") < md.indexOf("\n## Dropped\n"));
  const prev = { ...preflight().prev, dropped_goals: ["hand the machine over"] };
  const { calls, bundle } = await runCheck({ answers: { preflight: () => preflight({ prev }), tasks: () => ({ roles: ["owner"], first_run: false, tasks: [{ id: "T1", roles: ["owner"], goal: "sign up", start: "home", priority: 1, source: "saved" }, { id: "T9", roles: ["owner"], goal: "Hand the machine over", start: "home", priority: 2, source: "extra" }] }) } });
  const tp = calls.find((c) => c.label === "tasks").prompt;
  assert.match(tp, /it is the human's copy and their edits win/);
  assert.match(tp, /Never re-add a dropped goal: "hand the machine over"/);
  assert.match(bundle.tasks_md, /## Dropped\n\n- hand the machine over/);
  assert.doesNotMatch(bundle.tasks_md.split("\n## Dropped\n")[0], /Hand the machine over/i);
  assert.equal(bundle.status.tasks_blob, "", "status carries the blob of the committed copy it started from");
});

test("S6: a launch that finds another attempt of the same check running stops, and the sweep is the tool's", async () => {
  const { out, labels } = await runCheck({ answers: { preflight: () => preflight({ running: "a check of F1 at aaaaaaa started 2026-12-19T10:00:00Z and has not finished" }) } });
  assert.equal(out.status, "stopped");
  assert.match(out.reason, /resume that run by its id/);
  assert.deepEqual(labels, ["preflight"]);
  assert.doesNotMatch(SRC, /bash [^`]*cleanup\.sh/, "no agent-written shell file is replayed");
});

test("the write counts only when unpack printed its own success line; a failed stage says how to finish it, and the audit does not resume it", async () => {
  const ok = await runCheck();
  assert.equal(ok.out.written, true);
  assert.equal(ok.out.write_failed, undefined);
  for (const reply of ["FAILED: zsh: command not found: sweap-product-check", "written", "written /other/dir/report.md", "digest does not match"]) {
    const bad = await runCheck({ answers: { write: () => reply } });
    assert.equal(bad.out.written, false, `"${reply}" is not a written report`);
    assert.match(bad.out.write_failed, /sweap-product-check unpack \/s\/app\/product-checks\/F1-aaaaaaa [0-9a-f]+/, "the exact unpack line to rerun");
    assert.match(bad.out.write_failed, /\/reload-plugins or a fresh session/);
    assert.ok(bad.logs.some((l) => /⚠ the report could not be written/.test(l)));
  }
  const retried = await runCheck({ answers: { write: () => "digest does not match; rewrote the file\nwritten /s/app/product-checks/F1-aaaaaaa/report.md" } });
  assert.equal(retried.out.written, true, "the prompt's own digest retry, then success, is written");
  const none = await runCheck({ answers: { preflight: () => preflight({ surface: "none", surface_reason: "a library" }), write: () => "FAILED" } });
  assert.equal(none.out.written, false, "the no-surface path checks it too");
  assert.match(none.out.write_failed, /sweap-product-check unpack/);
  const slash = await runCheck({ answers: { preflight: () => preflight({ dir: "/s/app/product-checks/F1-aaaaaaa/" }), write: () => "written /s/app/product-checks/F1-aaaaaaa/report.md" } });
  assert.equal(slash.out.written, true, "a state dir given with a trailing slash still matches unpack's line");
  const AUDIT = readFileSync(join(HERE, "..", "commands", "milestone-audit.md"), "utf8");
  assert.match(AUDIT, /returns `written: false` is not\s+resumed/);
  assert.doesNotMatch(AUDIT, /`written: false`[^.]*\), is resumed once/);
});

test("a dead write stage, or a failure that quotes the success line inside prose, is not written; both name the unpack line", async () => {
  const dead = await runCheck({ answers: { write: () => null } });
  assert.equal(dead.out.written, false);
  assert.match(dead.out.write_failed, /returned nothing.*sweap-product-check unpack \/s\/app\/product-checks\/F1-aaaaaaa [0-9a-f]+/s);
  assert.match(dead.out.write_failed, /resume this run once/);
  const quoted = await runCheck({ answers: { write: () => "FAILED: expected `written /s/app/product-checks/F1-aaaaaaa/report.md` but got nothing" } });
  assert.equal(quoted.out.written, false);
  const fenced = await runCheck({ answers: { write: () => "Done.\n`written /s/app/product-checks/F1-aaaaaaa/report.md`" } });
  assert.equal(fenced.out.written, true, "the success line in backticks on its own line is written");
});

test("the write check compares normalised paths, and a failed write first says to look for a report already written", async () => {
  const dots = await runCheck({ answers: { preflight: () => preflight({ dir: "/s/app//product-checks/./F1-aaaaaaa" }), write: () => "written /s/app/product-checks/F1-aaaaaaa/report.md" } });
  assert.equal(dots.out.written, true);
  const bad = await runCheck({ answers: { write: () => "FAILED" } });
  assert.match(bad.out.write_failed, /report\.md exists and its status\.json says finished: true, it was written after all/);
});

test("the arms' tree and the state repo name are derived from preflight's dir and primary, not asked for", async () => {
  const { calls } = await runCheck({ answers: { preflight: () => preflight({ primary: "/home/u/myrepo/", dir: "/s/myrepo/product-checks/F1-aaaaaaa/" }) } });
  const tasks = calls.find((c) => c.label === "tasks").prompt;
  assert.match(tasks, /The arms' tree is \/s\/myrepo\/product-checks\/F1-aaaaaaa\/tree;/);
  assert.match(tasks, /\/myrepo\/product-checks" belongs to a check/);
  const armA = calls.find((c) => c.label === "arm A").prompt;
  assert.match(armA, /absolute paths under \/s\/myrepo\/product-checks\/F1-aaaaaaa\/tree for every Read/);
  const pre = calls.find((c) => c.label === "preflight").schema;
  for (const gone of ["repo", "sha7", "tree"]) assert.ok(!(gone in pre.properties), `preflight still asks for ${gone}`);
  assert.ok(!("path" in pre.properties.prev.properties), "preflight still asks for prev.path");
});
