export const meta = {
  name: 'product-check-workflow',
  description: 'Check the whole product at a milestone end, from its users\' roles: three independent arms, each verified, merged by root cause, compared with the last check, written up as a report and a plan of notes',
  whenToUse: 'Launched after the milestone-audit workflow returns, by /sweap:milestone-audit (which the milestone goal runs) and by /sweap:product-check. Pass {milestone: "F6", sha: "<the audit range head, 40 hex>", audit_findings: [{title, file}], launched_by: "audit" | "hand"}. Idempotent per (milestone, sha): a finished check for that pair returns "already-done" at once. After a crash, resume it by run id (resumeFromRunId); never relaunch it fresh. It never gates the milestone: it returns a report, a partial report, or "stopped" with the reason.',
  phases: [
    { title: 'Preflight', detail: 'sweep what an earlier attempt left, pin the commit, build the arms\' tree (git archive, no .git, no backlog), decide the surface and the live arm' },
    { title: 'Tasks', detail: 'the saved role x goal core, fresh extras for what the milestone added, pruning; a lint refuses lines that quote findings or files' },
    { title: 'Arms', detail: 'A code task walkthrough, B structure review, C live task test; each arm\'s critical and major claims verified as it finishes' },
    { title: 'Merge', detail: 'one barrier: verified findings merged by root cause; the script checks every one is accounted for' },
    { title: 'Diff', detail: 'match against the last check\'s open findings; git decides introduced, regressed, newly seen, and fixed' },
    { title: 'Report', detail: 'the report, the notes plan and status.json, written to the durable state directory' },
    { title: 'Cleanup', detail: 'stop the live arm\'s server, drop its database, delete the tree' },
  ],
}

// WHY A WORKFLOW. The product check ran twice by hand from a skill (2026-12-16,
// 2026-12-18): 35-50 minutes, 58-63 problems, 21 verified critical or major.
// Unattended at every milestone end it needs what prose cannot hold: counts the
// script computes, an order that cannot be skipped, a cleanup that runs even when
// the last attempt died, and a filing rule that is code. The method lives HERE
// (the arm prompts below) and in the agents it dispatches; skills/product-check
// is the attended front door that launches this, and restates none of it.
// Design and its refutation: the round-6 survivors memo; the maintainer's
// decisions on filing (one note per problem, through the notes flow) override it.

// ---------------------------------------------------------------------------
// PURE-START — everything between these markers is extracted and evaluated by
// product-check.test.mjs. Keep it self-contained (it references nothing outside
// the markers) and pure: no agent(), no args, no clock.

const SEVERITIES = ['critical', 'major', 'minor']
const HARM = ['security', 'data-loss', 'wrong-data']
const CLASSES = ['security', 'data-loss', 'wrong-data', 'outage', 'none']
const KINDS = ['defect', 'missing-capability', 'question']
const VERDICTS = ['true', 'false', 'deliberate', 'misleading']
const LIVE = ['ran', 'partial', 'degraded', 'skipped']

// An unknown severity is treated as major: it is verified and it can be filed,
// never silently demoted to a minor that nothing checks.
const sevOf = (s) => { const v = String(s ?? '').trim().toLowerCase(); return SEVERITIES.includes(v) ? v : 'major' }
const isMajor = (s) => sevOf(s) !== 'minor'
const sevRank = (s) => SEVERITIES.indexOf(sevOf(s))

