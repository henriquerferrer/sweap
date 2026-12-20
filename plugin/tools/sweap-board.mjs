#!/usr/bin/env node
// sweap-board.mjs — loopback-only viewer server + CLI, read-only against all
// pipeline state (item files, git worktree list, gh pr list, the board
// annotation file). In the project its ONLY write is create-only idea capture:
// POST /ideas creates new files under <backlogDir>ideas/; it never modifies or
// deletes anything there, and never mutates the board or invokes the pipeline.
// Outside it, POST /phone writes or removes one settings file of the owner's,
// ~/.config/sweap/phone, when they turn phone alerts on or off.
import http from "node:http";
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildState, readConfig, writeIdea, loadItems, deriveBacklog, readMilestoneIndex, auditVerdict } from "./sweap-board.lib.mjs";
import { phoneState, turnOn, turnOff, sendTest } from "./sweap-phone.mjs";
import { readChecks } from "./sweap-product-check.mjs";
import { buildOverview, readRecords, readBaseline, gitFacts, overviewText, headline, subline, auditWords, followupWords, asOfWords, mergedWords, checkWords, selfWords } from "./sweap-board.overview.mjs";
import { renderPage } from "./sweap-board.page.mjs";

const run = (cmd, cwd, opts = {}) => (args) => new Promise((resolve) => {
  execFile(cmd, args, { cwd, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout) => resolve({ stdout: stdout || "", code: err ? (err.code || 1) : 0 }));
});

// Loopback-only guard for the write routes and the phone settings (the alert name
// is a secret): accepts Host 127.0.0.1|localhost
// (any port) and, when present, an Origin whose host is likewise loopback —
// blocks CSRF/DNS-rebinding from a page loaded on some other origin.
const localHost = (h) => /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(String(h || ""));
function fromThisMachine(req) {
  if (!localHost(req.headers.host)) return false;
  if (!req.headers.origin) return true;
  try { return localHost(new URL(req.headers.origin).host); } catch { return false; }
}
// The body of a small JSON post, or an answer already sent and no call.
function readJson(req, res, then) {
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (c) => { raw += c; if (raw.length > 64 * 1024) { res.writeHead(413); res.end("too large"); req.destroy(); } });
  req.on("end", () => {
    if (res.writableEnded) return;
    let parsed;
    try { parsed = JSON.parse(raw || "{}"); } catch { res.writeHead(400); return res.end("invalid JSON"); }
    then(parsed || {});
  });
}

// The audit verdict for the running-milestone card. Prefers the repo's VENDORED
// gate when it exists, exactly like /sweap:milestone's and /sweap:roadmap's pre-flights do:
// the vendored copy is what CI runs, and the plugin path can be a stale cache
// build. `--check` is read-only against the repo (its only write is a mktemp dir
// it removes), so this stays inside the board's read-only mandate.
// It is slow on a project with history (23-38 s on consumer A, 2026-12, and over a
// minute while its CI runs on the same machine; the old 10 s limit killed every
// run and the page said "did not run" for good), so
// it runs behind the page (backgroundAudit) with a limit that only catches a
// hang. In its own process group: killing just bash leaves its git child alive.
export function auditRunner(projectDir, { timeoutMs = 300000, script = null } = {}) {
  const vendored = join(projectDir, ".github", "scripts", "audit-gate.sh");
  const live = new Set();
  const kill = (child) => { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } } };
  const runOnce = () => new Promise((resolve) => {
    const gate = script || (existsSync(vendored) ? vendored : fileURLToPath(new URL("../hooks/audit-gate.sh", import.meta.url)));
    const child = spawn("bash", [gate, "--check"], { cwd: projectDir, detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "", killed = false, settled = false;
    live.add(child);
    const timer = setTimeout(() => { killed = true; kill(child); }, timeoutMs);
    const end = (code) => { if (settled) return; settled = true; clearTimeout(timer); live.delete(child); resolve({ stdout, code: code == null ? 1 : code, killed }); };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => { if (stdout.length < 8 * 1024 * 1024) stdout += c; });
    child.on("error", () => end(1));
    child.on("close", end);
  });
  runOnce.stop = () => { for (const c of live) kill(c); };
  return runOnce;
}

// One audit check at a time, behind the page: a poll gets the last answer (or
// "pending") at once and never waits. It runs again only when something the gate
// reads has moved, so a page left open costs nothing and a check that was
// stopped is not started over and over.
export function backgroundAudit(audit, keyOf, now = Date.now) {
  let last = null, lastKey = null, running = false;
  const peek = async () => {
    const key = await keyOf();
    if (!running && key !== lastKey) {
      running = true;
      Promise.resolve().then(audit).catch(() => ({ stdout: "", code: 1 }))
        .then((r) => { last = { ...r, at: now() }; lastKey = key; running = false; });
    }
    return last ? { ...last, stale: key !== lastKey } : { pending: true };
  };
  peek.stop = () => { if (audit.stop) audit.stop(); };
  return peek;
}

