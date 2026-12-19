// sweap-product-check.test.mjs — the deterministic half of the product check:
// note dedupe, the landing order, the state directory.
// Run: node --test plugin/tools/sweap-product-check.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { planNoteOps, applyNoteOps, noteStats, checkWord, readChecks, beforeGoLive, unpack, land, digestOf, begin, recordResource, sweep, sweepAll } from "./sweap-product-check.mjs";
import { loadDiscovered, loadDiscoveredArchive, writeDiscovered } from "./sweap-board.lib.mjs";

const act = (key, action, o = {}) => ({ key, action, title: `t ${key}`, body: `b ${key}`, milestone: "F1", sha7: "aaaaaaa", state: "newly-seen", ...o });

test("planNoteOps: create, update an open note, leave a decided one decided, skip a key in an open PR, close only an open note", () => {
  const open = [{ file: "o.md", productCheckKey: "k-open" }];
  const archived = [
    { file: "d.md", productCheckKey: "k-dropped", declined: "dropped by the human" },
    { file: "l.md", productCheckKey: "k-deliberate", declined: "deliberate — contract line 4" },
    { file: "p.md", productCheckKey: "k-promoted", promotedTo: "F2.3" },
    { file: "r.md", productCheckKey: "k-resolved", resolved: "fixed at bbbbbbb" },
  ];
  const ops = planNoteOps({ open, archived, openPrKeys: ["k-inpr"] }, [
    act("k-new", "gap"), act("k-open", "direction", { worse: true, severity: "critical" }), act("k-dropped", "direction"), act("k-deliberate", "direction"),
    act("k-promoted", "gap"), act("k-resolved", "gap", { state: "regressed" }), act("k-inpr", "gap"), act("k-none", "none"),
    act("k-open", "close", { evidence: "a.ts:3" }), act("k-gone", "close"), act("k-new", "gap"),
  ], { date: "2026-12-19", sha7: "aaaaaaa" });
  const by = (k) => ops.filter((o) => o.key === k).map((o) => o.op);
  assert.deepEqual(by("k-new"), ["create", "skip"], "a key listed twice in one check is filed once");
  assert.deepEqual(by("k-open"), ["update", "skip"]);
  assert.match(ops.find((o) => o.key === "k-open").line, /^- 2026-12-19 aaaaaaa: worse \(now critical\)\. b k-open$/);
  assert.deepEqual(by("k-dropped"), ["skip"]);
  assert.match(ops.find((o) => o.key === "k-deliberate").why, /decided: deliberate/);
  assert.deepEqual(by("k-promoted"), ["skip"]);
  assert.deepEqual(by("k-resolved"), ["create"], "back after a fix: a new note");
  assert.deepEqual(by("k-inpr"), ["skip"]);
  assert.deepEqual(by("k-none"), []);
  assert.deepEqual(by("k-gone"), ["skip"], "nothing to close");
  const create = ops.find((o) => o.key === "k-new");
  assert.equal(create.review, false, "a gap note goes to the harm triage, no review flag");
  assert.equal(planNoteOps({}, [act("x", "direction")])[0].review, true, "a direction note is marked review: required");
  // Close only an open note, with its evidence.
  const close = planNoteOps({ open }, [act("k-open", "close", { evidence: "a.ts:3 guard" })], { sha7: "ccccccc" })[0];
  assert.deepEqual([close.op, close.resolved], ["close", "fixed at ccccccc: a.ts:3 guard"]);
});