// Agent-written text reaches the report on one line each, always after "- " or
// inside a table cell, so it can never start a heading or a frontmatter fence.
const oneLine = (v, max = 300) => {
  const t = String(v ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

// Milestone ids typed with their own quotes reached the audit as ""F14"" once.
const parseArgs = (a) => {
  if (typeof a === 'string') {
    const t = a.trim()
    if (t.startsWith('{')) { try { return parseArgs(JSON.parse(t)) } catch (e) { return { bad: t } } }
    return { milestone: t.replace(/^(["'`])(.*)\1$/, '$2').trim() }
  }
  if (!a || typeof a !== 'object') return {}
  const m = typeof a.milestone === 'string' ? a.milestone.trim().replace(/^(["'`])(.*)\1$/, '$2').trim() : ''
  return {
    milestone: m,
    sha: typeof a.sha === 'string' ? a.sha.trim() : '',
    audit_findings: Array.isArray(a.audit_findings) ? a.audit_findings.filter((f) => f && typeof f === 'object').map((f) => ({ title: oneLine(f.title, 200), file: oneLine(f.file, 200) })) : [],
    launched_by: a.launched_by === 'hand' ? 'hand' : 'audit',
    roles: Array.isArray(a.roles) ? a.roles.map((r) => oneLine(r, 60)).filter(Boolean) : [],
    recheck: a.recheck === true,
  }
}

// TASK LINES CARRY NO HISTORY. A task names a role, a goal in the user's words
// and where the user starts. A line that quotes a finding key, an item id or a
// file path is a hint drawn from what was already found, and it primes the arms
// that read the list: refused, and listed in the report.
const TASK_HINTS = [
  [/\bpc-(?:[a-z0-9]+-)?[0-9a-f]{7}-\d+\b/i, 'quotes a finding key'],
  [/\b[A-Z]{1,4}\d+(?:\.\d+)+\b/, 'quotes an item id'],
  [/[\w@.-]*\/[\w@./-]*\.[A-Za-z]{1,5}\b/, 'quotes a file path'],
  [/\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|py|rb|go|rs|vue|svelte|sql|php|java|kt|swift|dart|cs)\b/, 'quotes a source file'],
  [/\b\w+\.\w+:\d+\b/, 'quotes a file:line'],
]
const normGoal = (g) => String(g ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const lintTasks = (tasks, dropped = []) => {
  const gone = new Set((dropped || []).map(normGoal))
  const kept = [], refused = []
  for (const t of tasks || []) {
    if (!t || typeof t !== 'object') continue
    const text = `${t.goal ?? ''} ${t.start ?? ''}`
    const hit = TASK_HINTS.find(([re]) => re.test(text))
    if (hit) { refused.push({ id: t.id, goal: oneLine(t.goal, 160), why: hit[1] }); continue }
    if (gone.has(normGoal(t.goal))) { refused.push({ id: t.id, goal: oneLine(t.goal, 160), why: 'the human dropped this goal' }); continue }
    const roles = (Array.isArray(t.roles) ? t.roles : []).map((r) => oneLine(r, 60)).filter(Boolean)
    if (!roles.length || !String(t.goal ?? '').trim()) { refused.push({ id: t.id, goal: oneLine(t.goal, 160), why: 'no role or no goal' }); continue }
    kept.push({ id: oneLine(t.id, 20), roles, goal: oneLine(t.goal, 300), start: oneLine(t.start, 200), priority: Number.isFinite(t.priority) ? t.priority : 99 })
  }
  return { kept, refused }
}

// CUT TASKS ROTATE. The live arm cuts by priority when time runs short; a fixed
// order would starve the tail forever, so whatever the last run cut goes first.
const rotateTasks = (tasks, cutLast = []) => {
  const cut = new Set(cutLast || [])
  const byPri = [...tasks].sort((a, b) => a.priority - b.priority || String(a.id).localeCompare(String(b.id)))
  return [...byPri.filter((t) => cut.has(t.id)), ...byPri.filter((t) => !cut.has(t.id))]
}
const pairsOf = (tasks) => tasks.reduce((n, t) => n + t.roles.length, 0)

const renderTasks = (milestone, date, tasks, dropped) => [
  '---',
  `updated: ${date}`,
  `by_check: ${milestone}`,
  '---',
  '',
  '# Product check tasks',
  '',
  'The saved core: one line per task, a role list, a goal in the user\'s words, where the user starts, a priority (1 first).',
  'Edit freely. To drop a task for good, move its goal under "## Dropped"; no later check re-adds it.',
  'Never write a finding, an item id or a file path here: the check refuses such a line.',
  '',
  '## Tasks',
  '',
  ...tasks.map((t) => `- ${t.id} · p${t.priority} · ${t.roles.join(', ')} · ${t.goal} · start: ${t.start || 'home after sign-in'}`),
  '',
  '## Dropped',
  '',
  ...(dropped || []).map((g) => `- ${oneLine(g, 300)}`),
  '',
].join('\n')

// VERDICTS ARE APPLIED BY INDEX, onto a copy of the arm's own list. Values that
// cross a parallel()/pipeline() boundary come back as clones (the F12 audit lost
// 26 prover verdicts by writing onto one), so nothing here relies on identity:
// the verifier names the index it judged, and a critical or major claim with no
// verdict stays "unverified" — never true, never dropped.
const applyVerdicts = (findings, verdicts) => {
  const vs = Array.isArray(verdicts) ? verdicts : []
  return (findings || []).map((f, i) => {
    const out = { ...f, index: i, claimed: sevOf(f.severity) }
    if (!isMajor(f.severity)) return { ...out, status: 'minor', severity: 'minor' }
    const v = vs.find((x) => x && Number(x.index) === i && VERDICTS.includes(String(x.verdict)))
    if (!v) return { ...out, status: 'unverified', severity: sevOf(f.severity) }
    return { ...out, status: String(v.verdict), severity: sevOf(v.severity ?? f.severity), verifyEvidence: oneLine(v.evidence, 400) }
  })
}
const majorsToVerify = (findings) => (findings || []).map((f, i) => ({ f, i })).filter(({ f }) => isMajor(f.severity))

// THE LIVE ARM'S STATUS IS A FACT THE SCRIPT SETS, from what the arm reports
// about its environment, never from what it says about the product:
//   skipped  — it never ran (no harness, a service that would not come up, a
//              refused command); the reason says which.
//   degraded — the canary failed (page not served, no sign-up, no mail read) or
//              fewer than half the role-task pairs ran: a broken environment,
//              never a broken product. Like mail_read, signup is null only when
//              the product has none; then the first task's first step stands in
//              for it (first_step must be true, and at least one task must have
//              run: a waiver with no run behind it is no evidence), and only
//              false fails outright. The waiver is never silent: the status's
//              reason says it, so the report's live: line carries it.
//   partial  — it died or a shared service went down mid-run, after a good canary.
//   ran      — everything else; budget cuts are listed, not a degradation.
const NO_SIGNUP = "sign-up: none, the product has no sign-up; the first task's first step completed"
const tasksRan = (armC) => (Number(armC.pairs_run) || 0) > 0 && Array.isArray(armC.tasks_run) && armC.tasks_run.length > 0
const canaryFailures = (c, armC) => [
  c.page_served !== true && 'page_served',
  c.signup === null ? (c.first_step !== true || !tasksRan(armC)) && 'first_step' : c.signup !== true && 'signup',
  c.mail_read === false && 'mail_read',
].filter(Boolean)
const liveStatus = (gate, armC) => {
  const r = liveStatusOf(gate, armC)
  const waived = armC && armC.canary && armC.canary.signup === null && r.status !== 'skipped' && !/^canary failed/.test(r.reason)
  return waived ? { ...r, reason: r.reason ? `${r.reason}; ${NO_SIGNUP}` : NO_SIGNUP } : r
}
const liveStatusOf = (gate, armC) => {
  if (!gate || !gate.ok) return { status: 'skipped', kind: (gate && gate.kind) || 'environment', reason: oneLine((gate && gate.reason) || 'the live arm could not run here', 200) }
  if (!armC) return { status: 'degraded', kind: 'environment', reason: 'the live arm returned nothing and nothing was salvaged' }
  const c = armC.canary || {}
  const failed = canaryFailures(c, armC)
  if (failed.length) return { status: 'degraded', kind: 'environment', reason: `canary failed: ${failed.join(', ')}` }
  const run = Number(armC.pairs_run) || 0, total = Number(armC.pairs_total) || 0
  if (total > 0 && run * 2 < total) return { status: 'degraded', kind: 'environment', reason: `only ${run} of ${total} role-task pairs ran` }
  if (armC.salvaged) return { status: 'partial', kind: 'environment', reason: `the live arm died${armC.stopped_early && armC.stopped_early.at_task ? ` after ${oneLine(armC.stopped_early.at_task, 20)}` : ''}; its log was salvaged` }
  if (armC.stopped_early && armC.stopped_early.at_task) return { status: 'partial', kind: 'environment', reason: oneLine(`stopped at ${armC.stopped_early.at_task}: ${armC.stopped_early.why || 'a service went down'}`, 200) }
  return { status: 'ran', kind: 'ok', reason: '' }
}

// ONE MERGE BARRIER, CHECKED IN CODE. Every verified critical or major claim
// (true, misleading or deliberate) must end inside a merged problem or on the
// merge's dropped list. The first by-hand run lost two majors in its merge; here
// a claim the merge agent left out becomes a problem of its own, marked unmerged.
const mergeCoverage = (merged, pool) => {
  const ids = new Set(pool.map((x) => x.id))
  const problems = []
  for (const p of (merged && Array.isArray(merged.problems) ? merged.problems : [])) {
    const members = [...new Set((p.members || []).filter((m) => ids.has(m)))]
    if (!members.length) continue
    problems.push({
      title: oneLine(p.title, 200), severity: sevOf(p.severity), cls: CLASSES.includes(p.class) ? p.class : 'none',
      kind: KINDS.includes(p.kind) ? p.kind : 'defect', members, who: oneLine(p.who, 200), where: oneLine(p.where, 200), evidence: oneLine(p.evidence, 400),
    })
  }
  const covered = new Set(problems.flatMap((p) => p.members))
  const dropped = (merged && Array.isArray(merged.dropped) ? merged.dropped : []).filter((d) => d && ids.has(d.id) && !covered.has(d.id))
  for (const d of dropped) covered.add(d.id)
  const unmerged = pool.filter((x) => !covered.has(x.id))
  for (const x of unmerged) problems.push({ title: oneLine(x.what, 200), severity: sevOf(x.severity), cls: 'none', kind: 'defect', members: [x.id], who: oneLine(x.role, 60), where: oneLine(x.where, 200), evidence: oneLine(x.verifyEvidence, 400), unmerged: true })
  const byId = new Map(pool.map((x) => [x.id, x]))
  for (const p of problems) {
    const ms = p.members.map((m) => byId.get(m))
    // A problem whose every member was judged deliberate is a question, whatever the merge called it.
    if (ms.every((m) => m.status === 'deliberate')) p.kind = 'question'
    p.arms = [...new Set(ms.map((m) => m.arm))].sort()
    // The severity never drops below the worst verified member unless the merge says why.
    const worst = ms.reduce((w, m) => (sevRank(m.severity) < sevRank(w) ? m.severity : w), 'minor')
    if (sevRank(p.severity) > sevRank(worst) && !p.unmerged) p.severity = worst
  }
  problems.sort((a, b) => sevRank(a.severity) - sevRank(b.severity))
  return { problems, dropped: dropped.map((d) => ({ id: d.id, why: oneLine(d.why, 200) })), unmerged: unmerged.map((x) => x.id) }
}

// NEW SINCE LAST, DECIDED BY GIT. The agent matches; the script decides what a
// match may mean:
//   still-open  — matched an open entry of the last check's ledger (worse when its
//                 severity rose); questions are in that ledger too, so an
//                 unanswered question keeps its key and its one note;
//   regressed   — matched an entry the last check recorded as fixed;
//   introduced  — no match, and the git check says it was absent at the last check's commit;
//   newly-seen  — no match and no such evidence: it was there before, nobody saw it;
//   fixed       — an earlier open entry not seen now, and the code at the new
//                 commit shows the fix (code_shows_fix with evidence); otherwise it
//                 stays open as not-seen.
// A matched entry keeps its `hold` (the audit holds it, or the human called it
// deliberate), so a hold outlives the milestone that set it; `unconfirmed` (seen
// once, during a failed diff) is cleared by the match.
// With no earlier check every problem is newly seen (a baseline).
// The sanity check: the agent must say how many earlier entries it read, and the
// number must equal what preflight counted. A mismatch, a dead Diff agent, or more
// than half of the (non-question) problems coming out new against a non-empty
// prior marks the diff failed: nothing is filed that run (see buildLedger).
//
// KEYS: pc-<milestone>-<sha7>-<n>, skipping any number the ledger already holds,
// so two checks at one commit (two milestones, no merge between) never share one.
const keyFor = (milestone, sha7, n) => `pc-${String(milestone).toLowerCase().replace(/[^a-z0-9]+/g, '')}-${sha7}-${n}`
const applyDiff = (problems, prev, diff, sha7, milestone = 'm') => {
  const open = (prev && prev.open) || [], closed = (prev && prev.closed) || []
  const openKeys = new Map(open.map((o) => [o.key, o])), closedKeys = new Set(closed.map((c) => c.key))
  const taken = new Set([...openKeys.keys(), ...closedKeys])
  const rows = new Map(((diff && diff.problems) || []).filter((r) => r && Number.isInteger(r.index)).map((r) => [r.index, r]))
  const used = new Set()
  let n = 0
  const mint = () => { let k; do { n += 1; k = keyFor(milestone, sha7, n) } while (taken.has(k)); taken.add(k); return k }
  const out = problems.map((p, i) => {
    const r = rows.get(i)
    const k = r && typeof r.prev_key === 'string' ? r.prev_key.trim() : ''
    if (k && openKeys.has(k) && !used.has(k)) {
      used.add(k)
      const was = openKeys.get(k)
      const hold = was.hold && was.hold !== 'unconfirmed' ? oneLine(was.hold, 60) : ''
      return { ...p, key: k, hold, state: 'still-open', worse: sevRank(p.severity) < sevRank(was.severity), was: sevOf(was.severity), diffEvidence: oneLine(r.evidence, 300) }
    }
    if (k && closedKeys.has(k) && !used.has(k)) { used.add(k); return { ...p, key: k, hold: '', state: 'regressed', diffEvidence: oneLine(r.evidence, 300) } }
    const introduced = !!(prev && prev.sha) && r && r.state === 'introduced' && String(r.evidence ?? '').trim()
    return { ...p, key: mint(), hold: '', state: introduced ? 'introduced' : 'newly-seen', diffEvidence: oneLine(r && r.evidence, 300) }
  })
  const pr = new Map(((diff && diff.prev) || []).filter((x) => x && typeof x.key === 'string').map((x) => [x.key, x]))
  const earlier = open.filter((o) => !used.has(o.key)).map((o) => {
    const x = pr.get(o.key)
    const fixed = !!(x && x.code_shows_fix === true && String(x.evidence ?? '').trim())
    return { ...o, severity: sevOf(o.severity), state: fixed ? 'fixed' : 'not-seen', diffEvidence: oneLine(x && x.evidence, 300) }
  })
  let failed = ''
  if (prev && prev.sha) {
    if (Number.isInteger(prev.open_count) && prev.open_count !== open.length) failed = `preflight read ${open.length} earlier open findings, the report says open: ${prev.open_count}`
    else if (!diff) failed = 'the Diff agent returned nothing'
    else if (Number(diff.prev_entries_read) !== open.length) failed = `the Diff agent read ${Number(diff.prev_entries_read) || 0} earlier open findings, preflight counted ${open.length}`
    else if (open.length > 0) {
      // Questions are not counted: a check asks new ones as the product grows.
      const judged = out.filter((p) => p.kind !== 'question')
      const fresh = judged.filter((p) => p.state === 'introduced' || p.state === 'newly-seen').length
      if (judged.length && fresh * 2 > judged.length) failed = `${fresh} of ${judged.length} problems came out new against ${open.length} earlier open findings`
    }
  }
  return { problems: out, earlier, failed }
}

// THE LEDGER the next check diffs against ("## Open findings" and "## Closed
// findings" in the report). Questions are in it, with every entry's kind and hold.
// A FAILED DIFF carries the last ledger and ADDS this run's unmatched problems as
// `unconfirmed` (no note filed for them). The next run can then match them, so
// the trip converges instead of latching: a ledger that never learned this run's
// problems would trip on the same problems at every later run.
const ledgerEntry = (p) => ({ key: p.key, severity: sevOf(p.severity), cls: CLASSES.includes(p.cls) ? p.cls : 'none', kind: KINDS.includes(p.kind) ? p.kind : 'defect', hold: oneLine(p.hold, 60), title: oneLine(p.title, 200), where: oneLine(p.where, 200) })
const buildLedger = (D, prev) => {
  const prevOpen = (prev && prev.open) || [], prevClosed = (prev && prev.closed) || []
  if (D.failed) {
    const known = new Set(prevOpen.map((o) => o.key))
    return {
      open: [...prevOpen.map(ledgerEntry), ...D.problems.filter((p) => !known.has(p.key) && (p.state === 'introduced' || p.state === 'newly-seen')).map((p) => ledgerEntry({ ...p, hold: 'unconfirmed' }))],
      closed: prevClosed.map((c) => ({ key: c.key, title: oneLine(c.title, 200) })),
    }
  }
  const now = new Set(D.problems.map((p) => p.key))
  return {
    open: [...D.problems.map(ledgerEntry), ...D.earlier.filter((e) => e.state === 'not-seen').map(ledgerEntry)],
    closed: [...prevClosed, ...D.earlier.filter((e) => e.state === 'fixed')].filter((c) => !now.has(c.key)).map((c) => ({ key: c.key, title: oneLine(c.title, 200) })),
  }
}

// A BROKEN ENVIRONMENT IS NEVER A PRODUCT BUG. When the live arm's canary failed,
// none of its findings stand; when it stopped early, nothing it logged at or after
// the task where it stopped stands. They are listed, never merged or filed.
const keepLiveFindings = (findings, live, armC, taskIds) => {
  const fs = findings || []
  if (!armC) return { kept: fs, dropped: [] }
  const c = armC.canary || {}
  const canaryFailed = canaryFailures(c, armC).length > 0
  if (canaryFailed) return { kept: [], dropped: fs.map((f) => ({ ...f, dropWhy: 'the canary failed' })) }
  const at = armC.stopped_early && armC.stopped_early.at_task ? (taskIds || []).indexOf(String(armC.stopped_early.at_task)) : -1
  if (at < 0) return { kept: fs, dropped: [] }
  const late = (f) => { const i = (taskIds || []).indexOf(String(f.task)); return i < 0 || i >= at }
  return { kept: fs.filter((f) => !late(f)), dropped: fs.filter(late).map((f) => ({ ...f, dropWhy: `logged at or after ${oneLine(armC.stopped_early.at_task, 20)}, where the environment went down` })) }
}

// The bundle's digest (cyrb53 over the JSON text, as hex). Not a security hash: it
// catches a copy that dropped a note, changed a key or cut the report. The same
// function is in tools/sweap-product-check.mjs; a test checks they agree.
const digestOf = (str) => {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677) }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}:${str.length}`
}

// THE FILING RULE (the maintainer's, 2026-12-19). One note per problem, through
// the existing notes flow; the kickoff and /sweap:roadmap take it from there.
//   gap        — a verified defect in built behaviour with a harm class:
//                security or data-loss in any state; wrong-data only when git
//                calls it introduced or regressed.
//   direction  — every other verified critical or major problem, every
//                "is this deliberate?" question, every missing capability or
//                outage-type finding, a pre-existing wrong-data finding, and
//                anything only the live arm saw when the live arm did not fully
//                run. Never an autonomous gap note for a missing capability.
//   none       — minors (report only), and problems the milestone audit already
//                holds on the same commit.
// A FAILED DIFF FILES NOTHING. Without a match against the last check every
// problem carries a fresh key, so filing would put a second note beside each one
// the last check already filed; the run is reported, its ledger is carried
// unchanged, and the next run tries again.
const fileAction = (p, ctx) => {
  if (ctx && ctx.diffFailed) return { action: 'none', why: 'the diff against the last check failed: nothing is filed, so nothing is filed twice' }
  if (!isMajor(p.severity) && p.kind !== 'question') return { action: 'none', why: 'minor: report only' }
  if (ctx && ctx.inAudit && ctx.inAudit.has(p.key)) return { action: 'none', why: 'the milestone audit holds it on the same commit' }
  // A hold outlives the milestone that set it: an audit follow-up item, or a
  // choice the human called deliberate (a line in the surface contract).
  if (p.hold && p.hold !== 'unconfirmed') return { action: 'none', why: `held: ${p.hold}` }
  if (p.kind === 'question') return { action: 'direction', why: 'is this deliberate?' }
  const liveOnly = p.arms && p.arms.length === 1 && p.arms[0] === 'C'
  if (liveOnly && ctx.live !== 'ran') return { action: 'direction', why: `only the live arm saw it, and the live arm ${ctx.live}` }
  if (p.kind === 'missing-capability' || p.cls === 'outage') return { action: 'direction', why: 'a missing capability is the human\'s call' }
  if (!HARM.includes(p.cls)) return { action: 'direction', why: 'no harm class' }
  if (p.cls === 'security' || p.cls === 'data-loss') return { action: 'gap', why: `${p.cls}, filed in any state` }
  if (p.state === 'introduced' || p.state === 'regressed') return { action: 'gap', why: `wrong-data, ${p.state}` }
  return { action: 'direction', why: `wrong-data, ${p.state}: it was there before this milestone` }
}

// Per-arm yield and noise, computed here so no agent can round them.
//   found    — the arm's own findings, every severity;
//   unique   — merged problems only this arm was part of;
//   verified — the arm's critical or major claims checked true or misleading,
//              counted at the claim even when the merge lowered the severity;
//   false    — claims verified false (the noise);
//   deliberate — claims the code or contract shows were chosen.
const armStats = (arms, problems) => {
  const out = {}
  for (const a of ['A', 'B', 'C']) {
    const arm = arms[a]
    if (!arm || arm.lost || arm.skipped) { out[a] = { lost: !!(arm && arm.lost), skipped: !!(arm && arm.skipped), found: 0, unique: 0, verified: 0, false: 0, deliberate: 0, claims: 0 }; continue }
    const fs = arm.findings || []
    const majors = fs.filter((f) => f.status !== 'minor')
    out[a] = {
      lost: false, skipped: false, found: fs.length,
      unique: problems.filter((p) => p.arms.length === 1 && p.arms[0] === a).length,
      verified: majors.filter((f) => f.status === 'true' || f.status === 'misleading').length,
      false: majors.filter((f) => f.status === 'false').length,
      deliberate: majors.filter((f) => f.status === 'deliberate').length,
      claims: majors.length,
    }
  }
  return out
}

const ARM_NAMES = { A: 'code', B: 'structure', C: 'live' }
const stateCounts = (problems, earlier) => ({
  introduced: problems.filter((p) => p.state === 'introduced').length,
  regressed: problems.filter((p) => p.state === 'regressed').length,
  newly_seen: problems.filter((p) => p.state === 'newly-seen' && p.kind !== 'question').length,
  still_open: problems.filter((p) => p.state === 'still-open' && p.kind !== 'question').length + earlier.filter((e) => e.state === 'not-seen').length,
  fixed: earlier.filter((e) => e.state === 'fixed').length,
  questions: problems.filter((p) => p.kind === 'question').length,
})

// The report. Frontmatter values are numbers the script computed or strings it
// sanitized; agent text appears only after "- " or inside a cell, one line each.
const renderReport = (r) => {
  const c = r.counts, s = r.stats
  const armCell = (a) => (s[a].skipped ? 'skipped' : s[a].lost ? 'lost' : `${s[a].found}/${s[a].unique}/${s[a].verified}`)
  const line = (p) => `- ${p.key} · ${p.severity} · ${p.cls} · ${p.title} · ${p.where || 'where: see evidence'} · arms ${p.arms.join('+')}${p.worse ? ` · worse (was ${p.was})` : ''}${p.note ? ` · note: ${p.note}` : ''}${p.unmerged ? ' · unmerged' : ''}`
  const section = (title, list) => [`## ${title}`, '', ...(list.length ? list : ['- none']), '']
  const by = (st) => r.problems.filter((p) => p.state === st && p.kind !== 'question').map(line)
  const live = r.live.status === 'ran' && !r.live.reason ? 'ran' : `${r.live.status} (${oneLine(r.live.reason, 160)})`
  return [
    '---',
    `milestone: ${oneLine(r.milestone, 40)}`,
    `date: ${oneLine(r.date, 10)}`,
    `sha: ${oneLine(r.sha, 40)}`,
    `roles: [${r.roles.map((x) => oneLine(x, 40).replace(/[,\]]/g, ' ')).join(', ')}]`,
    `tasks: ${r.tasks}`,
    `pairs: ${r.pairs}`,
    `live: ${live}`,
    `live_kind: ${oneLine(r.live.kind, 20)}`,
    `isolation: ${r.isolation}`,
    `arms: code ${armCell('A')}, structure ${armCell('B')}, live ${armCell('C')}`,
    `introduced: ${c.introduced}`,
    `regressed: ${c.regressed}`,
    `newly_seen: ${c.newly_seen}`,
    `still_open: ${c.still_open}`,
    `fixed: ${c.fixed}`,
    `questions: ${c.questions}`,
    `open: ${r.open.length}`,
    `notes_gap: ${r.notes.filter((n) => n.action === 'gap').length}`,
    `notes_direction: ${r.notes.filter((n) => n.action === 'direction').length}`,
    `diff: ${r.diffFailed ? `failed (${oneLine(r.diffFailed, 160)})` : r.prevSha ? `against ${oneLine(r.prevSha, 40)}` : 'baseline'}`,
    `status: ${r.status}`,
    '---',
    '',
    `# Product check ${oneLine(r.milestone, 40)}, ${oneLine(r.date, 10)}`,
    '',
    r.surfaceNone ? 'This project has no product surface (no routes or screens), so there is nothing for the check to walk. Not a failure.' : `Checked ${r.tasks} tasks (${r.pairs} role-task pairs) at ${oneLine(r.sha, 12)}. Live arm: ${live}.`,
    ...(r.diffFailed ? ['', `The diff against the last check failed (${oneLine(r.diffFailed, 200)}), so this run could not tell old problems from new: nothing was filed. The open findings below are the last check's, plus this run's unmatched problems marked unconfirmed, so the next check can match them.`] : []),
    '',
    ...section('Introduced', by('introduced')),
    ...section('Regressed', by('regressed')),
    ...section('Newly seen', by('newly-seen')),
    ...section('Still open', [...by('still-open'), ...r.earlier.filter((e) => e.state === 'not-seen').map((e) => `- ${e.key} · ${e.severity} · ${oneLine(e.cls, 20)} · ${oneLine(e.title, 200)} · not seen this run, no code shows a fix`)]),
    ...section('Fixed', r.earlier.filter((e) => e.state === 'fixed').map((e) => `- ${e.key} · ${oneLine(e.title, 200)} · ${e.diffEvidence}`)),
    ...section('Questions for you', r.problems.filter((p) => p.kind === 'question').map((p) => `${line(p)} · ${p.evidence}`)),
    ...section('Before go-live', r.problems.filter((p) => HARM.includes(p.cls) || p.kind === 'question').map((p) => `- ${p.key} · ${p.cls === 'none' ? 'decision' : p.cls} · ${p.title}`)),
    ...section('Notes filed', r.notes.filter((n) => n.action !== 'none').map((n) => `- ${n.key} · ${n.action} · ${oneLine(n.why, 120)}`)),
    ...section('Everything else', r.minors.map((m) => `- ${m.arm} · ${oneLine(m.role, 40)} · ${oneLine(m.what, 200)} · ${oneLine(m.where, 120)} · ${oneLine(m.how, 10)}`)),
    ...section('Not runnable or cut', [
      ...r.notRunnable.map((x) => `- not runnable · ${oneLine(x.task, 20)} · ${oneLine(x.where, 200)}`),
      ...r.cut.map((t) => `- cut · ${oneLine(t, 20)} (goes first next time)`),
      ...r.refusedTasks.map((t) => `- task refused · ${oneLine(t.goal, 120)} · ${t.why}`),
      ...r.lostArms.map((a) => `- arm ${a} (${ARM_NAMES[a]}) returned nothing`),
      ...(r.liveDropped || []).map((f) => `- live finding not used · ${oneLine(f.task, 20)} · ${oneLine(f.what, 160)} · ${oneLine(f.dropWhy, 120)}`),
    ]),
    ...section('Dropped', [
      ...r.falseClaims.map((f) => `- ${f.arm}${f.index + 1} · false · ${oneLine(f.what, 200)} · ${oneLine(f.verifyEvidence, 200)}`),
      ...r.mergeDropped.map((d) => `- ${d.id} · dropped in merge · ${d.why}`),
      ...r.unverified.map((f) => `- ${f.arm}${f.index + 1} · unverified (the verifier gave no verdict) · ${oneLine(f.what, 200)}`),
    ]),
    '## Yield and noise',
    '',
    '| arm | found | unique | verified | false | deliberate | critical/major claims |',
    '|---|---|---|---|---|---|---|',
    ...['A', 'B', 'C'].map((a) => `| ${ARM_NAMES[a]} | ${s[a].skipped ? 'skipped' : s[a].lost ? 'lost' : s[a].found} | ${s[a].unique} | ${s[a].verified} | ${s[a].false} | ${s[a].deliberate} | ${s[a].claims} |`),
    '',
    '## Open findings',
    '',
    'Read by the next check to tell new from old. One line each: key · severity · class · kind · hold · title · where. Questions are here too; hold is "-", "audit <M>", "deliberate" or "unconfirmed".',
    '',
    ...r.open.map((o) => `- ${o.key} · ${o.severity} · ${o.cls} · ${o.kind || 'defect'} · ${o.hold || '-'} · ${oneLine(o.title, 200)} · ${oneLine(o.where, 200)}`),
    '',
    '## Closed findings',
    '',
    ...r.closed.map((o) => `- ${o.key} · ${oneLine(o.title, 200)}`),
    '',
    '## Isolation',
    '',
    `- ${r.isolationDetail}`,
    '',
  ].join('\n')
}

// What the arms ran as decides the isolation level the report states.
const isolationOf = (types, liveDispatched) => {
  const is = (t, n) => typeof t === 'string' && (t === n || t.endsWith(`:${n}`))
  const readers = is(types && types.arm, 'product-arm')
  const live = !liveDispatched || is(types && types.live, 'product-live')
  return readers && live ? 'tree + guard (shell guard is a seatbelt, not a jail)' : readers ? 'tree + guard for the readers; live arm unguarded' : 'tree only (the guarded agents did not run)'
}

// Two non-ran live arms in a row (a missing harness does not count: it is a
// standing fact, said once) are worth a push. A report written before 0.63
// carries no live_kind: line, so on a host with no status.json for it a
// standing no-harness reads as kind "" and counts as a miss, once per project
// at most (the next report carries its kind). Accepted: the push is still true
// (the arm did not run twice), and old reports hold no signal to tell them apart.
// The push matters because the live arm is the only source of
// most data-safety findings. The final milestone has no next kickoff, so it
// says what waits.
const notifyText = (r) => {
  const bits = []
  const envMiss = (l) => l && l.status && l.status !== 'ran' && l.kind !== 'no-harness' && l.kind !== 'no-surface'
  if (envMiss(r.live) && envMiss(r.prevLive)) bits.push(`The product check's live arm did not run twice in a row (${oneLine(r.live.reason, 80)}).${r.servicesUp ? ` Start the services with: ${oneLine(r.servicesUp, 80)}` : ''}`)
  if (r.final) {
    const n = r.notes.filter((x) => x.action !== 'none').length
    bits.push(`${oneLine(r.milestone, 20)} is the last milestone: ${n} product check note${n === 1 ? '' : 's'} wait for you. Run /sweap:roadmap.`)
  }
  return bits.length ? bits.join(' ') : null
}
// PURE-END
// ---------------------------------------------------------------------------

const A = parseArgs(args)
const M = A.milestone
if (A.bad || !M || !/^[A-Za-z][A-Za-z0-9.]*$/.test(M)) {
  // The check never gates a milestone, so a bad launch is a reason, not a throw.
  return { status: 'stopped', milestone: M || null, reason: `product-check: pass args as an object {milestone: "F6", sha: "<40 hex>"} — got ${JSON.stringify(args)}` }
}

// ---------------------------------------------------------------------------
// One dispatcher, as in run.js: agent() resolves to null on a dead agent and
// throws on other failures; neither may abort the check without a report.
const call = async (prompt, opts) => {
  try {
    const out = await agent(prompt, opts)
    if (out === null || out === undefined) return { ok: false, why: `agent "${opts.label}" returned nothing (stopped, usage limit, API death, or a schema over the 4,096-character cap)` }
    return { ok: true, value: out }
  } catch (e) {
    return { ok: false, why: `agent "${opts.label}" threw: ${String((e && e.message) || e)}` }
  }
}
// Every stage runs as a sweap plugin agent, addressed by its scoped name in a
// plugin install and its bare name in a local checkout. It never falls back to
// no agent type: product-arm's toolset and its guard are the isolation.
const PLUGIN_NAME = 'sweap'
const PC_AGENTS = { arm: 'product-arm', live: 'product-live', stage: 'product-stage' }
const resolved = {}
const callAs = async (role, prompt, opts) => {
  const bare = PC_AGENTS[role]
  const queue = [resolved[role], `${PLUGIN_NAME}:${bare}`, bare].filter(Boolean)
  const tried = []
  let last = null
  while (queue.length) {
    const candidate = queue.shift()
    if (tried.includes(candidate)) continue
    tried.push(candidate)
    last = await call(prompt, { ...opts, agentType: candidate })
    if (last.ok) { resolved[role] = candidate; return last }
    if (!/agent type .*not found|unknown agent/i.test(last.why)) return last
  }
  return { ok: false, why: `no agent type resolves to ${bare} (tried ${tried.join(', ')}): the plugin this session loaded is older than this workflow — /reload-plugins, then resume this run` }
}

const STATE_ROOT = '${SWEAP_STATE_DIR:-$HOME/.local/state/sweap}'

// ---------------------------------------------------------------------------
phase('Preflight')
const PREFLIGHT = {
  type: 'object',
  required: ['already', 'running', 'primary', 'default_branch', 'sha', 'date', 'backlog_dir', 'dir', 'swept', 'excluded', 'surface', 'surface_reason', 'live', 'prev', 'final', 'docs'],
  properties: {
    already: { type: 'boolean', description: 'true when a finished check for this milestone and commit exists (status.json finished, or a committed report with this sha)' },
    already_report: { type: 'string', description: 'its report path when already is true, else ""' },
    running: { type: 'string', description: '"" unless `sweap-product-check begin` exited 4; then its message' },
    primary: { type: 'string', description: 'absolute path of the primary checkout' },
    default_branch: { type: 'string' },
    sha: { type: 'string', description: 'the pinned commit, 40 hex' },
    date: { type: 'string', description: 'date -u +%F' },
    backlog_dir: { type: 'string', description: 'backlog.dir from the sweap config, with a trailing slash (roadmap/ by default)' },
    dir: { type: 'string', description: 'absolute path of this check\'s state directory' },
    swept: { type: 'array', items: { type: 'string' }, description: 'what the sweep removed or stopped, one line each' },
    excluded: { type: 'array', items: { type: 'string' }, description: 'paths removed from the tree' },
    surface: { enum: ['ui', 'none'] },
    surface_reason: { type: 'string' },
    live: {
      type: 'object',
      required: ['ok', 'kind', 'reason', 'harness'],
      properties: {
        ok: { type: 'boolean' },
        kind: { enum: ['ok', 'no-harness', 'environment', 'permission', 'no-surface'] },
        reason: { type: 'string', description: 'empty when ok; otherwise what is missing and the command that would fix it' },
        services_up: { type: 'string', description: 'the declared services.up command, or ""' },
        harness: { type: 'string', description: 'everything the live arm needs, spelled out: the e2e package and config path, how its webServer starts the app (command, env), the per-run database create and drop commands the project ships (their exact names), the mail catcher URL and how to filter by address, the fakes for SMS and billing (each only when the product keeps data, sends mail, or uses SMS or billing; say which it has none of), the hashed e2e port range if the harness declares one, the e2e env vars that turn rate limits off' },
        port: { type: 'integer', description: 'a free port OUTSIDE the e2e harness\'s hashed range (checked free), or 0 when not ok' },
      },
    },
    prev: {
      type: 'object',
      required: ['sha', 'open', 'closed', 'open_count', 'cut', 'dropped_goals', 'live_status', 'live_kind'],
      properties: {
        sha: { type: 'string', description: 'the commit the last check ran on, "" when there is none' },
        open: { type: 'array', items: { type: 'object', required: ['key', 'severity', 'cls', 'kind', 'hold', 'title', 'where'], properties: { key: { type: 'string' }, severity: { type: 'string' }, cls: { type: 'string' }, kind: { type: 'string', description: 'defect, missing-capability or question; defect when the line has no kind column' }, hold: { type: 'string', description: '"" for "-" or a line with no hold column' }, title: { type: 'string' }, where: { type: 'string' } } } },
        closed: { type: 'array', items: { type: 'object', required: ['key', 'title'], properties: { key: { type: 'string' }, title: { type: 'string' } } } },
        open_count: { type: 'integer', description: 'the `open:` number in that report\'s frontmatter' },
        cut: { type: 'array', items: { type: 'string' }, description: 'task ids that report lists as cut' },
        dropped_goals: { type: 'array', items: { type: 'string' }, description: 'the goals under "## Dropped" in the committed tasks.md AND in the newest not-yet-landed state copy, both lists joined' },
        live_status: { type: 'string', description: 'the first word of its live: line, "" when none' },
        live_kind: { type: 'string', description: 'its status.json live_kind if there is one, else its report\'s `live_kind:` frontmatter line ("" when neither has one)' },
      },
    },
    final: { type: 'boolean', description: 'true when this milestone holds the launch: true item, or no milestone after it in the index has open items' },
    tasks_blob: { type: 'string', description: '`git rev-parse origin/<default>:<backlog.dir>product-checks/tasks.md`, or "" when there is none' },
    deliberate: { type: 'array', items: { type: 'string' }, description: 'the lines under "## Deliberate choices" in the surface contract on origin/<default>, verbatim; [] when there are none' },
    docs: { type: 'string', description: 'tree-relative paths of the product docs and the surface contract (ui.contract, default docs/ui/surface-contract.md), comma separated' },
  },
}
const pre = await callAs('stage',
  `You are the Preflight of an unattended product check of milestone ${M}. Follow these steps in order and return the JSON. Run every command yourself; ask nobody; never stop, recreate or prune a container; never edit a tracked file.\n\n` +
    `1. Resolve the primary checkout P: the parent of \`git rev-parse --path-format=absolute --git-common-dir\`. repo = basename of P. Read the \`## sweap config\` block of P/CLAUDE.md for backlog.dir (default roadmap/), backlog.file, services.up, ui.contract. default_branch from \`git -C P symbolic-ref --short refs/remotes/origin/HEAD\` (strip origin/), else main. \`git -C P fetch -q origin <default>\`.\n` +
    `2. The commit: ${A.sha ? `${A.sha} — resolve it with \`git -C P rev-parse --verify ${A.sha}^{commit}\` and return the full 40-hex sha.` : `\`git -C P rev-parse origin/<default>\` (no commit was pinned by the caller).`} sha7 = its first 7. date = \`date -u +%F\`.\n` +
    `3. STATE = "${STATE_ROOT}/<repo>/product-checks", dir = STATE/${M}-<sha7>. ALREADY DONE?${A.recheck ? ' The human asked to check this commit again (recheck): skip this step.' : ` If dir/status.json says "finished": true and dir/report.md exists, or a file in <default>'s <backlog.dir>product-checks/ (\`git -C P ls-tree --name-only origin/<default> <backlog.dir>product-checks/\`, read with git show) has frontmatter milestone: ${M} and sha: <the full sha>: set already true, already_report to that path, and return now with the other fields filled as far as known (empty strings and lists for the rest).`}\n` +
    `4. SWEEP FIRST, before anything else is created: \`sweap-product-check sweep-all STATE --except dir\` (it stops only processes the earlier attempts recorded and that are still the same command, drops only the databases they recorded, removes their trees, marks each swept directory cleaned, and leaves alone a check that is still running). Put its output lines in swept.\n` +
    `5. CLAIM THIS CHECK: \`sweap-product-check begin dir ${M} <sha> ${A.launched_by !== 'hand'}${A.recheck ? ' --recheck' : ''}\`. It sweeps what a dead earlier attempt of this same check left, writes dir/status.json and dir/live. If it exits 4, another attempt of this check is running: put its message in running and return at once (other fields as far as known).\n` +
    `6. BUILD THE ARMS' TREE: \`mkdir dir/tree && git -C P archive <sha> | tar -x -C dir/tree\` (no .git: the arms get files, never history). Then delete from the tree, and list in excluded: the backlog dir, the backlog file, every directory named audits, discovered, product-checks or sessions, docs/research, .claude/, and every CLAUDE.md, AGENTS.md and CLAUDE.local.md at any depth. Delete every symlink in the tree whose target resolves outside it.\n` +
    `7. SURFACE: "ui" when the tree has product screens a user meets (routes, pages, screens of a web or mobile app), else "none" with the reason (a library, a CLI, a pure API).\n` +
    `8. THE LIVE ARM'S GATE. ok only when ALL hold: a Node \`@playwright/test\` e2e harness (the live arm drives only through it) that brings the app up locally with throwaway data; per-run isolation for the data the product keeps, when it keeps any (a database the project's own script creates and drops per run id, never the dev database or one fixed database a run could share); fakes for the mail, SMS and billing it uses, when it uses any (a local mail catcher, fake providers); local pages only, never staging or production; surface is ui. Bring services up exactly as /sweap:milestone's environment pre-flight does: if services.up is declared, \`docker info\`; if that fails on macOS with the docker CLI present, \`open -a Docker\` and poll \`docker info\` every 3 s for up to 90 s; then run services.up. Never stop, recreate or prune anything. Then, for the commands the live arm will need (the database create and drop scripts in list or dry-run mode, when the product keeps data; \`kill -0 $$\`), run each once harmlessly; a refusal makes kind "permission". kind: "no-harness" when the project has no such harness (a standing fact), "environment" when a service would not come up, "permission" when a command was refused, "no-surface" when surface is none. Pick port: a free port outside the harness's hashed e2e port range when it declares one (check the port and its neighbours are free with lsof).\n` +
    `9. THE LAST CHECK. Among STATE's other directories with status.json "finished": true, and the reports in <default>'s <backlog.dir>product-checks/ (not tasks.md), take the newest by date then started. From its report: sha (frontmatter), the "## Open findings" lines as open (each line is key · severity · class · kind · hold · title · where; an older line without the kind and hold columns is key · severity · class · title · where), the "## Closed findings" lines as closed, open_count from its \`open:\` frontmatter, the task ids its "## Not runnable or cut" section lists as cut, live_status (first word of its live: line), live_kind from its status.json if there is one, else its report's \`live_kind:\` frontmatter line ("" when neither has one). No earlier check: sha "", every list empty, open_count 0. dropped_goals: the "## Dropped" lines of <default>'s <backlog.dir>product-checks/tasks.md (the human's copy) joined with those of the newest state tasks.md whose status.json has no landed_pr. tasks_blob: \`git -C P rev-parse origin/<default>:<backlog.dir>product-checks/tasks.md\` or "". deliberate: the lines under "## Deliberate choices" in the surface contract on origin/<default>.\n` +
    `10. final: true when ${M} holds an item with \`launch: true\`, or no milestone after ${M} in the backlog index has an item that is not done.\n` +
    `11. docs: the tree-relative paths of the product docs (README, docs/ minus research) and the surface contract, comma separated.\n\n` +
    `Return the JSON. Read no item file, note, audit or earlier report beyond what steps 3 and 9 name.`,
  { label: 'preflight', phase: 'Preflight', schema: PREFLIGHT, effort: 'medium' }
)
if (!pre.ok) return { status: 'stopped', milestone: M, reason: `preflight: ${pre.why}` }
const P = pre.value
// Derived here, not asked of the preflight agent (each field it returns counts
// against the schema cap: schema-size.test.mjs).
const repo = String(P.primary || '').replace(/\/+$/, '').split('/').pop()
const treeDir = `${String(P.dir || '').replace(/\/+$/, '')}/tree` // preflight step 6 builds it there
if (P.already) {
  log(`${M} was already checked at ${(P.sha || '').slice(0, 7) || A.sha}: ${P.already_report}`)
  return { status: 'already-done', milestone: M, sha: P.sha, report_path: P.already_report || null }
}
if (P.running) return { status: 'stopped', milestone: M, sha: P.sha || null, reason: `another attempt of this check is running or died less than 3 hours ago (${oneLine(P.running, 200)}): resume that run by its id instead of launching a new one` }
if (!/^[0-9a-f]{40}$/.test(String(P.sha))) return { status: 'stopped', milestone: M, reason: `preflight resolved the commit as "${P.sha}", not 40 hex` }
if (A.sha && /^[0-9a-f]{40}$/.test(A.sha) && P.sha !== A.sha) return { status: 'stopped', milestone: M, reason: `preflight resolved ${P.sha}, not the pinned ${A.sha}` }
const sha7 = P.sha.slice(0, 7)
const prev = P.prev && P.prev.sha ? P.prev : { sha: '', open: [], closed: [], cut: [], dropped_goals: (P.prev && P.prev.dropped_goals) || [], live_status: '', live_kind: '' }
if (P.swept.length) log(`swept: ${P.swept.join('; ')}`)
// The isolation level is read off what actually ran: which agent types the
// readers resolved to (only product-arm and product-live are guarded). The shell
// guard on the live arm is a seatbelt, not a jail: it denies the destructive
// commands it can recognise, never everything a shell line can do.
const ISOLATION_DETAIL =
  'The arms read a git-archive tree with no .git and no backlog, audits, notes, research or earlier reports. product-arm is Read/Grep/Glob only and a PreToolUse guard denies it any path outside the check directories. ' +
  'omitClaudeMd: true withholds the project\'s CLAUDE.md from both arm agents (documented for subagents, not witnessed for plugin agents). Not withheld: auto-memory and the session\'s own user messages, if Claude Code passes them to workflow agents. ' +
  'The live arm needs Bash. Its file tools are guarded, and the hook denies the destructive container, service and git commands it can recognise in a shell line, but that is a seatbelt, not a jail: a shell line cannot be fully parsed, so its reads and anything the denylist misses are instruction-governed.'

const cleanup = async () => {
  const c = await callAs('stage',
    `Clean up after the product check in ${P.dir}: run \`sweap-product-check sweep ${P.dir}\` (it stops only the processes this check recorded and that are still the same command, drops only the databases it recorded, deletes the tree and marks the directory cleaned; report.md, status.json, notes.json and live/ stay). Return its output.`,
    { label: 'cleanup', phase: 'Cleanup', effort: 'low' })
  if (!c.ok) log(`cleanup did not finish (${c.why}); the next check's preflight sweeps it`)
  return c
}

// A project with no product surface: one line, not red.
// The bundle crosses one agent as text, so it carries a digest of itself: unpack
// recomputes it and refuses a copy that dropped a note or cut the report.
// Written only when unpack printed its own success line: a stage that returned
// "FAILED: … command not found: sweap-product-check" once counted as written
// (a consumer's first check, 2026-12-22, a stale plugin bin on PATH), and the
// report was in no file. A resume replays that same reply, so the fix is to
// rerun unpack itself, from a session that has the plugin's current bin/.
const writeAndFinish = async (bundle, label) => {
  const text = JSON.stringify(bundle)
  const unpack = `sweap-product-check unpack ${P.dir} ${digestOf(text)}`
  const w = await callAs('stage',
    `Write the product check's results to its state directory. Use the Write tool to create ${P.dir}/bundle.json with EXACTLY the JSON below, byte for byte (do not reformat, summarise or fix it), then run \`${unpack}\` and return its last line. If unpack says the digest does not match, write the file again from the JSON below and rerun it once.\n\n${text}`,
    { label, phase: 'Report', effort: 'low' }
  )
  const finish = `If ${P.dir}/report.md exists and its status.json says finished: true, it was written after all: land it. Otherwise, if ${P.dir}/bundle.json exists, run \`${unpack}\` from a session whose sweap plugin is current (/reload-plugins or a fresh session); if it does not, resume this run once by run id`
  if (!w.ok) return { ...w, why: `${w.why}. ${finish}` }
  const said = typeof w.value === 'string' ? w.value : JSON.stringify(w.value)
  // unpack prints the joined, normalised path: compare normalised paths.
  const norm = (d) => String(d).replace(/\/\.(?=\/|$)/g, '').replace(/\/{2,}/g, '/').replace(/\/+$/, '')
  const line = `written ${norm(P.dir)}/report.md`
  const printed = said.split('\n').some((l) => { const m = l.trim().replace(/^`+|`+$/g, '').trim().match(/^written (\S+)$/); return !!m && norm(m[1]) === line.slice(8) })
  if (!printed) return { ok: false, why: `unpack did not say it wrote the report (the stage returned: ${oneLine(said, 200)}). ${finish}` }
  return w
}
if (P.surface === 'none') {
  const live = { status: 'skipped', kind: 'no-surface', reason: oneLine(P.surface_reason, 160) || 'no product surface' }
  const stats = armStats({ A: { skipped: true }, B: { skipped: true }, C: { skipped: true } }, [])
  // A "none" verdict carries the last ledger unchanged: one wrong call must not
  // make the next check mint fresh keys for every problem already filed.
  const kept = buildLedger({ failed: 'no surface checked', problems: [], earlier: [] }, prev)
  const report = renderReport({
    milestone: M, date: P.date, sha: P.sha, roles: [], tasks: 0, pairs: 0, live, isolation: 'no arms ran', isolationDetail: ISOLATION_DETAIL, stats,
    counts: stateCounts([], []), open: kept.open, closed: kept.closed, notes: [], diffFailed: '', prevSha: prev.sha, status: 'no-surface', surfaceNone: true,
    problems: [], earlier: [], minors: [], notRunnable: [], cut: [], refusedTasks: [], lostArms: [], falseClaims: [], mergeDropped: [], unverified: [],
  })
  const status = { milestone: M, sha: P.sha, sha7, date: P.date, finished: true, status: 'no-surface', live: live.status, live_kind: live.kind, live_reason: live.reason, report_name: `${M}-${P.date}.md`, audit_expected: A.launched_by !== 'hand', final: !!P.final, notify: null, landed_pr: null, counts: stateCounts([], []), notes: 0, tasks_blob: P.tasks_blob || '' }
  const w = await writeAndFinish({ status, report, notes: [], tasks_md: '' }, 'write')
  await cleanup()
  return { status: 'no-surface', milestone: M, sha: P.sha, state_dir: P.dir, report_path: `${P.dir}/report.md`, live: live.status, reason: live.reason, written: w.ok, ...(w.ok ? {} : { write_failed: w.why }), report }
}

// ---------------------------------------------------------------------------
phase('Tasks')
const TASKS = {
  type: 'object',
  required: ['roles', 'tasks', 'first_run'],
  properties: {
    roles: { type: 'array', items: { type: 'string' } },
    first_run: { type: 'boolean' },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'roles', 'goal', 'start', 'priority', 'source'],
        properties: {
          id: { type: 'string', description: 'T1, T2, ... stable across runs for a kept task' },
          roles: { type: 'array', items: { type: 'string' } },
          goal: { type: 'string', description: 'in the user\'s words' },
          start: { type: 'string', description: 'where the user starts: signed out (the sign-in page or an email) for arriving, else the home screen after sign-in, or where the previous task left them; a route is fine, a file is not' },
          priority: { type: 'integer', description: '1 first: rank by how many roles meet it times how often' },
          source: { enum: ['saved', 'extra', 'drafted'] },
        },
      },
    },
    pruned: { type: 'array', items: { type: 'string' }, description: 'saved tasks whose start screen or route no longer exists at the commit, with the reason' },
  },
}
const tasksOut = await callAs('stage',
  `Build the task list for the product check of milestone ${M} at ${P.sha}. The arms' tree is ${treeDir}; the primary checkout is ${P.primary}.\n\n` +
    `- The saved core: ${P.primary}/${P.backlog_dir}product-checks/tasks.md on ${P.default_branch} (\`git -C ${P.primary} show origin/${P.default_branch}:${P.backlog_dir}product-checks/tasks.md\`): it is the human's copy and their edits win. Only when the newest tasks.md in "${STATE_ROOT}/${repo}/product-checks" belongs to a check whose status.json has no landed_pr (its PR never opened) and is newer, start from that one instead, keeping the human's copy's Dropped goals. Keep each saved task and its id. Prune a saved task whose start screen or route no longer exists in the tree, and list it in pruned. Never re-add a dropped goal: ${(P.prev.dropped_goals || []).length ? (P.prev.dropped_goals || []).map((g) => JSON.stringify(oneLine(g, 120))).join(', ') : '(none)'}.\n` +
    `- No saved core (first_run true): draft one. Find the roles in the tree's code (permission checks, role enums) and docs${A.roles.length ? `, and keep only these roles the human picked: ${A.roles.join(', ')}` : ''}. Derive the top tasks per role from the product docs (${P.docs || 'README and docs/'}) and the milestone NAMES that \`sweap-product-check milestones\` prints (names only, never the text under them). One shared list: each task names every role that does it.\n` +
    `- Fresh extras: for what this milestone added, read only the list of changed route and screen files (\`git -C ${P.primary} diff --name-only ${prev.sha || `${P.sha}~1`} ${P.sha}\`) and the tree; add a task for each new thing a user can now do that no task covers (source "extra").\n` +
    `- The coverage rule is fixed, general method, the same for every project: a session's life (arrive, leave, hand the machine to a colleague) and each main object's life (create, find, change, undo or remove).\n` +
    `- Priority: 1 first, ranked by how many roles meet the task times how often they do.\n\n` +
    `Never read item files, discovered notes, audits or earlier reports, and never write what a task should produce: a task is a role, a goal in the user's words and a start, nothing else. Never quote a file path, an item id or a finding in a task.`,
  { label: 'tasks', phase: 'Tasks', schema: TASKS, effort: 'high' }
)
if (!tasksOut.ok) return { status: 'stopped', milestone: M, sha: P.sha, state_dir: P.dir, reason: `tasks: ${tasksOut.why}` }
const lint = lintTasks(tasksOut.value.tasks, prev.dropped_goals || P.prev.dropped_goals)
const tasks = rotateTasks(lint.kept, prev.cut)
if (lint.refused.length) log(`${lint.refused.length} task line(s) refused: ${lint.refused.map((r) => `${r.id} (${r.why})`).join(', ')}`)
const roles = [...new Set(tasks.flatMap((t) => t.roles))]
const pairs = pairsOf(tasks)
const taskList = tasks.map((t, i) => `${i + 1}. ${t.id} [${t.roles.join(', ')}] ${t.goal} — start: ${t.start || 'home after sign-in'}`).join('\n')

// ---------------------------------------------------------------------------
phase('Arms')
// The arms' prompts carry the tree, the roles, the tasks and the method. Nothing
// from the project's history: no earlier findings, notes, audits or suspicions.
const FINDING = {
  type: 'object',
  required: ['task', 'role', 'step', 'what', 'where', 'severity', 'how', 'deliberate'],
  properties: {
    task: { type: 'string' }, role: { type: 'string' }, step: { type: 'string' },
    what: { type: 'string', description: 'what happens, in the user\'s terms' },
    where: { type: 'string', description: 'tree-relative file:line, or a screenshot path' },
    severity: { enum: ['critical', 'major', 'minor'] },
    how: { enum: ['seen', 'read', 'inferred'] },
    deliberate: { type: 'boolean', description: 'the code or the surface contract says this was chosen' },
  },
}
const ARM_OUT = { type: 'object', required: ['findings'], properties: { findings: { type: 'array', items: FINDING }, site_map: { type: 'string' } } }
const LIVE_OUT = {
  type: 'object',
  required: ['findings', 'setup', 'attempt', 'port', 'canary', 'pairs_run', 'pairs_total', 'tasks_run', 'tasks_cut', 'not_runnable', 'stopped_early'],
  properties: {
    findings: { type: 'array', items: FINDING },
    setup: { type: 'string', description: 'exactly what was run to set up, with the database name and port' },
    attempt: { type: 'string', description: 'the attempt suffix read from the shell' },
    port: { type: 'integer' },
    canary: { type: 'object', required: ['page_served', 'signup', 'first_step', 'mail_read'], properties: { page_served: { type: 'boolean' }, signup: { type: ['boolean', 'null'], description: 'null only when the product has no sign-up' }, first_step: { type: ['boolean', 'null'], description: 'when signup is null: true when the first task\'s first step completes; null otherwise' }, mail_read: { type: ['boolean', 'null'], description: 'null only when the product sends no mail' } } },
    pairs_run: { type: 'integer' }, pairs_total: { type: 'integer' },
    tasks_run: { type: 'array', items: { type: 'string' } },
    tasks_cut: { type: 'array', items: { type: 'string' } },
    not_runnable: { type: 'array', items: { type: 'object', required: ['task', 'where'], properties: { task: { type: 'string' }, where: { type: 'string' } } } },
    stopped_early: { type: ['object', 'null'], required: ['at_task', 'why'], properties: { at_task: { type: 'string' }, why: { type: 'string' } } },
    salvaged: { type: 'boolean' },
  },
}
const FINDING_RULES =
  `Report each problem as: task and step, role, what happens, where (tree-relative file:line, or a screenshot path), severity (critical, major or minor), how it is known (seen, read in code, inferred), and deliberate (true when the code or the surface contract says it was chosen — report it anyway). ` +
  `Use absolute paths under ${treeDir} for every Read, Grep and Glob, and always pass Grep and Glob a path: anything outside the tree is denied. The tree has no history, backlog or earlier findings, by design; do not look for them.`
const METHOD_A =
  `A. CODE TASK WALKTHROUGH. Walk each task step by step from where the user starts, reading the route and component code. At each step answer: what is visible, and which action the user takes; will they try it, see the control, connect it to their goal, and see that it worked; what opens, over which screen, and what stays behind it while it is open; where save, close and an error land; how they get back (Back, a breadcrumb, close, the nav). A step with no control for it is a finding.`
const METHOD_B =
  `B. STRUCTURE REVIEW. Build the navigation graph from the code: every route and nav entry (rail, menus, tabs, home cards); every link, navigate call, redirect and href, with file:line; for each overlay or child route, the screen rendered behind it; for each create or edit flow, where save and close go. ` +
  `A link that renders only under a condition (after a save, for one role, when data exists) is a conditional edge: read the condition before counting it as a path, and never count it as a standing one. ` +
  `Then check the graph for screens reachable only by typing a URL, dead ends, one-way links between related objects, two entries to the same thing, an opener that changes the screen behind it, flows of one kind that end in different places, and what the shell lacks on every screen (who is signed in, the account, a way to leave, help, search). ` +
  `Then apply Nielsen's 10 heuristics, the NN/g menu-design checklist and Krug's trunk test to each top-level screen. Put the site map in site_map.`
const methodIntro = `The methods are fixed, general usability method (cognitive walkthrough, graph checks, Nielsen, NN/g, Krug), the same for every project, so counts compare across runs. Tasks (role, goal, start), in priority order:\n${taskList}\n\nRoles: ${roles.join(', ')}.\n\n`
const LIVE_DIR = `${P.dir}/live`
const METHOD_C =
  `C. LIVE TASK TEST on a throwaway local copy. The tree is ${treeDir}; your log, screenshots and scripts go under ${LIVE_DIR}. The project's harness, as preflight found it:\n${P.live.harness}\n\n` +
  `- CONTINUE, NEVER REDO: if ${LIVE_DIR}/arm-c.log exists, an earlier attempt of this same check died. Run \`sweap-product-check sweep ${P.dir} --keep-tree\` first (it stops what that attempt recorded and drops its database), then set up again and continue after the last task the log marks finished.\n` +
  `- SET UP: read the attempt suffix from the shell (\`date +%s\`) and use it in every database name and mail address you create (pc_${M.toLowerCase().replace(/[^a-z0-9]/g, '')}_${sha7}_<suffix>). Install dependencies in the tree (the tree has no .git: a project script that calls git fails here, which is an environment limit to report, never a product finding). When the product keeps data, create the per-run database with the project's own script. RECORD EVERY RESOURCE the moment you create it, so a later sweep can remove exactly that and nothing else: \`sweap-product-check record ${P.dir} drop <absolute dir to run it from> <the project's drop command with the full database name>\` for the database, and \`sweap-product-check record ${P.dir} pid <pid> <a word from the server's command line>\` for the server you start. Start the app the way the e2e config's webServer does, on port ${P.live.port || '<a free port outside the harness range>'} (strict: a busy port fails instead of moving), with the e2e config's fakes and rate limits off, under \`caffeinate -i\` on macOS, in the background with an explicit timeout (\`timeout 7200\` or the Bash tool's longest background timeout).\n` +
  `- CANARY before any task: the first page a user meets is served; one sign-up completes (null only when the product has no sign-up; then the first task's first step completes); one mail is read (null only when it sends none). A canary that fails means the environment is broken: stop, report it in canary, and report no product findings from it.\n` +
  `- LIVENESS before each task: the server answers; the database is reachable, when the product keeps data; the mail catcher answers, when it sends mail. A product with no database or no mail has nothing more to probe, and that is never a reason to stop. A dead server you started: restart it once and log it. A shared service down: stop, set stopped_early {at_task, why}, and never record a task as a product failure when the probe failed.\n` +
  `- DRIVE with one small Playwright script per task step, headless Chromium from the project's installed @playwright/test. Cookies per user; log console errors and HTTP responses of 400 or above. When the product sends mail, read codes and invitations from the mail catcher, filtered by this attempt's addresses; delete nothing from it.\n` +
  `- SEED through the UI as each role would, following the seed rules in your agent definition.\n` +
  `- TEST: start where the user starts and click; never deep-link inside a task. Screenshot every step into ${LIVE_DIR}. Mid-task, refresh, press Back, and open the step's URL directly. Try the destructive actions the task meets (remove, cancel, a conflict with existing data) and note whether there is a confirmation and an undo. Anything not on screen (a message sent, a job queued) is inferred. A flow a fake cannot finish is not runnable: say where it stopped.\n` +
  `- BUDGET: every task once at desktop width, every role at least once, the first five tasks again at 390 px. When time runs short, cut from the end of the list and list the cut task ids.\n` +
  `- LOG as you go: append one line per finished task and every finding to ${LIVE_DIR}/arm-c.log, so a later attempt can continue.\n` +
  `- Count pairs_total as the role-task pairs in the list (${pairs}) and pairs_run as those you ran.\n` +
  `- DO NOT CLEAN UP the server or the database: the Cleanup stage runs \`sweap-product-check sweep\` after the report.`

const ARMS = [
  { key: 'A', role: 'arm', prompt: `${methodIntro}${METHOD_A}\n\n${FINDING_RULES}`, schema: ARM_OUT },
  { key: 'B', role: 'arm', prompt: `${methodIntro}${METHOD_B}\n\n${FINDING_RULES}`, schema: ARM_OUT },
  { key: 'C', role: 'live', prompt: `${methodIntro}${METHOD_C}\n\n${FINDING_RULES}`, schema: LIVE_OUT },
]
const VERIFY = {
  type: 'object',
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['index', 'verdict', 'severity', 'evidence'],
        properties: {
          index: { type: 'integer', description: 'the [n] of the claim you judged' },
          verdict: { enum: VERDICTS },
          severity: { enum: SEVERITIES, description: 'the severity you set after checking' },
          evidence: { type: 'string', description: 'the code (path:line, quoted) or the screenshot or log line you opened' },
        },
      },
    },
  },
}
const verifyPrompt = (arm, list) =>
  `Verify every claim below from arm ${arm} of a product check, one verdict each, by index. Open the code at file:line in ${treeDir}${arm === 'C' ? ` or the screenshot or log under ${LIVE_DIR}` : ''} for each one; never verify from the claim's own words. Verdicts: true; false (the code or screenshot contradicts it); deliberate (the code, the surface contract or a doc says it was chosen — a question for the human, not a defect); misleading (the behaviour was chosen but it is shown or described wrongly). An inferred claim is verified in code or it is false. Set the severity yourself. ${FINDING_RULES}\n\n` +
  list.map(({ f, i }) => `[${i}] (${f.severity}, ${f.how}) task ${oneLine(f.task, 20)}, ${oneLine(f.role, 40)}, step ${oneLine(f.step, 80)}: ${oneLine(f.what, 400)} — where: ${oneLine(f.where, 200)}`).join('\n')