// What the gate's verdict depends on: the commit, the remote's default branch
// (the gate reads it, so a fetch alone can change the answer), and the files.
export function auditKey(projectDir, git) {
  return async () => {
    const refs = [];
    for (const args of [["rev-parse", "HEAD"], ["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"]]) {
      try { refs.push((await git(args)).stdout); } catch { refs.push(""); }
    }
    const { backlogDir } = readConfig(projectDir);
    const stamp = (p) => { try { const s = statSync(p); return `${s.mtimeMs}:${s.size}`; } catch { return "-"; } };
    const files = [join(projectDir, "CLAUDE.md")];
    for (const d of [join(projectDir, backlogDir), join(projectDir, backlogDir, "audits")]) {
      try { for (const f of readdirSync(d)) if (f.endsWith(".md")) files.push(join(d, f)); } catch { /* absent */ }
    }
    return refs.join("|") + files.map((f) => f + stamp(f)).join("|");
  };
}

// The Overview: the same facts for the page and for `--summary`.
export async function projectOverview(projectDir, { git, audit = null, headCache = new Map() }) {
  const { backlogFile, backlogDir } = readConfig(projectDir);
  const records = readRecords(projectDir, backlogDir);
  const facts = await gitFacts(git, records, backlogDir, headCache);
  let checks = null;
  try { checks = readChecks(projectDir, backlogDir); } catch { /* listed without the product check */ }
  return buildOverview({
    items: loadItems(projectDir, backlogDir), index: readMilestoneIndex(projectDir, backlogFile),
    records, baseline: readBaseline(projectDir), facts, audit, checks,
  });
}

// The page draws sentences, it does not write them: one wording for both readers.
function overviewForPage(o) {
  return { ...o, headline: headline(o), subline: subline(o), asOfWords: asOfWords(o), checkWords: checkWords(o), selfWords: o.launch && !o.launch.done ? selfWords(o) : null, rows: o.rows.map((r) => ({ ...r, auditWords: auditWords(r), followupWords: followupWords(r), mergedWords: mergedWords(r) })) };
}

// Roadmap changes stranded on branches. One implementation for three readers
// (this board, post-merge-cleanup.sh, the stop path): hooks/stranded-roadmap.sh.
// Read-only against the repo — it fetches nothing and only diffs refs that are
// already local. Timed out rather than left to hang: a wedged subprocess would
// stall every /state.json poll behind it.
export function strandedRunner(projectDir, sh = run("bash", projectDir, { timeout: 10000 })) {
  return () => sh([fileURLToPath(new URL("../hooks/stranded-roadmap.sh", import.meta.url))]);
}

export function createServer({ projectDir, git = run("git", projectDir, { timeout: 10000 }), gh = run("gh", projectDir), audit = auditRunner(projectDir), stranded = strandedRunner(projectDir), ghCacheMs = 15000, strandedCacheMs = 15000, home = homedir(), phoneTest = sendTest }) {
  let ghCache = { key: null, at: 0, promise: null };
  const cachedGh = (args) => {
    const key = JSON.stringify(args); const now = Date.now();
    if (ghCache.key !== key || !ghCache.promise || now - ghCache.at > ghCacheMs) { ghCache = { key, at: now, promise: gh(args) }; }
    return ghCache.promise;
  };
  const peekAudit = backgroundAudit(audit, auditKey(projectDir, git));
  const headCache = new Map();
  let strandedCache = { at: 0, promise: null };
  const cachedStranded = () => {
    const now = Date.now();
    if (!strandedCache.promise || now - strandedCache.at > strandedCacheMs) strandedCache = { at: now, promise: Promise.resolve().then(stranded) };
    return strandedCache.promise;
  };
  const PAGE = renderPage();
  const srv = http.createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/ideas") {
      if (!fromThisMachine(req)) { res.writeHead(403); return res.end("forbidden"); }
      return readJson(req, res, (parsed) => {
        try {
          const { backlogDir } = readConfig(projectDir);
          const { file } = writeIdea(projectDir, backlogDir, { title: parsed.title, body: parsed.body, now: Date.now() });
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ file }));
        } catch (e) {
          res.writeHead(/title required/.test(e.message) ? 400 : 500);
          res.end("error: " + e.message);
        }
      });
    }
    if (req.url === "/phone" && (req.method === "GET" || req.method === "POST")) {
      if (!fromThisMachine(req)) { res.writeHead(403); return res.end("forbidden"); }
      const answer = (code, body) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
      if (req.method === "GET") return answer(200, phoneState(home));
      return readJson(req, res, async ({ action, name }) => {
        try {
          if (action === "on") return answer(200, turnOn(home, name));
          if (action === "off") return answer(200, turnOff(home));
          if (action === "test") return answer(200, { sent: await phoneTest(home) });
          answer(400, { error: "unknown action" });
        } catch (e) { answer(400, { error: e.message }); }
      });
    }
    if (req.method !== "GET") { res.writeHead(405); return res.end("read-only"); }
    try {
      if (req.url === "/" || req.url.startsWith("/index")) { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return res.end(PAGE); }
      if (req.url.startsWith("/state.json")) {
        const seen = await peekAudit();   // once, so both tabs describe the same check
        const state = await buildState(projectDir, { git, gh: cachedGh, audit: async () => seen, stranded: cachedStranded, now: Date.now() });
        // A bug here must not take the Run tab down with it.
        try { state.overview = overviewForPage(await projectOverview(projectDir, { git, audit: auditVerdict(seen), headCache })); }
        catch (e) { state.overview = { error: e.message }; }
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        return res.end(JSON.stringify(state));
      }
      res.writeHead(404); res.end("not found");
    } catch (e) { res.writeHead(500); res.end("error: " + e.message); }
  });
  srv.on("close", peekAudit.stop);
  srv.stopAudit = peekAudit.stop;
  return srv;
}

