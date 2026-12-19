// sweap-board.overview.mjs — "where does this project stand?", derived from the
// item files, the roadmap index, the audit records and local git. Pure except
// for readRecords/readBaseline (file reads) and gitFacts (an injected runner).
//
// Every sentence this builds is read by a human deciding whether to launch, so
// the rule throughout is: say only what was read, and give "not known" a word of
// its own. `done` means MERGED here, nothing more. sweap does not track deploys,
// so nothing below ever says launched, live or ready.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter, parseList, milestoneOf, isUnblocked, compareItems } from "./sweap-board.lib.mjs";

// The index's goal line opens with a name and goes on for a paragraph; the name
// is what comes before the first bracket, colon, semicolon or sentence end.
export function shortName(goal, id) {
  const name = String(goal || "").split(/\s\(|[:;]\s|\.\s/)[0].trim().replace(/[.,:;]$/, "");
  return name || id;
}

// Follow-ups live in families of their own (FQ, DV, ...) whose codes mean
// nothing to a reader. Each is placed under the milestone it came from by
// walking followup_of. A family may name itself (a follow-up of a follow-up of
// the same family): that edge says nothing and is ignored. Whatever cannot be
// placed is returned, never dropped.
const looksLikeItem = (id) => /\.\d+$/.test(id);   // with `backlog.dir: ./`, CLAUDE.md and README.md sit beside the items

export function rollUp(items) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const groups = new Map();
  for (const i of items) { const m = milestoneOf(i.id); if (!groups.has(m)) groups.set(m, []); groups.get(m).push(i); }
  const isMilestone = (m) => (groups.get(m) || []).some((i) => !i.followupOf);
  const rootOf = (item) => {
    if (!item.followupOf) return milestoneOf(item.id);
    let at = item.followupOf;
    const seen = new Set();
    while (!seen.has(at)) {
      seen.add(at);
      if (byId.has(at)) { const x = byId.get(at); at = x.followupOf || milestoneOf(at); if (!x.followupOf) return at; continue; }
      if (isMilestone(at)) return at;
      const parents = [...new Set((groups.get(at) || []).map((x) => x.followupOf))].filter((p) => p && p !== at);
      if (parents.length !== 1) return null;
      at = parents[0];
    }
    return null;
  };
  const rows = new Map();
  const unplaced = [];
  for (const i of items) {
    if (i.malformed) { if (looksLikeItem(i.id)) unplaced.push(i.id); continue; }
    const r = rootOf(i);
    if (!r) { unplaced.push(i.id); continue; }
    if (!rows.has(r)) rows.set(r, { own: [], followups: [] });
    rows.get(r)[i.followupOf ? "followups" : "own"].push(i);
  }
  return { rows, unplaced };
}

export function readRecords(projectDir, backlogDir) {
  const dir = join(projectDir, backlogDir, "audits");
  let files;
  try { files = readdirSync(dir).filter((f) => f.endsWith(".md")); } catch { return []; }
  return files.map((f) => {
    let fm = null;
    try { fm = parseFrontmatter(readFileSync(join(dir, f), "utf8")).fm; } catch { /* listed, unreadable */ }
    const head = fm && /^[0-9a-f]{7,40}$/i.test(fm.range_head || "") ? fm.range_head : null;
    // `product_check: expected` is stamped by the audit workflow since 0.53.0: only
    // a milestone audited from then on is owed a product check.
    return { milestone: f.replace(/\.md$/, ""), rangeHead: head, productCheck: (fm && fm.product_check) || null };
  });
}