const armResults = await pipeline(
  ARMS,
  async (arm) => {
    if (arm.key === 'C' && !P.live.ok) return { key: 'C', skipped: true }
    const r = await callAs(arm.role, arm.prompt, { label: `arm ${arm.key}`, phase: 'Arms', schema: arm.schema, effort: 'high' })
    if (r.ok) return { key: arm.key, out: r.value }
    if (arm.key !== 'C') return { key: arm.key, lost: true, why: r.why }
    // A dead live arm keeps what it logged: a salvage reader turns the log into findings.
    const s = await callAs('arm',
      `The live arm of a product check died. Read ${LIVE_DIR}/arm-c.log and the screenshots beside it, and return what it had established: the findings it logged, the canary results, the pairs it finished, and the task where it stopped (stopped_early). Report nothing it did not log. ${FINDING_RULES}`,
      { label: 'salvage C', phase: 'Arms', schema: LIVE_OUT, effort: 'medium' })
    return s.ok ? { key: 'C', out: { ...s.value, salvaged: true }, why: r.why } : { key: 'C', lost: true, why: `${r.why}; salvage: ${s.why}` }
  },
  async (res) => {
    if (!res || !res.out) return res
    const findings = Array.isArray(res.out.findings) ? res.out.findings : []
    const list = majorsToVerify(findings)
    let verdicts = []
    if (list.length) {
      const v = await callAs('arm', verifyPrompt(res.key, list), { label: `verify ${res.key}`, phase: 'Arms', schema: VERIFY, effort: 'high' })
      if (v.ok) verdicts = v.value.verdicts
      else log(`verifier for arm ${res.key} returned nothing: its ${list.length} critical/major claim(s) stay unverified`)
    }
    return { ...res, findings: applyVerdicts(findings, verdicts).map((f) => ({ ...f, arm: res.key, id: `${res.key}${f.index + 1}` })) }
  }
)
// Tagged by key, never read by position.
const arms = {}
for (const r of armResults.filter(Boolean)) arms[r.key] = r
for (const k of ['A', 'B', 'C']) if (!arms[k]) arms[k] = { key: k, lost: true, why: 'the arm\'s pipeline dropped it' }
const lostArms = ['A', 'B', 'C'].filter((k) => arms[k].lost)
if (lostArms.length) log(`arm(s) ${lostArms.join(', ')} returned nothing: the report is partial`)
// The pair count is the script's, from the task list, never the arm's own total.
const live = liveStatus(P.live.ok ? { ok: true } : { ok: false, kind: P.live.kind, reason: P.live.reason }, arms.C.out ? { ...arms.C.out, pairs_total: pairs } : null)
log(`live arm: ${live.status}${live.reason ? ` (${live.reason})` : ''}`)
// What a broken environment produced is listed, never merged or filed.
const liveKept = keepLiveFindings(arms.C.findings, live, arms.C.out || null, tasks.map((t) => t.id))
if (arms.C.findings) arms.C.findings = liveKept.kept
if (liveKept.dropped.length) log(`${liveKept.dropped.length} live finding(s) set aside: the environment, not the product, failed`)

