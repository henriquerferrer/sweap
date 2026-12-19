#!/usr/bin/env node
// sweap-product-check.mjs — the deterministic half of the product check, behind
// `bin/sweap-product-check`. The workflow (workflows/product-check.js) finds,
// verifies and decides; this file writes and lands, so neither the landing order
// nor the note dedupe depends on an agent remembering a rule.
//
//   sweap-product-check milestones          milestone ids and names only (the Tasks stage reads no more)
//   sweap-product-check begin <dir> <M> <sha> <audit_expected> [--recheck]
//                                           claim a check (exit 4 while another attempt runs)
//   sweap-product-check record <dir> pid|drop ...   the live arm records what it creates
//   sweap-product-check sweep <dir> | sweep-all <state> --except <dir>
//                                           stop recorded pids that are still theirs, run drops once, delete trees
//   sweap-product-check unpack <dir> <digest>  bundle.json -> report.md, status.json, notes.json, tasks.md; notifies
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
import { readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, mkdtempSync, mkdirSync, copyFileSync, rmSync, unlinkSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";
import { tmpdir, homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readConfig, parseFrontmatter, readMilestoneIndex, loadDiscovered, loadDiscoveredArchive, writeDiscovered, archiveDiscovered } from "./sweap-board.lib.mjs";
import { shortName, checkWord } from "./sweap-board.overview.mjs";
export { checkWord };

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
const normTitle = (t) => String(t || "").toLowerCase().replace(/^is this deliberate\?\s*/, "").replace(/[^a-z0-9]+/g, " ").trim();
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
    // Last line of defence when a key could not be carried (a diff that failed,
    // a ledger read wrong): an open product-check note with the same title is the
    // same problem, so it is updated, not doubled.
    const twin = open.find((x) => x.productCheckKey && normTitle(x.title) === normTitle(a.title));
    if (twin) { ops.push({ op: "update", key: a.key, file: twin.file, line: `- ${date} ${sha7}: seen again (as ${a.key}). ${a.body}` }); continue; }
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
    // THE HUMAN'S TASK LIST WINS. The check started from the committed tasks.md
    // (its blob is in status.json); if that file changed on the default branch
    // since, a human edited it, and this check's copy is not written over it.
    if (existsSync(join(dir, "tasks.md"))) {
      const now = tryRun("git", ["-C", primary, "rev-parse", `origin/${base}:${backlogDir}product-checks/tasks.md`]) || "";
      if (now && now !== (st.tasks_blob || "")) log(`tasks.md changed on ${base} since this check read it: the human's copy is kept`);
      else copyFileSync(join(dir, "tasks.md"), join(pcDir, "tasks.md"));
    }
    const actions = readJson(join(dir, "notes.json")) || [];
    const ops = planNoteOps({ open: loadDiscovered(wt, backlogDir), archived: loadDiscoveredArchive(wt, backlogDir), openPrKeys }, actions, { date: st.date, sha7 });
    const done = applyNoteOps(wt, backlogDir, ops, now);
    run("git", ["-C", wt, "add", "-A", "--", backlogDir]);
    const n = done.filter((o) => o.op === "create").length;
    const title = `chore(backlog): product check ${M} — ${n} note(s)`;
    run("git", ["-C", wt, "-c", "user.useConfigOnly=false", "commit", "-q", "-m", title, "-m", `Report ${backlogDir}product-checks/${name}, commit ${st.sha}. Live arm: ${st.live}${st.live_reason ? ` (${st.live_reason})` : ""}.`]);
    // A retry after a push whose PR never opened: the branch is this check's own,
    // so overwrite what an earlier attempt pushed, but only that.
    const remote = tryRun("git", ["-C", primary, "ls-remote", "--heads", "origin", branch]) || "";
    const theirs = (remote.split(/\s+/)[0] || "").trim();
    run("git", ["-C", wt, "push", "-q", "-u", ...(theirs ? [`--force-with-lease=${branch}:${theirs}`] : []), "origin", branch]);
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

// The same digest as the workflow's digestOf (cyrb53 over the JSON text). A test
// extracts the workflow's copy and checks the two agree.
export const digestOf = (str) => {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}:${str.length}`;
};

// The bundle is the workflow's JSON.stringify output, copied by an agent. Parsing
// and re-stringifying a verbatim copy gives the same text, so its digest must be
// the one the workflow put in the agent's prompt; anything else was retyped.
export function unpack(dir, digest) {
  const b = readJson(join(dir, "bundle.json"));
  if (!b || typeof b !== "object" || !b.status || typeof b.report !== "string") throw Object.assign(new Error(`${dir}/bundle.json is missing or not the bundle the workflow wrote`), { code: 2 });
  if (!digest) throw Object.assign(new Error("unpack needs the digest the workflow gave: sweap-product-check unpack <dir> <digest>"), { code: 2 });
  const got = digestOf(JSON.stringify(b));
  if (got !== digest) throw Object.assign(new Error(`bundle.json does not match the digest the workflow gave (${got}, wanted ${digest}): it was not copied verbatim; write it again`), { code: 2 });
  const st = b.status;
  writeFileSync(join(dir, "report.md"), b.report);
  writeFileSync(join(dir, "notes.json"), JSON.stringify(b.notes || [], null, 2) + "\n");
  if (b.tasks_md) writeFileSync(join(dir, "tasks.md"), b.tasks_md);
  const prior = readJson(join(dir, "status.json")) || {};
  writeFileSync(join(dir, "status.json"), JSON.stringify({ ...prior, ...st, finished: true }, null, 2) + "\n");
  unlinkSync(join(dir, "bundle.json"));
  notify(dir, st);
  return join(dir, "report.md");
}

// --- the live arm's resources, and the sweep ------------------------------------
// The live arm records each thing it creates, the moment it creates it:
//   pid <pid> <a word from its command line>
//   drop <absolute dir> <the project's drop command>
// A sweep stops a recorded pid only while `ps` still shows that word in its
// command line (a reused pid is someone else's), runs each drop once, deletes the
// tree, and marks the directory cleaned, so nothing is ever replayed.
const RUNNING_FOR_MS = 3 * 3600 * 1000;
export function recordResource(dir, kind, rest) {
  mkdirSync(join(dir, "live"), { recursive: true });
  if (kind === "pid") {
    const [pid, ...word] = rest;
    if (!/^\d+$/.test(String(pid)) || !word.join(" ").trim()) throw Object.assign(new Error("record <dir> pid <pid> <a word from its command line>"), { code: 2 });
    appendFileSync(join(dir, "live", "resources"), `pid ${pid} ${word.join(" ").trim()}\n`);
  } else if (kind === "drop") {
    const [cwd, ...cmd] = rest;
    if (!cwd || !cwd.startsWith("/") || !cmd.join(" ").trim()) throw Object.assign(new Error("record <dir> drop <absolute dir> <command>"), { code: 2 });
    appendFileSync(join(dir, "live", "resources"), `drop ${cwd} ${cmd.join(" ").trim()}\n`);
  } else throw Object.assign(new Error("record <dir> pid|drop ..."), { code: 2 });
}
const psCommand = (pid) => tryRun("ps", ["-p", String(pid), "-o", "command="]);
export function sweep(dir, { keepTree = false, ps = psCommand, kill = (pid) => process.kill(pid, "SIGTERM"), sh = (cwd, cmd) => run("bash", ["-c", cmd], { cwd }) } = {}) {
  const out = [];
  let lines = [];
  try { lines = readFileSync(join(dir, "live", "resources"), "utf8").split("\n").filter(Boolean); } catch { /* none recorded */ }
  const done = new Set();
  try { for (const l of readFileSync(join(dir, "live", "resources.done"), "utf8").split("\n")) if (l) done.add(l); } catch { /* none */ }
  for (const l of lines) {
    if (done.has(l)) continue;
    const m = l.match(/^pid (\d+) (.+)$/), d = l.match(/^drop (\/\S*) (.+)$/);
    if (m) {
      const cmd = ps(Number(m[1]));
      if (cmd && cmd.includes(m[2])) { try { kill(Number(m[1])); out.push(`stopped pid ${m[1]}`); } catch (e) { out.push(`could not stop pid ${m[1]}: ${e.message}`); } }
      else out.push(`pid ${m[1]} is gone or is another program now: left alone`);
    } else if (d) {
      if (!existsSync(d[1])) { out.push(`not dropped (its directory is gone): ${d[2]}`); continue; }
      try { sh(d[1], d[2]); out.push(`dropped: ${d[2]}`); } catch (e) { out.push(`drop failed: ${d[2]}: ${String(e.message).split("\n")[0]}`); continue; }
    } else { out.push(`ignored a line it does not know: ${l}`); continue; }
    appendFileSync(join(dir, "live", "resources.done"), l + "\n");
  }
  if (!keepTree) {
    rmSync(join(dir, "tree"), { recursive: true, force: true });
    const st = readJson(join(dir, "status.json")) || {};
    writeFileSync(join(dir, "status.json"), JSON.stringify({ ...st, cleaned: true }, null, 2) + "\n");
    out.push(`removed ${join(dir, "tree")}`);
  }
  return out;
}
// A check that has not finished and started under 3 hours ago may still be
// running (the longest measured check took 50 minutes): it is left alone.
const alive = (st, now) => st && !st.finished && st.started && now - Date.parse(st.started) < RUNNING_FOR_MS;
export function sweepAll(root, { except = "", now = Date.now(), ...opts } = {}) {
  const out = [];
  let dirs = [];
  try { dirs = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return out; }
  for (const d of dirs.sort()) {
    const dir = join(root, d);
    if (resolve(dir) === resolve(except || "/nonexistent")) continue;
    const st = readJson(join(dir, "status.json"));
    if (st && st.cleaned) continue;
    if (alive(st, now)) { out.push(`${d}: still running (started ${st.started}), left alone`); continue; }
    for (const l of sweep(dir, opts)) out.push(`${d}: ${l}`);
  }
  return out;
}
// Claim (milestone, sha) for this attempt. Exit 4 when another attempt of the same
// check is under way, so a fresh launch never tears down a live one.
export function begin(dir, { milestone, sha, auditExpected, recheck = false, now = Date.now(), ...opts } = {}) {
  const st = readJson(join(dir, "status.json"));
  if (alive(st, now)) throw Object.assign(new Error(`a check of ${st.milestone} at ${String(st.sha).slice(0, 7)} started ${st.started} and has not finished`), { code: 4 });
  if (st && st.finished && !recheck) throw Object.assign(new Error(`${dir} already holds a finished check; pass --recheck to run it again`), { code: 5 });
  const out = st ? sweep(dir, opts) : [];
  if (recheck) for (const f of ["report.md", "notes.json", "tasks.md", "bundle.json"]) rmSync(join(dir, f), { force: true });
  rmSync(join(dir, "live", "resources"), { force: true });
  rmSync(join(dir, "live", "resources.done"), { force: true });
  mkdirSync(join(dir, "live"), { recursive: true });
  writeFileSync(join(dir, "status.json"), JSON.stringify({ milestone, sha, started: new Date(now).toISOString(), finished: false, audit_expected: auditExpected }, null, 2) + "\n");
  return out;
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
    case "unpack": console.log(`written ${unpack(rest[0], rest[1])}`); return 0;
    case "record": recordResource(rest[0], rest[1], rest.slice(2)); return 0;
    case "sweep": for (const l of sweep(rest[0], { keepTree: rest.includes("--keep-tree") })) console.log(l); return 0;
    case "sweep-all": {
      const i = rest.indexOf("--except");
      for (const l of sweepAll(rest[0], { except: i >= 0 ? rest[i + 1] : "" })) console.log(l);
      return 0;
    }
    case "begin": {
      const [dir, milestone, sha, expected] = rest;
      for (const l of begin(dir, { milestone, sha, auditExpected: expected === "true", recheck: rest.includes("--recheck") })) console.log(l);
      console.log(`claimed ${dir}`);
      return 0;
    }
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
      process.stderr.write("usage: sweap-product-check milestones | begin <dir> <M> <sha> <audit_expected> [--recheck] | record <dir> pid|drop ... | sweep <dir> [--keep-tree] | sweep-all <state> --except <dir> | unpack <dir> <digest> | mark <dir> cleaned | pending | land <dir> | latest [M] | status <M> | stats\n");
      return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stderr.write(`sweap-product-check: ${e && e.message ? e.message : e}\n`); process.exit(e && e.code ? e.code : 1); });
}