// Milestones the project declares finished before audit records existed. Read the
// way audit-gate.sh reads it: the first such line, its comment and brackets
// dropped, split on commas and spaces.
export function readBaseline(projectDir) {
  try {
    const m = readFileSync(join(projectDir, "CLAUDE.md"), "utf8").match(/^audit\.baseline:[ \t]*(.*)$/m);
    return m ? m[1].replace(/(^|\s)#.*$/, "").replace(/[[\]]/g, " ").split(/[,\s]+/).filter(Boolean) : [];
  } catch { return []; }
}

// What only git knows: which commit and branch this page describes, how it
// stands against origin's default branch, whether roadmap files are uncommitted,
// and, for each audit record, the date its range ends and which items were done
// there. A commit never changes, so the per-record half is cached by sha.
// `status` runs without optional locks: it would otherwise refresh .git/index
// every poll, and an agent's `git add` beside it can then fail on index.lock.
export async function gitFacts(git, records, backlogDir, cache = new Map()) {
  const out = async (args) => { try { const r = await git(args); return r.code === 0 ? String(r.stdout || "").trimEnd() : null; } catch { return null; } };
  const dir = backlogDir.replace(/^(\.\/)+/, "");
  const head = ((await out(["log", "-1", "--no-color", "--format=%h %cs"])) || "").match(/^([0-9a-f]{4,40}) (\d{4}-\d\d-\d\d)$/);
  const branch = (await out(["rev-parse", "--abbrev-ref", "HEAD"])) || null;
  let base = null;
  for (const ref of ["origin/HEAD", "origin/main", "origin/master"]) {
    const name = await out(["rev-parse", "--verify", "-q", "--abbrev-ref", ref]);
    if (name && /^origin\/\S+$/.test(name)) { base = name; break; }
  }
  const apart = base ? ((await out(["rev-list", "--left-right", "--count", `HEAD...${base}`])) || "").match(/^(\d+)\s+(\d+)$/) : null;
  const status = await out(["--no-optional-locks", "status", "--porcelain", "--", backlogDir]);
  const isItem = (l) => { const f = l.slice(3).replace(/^"|"$/g, ""); return f.startsWith(dir) && f.endsWith(".md") && (dir !== "" || looksLikeItem(f.slice(0, -3))); };
  for (const r of records) {
    if (!r.rangeHead || cache.has(r.rangeHead)) continue;
    const date = (await out(["show", "-s", "--no-color", "--format=%cs", r.rangeHead])) || "";
    if (!/^\d{4}-\d\d-\d\d$/.test(date)) continue;   // not in this clone: unknown, and asked again next time
    const done = await out(["grep", "--no-color", "-lE", "^status: *done", r.rangeHead, "--", backlogDir]);
    cache.set(r.rangeHead, { date, done: done == null ? null : new Set(done.split("\n").map((l) => l.replace(/^.*[/:]/, "").replace(/\.md$/, "")).filter(Boolean)) });
  }
  return {
    sha: head ? head[1] : null, date: head ? head[2] : null, branch, base,
    ahead: apart ? Number(apart[1]) : null, behind: apart ? Number(apart[2]) : null,
    dirty: status == null ? null : status.split("\n").filter((l) => l && isItem(l)).length,
    heads: cache,
  };
}

// The ONE word for a milestone's product check, for the board, the terminal, the
// notification and `sweap-product-check status`. null = no check on record.
export function checkWord(c) {
  if (!c) return "missing";
  if (!c.finished) return "not finished";
  if (c.status === "no-surface" || (c.live === "skipped" && c.live_kind === "no-surface")) return "no product surface";
  if (c.live === "ran" || !c.live) return c.status === "partial" ? "ran, an arm was lost" : "ran";
  if (c.live === "skipped") return `live skipped${c.live_reason ? ` (${String(c.live_reason).slice(0, 80)})` : ""}`;
  return `live ${c.live}`;
}
export function productCheckOf(c) {
  const word = checkWord(c);
  const state = !c ? "missing" : !c.finished ? "unfinished" : word === "no product surface" ? "no-surface" : c.live || "ran";
  return { state, word, path: c && c.finished ? c.path || null : null };
}

const OWNER = { attended: "you", blocked: "you, a question to answer", deferred: "parked", todo: "the run" };

// `checks`: the newest product check per milestone (sweap-product-check.mjs
// readChecks). A milestone with an audit record and no check is "missing": the
// check runs unattended at every milestone end, so its absence is a fact to see,
// never a gate.
export function buildOverview({ items, index = [], records = [], baseline = [], facts = null, audit = null, checks = null }) {
  const readable = items.filter((i) => !i.malformed);
  const byId = new Map(readable.map((i) => [i.id, i]));
  // Files that exist and cannot be read. Their status is not known, so nothing
  // that contains one is ever counted as complete.
  const broken = items.filter((i) => i.malformed && looksLikeItem(i.id)).map((i) => i.id);
  const brokenIn = (m) => broken.filter((id) => milestoneOf(id) === m);
  const byMilestone = new Map();
  for (const i of readable) { const m = milestoneOf(i.id); if (!byMilestone.has(m)) byMilestone.set(m, []); byMilestone.get(m).push(i); }
  const { rows, unplaced } = rollUp(items);
  const step = (i) => ({ id: i.id, title: i.title, status: i.status, owner: OWNER[i.status] || i.status, ready: i.status !== "deferred" && isUnblocked(i, byId, byMilestone) });

  // --- the launch item: one the human marked with `launch: true`. Never guessed
  // from a title or from the shape of the graph: both were tried on real
  // projects, and both named a redeploy or a feel check.
  const marked = readable.filter((i) => i.launch).sort(compareItems);
  const target = marked.find((i) => i.status !== "done") || marked[0] || null;
  let launch = null;
  if (target) {
    const before = new Set(), missing = new Set(), unreadable = new Set(), stack = [target.id];
    while (stack.length) {
      for (const dep of byId.get(stack.pop()).dependsOn) {
        const ids = byId.has(dep) ? [dep] : (byMilestone.get(dep) || []).filter((i) => !i.followupOf).map((i) => i.id);
        const bad = broken.includes(dep) ? [dep] : byId.has(dep) ? [] : brokenIn(dep);
        for (const id of bad) unreadable.add(id);
        if (!ids.length && !bad.length) missing.add(dep);
        for (const id of ids) if (id !== target.id && !before.has(id)) { before.add(id); stack.push(id); }
      }
    }
    const open = [...before].map((id) => byId.get(id)).filter((i) => i.status !== "done").map(step)
      .sort((a, b) => (a.ready === b.ready ? compareItems(a, b) : a.ready ? -1 : 1));
    const others = readable.filter((i) => i.status !== "done" && i.status !== "deferred" && i.id !== target.id && !before.has(i.id));
    launch = {
      id: target.id, title: target.title, milestone: milestoneOf(target.id), done: target.status === "done", self: step(target),
      before: open, missing: [...missing], unreadable: [...unreadable], others: others.length,
      alsoMarked: marked.filter((i) => i !== target && i.status !== "done").map((i) => i.id),
    };
  }

  // --- one row per milestone, in the index's order
  const order = [...index.map((m) => m.id).filter((id) => rows.has(id)), ...[...rows.keys()].filter((id) => !index.some((m) => m.id === id)).sort((a, b) => compareItems({ id: a + ".0" }, { id: b + ".0" }))];
  const recordOf = new Map(records.map((r) => [r.milestone, r]));
  const known = audit && !audit.unknown;
  const out = order.map((id) => {
    const { own, followups } = rows.get(id);
    const done = own.filter((i) => i.status === "done");
    const complete = own.length > 0 && done.length === own.length;
    const record = recordOf.get(id);
    const at = record && facts ? facts.heads.get(record.rangeHead) || null : null;
    // Items done now and not at the audited commit: later work, or a renamed
    // file. null = not known. A hand-off's flip carries no code.
    const since = at && at.done ? done.filter((i) => !i.handoff && !at.done.has(i.id)).length : null;
    const unreadable = brokenIn(id).length;
    let state;
    if (record && known && audit.debt.includes(id)) state = "invalid";
    else if (record) state = complete && !unreadable ? "recorded" : "reopened";   // the gate reads complete milestones only
    else if (baseline.includes(id)) state = "before-records";
    else if (complete && !unreadable) state = "never";
    else state = "not-yet";
    const open = followups.filter((i) => i.status !== "done" && i.status !== "deferred").length;
    return {
      id, name: shortName((index.find((m) => m.id === id) || {}).goal, id),
      done: done.length, total: own.length + unreadable, unreadable,
      followupsOpen: open, followupsParked: followups.filter((i) => i.status === "deferred").length,
      audit: { state, date: at ? at.date : null, since },
      // Shown when a check exists; "missing" only when the record expects one.
      check: checks && record && (checks.get(id) || record.productCheck === "expected") ? productCheckOf(checks.get(id)) : null,
      unaudited: !record && state !== "before-records" ? done.filter((i) => !i.handoff).length : 0,
      // Nothing left to do or look at, as far as was read. Anything unknown keeps
      // the milestone in view.
      settled: complete && !unreadable && open === 0 && (state === "before-records" || (state === "recorded" && since === 0)),
    };
  });

  // --- warnings, worst first
  const warnings = [];
  if (facts && facts.ahead) warnings.push(`This checkout (${facts.branch || "no branch"}) has ${facts.ahead} commit${facts.ahead === 1 ? "" : "s"} that ${facts.base} does not, so "merged" below can include work that is not merged.`);
  if (launch && !launch.done && launch.unreadable.length) warnings.push(`${launch.unreadable.join(", ")} comes before ${launch.id} and cannot be read (broken frontmatter), so the count above may be short.`);
  if (launch && launch.alsoMarked.length) warnings.push(`More than one open item carries launch: true. Only ${launch.id} is counted above, not ${launch.alsoMarked.join(", ")}.`);
  for (const r of out) if (r.audit.state === "invalid") warnings.push(`${r.name} (${r.id}): its audit record does not pass the gate.`);
  const bare = out.filter((r) => r.unaudited > 0);
  if (bare.length) {
    const total = bare.reduce((n, r) => n + r.unaudited, 0);
    warnings.push(`${total} merged item${total === 1 ? " is" : "s are"} in a milestone with no audit yet: ${bare.map((r) => `${r.name} (${r.unaudited})`).join(", ")}.`);
  }
  const launchRow = launch && !launch.done ? out.find((r) => r.id === launch.milestone) : null;
  if (launchRow && launchRow.unaudited > 0) warnings.push(`${launch.id} is part of ${launchRow.name}, so an audit that waits for ${launchRow.name} to finish comes after it. Run /sweap:milestone-audit ${launchRow.id} before it.`);
  const noCheck = out.filter((r) => r.check && r.check.state === "missing");
  if (noCheck.length) warnings.push(`${noCheck.map((r) => r.name).join(", ")}: audited, but no product check ran. The next milestone end runs one, or /sweap:product-check now.`);
  for (const r of out) if (r.check && /^live (skipped|degraded)/.test(r.check.word)) warnings.push(`${r.name}: the product check's ${r.check.word}, so data-safety problems only a live run finds were not looked for.`);
  for (const r of out) if (r.audit.since > 0) warnings.push(`${r.name}: ${r.audit.since} item${r.audit.since === 1 ? "" : "s"} finished or renamed since its audit.`);
  if (launch && !launch.done && launch.missing.length) warnings.push(`${launch.id} or a step before it depends on ${launch.missing.join(", ")}, which no item file matches, so the count above may be short.`);
  if (unplaced.length) warnings.push(`${unplaced.length} item file${unplaced.length === 1 ? "" : "s"} could not be read or placed: ${unplaced.slice(0, 5).join(", ")}${unplaced.length > 5 ? ", ..." : ""}.`);

  const inLaunch = new Set(launch && !launch.done ? [launch.id, ...launch.before.map((s) => s.id)] : []);
  const yours = readable.filter((i) => (i.status === "attended" && isUnblocked(i, byId, byMilestone)) || i.status === "blocked").filter((i) => !inLaunch.has(i.id)).sort(compareItems).map(step);

  return {
    asOf: facts ? { sha: facts.sha, date: facts.date, branch: facts.branch, base: facts.base, behind: facts.behind, dirty: facts.dirty } : { sha: null },
    launch, warnings, yours, rows: out,
    auditCheck: { state: !audit ? "not-run" : audit.pending ? "pending" : audit.killed ? "killed" : audit.unknown ? "unknown" : audit.stale ? "stale" : "checked", at: audit && audit.at ? audit.at : null },
  };
}

// --- wording, shared by the page and the terminal ------------------------------
const count = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

export function headline(o) {
  if (!o.launch) return "No launch item is marked, so what is left before launch is not known.";
  const l = o.launch;
  if (l.done) return `The launch item is done: ${l.title}.`;
  const unsure = l.missing.length || l.unreadable.length;
  if (!l.before.length) return unsure ? `What is left before this is not fully known: ${l.title}.` : `No roadmap step is left before: ${l.title}.`;
  return `${unsure ? "At least " : ""}${count(l.before.length, "roadmap step")} left before: ${l.title}.`;
}

export function subline(o) {
  if (!o.launch) return "Add `launch: true` to the item that puts this project in front of its users.";
  const rest = o.launch.done ? "" : o.launch.others ? ` ${count(o.launch.others, "other open item")} ${o.launch.others === 1 ? "does" : "do"} not hold it up.` : "";
  return `sweap counts merged work. It does not know what is deployed.${rest}`;
}

export function auditWords(r) {
  const a = r.audit;
  if (a.state === "recorded" || a.state === "reopened") {
    const what = a.date ? `audited, code to ${a.date}` : "record on file, what it covers is not known";
    return a.state === "reopened" ? `${what}; open again` : what;
  }
  return { invalid: "record fails the gate", "before-records": "before audit records", never: "never audited", "not-yet": "not yet" }[a.state];
}

export const mergedWords = (r) => `${r.done} of ${r.total}${r.unreadable ? `, ${r.unreadable} unreadable` : ""}`;

export function checkWords(o) {
  return {
    checked: "Audit records checked.", stale: "Audit records are being checked again; this is the last answer.", pending: "Audit records are being checked.",
    killed: "The audit check took too long and was stopped, so records are listed but not checked.",
    unknown: "The audit check could not run, so records are listed but not checked.",
    "not-run": "Audit records are listed but not checked (the board page checks them).",
  }[o.auditCheck.state];
}

// The item itself, once its steps are known: whose it is, and whether it can start.
export function selfWords(o) {
  const s = o.launch.self;
  return s.status === "blocked" ? "blocked on a question for you" : s.status === "deferred" ? "parked" : `${s.owner}${s.ready ? ", can start now" : ", waiting on the steps above"}`;
}

export function followupWords(r) {
  return [r.followupsOpen ? `${r.followupsOpen} open` : "", r.followupsParked ? `${r.followupsParked} parked` : ""].filter(Boolean).join(", ") || "none open";
}

export function asOfWords(o) {
  const a = o.asOf;
  if (!a.sha) return "Read from the files on disk; which commit they belong to is not known.";
  const bits = [`As of ${a.sha} (${a.date})${a.branch && a.branch !== "HEAD" ? ` on ${a.branch}` : ""}`];
  if (a.behind == null) bits.push("how far behind origin is not known");
  else if (a.behind) bits.push(`${count(a.behind, "commit")} behind ${a.base} as last fetched`);
  if (a.dirty) bits.push(`${count(a.dirty, "roadmap file")} not committed`);
  return bits.join(", ") + ".";
}

export function overviewText(o, project = "") {
  const L = [];
  L.push(`${project ? project + ": " : ""}${headline(o)}`, subline(o));
  if (o.launch && !o.launch.done) {
    if (o.launch.before.length) L.push("", "Left before it:");
    for (const s of o.launch.before) L.push(`  ${s.id}  ${s.title}  [${s.owner}${s.ready ? "" : ", waiting on another step"}]`);
    L.push("", "The launch item:", `  ${o.launch.id}  ${o.launch.title}  [${selfWords(o)}]`);
  }
  if (o.warnings.length) { L.push("", "Look at:"); for (const w of o.warnings) L.push(`  - ${w}`); }
  if (o.yours.length) { L.push("", "Also waiting for you:"); for (const s of o.yours) L.push(`  ${s.id}  ${s.title}`); }
  const open = o.rows.filter((r) => !r.settled), shut = o.rows.filter((r) => r.settled);
  if (open.length) {
    const w = Math.max(...open.map((r) => r.name.length + r.id.length + 3));
    L.push("", "Milestones:");
    for (const r of open) L.push(`  ${`${r.name} (${r.id})`.padEnd(w)}  merged ${mergedWords(r).padEnd(8)}  follow-ups: ${followupWords(r).padEnd(18)} audit: ${auditWords(r)}${r.check ? `  product check: ${r.check.word}` : ""}`);
  }
  if (shut.length) L.push("", `Nothing open in: ${shut.map((r) => r.name).join(", ")}.`);
  L.push("", `${asOfWords(o)} ${checkWords(o)}`);
  return L.map((l) => l.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")).join("\n");   // a title is data, never a terminal escape
}