// ---------------------------------------------------------------------------
phase('Merge')
const allFindings = ['A', 'B', 'C'].flatMap((k) => arms[k].findings || [])
const pool = allFindings.filter((f) => f.status === 'true' || f.status === 'misleading' || f.status === 'deliberate')
const MERGED = {
  type: 'object',
  required: ['problems', 'dropped'],
  properties: {
    problems: {
      type: 'array',
      items: {
        type: 'object',
        required: ['title', 'severity', 'class', 'kind', 'members', 'who', 'where', 'evidence'],
        properties: {
          title: { type: 'string' },
          severity: { enum: SEVERITIES },
          class: { enum: CLASSES, description: 'security: authz, tenancy or personal data reaching someone it should not; data-loss: a user\'s data destroyed or irreversibly corrupted; wrong-data: a user is shown something false; outage: a user cannot complete a task; none otherwise. The class goes on built behaviour that is wrong; an absence is a missing-capability, whatever harm it causes.' },
          kind: { enum: KINDS, description: 'defect: built behaviour that is wrong; missing-capability: something nobody built; question: a choice the code or contract says was made' },
          members: { type: 'array', items: { type: 'string' }, description: 'the claim ids (A3, C7, ...) this problem merges' },
          who: { type: 'string', description: 'who meets it and how often' },
          where: { type: 'string' }, evidence: { type: 'string' },
        },
      },
    },
    dropped: { type: 'array', items: { type: 'object', required: ['id', 'why'], properties: { id: { type: 'string' }, why: { type: 'string' } } } },
  },
}
let merged = null
if (pool.length) {
  const m = await callAs('arm',
    `Merge these verified product-check claims by root cause: one problem per cause, listing every claim id it covers in members. Set the severity and the class of each problem, and its kind. Account for every id: each one is in a problem, or in dropped with the reason (a duplicate of nothing, an environment artefact). Do not re-verify. ${FINDING_RULES}\n\n` +
      pool.map((f) => `${f.id} (${f.severity}, ${f.status}, ${f.how}) ${oneLine(f.role, 40)} · ${oneLine(f.task, 20)}: ${oneLine(f.what, 300)} — ${oneLine(f.where, 160)}${f.verifyEvidence ? ` — checked: ${f.verifyEvidence}` : ''}`).join('\n'),
    { label: 'merge', phase: 'Merge', schema: MERGED, effort: 'high' })
  if (m.ok) merged = m.value
  else log(`merge agent returned nothing: every verified claim stands as its own problem`)
}
const mc = mergeCoverage(merged, pool)
if (mc.unmerged.length && merged) log(`⚠ the merge left out ${mc.unmerged.length} verified claim(s); each is a problem of its own: ${mc.unmerged.join(', ')}`)