function parseArgs(argv) {
  const a = { port: 7878, open: true, projectDir: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--port") a.port = parseInt(argv[++i], 10);
    else if (v === "--no-open") a.open = false;
    else if (v === "--project") a.projectDir = argv[++i];
    else if (v === "--summary") a.summary = true;
  }
  return a;
}

async function listenWithFallback(srv, port, host, tries = 10) {
  for (let p = port; p < port + tries; p++) {
    const ok = await new Promise((resolve, reject) => {
      const onErr = (e) => { if (e.code === "EADDRINUSE") resolve(false); else reject(e); };
      srv.once("error", onErr);
      srv.listen(p, host, () => { srv.removeListener("error", onErr); resolve(true); });
    });
    if (ok) return p;
  }
  throw new Error(`no free port in ${port}..${port + tries}`);
}

function openBrowser(url) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  execFile(cmd, [url], () => {});
}

// `frontier`: the runnable todo items in drain order, as JSON on stdout — the
// same derivation the board renders (deriveBacklog: status todo, every
// depends_on satisfied, follow-ups first, then numeric order). It exists so
// the `/sweap:run` workflow picks items from the item files, deterministically,
// instead of from a model's reading of the "What to pick" rule; the workflow
// re-runs it before every item because a merge changes what is runnable.
// Read-only, like everything else here.
export function frontierReport(projectDir) {
  const cfg = readConfig(projectDir);
  const items = loadItems(projectDir, cfg.backlogDir);
  const { frontier } = deriveBacklog(items);
  return {
    backlogDir: cfg.backlogDir,
    frontier: frontier.map((i) => ({
      id: i.id, title: i.title, followupOf: i.followupOf, dependsOn: i.dependsOn,
      reviewDimensions: i.reviewDimensions, lane: i.lane, file: i.file,
      // A todo item may still carry `blocked:` — the ANSWERED question that
      // /sweap:unblock left in place. It is runnable; a reader that treats the key as
      // "blocked" skips the first item of a drain (a consumer's FP.2, 2026-09-22).
      answeredQuestion: i.blocked || null,
    })),
    malformed: items.filter((i) => i.malformed).map((i) => i.file),
  };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain && process.argv[2] === "frontier") {
  const args = parseArgs(process.argv.slice(3));
  process.stdout.write(JSON.stringify(frontierReport(args.projectDir), null, 2) + "\n");
} else if (isMain && process.argv.includes("--summary")) {
  const args = parseArgs(process.argv.slice(2));
  const git = run("git", args.projectDir, { timeout: 10000 });
  process.stdout.write(overviewText(await projectOverview(args.projectDir, { git }), basename(args.projectDir)) + "\n");
} else if (isMain) {
  const args = parseArgs(process.argv.slice(2).filter((a) => a !== "serve"));
  const srv = createServer({ projectDir: args.projectDir });
  let port;
  try { port = await listenWithFallback(srv, args.port, "127.0.0.1"); }
  catch (e) { process.stderr.write(`sweap-board: cannot start — ${e.message}\n`); process.exit(1); }
  const url = `http://127.0.0.1:${port}/`;
  process.stdout.write(`sweap-board: ${url}  (project: ${args.projectDir})\nread-only (writes only new idea files under the roadmap ideas/ inbox, and your phone alert setting) — Ctrl-C to stop\n`);
  // The audit check runs in its own process group, so it outlives a Ctrl-C
  // unless it is stopped here. (A SIGKILL cannot be caught: the check then runs
  // out its own time, and it only reads.)
  process.on("exit", srv.stopAudit);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) process.on(sig, () => process.exit(0));
  if (args.open) openBrowser(url);
}