test("applyNoteOps writes notes with the key and the review flag, updates in place, archives a fixed one as resolved", () => {
  const dir = mkdtempSync(join(tmpdir(), "pc-notes-"));
  try {
    applyNoteOps(dir, "roadmap/", planNoteOps({}, [act("k1", "gap"), act("k2", "direction")]), 1);
    const notes = loadDiscovered(dir, "roadmap/");
    assert.equal(notes.length, 2);
    const d = notes.find((n) => n.productCheckKey === "k2");
    assert.equal(d.kind, "direction");
    assert.equal(d.review, "required");
    assert.equal(d.milestoneHint, "F1");
    assert.equal(notes.find((n) => n.productCheckKey === "k1").review, null);
    applyNoteOps(dir, "roadmap/", planNoteOps({ open: notes }, [act("k1", "close", { evidence: "x.ts:1" })], { sha7: "bbbbbbb" }), 2);
    const arch = loadDiscoveredArchive(dir, "roadmap/");
    assert.equal(arch.length, 1);
    assert.equal(arch[0].resolved, "fixed at bbbbbbb: x.ts:1");
    assert.equal(loadDiscovered(dir, "roadmap/").length, 1);
    assert.throws(() => writeDiscovered(dir, "roadmap/", { title: "t", kind: "gap", why: "w", now: 3, extra: { kind: "direction" } }), /extra key not allowed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("noteStats: dropped or parked over 10% of decided product-check notes warns", () => {
  const a = (o) => ({ productCheckKey: "k", ...o });
  const s = noteStats([a({ promotedTo: "F2.1" }), a({ promotedTo: "F2.2" }), a({ declined: "deliberate — x" }), a({ declined: "dropped by the human" }), a({ resolved: "fixed" }), { declined: "parked: no class" }], [a({})]);
  assert.deepEqual([s.promoted, s.deliberate, s.dropped, s.parked, s.decided, s.rate, s.open, s.resolved], [2, 1, 1, 0, 4, 25, 1, 1]);
  assert.match(s.warning, /too loose/);
  assert.equal(noteStats([a({ promotedTo: "F2.1" })]).warning, "");
});

test("checkWord and readChecks: the newest check per milestone, committed or local, and 'missing' when none", () => {
  const dir = mkdtempSync(join(tmpdir(), "pc-read-"));
  try {
    mkdirSync(join(dir, "proj", "roadmap", "product-checks"), { recursive: true });
    writeFileSync(join(dir, "proj", "roadmap", "product-checks", "F1-2026-12-01.md"), "---\nmilestone: F1\ndate: 2026-12-01\nsha: aaa\nlive: skipped (docker down)\nstatus: report\n---\n\n# r\n");
    writeFileSync(join(dir, "proj", "roadmap", "product-checks", "tasks.md"), "---\nupdated: x\n---\n");
    mkdirSync(join(dir, "state", "proj", "product-checks", "F2-bbbbbbb"), { recursive: true });
    writeFileSync(join(dir, "state", "proj", "product-checks", "F2-bbbbbbb", "status.json"), JSON.stringify({ milestone: "F2", finished: true, live: "ran", status: "report", date: "2026-12-10" }));
    mkdirSync(join(dir, "state", "proj", "product-checks", "F3-ccccccc"), { recursive: true });
    writeFileSync(join(dir, "state", "proj", "product-checks", "F3-ccccccc", "status.json"), JSON.stringify({ milestone: "F3", finished: false, started: "2026-12-11T00:00:00Z" }));
    const c = readChecks(join(dir, "proj"), "roadmap/", { root: join(dir, "state"), repo: "proj" });
    assert.equal(checkWord(c.get("F1")), "live skipped (docker down)");
    assert.equal(checkWord(c.get("F2")), "ran");
    assert.equal(checkWord(c.get("F3")), "not finished");
    assert.equal(checkWord(c.get("F4")), "missing");
    assert.equal(checkWord({ finished: true, live: "degraded" }), "live degraded");
    assert.equal(checkWord({ finished: true, status: "no-surface", live: "skipped" }), "no product surface");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("beforeGoLive reads the report's list", () => {
  assert.deepEqual(beforeGoLive("x\n## Before go-live\n\n- k1 · security · leak\n- k2 · decision · y\n\n## Notes filed\n- z\n"), ["- k1 · security · leak", "- k2 · decision · y"]);
  assert.deepEqual(beforeGoLive("## Before go-live\n\n- none\n"), []);
});

test("S10: unpack writes the files only when the bundle matches the workflow's digest", () => {
  const dir = mkdtempSync(join(tmpdir(), "pc-unpack-"));
  try {
    const report = "---\nmilestone: F1\nintroduced: 1\n---\n\n# r\n";
    const status = { milestone: "F1", finished: true, counts: { introduced: 1 }, notify: null };
    const bundle = { status, report, notes: [act("k", "gap"), act("k2", "direction")], tasks_md: "tasks" };
    const digest = digestOf(JSON.stringify(bundle));
    writeFileSync(join(dir, "status.json"), JSON.stringify({ started: "s", finished: false }));
    // A copy that dropped a note, changed a key or cut the report is refused, and nothing is written.
    for (const bad of [{ ...bundle, notes: [bundle.notes[0]] }, { ...bundle, notes: [act("k", "gap"), act("kX", "direction")] }, { ...bundle, report: report.slice(0, 20) }]) {
      writeFileSync(join(dir, "bundle.json"), JSON.stringify(bad));
      assert.throws(() => unpack(dir, digest), /not copied verbatim/);
      assert.ok(!existsSync(join(dir, "report.md")));
    }
    assert.throws(() => unpack(dir), /needs the digest/);
    // Pretty-printing is a different text with the same meaning: the digest is over the parsed JSON, so it passes.
    writeFileSync(join(dir, "bundle.json"), JSON.stringify(bundle, null, 2));
    unpack(dir, digest);
    assert.equal(readFileSync(join(dir, "report.md"), "utf8"), report);
    assert.equal(JSON.parse(readFileSync(join(dir, "notes.json"), "utf8")).length, 2);
    const st = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
    assert.equal(st.started, "s", "preflight's fields survive");
    assert.equal(st.finished, true);
    assert.ok(!existsSync(join(dir, "bundle.json")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("S6: begin refuses a running attempt; a sweep stops only recorded pids that are still theirs, runs each drop once, and never replays", () => {
  const root = mkdtempSync(join(tmpdir(), "pc-sweep-"));
  try {
    const dir = join(root, "F1-aaaaaaa"), other = join(root, "F0-bbbbbbb"), done = join(root, "F9-ccccccc");
    const now = Date.parse("2026-12-19T12:00:00Z");
    begin(dir, { milestone: "F1", sha: "a".repeat(40), auditExpected: true, now });
    assert.throws(() => begin(dir, { milestone: "F1", sha: "a".repeat(40), now: now + 3600e3 }), (e) => e.code === 4, "a second attempt within 3 h is refused");
    // A dead attempt, older than 3 h, with recorded resources.
    mkdirSync(join(other, "tree"), { recursive: true });
    writeFileSync(join(other, "status.json"), JSON.stringify({ milestone: "F0", started: "2026-12-19T06:00:00Z", finished: false }));
    recordResource(other, "pid", ["111", "vite"]);
    recordResource(other, "pid", ["222", "vite"]);
    recordResource(other, "drop", [root, "echo dropped >> drops.log"]);
    assert.throws(() => recordResource(other, "pid", ["abc", "x"]), /record <dir> pid/);
    assert.throws(() => recordResource(other, "drop", ["relative", "x"]), /absolute dir/);
    mkdirSync(done, { recursive: true });
    writeFileSync(join(done, "status.json"), JSON.stringify({ milestone: "F9", finished: true, cleaned: true }));
    const killed = [];
    const ps = (pid) => (pid === 111 ? "node /x/node_modules/.bin/vite --port 3999" : pid === 222 ? "/usr/bin/some-other-program" : null);
    const out = sweepAll(root, { except: dir, now: now + 3600e3, ps, kill: (pid) => killed.push(pid) });
    assert.deepEqual(killed, [111], "222 was reused by another program: left alone");
    assert.ok(out.some((l) => /F1-aaaaaaa/.test(l)) === false, "the running check (excepted, and alive) is untouched");
    assert.equal(readFileSync(join(root, "drops.log"), "utf8"), "dropped\n");
    assert.ok(!existsSync(join(other, "tree")));
    assert.equal(JSON.parse(readFileSync(join(other, "status.json"), "utf8")).cleaned, true);
    // A second sweep replays nothing.
    sweepAll(root, { now: now + 7200e3, ps, kill: (pid) => killed.push(pid) });
    assert.deepEqual(killed, [111]);
    assert.equal(readFileSync(join(root, "drops.log"), "utf8"), "dropped\n");
    // A --keep-tree sweep (the live arm restarting after a death) does not mark the
    // directory cleaned, so a later sweep reads the same file: each line still runs once.
    const again = join(root, "F2-ddddddd");
    recordResource(again, "drop", [root, "echo once >> once.log"]);
    sweep(again, { keepTree: true, ps, kill: () => {} });
    sweep(again, { keepTree: true, ps, kill: () => {} });
    sweep(again, { ps, kill: () => {} });
    assert.equal(readFileSync(join(root, "once.log"), "utf8"), "once\n");
    // The running check is skipped even without --except while it is younger than 3 h.
    assert.ok(sweepAll(root, { now: now + 60e3, ps, kill: () => {} }).some((l) => /F1-aaaaaaa: still running/.test(l)));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// --- land, end to end against a bare remote and a fake gh -----------------------------
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "pc-land-"));
  const remote = join(root, "remote.git"), repo = join(root, "app");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t"); git(repo, "config", "user.name", "t");
  mkdirSync(join(repo, "roadmap", "discovered"), { recursive: true });
  writeFileSync(join(repo, "CLAUDE.md"), "# x\n");
  writeFileSync(join(repo, "roadmap", "F1.1.md"), "---\nid: F1.1\nstatus: done\n---\n");
  git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "-u", "origin", "main");
  git(repo, "remote", "set-head", "origin", "main");
  // A fake gh: logs its argv, answers pr list / pr diff / pr create.
  const bin = join(root, "bin"); mkdirSync(bin);
  const log = join(root, "gh.log");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1 $2" in\n  "pr list") if [ -f "${root}/open.json" ]; then cat "${root}/open.json"; else echo "[]"; fi ;;\n  "pr diff") cat "${root}/diff.txt" 2>/dev/null ;;\n  "pr create") echo "https://example.test/o/app/pull/57" ;;\nesac\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const state = join(root, "state", "app", "product-checks", "F1-aaaaaaa");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "report.md"), "---\nmilestone: F1\n---\n\n# report\n");
  writeFileSync(join(state, "tasks.md"), "# tasks\n");
  writeFileSync(join(state, "notes.json"), JSON.stringify([act("pc-aaaaaaa-1", "gap"), act("pc-aaaaaaa-2", "direction"), act("pc-aaaaaaa-3", "none")]));
  writeFileSync(join(state, "status.json"), JSON.stringify({ milestone: "F1", sha: "a".repeat(40), sha7: "aaaaaaa", date: "2026-12-19", finished: true, status: "report", live: "ran", report_name: "F1-2026-12-19.md", audit_expected: true, landed_pr: null }));
  return { root, repo, state, log, gh: join(bin, "gh") };
}

test("land: waits for the audit record, then opens one PR with the report, tasks.md and the notes; a second call is a no-op", () => {
  const f = fixture();
  const prevGh = process.env.SWEAP_GH;
  process.env.SWEAP_GH = f.gh;
  try {
    assert.throws(() => land(f.state, { cwd: f.repo, now: 1 }), (e) => e.code === 3 && /waiting for the audit record roadmap\/audits\/F1\.md/.test(e.message));
    assert.ok(!existsSync(f.log) || !/pr create/.test(readFileSync(f.log, "utf8")), "nothing opened before the record");
    mkdirSync(join(f.repo, "roadmap", "audits"));
    writeFileSync(join(f.repo, "roadmap", "audits", "F1.md"), "---\nmilestone: F1\n---\n");
    git(f.repo, "add", "-A"); git(f.repo, "commit", "-q", "-m", "record"); git(f.repo, "push", "-q", "origin", "main");
    const r = land(f.state, { cwd: f.repo, now: 1 });
    assert.equal(r.pr, 57);
    const files = git(f.repo, "ls-tree", "-r", "--name-only", "origin/chore/product-check-F1-aaaaaaa").split("\n");
    assert.ok(files.includes("roadmap/product-checks/F1-2026-12-19.md"));
    assert.ok(files.includes("roadmap/product-checks/tasks.md"));
    const notes = files.filter((x) => x.startsWith("roadmap/discovered/") && x.endsWith(".md"));
    assert.equal(notes.length, 2, "two notes: the gap and the direction, never the none");
    const dirNote = notes.map((n) => git(f.repo, "show", `origin/chore/product-check-F1-aaaaaaa:${n}`)).find((t) => /kind: direction/.test(t));
    assert.match(dirNote, /^product_check_key: pc-aaaaaaa-2$/m);
    assert.match(dirNote, /^review: required$/m);
    assert.equal(JSON.parse(readFileSync(join(f.state, "status.json"), "utf8")).landed_pr, 57);
    assert.match(readFileSync(f.log, "utf8"), /pr create --base main --head chore\/product-check-F1-aaaaaaa --title chore\(backlog\): product check F1 — 2 note\(s\)/);
    assert.deepEqual(land(f.state, { cwd: f.repo }), { pr: 57, already: true });
    assert.equal(git(f.repo, "worktree", "list").split("\n").length, 1, "the landing worktree is removed");
  } finally { process.env.SWEAP_GH = prevGh ?? ""; if (prevGh === undefined) delete process.env.SWEAP_GH; rmSync(f.root, { recursive: true, force: true }); }
});

test("land: a key already in another open product-check PR is not filed again; a by-hand check does not wait for a record", () => {
  const f = fixture();
  const prevGh = process.env.SWEAP_GH;
  process.env.SWEAP_GH = f.gh;
  try {
    const st = JSON.parse(readFileSync(join(f.state, "status.json"), "utf8"));
    writeFileSync(join(f.state, "status.json"), JSON.stringify({ ...st, audit_expected: false }));
    writeFileSync(join(f.root, "open.json"), JSON.stringify([{ number: 41, headRefName: "chore/product-check-F0-bbbbbbb" }]));
    writeFileSync(join(f.root, "diff.txt"), "+++ b/roadmap/discovered/x.md\n+product_check_key: pc-aaaaaaa-1\n");
    // The fake answers every `pr list` with open.json, including the --head lookup; give that one its own answer.
    writeFileSync(f.gh, readFileSync(f.gh, "utf8").replace('"pr list")', '"pr list") case "$*" in *--head*) echo "[]"; exit 0;; esac;'));
    const r = land(f.state, { cwd: f.repo, now: 1 });
    assert.deepEqual(r.ops.map((o) => [o.key, o.op]), [["pc-aaaaaaa-1", "skip"], ["pc-aaaaaaa-2", "create"]]);
  } finally { if (prevGh === undefined) delete process.env.SWEAP_GH; else process.env.SWEAP_GH = prevGh; rmSync(f.root, { recursive: true, force: true }); }
});

test("the CLI runs from the bin wrapper and prints milestone names only", () => {
  const dir = mkdtempSync(join(tmpdir(), "pc-cli-"));
  try {
    writeFileSync(join(dir, "ROADMAP.md"), "# R\n\n## Milestones\n\n- F1 — Booking basics: the long paragraph with F1.3 and details\n- F2 — Billing (sketchy): more text\n");
    const out = execFileSync(join(import.meta.dirname, "..", "bin", "sweap-product-check"), ["milestones"], { cwd: dir, encoding: "utf8" });
    assert.equal(out, "F1 — Booking basics\nF2 — Billing\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("S9/R13: land retries after a push whose PR never opened", () => {
  const f = fixture();
  const prevGh = process.env.SWEAP_GH;
  process.env.SWEAP_GH = f.gh;
  try {
    const st = JSON.parse(readFileSync(join(f.state, "status.json"), "utf8"));
    writeFileSync(join(f.state, "status.json"), JSON.stringify({ ...st, audit_expected: false }));
    const good = readFileSync(f.gh, "utf8");
    writeFileSync(f.gh, good.replace('"pr create") echo', '"pr create") exit 1; echo'));
    assert.throws(() => land(f.state, { cwd: f.repo, now: 1 }));
    writeFileSync(f.gh, good);
    const r = land(f.state, { cwd: f.repo, now: 2 });
    assert.equal(r.pr, 57);
    const notes = git(f.repo, "ls-tree", "-r", "--name-only", "origin/chore/product-check-F1-aaaaaaa").split("\n").filter((x) => x.startsWith("roadmap/discovered/") && x.endsWith(".md"));
    assert.equal(notes.length, 2, "the retry pushed one set of notes, not two");
  } finally { if (prevGh === undefined) delete process.env.SWEAP_GH; else process.env.SWEAP_GH = prevGh; rmSync(f.root, { recursive: true, force: true }); }
});

test("S1: land never writes over a tasks.md the human edited after the check read it", () => {
  const f = fixture();
  const prevGh = process.env.SWEAP_GH;
  process.env.SWEAP_GH = f.gh;
  try {
    mkdirSync(join(f.repo, "roadmap", "product-checks"), { recursive: true });
    writeFileSync(join(f.repo, "roadmap", "product-checks", "tasks.md"), "# tasks\n\n## Dropped\n\n- the human dropped this\n");
    git(f.repo, "add", "-A"); git(f.repo, "commit", "-q", "-m", "human edit"); git(f.repo, "push", "-q", "origin", "main");
    const st = JSON.parse(readFileSync(join(f.state, "status.json"), "utf8"));
    // The check started from an older copy (another blob).
    writeFileSync(join(f.state, "status.json"), JSON.stringify({ ...st, audit_expected: false, tasks_blob: "0".repeat(40) }));
    land(f.state, { cwd: f.repo, now: 1 });
    assert.match(git(f.repo, "show", "origin/chore/product-check-F1-aaaaaaa:roadmap/product-checks/tasks.md"), /the human dropped this/);
    // When the committed copy is the one the check read, the check's copy lands.
    const f2 = fixture();
    try {
      mkdirSync(join(f2.repo, "roadmap", "product-checks"), { recursive: true });
      writeFileSync(join(f2.repo, "roadmap", "product-checks", "tasks.md"), "# old\n");
      git(f2.repo, "add", "-A"); git(f2.repo, "commit", "-q", "-m", "c"); git(f2.repo, "push", "-q", "origin", "main");
      const blob = git(f2.repo, "rev-parse", "origin/main:roadmap/product-checks/tasks.md");
      const st2 = JSON.parse(readFileSync(join(f2.state, "status.json"), "utf8"));
      writeFileSync(join(f2.state, "status.json"), JSON.stringify({ ...st2, audit_expected: false, tasks_blob: blob }));
      process.env.SWEAP_GH = f2.gh;
      land(f2.state, { cwd: f2.repo, now: 1 });
      assert.equal(git(f2.repo, "show", "origin/chore/product-check-F1-aaaaaaa:roadmap/product-checks/tasks.md"), "# tasks");
    } finally { rmSync(f2.root, { recursive: true, force: true }); }
  } finally { if (prevGh === undefined) delete process.env.SWEAP_GH; else process.env.SWEAP_GH = prevGh; rmSync(f.root, { recursive: true, force: true }); }
});

test("a create whose key was lost still updates the open note with the same title, never a second one", () => {
  const ops = planNoteOps({ open: [{ productCheckKey: "pc-f1-aaaaaaa-1", file: "q.md", title: "Is this deliberate? Two menu entries" }] }, [act("pc-f2-bbbbbbb-1", "direction", { title: "Is this deliberate? two menu entries!" })], { date: "d", sha7: "bbbbbbb" });
  assert.deepEqual(ops.map((o) => [o.op, o.file]), [["update", "q.md"]]);
});