// ---------------------------------------------------------------------------
phase('Diff')
const DIFF = {
  type: 'object',
  required: ['prev_entries_read', 'problems', 'prev'],
  properties: {
    prev_entries_read: { type: 'integer', description: 'how many earlier open findings you were given and read' },
    problems: { type: 'array', items: { type: 'object', required: ['index', 'prev_key', 'state', 'evidence'], properties: { index: { type: 'integer' }, prev_key: { type: 'string', description: 'the earlier key it is the same problem as, or ""' }, state: { enum: ['matched', 'introduced', 'newly-seen'] }, evidence: { type: 'string', description: 'the git output that decided it' } } } },
    prev: { type: 'array', items: { type: 'object', required: ['key', 'code_shows_fix', 'evidence'], properties: { key: { type: 'string' }, code_shows_fix: { type: 'boolean' }, evidence: { type: 'string', description: 'the code at the new commit that shows the fix, quoted with path:line' } } } },
  },
}
let diff = null
if (prev.sha && (mc.problems.length || prev.open.length)) {
  const d = await callAs('stage',
    `Compare this product check (milestone ${M}, commit ${P.sha}) with the last one (commit ${prev.sha}), in the repo at ${P.primary}. Use git only (\`git -C ${P.primary} show <sha>:<path>\`, \`git -C ${P.primary} log -S\`, \`git -C ${P.primary} grep\`); change nothing.\n\n` +
      `1. For each problem now, by index: is it the same problem as one of the earlier findings (open or closed)? Match on the user-visible problem and its cause, not the words. Matched: prev_key = that key, state "matched". Not matched: look at the code it cites at ${prev.sha}. If the construct that causes it did not exist there, state "introduced" and paste the git output that shows it; otherwise "newly-seen".\n` +
      `2. For each earlier OPEN finding: does the code at ${P.sha} show it fixed? code_shows_fix true only with the fixing code quoted (path:line); not seeing the problem is not evidence of a fix.\n` +
      `3. prev_entries_read: the number of earlier open findings below.\n\n` +
      `Problems now:\n${mc.problems.map((p, i) => `[${i}] ${p.severity} · ${p.title} · ${p.where} · ${p.evidence}`).join('\n') || '(none)'}\n\n` +
      `Earlier open findings (${prev.open.length}):\n${prev.open.map((o) => `${o.key} · ${o.severity} · ${o.title} · ${o.where}`).join('\n') || '(none)'}\n\n` +
      `Earlier closed findings:\n${(prev.closed || []).map((o) => `${o.key} · ${o.title}`).join('\n') || '(none)'}`,
    { label: 'diff', phase: 'Diff', schema: DIFF, effort: 'high' })
  if (d.ok) diff = d.value
} else if (prev.sha) diff = { prev_entries_read: 0, problems: [], prev: [] }   // nothing to compare on either side
const D = applyDiff(mc.problems, prev, diff, sha7, M)
if (D.failed) log(`⚠ diff failed: ${D.failed} — nothing is filed this run and the last check's open findings are carried unchanged`)

