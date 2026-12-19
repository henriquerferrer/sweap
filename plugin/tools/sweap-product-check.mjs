#!/usr/bin/env node
// sweap-product-check.mjs — the deterministic half of the product check, behind
// `bin/sweap-product-check`. The workflow (workflows/product-check.js) finds,
// verifies and decides; this file writes and lands, so neither the landing order
// nor the note dedupe depends on an agent remembering a rule.
//
//   sweap-product-check milestones          milestone ids and names only (the Tasks stage reads no more)
//   sweap-product-check unpack <dir>        bundle.json -> report.md, status.json, notes.json, tasks.md; notifies
//   sweap-product-check mark <dir> cleaned  record that Cleanup ran
//   sweap-product-check pending             finished checks of this repo with no PR yet (JSON lines)
//   sweap-product-check land <dir>          after the milestone's audit record is on the default branch:
//                                           one PR with the report, tasks.md and the notes (create / update / close)
//   sweap-product-check latest [M]          the newest report for M (or any milestone): path and its Before go-live
//   sweap-product-check status <M>          one line for a notification: ran / live skipped (why) / missing ...
//   sweap-product-check stats               promote / decline counts of product-check notes, with a warning over 10%
//
// The state directory is ${SWEAP_STATE_DIR:-$HOME/.local/state/sweap}/<repo>/product-checks/<M>-<sha7>/,
// where <repo> is the basename of the primary checkout. It outlives the session
// and the scratchpad; the committed report is the record.
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdtempSync, mkdirSync, copyFileSync, rmSync, unlinkSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";
import { tmpdir, homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readConfig, parseFrontmatter, readMilestoneIndex, loadDiscovered, loadDiscoveredArchive, writeDiscovered, archiveDiscovered } from "./sweap-board.lib.mjs";
import { shortName } from "./sweap-board.overview.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const stateRoot = (env = process.env) => env.SWEAP_STATE_DIR || join(env.HOME || homedir(), ".local", "state", "sweap");

// --- pure ---------------------------------------------------------------------

// ONE NOTE PER PROBLEM, NEVER TWO. The key is the dedupe: an open note with the
// key is updated (a dated line: still there, worse, evidence refreshed); a note
// the human already decided (archived: dropped, deliberate, parked, promoted) is
// left decided, unless the problem came back after a fix (regressed); a key in
// an open product-check PR is already on its way. A note is closed only by a
// `close` action, which the workflow emits only when the code at the new commit
// shows the fix.
export function planNoteOps({ open = [], archived = [], openPrKeys = [] }, actions = [], { date = "", sha7 = "" } = {}) {
  const openBy = new Map(open.filter((n) => n.productCheckKey).map((n) => [n.productCheckKey, n]));
  const archBy = new Map();
  for (const n of archived) if (n.productCheckKey) archBy.set(n.productCheckKey, n);   // the last one wins
  const inPr = new Set(openPrKeys);
  const ops = [];
  const seen = new Set();
  for (const a of actions) {
    if (!a || !a.key || a.action === "none") continue;
    if (seen.has(a.key)) { ops.push({ op: "skip", key: a.key, why: "listed twice in one check" }); continue; }
    seen.add(a.key);
    if (a.action === "close") {
      const n = openBy.get(a.key);
      ops.push(n ? { op: "close", key: a.key, file: n.file, resolved: `fixed at ${sha7}: ${a.evidence || "the code shows the fix"}` } : { op: "skip", key: a.key, why: "no open note to close" });
      continue;
    }
    if (a.action !== "gap" && a.action !== "direction") { ops.push({ op: "skip", key: a.key, why: `unknown action ${a.action}` }); continue; }
    if (inPr.has(a.key)) { ops.push({ op: "skip", key: a.key, why: "already in an open product-check PR" }); continue; }
    const n = openBy.get(a.key);
    if (n) {
      const what = a.state === "regressed" ? "back after a fix" : a.worse ? `worse (now ${a.severity})` : "still there";
      ops.push({ op: "update", key: a.key, file: n.file, line: `- ${date} ${sha7}: ${what}. ${a.body}` });
      continue;
    }
    const old = archBy.get(a.key);
    if (old && a.state !== "regressed") {
      const how = old.promotedTo ? `promoted to ${old.promotedTo}` : old.declined ? `decided: ${old.declined}` : old.resolved ? `closed: ${old.resolved}` : "archived";
      ops.push({ op: "skip", key: a.key, why: how });
      continue;
    }
    ops.push({ op: "create", key: a.key, kind: a.action, title: a.title, why: a.body, milestone: a.milestone, from: `product-check ${a.milestone}@${a.sha7}`, review: a.action === "direction" });
  }
  return ops;
}