// ---------------------------------------------------------------------------
phase('Report')
// HOLDS. A problem the milestone audit already holds (same root cause), or one
// the human already called deliberate (a line under "## Deliberate choices" in the
// surface contract), is reported, never filed; the hold goes into the ledger, so
// the next milestone's check does not file it either.
const candidates = D.problems.filter((p) => fileAction(p, { live: live.status, diffFailed: !!D.failed, inAudit: new Set() }).action !== 'none')
let inAudit = new Set()
const deliberate = Array.isArray(P.deliberate) ? P.deliberate.map((l) => oneLine(l, 300)).filter(Boolean) : []
if (candidates.length && (A.audit_findings.length || A.launched_by !== 'hand' || deliberate.length)) {
  const DUP = { type: 'object', required: ['duplicates'], properties: { duplicates: { type: 'array', items: { type: 'object', required: ['key', 'held_by', 'match'], properties: { key: { type: 'string' }, held_by: { enum: ['audit', 'deliberate'] }, match: { type: 'string', description: 'the audit finding or the contract line it matches' } } } } } }
  const dd = await callAs('stage',
    `For each product-check problem below, say whether it is already held elsewhere, and only when it truly is: held_by "audit" when the milestone audit of ${M} already holds the same root cause; held_by "deliberate" when a line of the surface contract's "Deliberate choices" names this exact behaviour as chosen. The audit's confirmed findings: ${A.audit_findings.length ? A.audit_findings.map((f) => `${f.title} (${f.file})`).join('; ') : '(not passed)'}; also read ${P.primary}/${P.backlog_dir}audits/${M}.md if it exists on ${P.default_branch} or in an open PR (gh pr list --search "${M} audit"), including any ui axis. The deliberate choices: ${deliberate.length ? deliberate.map((l) => JSON.stringify(l)).join('; ') : '(none)'}.\n\n` +
      candidates.map((p) => `${p.key} · ${p.title} · ${p.where}`).join('\n'),
    { label: 'dedupe', phase: 'Report', schema: DUP, effort: 'medium' })
  if (dd.ok) {
    for (const x of dd.value.duplicates) {
      const p = candidates.find((c) => c.key === x.key)
      if (!p) continue
      if (x.held_by === 'audit') { inAudit.add(p.key); p.hold = `audit ${M}` } else if (x.held_by === 'deliberate') p.hold = 'deliberate'
    }
  }
}
const ctx = { live: live.status, diffFailed: !!D.failed, inAudit }
const reportName = `${M}-${P.date}.md`
const reportRel = `${P.backlog_dir}product-checks/${reportName}`
const notes = []
for (const p of D.problems) {
  const a = fileAction(p, ctx)
  p.filing = a.action
  notes.push({
    key: p.key, action: a.action, why: a.why, state: p.state, worse: !!p.worse, cls: p.cls, severity: p.severity, milestone: M, sha7,
    title: oneLine(`${p.kind === 'question' ? 'Is this deliberate? ' : ''}${p.title}`, 160),
    body: oneLine(
      `${a.action === 'gap' ? `harm: ${p.cls} — ${p.who}. ` : ''}${p.title}. Who meets it: ${p.who}. Where: ${p.where}. Evidence: ${p.evidence}. ` +
        `State: ${p.state}${p.worse ? ` (worse, was ${p.was})` : ''}${p.diffEvidence ? ` (${p.diffEvidence})` : ''}. Found by arm(s) ${p.arms.join('+')} of the product check of ${M} at ${sha7}; report ${reportRel}.`, 2000),
  })
}
for (const e of D.failed ? [] : D.earlier.filter((x) => x.state === 'fixed')) notes.push({ key: e.key, action: 'close', why: 'the code at the new commit shows the fix', evidence: e.diffEvidence, milestone: M, sha7, title: oneLine(e.title, 160) })

const { open, closed } = buildLedger(D, prev)
const counts = stateCounts(D.problems, D.earlier)
const stats = armStats(arms, D.problems)
const status = lostArms.length || live.status === 'partial' || live.status === 'degraded' ? 'partial' : 'report'
const minors = allFindings.filter((f) => f.status === 'minor')
const isolation = isolationOf(resolved, !!P.live.ok)
const report = renderReport({
  milestone: M, date: P.date, sha: P.sha, roles, tasks: tasks.length, pairs, live, isolation, isolationDetail: ISOLATION_DETAIL, stats, counts, liveDropped: liveKept.dropped,
  open, closed, notes, diffFailed: D.failed, prevSha: prev.sha, status, surfaceNone: false,
  problems: D.problems.map((p) => ({ ...p, note: p.filing !== 'none' ? p.filing : '' })), earlier: D.earlier, minors,
  notRunnable: (arms.C.out && arms.C.out.not_runnable) || [], cut: (arms.C.out && arms.C.out.tasks_cut) || [], refusedTasks: lint.refused, lostArms,
  falseClaims: allFindings.filter((f) => f.status === 'false'), mergeDropped: mc.dropped, unverified: allFindings.filter((f) => f.status === 'unverified'),
})
const notify = notifyText({ live, prevLive: { status: prev.live_status, kind: prev.live_kind }, servicesUp: P.live.services_up, final: !!P.final, notes, milestone: M })
const statusJson = {
  milestone: M, sha: P.sha, sha7, date: P.date, finished: true, status, live: live.status, live_kind: live.kind, live_reason: live.reason,
  report_name: reportName, audit_expected: A.launched_by !== 'hand', final: !!P.final, notify, landed_pr: null, counts,
  notes: notes.filter((n) => n.action !== 'none').length, cut: (arms.C.out && arms.C.out.tasks_cut) || [], arms: stats, isolation, tasks_blob: P.tasks_blob || '',
}
const tasksMd = renderTasks(M, P.date, tasks, prev.dropped_goals || P.prev.dropped_goals || [])
const written = await writeAndFinish({ status: statusJson, report, notes, tasks_md: tasksMd }, 'write')
if (!written.ok) log(`⚠ the report could not be written to ${P.dir}: ${written.why} — it is also in this run's return value`)

// ---------------------------------------------------------------------------
phase('Cleanup')
await cleanup()

return {
  status, milestone: M, sha: P.sha, key: `${M}-${sha7}`, state_dir: P.dir, report_path: `${P.dir}/report.md`, report_name: reportName,
  live: live.status, live_reason: live.reason, counts, arms: stats,
  notes: { gap: notes.filter((n) => n.action === 'gap').length, direction: notes.filter((n) => n.action === 'direction').length, close: notes.filter((n) => n.action === 'close').length },
  diff: D.failed ? `failed: ${D.failed}` : prev.sha ? 'ok' : 'baseline', lost_arms: lostArms, written: written.ok, ...(written.ok ? {} : { write_failed: written.why }), notify,
  // Journaled with the run: a resume re-delivers it even if the write failed.
  report,
}