// How product-check notes ended, from the archive. Not useful = dropped or
// parked: the check raised something nobody wanted. Over ~10% of decided notes
// means the filing rule is too loose (the Tricorder bar).
export function noteStats(archived = [], open = []) {
  const pc = archived.filter((n) => n.productCheckKey);
  const by = (re) => pc.filter((n) => n.declined && re.test(n.declined)).length;
  const s = {
    open: open.filter((n) => n.productCheckKey).length,
    promoted: pc.filter((n) => n.promotedTo).length,
    deliberate: by(/^deliberate/i),
    dropped: by(/^drop/i),
    parked: by(/^parked/i),
    resolved: pc.filter((n) => n.resolved).length,
  };
  s.decided = s.promoted + s.deliberate + s.dropped + s.parked;
  s.not_useful = s.dropped + s.parked;
  s.rate = s.decided ? Math.round((s.not_useful / s.decided) * 100) : 0;
  s.warning = s.decided && s.rate > 10 ? `${s.not_useful} of ${s.decided} decided product-check notes (${s.rate}%) were dropped or parked: the filing rule is too loose for this project; say so in the run summary` : "";
  return s;
}

// The word for a milestone's product check, from its newest status. `null` = no check.
export function checkWord(c) {
  if (!c) return "missing";
  if (!c.finished) return "not finished";
  if (c.status === "no-surface" || c.live === "skipped" && c.live_kind === "no-surface") return "no product surface";
  if (c.live === "ran") return c.status === "partial" ? "ran, an arm was lost" : "ran";
  if (c.live === "partial") return "live partial";
  if (c.live === "degraded") return "live degraded";
  if (c.live === "skipped") return `live skipped${c.live_reason ? ` (${String(c.live_reason).slice(0, 80)})` : ""}`;
  return "ran";
}

// --- reading -------------------------------------------------------------------

const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };

// Every check this repo has, newest per milestone: the committed reports and the
// state directory joined (a finished check whose PR has not merged yet counts).
export function readChecks(projectDir, backlogDir, { root = stateRoot(), repo = basename(resolve(projectDir)) } = {}) {
  const out = new Map();
  const put = (m, c) => { const o = out.get(m); if (!o || String(c.date || "") > String(o.date || "") || (c.date === o.date && c.source === "local")) out.set(m, c); };
  const dir = join(projectDir, backlogDir, "product-checks");
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "tasks.md"); } catch { /* none */ }
  for (const f of files) {
    let fm = null;
    try { fm = parseFrontmatter(readFileSync(join(dir, f), "utf8")).fm; } catch { continue; }
    if (!fm || !fm.milestone) continue;
    const live = String(fm.live || "").split(/\s/)[0];
    const reason = (String(fm.live || "").match(/\((.*)\)\s*$/) || [])[1] || "";
    put(fm.milestone, { milestone: fm.milestone, sha: fm.sha || "", date: fm.date || "", live, live_reason: reason, status: fm.status || "report", finished: true, path: join(backlogDir, "product-checks", f), source: "committed" });
  }
  const sd = join(root, repo, "product-checks");
  let dirs = [];
  try { dirs = readdirSync(sd); } catch { /* none */ }
  for (const d of dirs) {
    const s = readJson(join(sd, d, "status.json"));
    if (!s || !s.milestone) continue;
    put(s.milestone, { ...s, date: s.date || String(s.started || "").slice(0, 10), path: join(sd, d, "report.md"), source: "local" });
  }
  return out;
}

// The "## Before go-live" lines of a report.
export function beforeGoLive(text) {
  const m = String(text).match(/\n## Before go-live\n([\s\S]*?)(\n## |$)/);
  return m ? m[1].split("\n").filter((l) => l.startsWith("- ") && l !== "- none") : [];
}

// --- git and gh ----------------------------------------------------------------

const run = (bin, args, opts = {}) => execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
const tryRun = (bin, args, opts) => { try { return run(bin, args, opts); } catch { return null; } };
const GH = () => process.env.SWEAP_GH || "gh";

function primaryOf(cwd) {
  const common = run("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return dirname(common);
}
function defaultBranch(primary) {
  const s = tryRun("git", ["-C", primary, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  return s ? s.replace(/^origin\//, "") : "main";
}

export function land(dir, { cwd = process.cwd(), now = Date.now(), log = () => {} } = {}) {
  const statusFile = join(dir, "status.json");
  const st = readJson(statusFile);
  if (!st || !st.finished) throw Object.assign(new Error(`no finished check in ${dir}`), { code: 2 });
  if (st.landed_pr) return { pr: st.landed_pr, already: true };
  const primary = primaryOf(cwd);
  const { backlogDir } = readConfig(primary);
  const base = defaultBranch(primary);
  run("git", ["-C", primary, "fetch", "-q", "origin", base]);
  const M = st.milestone, sha7 = st.sha7 || String(st.sha).slice(0, 7);
  // AFTER THE AUDIT RECORD. During audit debt the CI gate reds every PR, so a
  // report PR opened first sits red until the record lands; and the record is
  // what the dedupe against the audit is read from.
  if (st.audit_expected && tryRun("git", ["-C", primary, "cat-file", "-e", `origin/${base}:${backlogDir}audits/${M}.md`]) === null) {
    throw Object.assign(new Error(`waiting for the audit record ${backlogDir}audits/${M}.md on ${base}; land this after it merges`), { code: 3 });
  }
  const branch = `chore/product-check-${M}-${sha7}`;
  const listed = tryRun(GH(), ["pr", "list", "--head", branch, "--state", "open", "--json", "number"], { cwd: primary });
  const already = listed ? (JSON.parse(listed)[0] || {}).number : null;
  if (already) { st.landed_pr = already; writeFileSync(statusFile, JSON.stringify(st, null, 2) + "\n"); return { pr: already, already: true }; }
  // Keys already on their way in another open product-check PR.
  const openPrKeys = [];
  const prs = tryRun(GH(), ["pr", "list", "--state", "open", "--json", "number,headRefName"], { cwd: primary });
  for (const p of prs ? JSON.parse(prs) : []) {
    if (!String(p.headRefName || "").startsWith("chore/product-check-")) continue;
    const d = tryRun(GH(), ["pr", "diff", String(p.number)], { cwd: primary }) || "";
    for (const m of d.matchAll(/^\+product_check_key: *(\S+)/gm)) openPrKeys.push(m[1]);
  }
  const wt = mkdtempSync(join(tmpdir(), "sweap-pc-land-"));
  rmSync(wt, { recursive: true, force: true });
  run("git", ["-C", primary, "worktree", "add", "-q", "-B", branch, wt, `origin/${base}`]);
  try {
    const pcDir = join(wt, backlogDir, "product-checks");
    mkdirSync(pcDir, { recursive: true });
    let name = st.report_name || `${M}-${st.date}.md`;
    const report = readFileSync(join(dir, "report.md"), "utf8");
    if (existsSync(join(pcDir, name)) && readFileSync(join(pcDir, name), "utf8") !== report) name = name.replace(/\.md$/, `-${sha7}.md`);
    writeFileSync(join(pcDir, name), report);
    if (existsSync(join(dir, "tasks.md"))) copyFileSync(join(dir, "tasks.md"), join(pcDir, "tasks.md"));
    const actions = readJson(join(dir, "notes.json")) || [];
    const ops = planNoteOps({ open: loadDiscovered(wt, backlogDir), archived: loadDiscoveredArchive(wt, backlogDir), openPrKeys }, actions, { date: st.date, sha7 });
    const done = applyNoteOps(wt, backlogDir, ops, now);
    run("git", ["-C", wt, "add", "-A", "--", backlogDir]);
    const n = done.filter((o) => o.op === "create").length;
    const title = `chore(backlog): product check ${M} — ${n} note(s)`;
    run("git", ["-C", wt, "-c", "user.useConfigOnly=false", "commit", "-q", "-m", title, "-m", `Report ${backlogDir}product-checks/${name}, commit ${st.sha}. Live arm: ${st.live}${st.live_reason ? ` (${st.live_reason})` : ""}.`]);
    run("git", ["-C", wt, "push", "-q", "-u", "origin", branch]);
    const body = [
      `Product check of ${M} at ${st.sha}: report \`${backlogDir}product-checks/${name}\`.`,
      "",
      `Live arm: ${st.live}${st.live_reason ? ` (${st.live_reason})` : ""}. Status: ${st.status}.`,
      "",
      "Notes:",
      ...(done.length ? done.map((o) => `- ${o.op} ${o.key}${o.why ? ` (${o.why})` : ""}`) : ["- none"]),
      "",
      "A backlog-only PR: it rides the roadmap-only CI lane. Direction notes carry `review: required` and are listed at every kickoff until the human decides them.",
    ].join("\n");
    const url = run(GH(), ["pr", "create", "--base", base, "--head", branch, "--title", title, "--body", body], { cwd: wt });
    const pr = Number((url.match(/\/pull\/(\d+)/) || url.match(/(\d+)\s*$/) || [])[1]) || null;
    st.landed_pr = pr;
    st.landed_ops = done.map((o) => ({ op: o.op, key: o.key, why: o.why || "" }));
    writeFileSync(statusFile, JSON.stringify(st, null, 2) + "\n");
    log(`opened PR ${pr} on ${branch}`);
    return { pr, branch, ops: done };
  } finally {
    tryRun("git", ["-C", primary, "worktree", "remove", "--force", wt]);
  }
}

export function applyNoteOps(projectDir, backlogDir, ops, now) {
  for (const o of ops) {
    if (o.op === "create") {
      const extra = { product_check_key: o.key, ...(o.review ? { review: "required" } : {}) };
      o.file = writeDiscovered(projectDir, backlogDir, { title: o.title, kind: o.kind, why: o.why, from: o.from, by: "sweap:product-check-workflow (unattended)", milestone: o.milestone, now, extra }).file;
    } else if (o.op === "update") {
      const f = join(projectDir, backlogDir, "discovered", o.file);
      const text = readFileSync(f, "utf8");
      writeFileSync(f, text.replace(/\s*$/, "\n") + (/\n## Seen again\n/.test(text) ? "" : "\n## Seen again\n\n") + o.line + "\n");
    } else if (o.op === "close") {
      archiveDiscovered(projectDir, backlogDir, o.file, { resolved: o.resolved });
    }
  }
  return ops;
}

// --- the CLI ---------------------------------------------------------------------

function repoOfDir(dir) { return basename(dirname(dirname(resolve(dir)))); }

function notify(dir, st) {
  if (!st || !st.notify) return;
  const lib = join(HERE, "..", "hooks", "lib-notify.sh");
  tryRun("bash", ["-c", '. "$1" 2>/dev/null && sweap_notify "$2" "$3" "$4"', "_", lib, join("/", repoOfDir(dir)), `product check ${st.milestone}`, st.notify]);
}

export function unpack(dir) {
  const b = readJson(join(dir, "bundle.json"));
  if (!b || typeof b !== "object" || !b.status || typeof b.report !== "string") throw Object.assign(new Error(`${dir}/bundle.json is missing or not the bundle the workflow wrote`), { code: 2 });
  const st = b.status;
  // The counts in status.json and the report frontmatter come from the same
  // script; a mismatch means the bundle was retyped, not copied.
  const fm = parseFrontmatter(b.report).fm || {};
  for (const k of ["introduced", "regressed", "fixed", "questions"]) {
    if (st.counts && fm[k] !== undefined && String(st.counts[k]) !== String(fm[k])) throw Object.assign(new Error(`bundle.json was not copied verbatim: status counts.${k}=${st.counts[k]} but the report says ${fm[k]}`), { code: 2 });
  }
  writeFileSync(join(dir, "report.md"), b.report);
  writeFileSync(join(dir, "notes.json"), JSON.stringify(b.notes || [], null, 2) + "\n");
  if (b.tasks_md) writeFileSync(join(dir, "tasks.md"), b.tasks_md);
  const prior = readJson(join(dir, "status.json")) || {};
  writeFileSync(join(dir, "status.json"), JSON.stringify({ ...prior, ...st, finished: true }, null, 2) + "\n");
  unlinkSync(join(dir, "bundle.json"));
  notify(dir, st);
  return join(dir, "report.md");
}

async function main(argv) {
  const [sub, ...rest] = argv;
  const cwd = process.cwd();
  switch (sub) {
    case "milestones": {
      const { backlogFile } = readConfig(cwd);
      for (const m of readMilestoneIndex(cwd, backlogFile)) console.log(`${m.id} — ${shortName(m.goal, m.id)}`);
      return 0;
    }
    case "unpack": console.log(`written ${unpack(rest[0])}`); return 0;
    case "mark": {
      const f = join(rest[0], "status.json");
      const st = readJson(f) || {};
      st[rest[1] || "cleaned"] = true;
      writeFileSync(f, JSON.stringify(st, null, 2) + "\n");
      return 0;
    }
    case "pending": {
      const repo = basename(primaryOf(cwd));
      const sd = join(stateRoot(), repo, "product-checks");
      let dirs = [];
      try { dirs = readdirSync(sd); } catch { /* none */ }
      for (const d of dirs.sort()) {
        const st = readJson(join(sd, d, "status.json"));
        if (st && st.finished && !st.landed_pr) console.log(JSON.stringify({ dir: join(sd, d), milestone: st.milestone, sha7: st.sha7, audit_expected: !!st.audit_expected }));
      }
      return 0;
    }
    case "land": {
      const r = land(rest[0], { cwd, log: (m) => process.stderr.write(m + "\n") });
      console.log(r.pr ?? "");
      return 0;
    }
    case "latest": {
      const primary = primaryOf(cwd);
      const { backlogDir } = readConfig(primary);
      const all = [...readChecks(primary, backlogDir).values()].filter((c) => !rest[0] || c.milestone === rest[0]).filter((c) => c.finished);
      all.sort((a, b) => String(b.date).localeCompare(String(a.date)));
      const c = all[0];
      if (!c) { console.log("no product check report"); return 0; }
      const abs = c.source === "committed" ? join(primary, c.path) : c.path;
      console.log(abs);
      let text = "";
      try { text = readFileSync(abs, "utf8"); } catch { /* listed only */ }
      const lines = beforeGoLive(text);
      console.log(lines.length ? `Before go-live:\n${lines.join("\n")}` : "Before go-live: nothing listed");
      return 0;
    }
    case "status": {
      const primary = primaryOf(cwd);
      const { backlogDir } = readConfig(primary);
      const c = readChecks(primary, backlogDir).get(rest[0]);
      console.log(`product check: ${checkWord(c)}${c && c.finished ? `, report ${c.path}` : ""}`);
      return 0;
    }
    case "stats": {
      const { backlogDir } = readConfig(cwd);
      console.log(JSON.stringify(noteStats(loadDiscoveredArchive(cwd, backlogDir), loadDiscovered(cwd, backlogDir))));
      return 0;
    }
    default:
      process.stderr.write("usage: sweap-product-check milestones | unpack <dir> | mark <dir> cleaned | pending | land <dir> | latest [M] | status <M> | stats\n");
      return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stderr.write(`sweap-product-check: ${e && e.message ? e.message : e}\n`); process.exit(e && e.code ? e.code : 1); });
}
