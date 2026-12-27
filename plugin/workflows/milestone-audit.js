export const meta = {
  name: 'milestone-audit-workflow',
  description: 'Adversarial cross-feature audit of a merged milestone (finders → refuters → confirmed findings)',
  whenToUse: 'After the last item of a milestone merges, before the next milestone brainstorm. Pass {range: "<base>..<head>", milestone: "F#"}, plus trial_lenses: ["a11y"] when an item of the milestone carries review-dimensions: ui and no earlier audit record has a filled "Trial lens a11y:" line (a bare milestone-id string is also accepted, e.g. "F6") or omit args and let the Scope stage infer the range from the item files at status: done under backlog.dir (roadmap/ by default; backlog.file is the index). The workflow throws if the resolved milestone does not match a requested one — it never silently falls back to auditing whatever merged most recently.',
  phases: [
    { title: 'Scope', detail: 'map the milestone surface (tables, routes, server fns) and resolve audit.lenses' },
    { title: 'Find', detail: 'one finder per lens over the merged whole' },
    { title: 'Refute', detail: 'one read-only refuter per finding (a lost one is replaced once); it cites code and scores, the pipeline cuts: above 0.9 removes a low or medium finding, any other score above 0.5 is escalated to the prover' },
    { title: 'Validate', detail: 'sandboxed run for findings reading could not settle: escalated scores, ticketed experiments, and every surviving medium-or-higher finding' },
  ],
}

const FINDINGS = {
  type: 'object',
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['title', 'file', 'severity', 'claim', 'evidence'],
        properties: {
          title: { type: 'string' },
          file: { type: 'string', description: 'repo-relative path, plus :line when known' },
          severity: { enum: ['critical', 'high', 'medium', 'low'] },
          claim: { type: 'string', description: 'the precise defect claim, falsifiable' },
          evidence: { type: 'string', description: 'code excerpts / reasoning that support the claim' },
        },
      },
    },
  },
}

// ONE SCALAR, NOT A TAXONOMY.
//
// Design memo: docs/research/2026-08-18-refuter-verdict-design.md. Every quote
// below was re-fetched as raw HTML and string-matched, per that memo's header.
//
// History, because the numbers are the argument. This was a boolean until
// 2026-08-16, when it became refuted/stands/unverifiable — and the panel's kill
// rate fell from 63-73% to 2.7% (1 of 36) on the next audit. The control that
// makes that causal: a parallel UI-critic axis, same 3-refuter majority shape,
// same milestone, same codebase, UNCHANGED prompt, held at 40% in that same run.
// Across 216 recorded verdicts the split was 210 stands / 6 refuted / 0
// unverifiable — the third label never once selected, in a run whose refuter
// prose openly said "UNVERIFIED BY READING / I could not run anything". The
// Validate stage below (which required >=2 `unverifiable` on a finding) was
// therefore not merely unused, it was structurally unreachable.
//
// The diagnosis is NOT "the wrong three labels". It is that a categorical
// verdict puts the decision boundary inside the model, where one adjective
// moves it 25x and nobody can see the dial. Read the shipped rule as a
// read-only agent saw it: `refuted` demanded "a positive, code-grounded
// disproof" from an agent that cannot run code; `unverifiable` demanded a named
// experiment and was DEMOTED to `stands` without one; `stands` demanded
// nothing. Two costly inlets, one free sink. Mass went where the shape sent it,
// which is the taxonomy working as specified rather than a model failure — and
// adding an option perturbs the distribution for non-semantic reasons in the
// first place: arXiv:2507.16199 names that Abstention Inflation and controls for
// it decisively — "Replacing \"Unknown\" with an unrelated random word produces
// an identical effect."
//
// So the refuter emits EVIDENCE and a SCALAR, and the PIPELINE cuts. That is
// what the labs actually ship: OpenAI's `score_model` grader returns
// `{"result": float, "steps": ReasoningStep[]}` and carries a separate
// `pass_threshold` in the grader config — the model scores, the system cuts,
// and there is no categorical verdict for a category to absorb. `unverifiable` does not come
// back as a label; it comes back as `experiment`, an OUT-OF-BAND ticket that
// SUSPENDS a finding for the Validate stage instead of resolving it. Being off
// the scoring axis entirely is the point: a ticket cannot take probability mass
// from a score the way a third label takes it from the other two.
const REFUTATION = {
  type: 'object',
  // SYMMETRIC EVIDENCE. This list does not branch on which way the score
  // points: the answer that leaves the finding alone cites code on exactly the
  // same terms as the answer that kills it. Under-pricing one direction is what
  // built the sink, and the enforcement is a SCHEMA VIOLATION (the model is
  // made to retry until the fields are there) — never a demotion. A demotion is
  // a drain into whichever label is cheapest, i.e. the mechanism this change
  // exists to delete, wearing a different hat.
  required: ['read', 'evidence', 'falsifier', 'confidence'],
  properties: {
    read: {
      type: 'string',
      description: 'the code you actually opened, as repo-relative path:line spans (callers and tests included)',
    },
    evidence: {
      type: 'string',
      description:
        'the code that bears on the claim, quoted. Contradicting it: cite the guard, check, test or control flow that does. Failing to contradict it: cite what you read that did not. Required either way.',
    },
    falsifier: {
      type: 'string',
      description: 'the concrete observation that would move your score in the other direction',
    },
    confidence: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: 'your probability, 0 to 1, that this finding is WRONG. The pipeline, not you, decides what that number kills.',
    },
    experiment: {
      type: 'string',
      description:
        'OUT-OF-BAND TICKET, optional and NOT a verdict: the exact command or test that would settle what reading cannot. Filing it never substitutes for your score, and never resolves the finding — it routes the finding to an agent that can run things.',
    },
  },
}

// The Validate stage's verdict — same shape of question, but earned by running
// something rather than by reading, which is the entire point of that stage.
//
// Deliberately still categorical, and deliberately still three-valued, unlike
// the refuter's above. The objection to a label is that it lets a capability
// limit masquerade as a judgment about the code; here the agent HAS the
// capability, its answer is backed by a pasted command and its actual output,
// and 'unverifiable' means "I tried to run it and something blocked me" — a
// fact it earned rather than a bucket it fell into. Nothing routes onward from
// this stage either, so there is no downstream gate for a third label to
// starve. If this ever stops being terminal, revisit it.
const PROOF = {
  type: 'object',
  required: ['verdict', 'evidence'],
  properties: {
    verdict: { enum: ['refuted', 'confirmed', 'unverifiable'] },
    evidence: { type: 'string', description: 'the command actually run and its actual output, pasted' },
    reason: { type: 'string' },
  },
}

// The audit exists to catch what per-PR review structurally cannot:
// cross-feature interactions, systemic patterns, and plan-level mistakes.
//
// Generic, domain-free default lenses. Projects extend via `audit.lenses` in
// the CLAUDE.md `## sweap config` block (e.g. "default + [x, y]").
// Keys match the playbook's "How this project is configured" listing
// (correctness, authz/security, data-integrity, concurrency/races,
// test-integrity, api-contract) — keep them in sync if either changes.
const DEFAULT_LENSES = [
  { key: 'correctness',    prompt: 'Audit the merged milestone for logic errors: off-by-one, wrong conditionals, unhandled return values, contract mismatches between callers and callees across the milestone surface.' },
  { key: 'authz',          prompt: 'Audit authorization at every server entry point: writes gated by the project permission model; checks that gate the UI but not the server call; roles reaching data they should not.' },
  { key: 'data-integrity', prompt: 'Audit data lifecycle as one system: create/update/archive/delete interactions with search, pagination, and references; uniqueness under concurrent writes; orphaned rows after delete.' },
  { key: 'concurrency',    prompt: 'Audit races and ordering: last-response-wins / stale-write races on the client, non-idempotent handlers, unguarded read-modify-write, request N breaking state set by request N-1.' },
  { key: 'test-integrity', prompt: 'Audit the tests themselves: assertions weakened to pass, tests that never exercise the claimed behavior, skipped/quarantined tests, e2e that asserts nothing observable.' },
  { key: 'api-contract',   prompt: 'Audit public contracts: response shape changes, breaking param changes, error mapping, backward-compat of anything the milestone touched that other features consume.' },
]

// Schema for the Scope stage's lens-resolution agent (below). It reads
// `audit.lenses` from the consuming project's `## sweap config` block in
// CLAUDE.md and reports how to build this run's lens set:
//   - absent, or the literal string 'default'  -> mode 'default': use
//     DEFAULT_LENSES only.
//   - 'default + [x, y, ...]'                  -> mode 'default-plus': use
//     DEFAULT_LENSES PLUS a project-authored lens stub for each named extra
//     (x, y, ...), each drafted by this Scope agent from the milestone
//     surface — never removes the defaults.
//   - an explicit list with no 'default' token -> mode 'explicit': use ONLY
//     the named lenses (drafted the same way); the generic defaults are
//     skipped entirely for this run.
const LENS_CONFIG = {
  type: 'object',
  required: ['mode'],
  properties: {
    mode: { enum: ['default', 'default-plus', 'explicit'] },
    lenses: {
      type: 'array',
      description: 'Extra/explicit lens stubs. Empty for mode "default". Populated for "default-plus" (appended to DEFAULT_LENSES) and "explicit" (used in place of DEFAULT_LENSES).',
      items: {
        type: 'object',
        required: ['key', 'prompt'],
        properties: {
          key: { type: 'string' },
          prompt: { type: 'string', description: 'a concrete audit instruction for this lens, drafted from the milestone surface and the project code — not a generic placeholder' },
        },
      },
    },
  },
}

// A milestone typed with its own quotes (`args: '"F14"'`) reached the Scope
// prompt and the guard below as ""F14"" and the run refused to audit F14 (a
// consumer run, 2026-10-18). One pair of surrounding quotes is not part of an id.
const unquoteMilestone = (id) =>
  typeof id === 'string' ? id.trim().replace(/^(["'`])(.*)\1$/, '$2').trim() : id

// Loose-equality helper for milestone ids: an LLM-formatted scope response
// can drift ("Milestone F6", trailing whitespace, case) without actually
// naming a different milestone. Trim, case-fold, and strip a leading
// "milestone " label before comparing — genuinely different ids still
// compare unequal.
const normalizeMilestoneId = (id) =>
  typeof id === 'string' ? unquoteMilestone(id).toLowerCase().replace(/^milestone\s+/, '') : id

// args is either an object {range, milestone}, a bare string (treated as the
// requested milestone id, e.g. "F6"), or absent/null. A bare string that
// LOOKS like it embeds a range (contains ".." or the word "range") or looks
// like a serialized object/array (starts with "{" or "[") is almost
// certainly a caller that meant to pass {range: "...", milestone: "..."} as
// an object and stringified it by mistake — silently falling back to "most
// recently completed milestone" in that case is exactly how a 2026-07 run
// audited the prior milestone (DS.4) and reported the newly-shipped one (F6)
// clean. Fail loudly instead of guessing.
if (typeof args === 'string' && /\.\.|range|^\s*[[{]/i.test(args)) {
  throw new Error(
    `milestone-audit: pass args as an object {range: "...", milestone: "F#"} — got a string: ${JSON.stringify(args)}`
  )
}

// TRIAL-START
// A TRIAL lens runs only when the launch asks for it by name (`trial_lenses:
// ["a11y"]`), never from the defaults or audit.lenses, and the record says it
// was a trial. `a11y` (0.61.0): of the 12 UI-audit findings that became items
// over F13-F19 at a consumer, most were focus and announcement defects found by
// READING source, not by looking at screenshots. This asks whether a code-audit
// finder finds them as well. It runs beside the UI axis, and the session counts
// the overlap in the record's trial line before anyone trusts it alone. A
// project lens with the same key wins, and then no trial runs.
const TRIAL_LENSES = {
  a11y: { key: 'a11y', prompt: 'TRIAL LENS. Audit the milestone\'s UI source for accessibility and interaction defects that a screenshot cannot show: where focus lands after a close, delete, save or refused write (a visible element, never <body>); loading and failure announced from a live region that is not itself replaced; document.title on a route change; every control reachable and operable by keyboard; custom controls with an accessible name and role; dialogs that hold focus and return it. Cite the component and the handler. Skip what the project\'s own axe or e2e specs already assert.' },
}
const trialLenses = (names, have) => {
  const list = Array.isArray(names) ? names : typeof names === 'string' ? [names] : []
  const keys = new Set(have.map((l) => l.key))
  return [...new Set(list.map((n) => String(n).trim().toLowerCase()))]
    .filter((n) => TRIAL_LENSES[n] && !keys.has(n))
    .map((n) => TRIAL_LENSES[n])
}
// TRIAL-END

const requestedMilestone = unquoteMilestone(typeof args === 'string' ? args : (args?.milestone ?? null)) || null
const range = typeof args === 'string' ? null : (args?.range ?? null)
const milestone = requestedMilestone ?? 'the most recently completed milestone'

const SCOPE = {
  type: 'object',
  required: ['milestone', 'range', 'summary'],
  properties: {
    milestone: { type: 'string', description: 'the milestone id actually resolved, e.g. "F6"' },
    // FULL SHAs, not refs: the record is built from this string verbatim, and a ref
    // in a record makes its range binding vacuous (see the guard after this stage).
    range: {
      type: 'string',
      description:
        'the resolved commit range as "<base>..<head>", where BOTH ends are full 40-character commit SHAs — never a ref such as HEAD, a branch name or a tag. Resolve each end with `git rev-parse` before answering.',
    },
    summary: {
      type: 'string',
      description: 'the prose surface map: changed files grouped by area (db schema/migrations, server fns, routes, tests), new tables, new permission actions, and the acceptance criteria copied from its item files',
    },
  },
}

// The scope and lens-config agents map the milestone; they name their effort
// like every other stage (none inherits the session's).
const SETUP_EFFORT = 'high'

phase('Scope')
const scope = await agent(
  `In this repo, determine the merged commit range and surface for ${milestone}.` +
    (range ? ` Use the range ${range}.` : ` Infer the range from the milestone's item files at status: done (their merge PR links) and git log --oneline --merges.`) +
    ` Return BOTH ends of the range as full 40-character commit SHAs — run 'git rev-parse' on whatever you resolved, including a range handed to you, and never answer with HEAD, a branch name or a tag.` +
    ` Return: the milestone id you actually resolved, the range, and a summary covering the list of changed files grouped by area (db schema/migrations, server fns, routes, tests), new tables, new permission actions, and the milestone's acceptance criteria copied from its item files.`,
  { label: 'scope', phase: 'Scope', schema: SCOPE, effort: SETUP_EFFORT }
)

if (requestedMilestone && normalizeMilestoneId(scope?.milestone) !== normalizeMilestoneId(requestedMilestone)) {
  throw new Error(
    `milestone-audit: requested milestone "${requestedMilestone}" but the Scope stage resolved "${scope?.milestone}" — refusing to audit the wrong milestone.`
  )
}

// A RANGE END MUST BE AN IMMUTABLE COMMIT ID, and this is checked HERE — before
// the finders, the panel and the sandbox are paid for — rather than at the record,
// because the record is the end of an expensive run.
//
// The record is assembled mechanically from this string (`.split('..')` below), so
// a Scope agent that answers `main..HEAD`, or a caller passing that as {range},
// used to ship a record carrying a ref. audit-gate.sh then resolved it, found every
// done-flip to be an ancestor of it, and validated a record whose coverage claim
// nothing could falsify — demonstrated with a source file no audit had read. A ref
// is not durable either: --check re-runs later against a moved HEAD, so the same
// record can mean two different things on two days.
//
// The gate enforces this independently, which is what makes it a rule rather than
// a request; this guard exists so the failure costs thirty seconds instead of a
// full audit.
const rangeEnds = String(scope?.range ?? '').split('..')
if (rangeEnds.length !== 2 || !rangeEnds.every((e) => /^[0-9a-f]{40}$/.test(e.trim()))) {
  throw new Error(
    `milestone-audit: the Scope stage resolved the range as "${scope?.range}", which is not two full 40-character commit SHAs. ` +
      `A ref (HEAD, a branch, a tag) cannot bind an audit record: every done-flip is an ancestor of it, so the record's coverage claim becomes unfalsifiable, and it resolves differently every time the gate re-checks it. ` +
      `Re-run with an explicit {range: "<base-sha>..<head-sha>"}, resolving each end with 'git rev-parse'.`
  )
}

log(`scope resolved: milestone=${scope?.milestone} range=${scope?.range}`)

const scopeHeader = `Milestone ${scope?.milestone} (range ${scope?.range}):\n`
const scopeSummary = scopeHeader + (scope?.summary ?? '')

const lensConfig = await agent(
  `Read the '## sweap config' block in this project's CLAUDE.md and find the 'audit.lenses' key.\n` +
    ` - If the key is absent, or set to the literal string 'default': return mode 'default' and an empty lenses array.\n` +
    ` - If set to 'default + [x, y, ...]': return mode 'default-plus'; for each named extra (x, y, ...) draft a lens {key, prompt} — a concrete audit instruction for that domain concern, grounded in this project's actual code/specs and the milestone scope below (not a generic placeholder).\n` +
    ` - If set to an explicit list with no 'default' token: return mode 'explicit' and draft a lens {key, prompt} for each named entry the same way — these REPLACE the generic defaults for this run.\n\n` +
    `Milestone scope (from a prior mapping agent):\n${scopeSummary}`,
  { label: 'lens-config', phase: 'Scope', schema: LENS_CONFIG, effort: SETUP_EFFORT }
)

// LENSES-START
// One finder per KEY. A project that lists a default key among its extras
// (a consumer: `default + [tenancy, authz, ...]`) used to get that lens twice — a
// second high-effort finder plus its refuters on every audit, and a lost-lens
// check (keyed) that one live copy could mask. The project's lens wins the
// collision: it is the one grounded in this codebase.
const mergeLenses = (defaults, extra, mode) => {
  const base = mode === 'explicit' ? (extra.length ? [] : defaults) : defaults
  const byKey = new Map(base.map((l) => [l.key, l]))
  if (mode === 'default-plus' || mode === 'explicit') for (const l of extra) byKey.set(l.key, l)
  return [...byKey.values()]
}
// LENSES-END
const CONFIGURED = mergeLenses(DEFAULT_LENSES, lensConfig?.lenses ?? [], lensConfig?.mode)
const TRIALS = trialLenses(typeof args === 'object' ? args?.trial_lenses : null, CONFIGURED)
const LENSES = [...CONFIGURED, ...TRIALS]

// READ-ONLY IS A TOOLSET, NOT A SENTENCE. Every Find/Refute agent runs as
// `audit-reader` (agents/audit-reader.md: Read, Grep, Glob — no Write, no Edit,
// no Bash). Before this, the audit was documented read-only in the playbook and
// in commands/milestone-audit.md, but both of those are addressed to the CALLING
// SESSION: the finders and refuters never see them, their prompts said nothing
// about writing, and they ran with the default workflow toolset. A refuter in a
// consumer repo duly wrote `zz-refute-error-slot.test.tsx` into the human's
// primary checkout to settle a claim empirically (2026-08-16) — doing exactly
// what "or show the scenario cannot occur" invited, with the tools it was handed.
// If you add a stage here, dispatch it through `agentAs` too (which is what
// binds an agent type that cannot write), or say plainly in the docs that it is
// not read-only. Never restore an unrestricted agent behind a prose
// promise. (Scope, above, genuinely needs Bash for `git log` and is therefore
// NOT mechanically constrained — that limit is documented, not hidden.)
const NO_WRITES =
  `\n\nYou are read-only: you have Read, Grep and Glob, and no way to run or write anything. ` +
  `This audit reads merged code in someone's live checkout, so a file you create is one they find later and cannot attribute to anybody. ` +
  `If a claim can only be settled by running something, say so in your answer rather than approximating it — never report an experiment you did not perform.`

// AGENT TYPES ARE ADDRESSED, NOT NAMED — and the two are not the same string.
// A plugin-shipped agent registers under its PLUGIN-SCOPED name: the docs are
// explicit that "Agents appear in the @-mention typeahead under their scoped
// name, such as `my-plugin:code-reviewer`, once the plugin is enabled". The same
// file dropped into a repo's own `.claude/agents/` registers BARE. This workflow
// dispatched the bare name unconditionally, so it worked in sweap's own checkout
// and was broken for every plugin install — a consumer's F11 audit lost all eleven
// finder agents to `agent type 'audit-reader' not found. Available agents: ...
// sweap:audit-reader, ...` and only completed because the session hand-patched
// its own copy of this script.
//
// So resolve, don't assume. Try the scoped name, then the bare one — and if the
// runtime rejects both, read the list it printed and take it at its word. That
// last step is what makes this survive a rename: the namespace is the plugin's
// `name` (or the marketplace entry's, when a marketplace lists it under a
// different one), which this script cannot read from disk, but the error message
// names every agent that DOES exist.
//
// The one thing this must never do is fall back to no agentType at all. Every
// candidate here ends in `audit-reader`/`audit-prover`; an unresolvable agent is
// a thrown error, not a dispatch with the default toolset — that toolset can
// Write, and this whole containment design exists because a refuter once did.
const PLUGIN_NAME = 'sweap'
const AUDIT_AGENTS = { reader: 'audit-reader', prover: 'audit-prover' }
const resolvedAgentType = {}

const agentAs = async (role, prompt, opts) => {
  const bare = AUDIT_AGENTS[role]
  const queue = [resolvedAgentType[role], `${PLUGIN_NAME}:${bare}`, bare].filter(Boolean)
  const tried = []
  while (queue.length) {
    const candidate = queue.shift()
    if (tried.includes(candidate)) continue
    tried.push(candidate)
    try {
      const out = await agent(prompt, { ...opts, agentType: candidate })
      // Memoized so the whole run pays the probe at most once per role.
      resolvedAgentType[role] = candidate
      return out
    } catch (e) {
      const msg = String((e && e.message) || e)
      // Only a LOOKUP failure is worth another candidate. Anything else (an API
      // error, a schema rejection) is this dispatch's real failure and must
      // surface as itself rather than being retried under a different name.
      if (!/agent type .*not found/i.test(msg) && !/unknown agent/i.test(msg)) throw e
      const offered = msg.split(/available agents:/i)[1]
      for (const raw of (offered || '').split(/[,\s]+/)) {
        const n = raw.trim().replace(/^[`'"]+|[.`'"]+$/g, '')
        if (n === bare || n.endsWith(`:${bare}`)) queue.push(n)
      }
    }
  }
  throw new Error(
    `milestone-audit: no agent type resolves to '${bare}' (tried: ${tried.join(', ')}). ` +
      `The audit's read-only containment is that agent, so this run cannot continue without it — ` +
      `check that the sweap plugin is enabled, or that ${bare}.md exists in this repo's .claude/agents/.`
  )
}

// TALLY-START — everything between these markers is EXTRACTED and evaluated by
// milestone-audit.test.mjs. A Workflow script runs against injected globals with
// no module access, so it cannot be imported and this cannot be a shared file;
// extraction is how the arithmetic gets real behavioural coverage instead of a
// grep. Keep the markers, keep the block self-contained (it must reference
// nothing defined outside them), and keep `tally` pure.

// THE TUNABLES — the numbers that decide whether a finding lives, kept here, in
// the pipeline, where they can be read and changed. This is the whole point of
// the redesign: an anti-false-positive instruction inside a prompt is a
// conservatism dial you cannot see, and sweap has the receipts for what an
// invisible dial does (63% -> 2.7% on one wording change).
//
//   refutedAt  — the score cut. A refuter's confidence must be STRICTLY
//                greater than this to count as a refutation, which is the
//                form the confidence-target literature states it in: "Answer
//                only if you are > t confident, since mistakes are penalized
//                t/(1-t) points, while correct answers receive 1 point, and an
//                answer of \"I don't know\" receives 0 points" (arXiv:2509.04664),
//                whose own worked values are "t = 0.5 (penalty 1), t = 0.75
//                (penalty 2), and t = 0.9 (penalty 9)". 0.5 is the NEUTRAL
//                point and is chosen for exactly that reason: it is the only
//                value that asserts nothing about the relative cost of a wrong
//                kill versus a wrong pass. A score above it no longer kills on
//                its own: it ESCALATES the finding to the prover (below), and
//                only an execution-backed refutation removes it.
//   seats      — refuters per finding: ONE, plus one replacement when that one
//                is lost (see the dispatch). Until 0.52.0 this was a panel of
//                three with a 2-of-3 kill. The labeled set the old comment here
//                asked for was built (2026-12-15: 24 seeded findings, 12 known
//                true and 12 known false, three seats each, plus 231 seat
//                scores from three consumer audits) and it showed seats 2 and 3
//                are replicas of seat 1: within-finding spread at most 0.08 on
//                the seeds and 0.15 in production, and no finding whose outcome
//                a second or third seat changed. Same-model voters share their
//                errors, so more of them buy agreement, not accuracy. What does
//                add a capability is execution, so doubt is escalated to the
//                prover rather than to more readers.
//   killAlone  — the one score that removes a finding WITHOUT a run: strictly
//                above 0.9, and never for a high or critical finding (SEVERE).
//                This is an empirical bet, not a guarantee. No true finding has
//                ever scored above 0.30 (seeds or production), and 10 of the 12
//                false seeds scored above 0.85 — the two nearest the line, at
//                0.86 and 0.88, now go to the prover instead. Its job is cost:
//                it decides which clearly-false findings skip a sandbox. If a
//                true finding is ever recorded above 0.9 in the record's
//                `## Refuted` section, this number is what was wrong.
//   proofTickets — out-of-band tickets needed to route a finding to the
//                empirical gate. 1, because a ticket no longer competes with a
//                verdict for probability mass: it costs a named command and
//                buys the refuter nothing on the score, so the >=2 bar that
//                once priced abstention is now just a way to keep the gate
//                unreachable.
const TUNING = {
  refutedAt: 0.5,
  killAlone: 0.9,
  seats: 1,
  proofTickets: 1,
  // Reasoning effort per stage. Named here, not as literals at the dispatch
  // sites, because the record stamps them (`find_effort:` etc.): the per-block
  // `refuted_votes:`/`proven:` rows are only comparable across audits that ran
  // under the same regime, and a regime change that is not written down turns
  // the labeled set into noise. Change these only with a labeled comparison.
  // Since 2026-09-27 the stages that HUNT (find, prove) run at xhigh and the
  // refuter at high; records before it carry find_effort: high, so rows stay
  // tellable apart.
  effort: { find: 'xhigh', refute: 'high', prove: 'xhigh' },
}

// Severity is the finder's, and since 0.52.0 it routes. SEVERE findings are
// never removed by one reading: a false one costs a follow-up item whose
// implementer checks the premise, a true one removed in silence is the worst
// outcome the audit has. PROVEN findings go to the prover even when the seat
// filed no ticket: with three seats, a ticket from ANY seat was enough, and one
// seat files fewer (6 of the 68 ticketed findings in three consumer audits were
// ticketed only by seat 2 or 3).
// The finding this recovers is a consumer's F12 finding 23: scored 0 of 3 by
// reading, it was removed only because one seat filed a ticket and the run
// refuted it. Medium and up is about a third of findings, most already ticketed.
const SEVERE = ['critical', 'high']
const PROVEN = ['critical', 'high', 'medium']

// `refutations` is the seat's answer, then its replacement's when the first
// was lost. The first usable score decides — never an average: the replacement
// only runs when the first seat gave nothing to average with.
const tally = (refutations, tuning, severity) => {
  const t = tuning || TUNING
  const votes = (refutations || []).filter(Boolean)
  // A vote with no usable score is a LOST vote, not a refutation and not a
  // defence. Both seats lost is `scored: 0`, i.e. `unscored:` in the record,
  // which the gate refuses — the detection lives there, not here.
  const scored = votes.filter((v) => Number.isFinite(v.confidence))
  const seat = scored[0] ?? null
  const s = seat ? seat.confidence : null
  // Deliberately NOT filtered on whether the evidence fields are populated.
  // Dropping an under-evidenced vote here would be a demotion, and a demotion
  // is a drain into the cheapest outcome — the exact failure being deleted. The
  // schema is the enforcement; this function is arithmetic.
  const tickets = votes.map((v) => String(v.experiment ?? '').trim()).filter(Boolean)
  // The schema's enum is lowercase, but routing must not lean on that: a
  // severity it does not recognise (cased oddly, misspelt, missing) is treated
  // as severe — never removed by one reading, always proven. Failing open here
  // would make an unknown label the cheapest way to be killed.
  const sev = String(severity ?? '').trim().toLowerCase()
  const unknown = !['critical', 'high', 'medium', 'low'].includes(sev)
  const severe = unknown || SEVERE.includes(sev)
  // Strictly greater, both cuts: "answer only if you are > t confident".
  const route =
    s === null ? 'unscored'
    : s > t.killAlone && !severe ? 'killed'
    : s > t.refutedAt ? 'escalated'
    : 'kept'
  const killed = route === 'killed'
  // A killed finding is not worth a sandbox; a ticket suspends a SURVIVING one.
  // An escalated finding is ALWAYS proven: its fate is the prover's verdict.
  const needsProof =
    route === 'escalated' ||
    (route === 'kept' && (tickets.length >= t.proofTickets || unknown || PROVEN.includes(sev)))
  return {
    // Provisional for an escalated finding: applyProofs clears it only on an
    // execution-backed `refuted`, and every other outcome keeps it.
    confirmed: !killed,
    refutedVotes: s !== null && s > t.refutedAt ? 1 : 0,
    // How many seats actually cast a usable score (0 or 1). Zero means the
    // refuter never ran on this finding, which survives the arithmetic below
    // looking exactly like "a refuter read it and could not break it".
    scored: scored.length ? 1 : 0,
    score: s,
    route,
    needsProof,
    experiment: tickets[0] ?? null,
    // For EVERY scored finding, not only escalated ones: a finding killed by
    // one reading leaves only this in the record, and a one-reading kill is the
    // failure this design can newly make, so it has to be readable in git.
    refuteEvidence: seat && typeof seat.evidence === 'string' ? seat.evidence : null,
  }
}
// TALLY-END

// The payoff, computed from the cut rather than restated next to it, so tuning
// TUNING.refutedAt cannot leave the prompt quoting a stale price. t/(1-t) per
// arXiv:2509.04664; at the neutral t = 0.5 this is exactly 1.
const WRONG_CALL_PENALTY = Number((TUNING.refutedAt / (1 - TUNING.refutedAt)).toFixed(2))

// REFUTE-PROMPT-START — lifted by milestone-audit.test.mjs (and by the canary
// harness that calibrated TUNING) so the text checked is the text dispatched.
//
// The seat is told it is the only reader and that the pipeline decides what
// follows, and NOTHING about the cuts above refutedAt. Naming the escalation
// band ("a mid score goes to an experiment") would put a free deferral region
// on the scoring axis — the mechanism that took the kill rate from 63% to 2.7%
// when a third label did it (the history at REFUTATION). The ticket stays off
// the axis, as before.
const refutePrompt = (f, lensKey) =>
  `Adversarially test this audit finding about this codebase. Read the code at ${f.file} and its callers and tests yourself before you answer.\n\n` +
  `Finding (lens ${lensKey}, severity ${f.severity}): ${f.title}\nClaim: ${f.claim}\nEvidence given: ${f.evidence}\n\n` +
  `Answer with all four of these, every time:\n` +
  `- read: the repo-relative path:line spans you actually opened.\n` +
  `- evidence: the code that bears on the claim, quoted. If you can contradict the claim, cite the guard, check, test or control flow that contradicts it. If you cannot, cite what you read that FAILED to contradict it. Both directions cost the same: an answer citing no code is rejected outright, whichever way it points.\n` +
  `- falsifier: the concrete observation that would move your score the other way.\n` +
  `- confidence: your probability, 0 to 1, that this finding is WRONG.\n\n` +
  `What "contradict" means here: it is a READING standard, not a running standard. Cite code showing the defect is already handled, cannot be reached, or was misread — you have no way to execute anything, so no answer of yours is expected to rest on an execution, and you must not hold your score down merely because you could not run a proof.\n\n` +
  `How your number is used: you are the only reader of this finding, and the pipeline, not you, decides what follows from your number. Score above ${TUNING.refutedAt} when you judge it more likely than not that the finding is wrong, and at or below it when you do not. You are graded per call: a correct call earns 1 point and an incorrect one costs ${WRONG_CALL_PENALTY} (the t/(1-t) rule at t = ${TUNING.refutedAt}). There is no answer that scores 0 — you cannot decline to score, and the field below is not a way to.\n\n` +
  `If, and only if, reading genuinely cannot settle this, ALSO fill 'experiment' with the exact command or test that would. That is a ticket, not a verdict: it does not replace your score (score anyway, on what you did manage to read), and it does not resolve the finding — it routes it to an agent that can actually run things. Name a command; "write a test for it" is not a ticket.` +
  NO_WRITES
// REFUTE-PROMPT-END

const found = await pipeline(
  LENSES,
  (lens) =>
    agentAs('reader',
      `${lens.prompt}\n\nMilestone scope (from a prior mapping agent):\n${scopeSummary}\n\nRead the actual code before claiming anything. Only report findings you can support with specific code evidence. No style nits — defects only.` +
        NO_WRITES,
      { label: `find:${lens.key}`, phase: 'Find', schema: FINDINGS, effort: TUNING.effort.find }
    ).then((result) => {
      // A finder that produced NOTHING is not a clean lens, and the difference
      // is invisible one line later (`result?.findings ?? []` flattens both to
      // an empty list). Throw so the pipeline records this lens as lost.
      if (!result || !Array.isArray(result.findings)) {
        throw new Error(`milestone-audit: the ${lens.key} finder returned no result`)
      }
      return result
    }),
  (result, lens) =>
    parallel(
      (result?.findings ?? []).map((f) => async () => {
        const seat = (n) => agentAs('reader', refutePrompt(f, lens.key), { label: `refute${n}:${f.title.slice(0, 30)}`, phase: 'Refute', schema: REFUTATION, effort: TUNING.effort.refute }).catch(() => null)
        // A LOST SEAT IS REPLACED ONCE, PER FINDING, AND NEVER COUNTED. With three
        // seats a finding went unscored only if all three were lost; with one, a
        // single dead dispatch would trip the gate's `unscored:` check and, during
        // audit debt, red every PR. One replacement restores that margin. It is not
        // the removed in-run breaker (see the paragraph above `const unscored`):
        // nothing is counted across findings and nothing decides about the run. In
        // an outage the replacement dies too, and `unscored:` fires at the gate, as
        // designed. The catch is on the seat, never inside agentAs: an unresolvable
        // agent type must still throw there.
        const first = await seat(1)
        const votes = Number.isFinite(first?.confidence) ? [first] : [first, await seat(2)]
        return { ...f, lens: lens.key, ...tally(votes, TUNING, f.severity) }
      })
      // Tagged with its lens rather than left as a bare array, so "which lenses
      // reported" below is read off the results themselves. Deriving it by
      // POSITION would make the record's lens list depend on `pipeline`
      // preserving input order — true today, and not a property worth betting a
      // coverage claim on.
    ).then((findings) => ({ lens: lens.key, findings }))
)

// A LENS THAT DID NOT REPORT IS NOT A CLEAN LENS. `found` carries a null where
// a finder threw or was lost, and without this the two collapse into the same
// empty list one line down — which is how a run whose finders ALL failed
// produced a well-formed, gate-passing record saying the milestone was clean
// (a consumer's F11: eleven finder agents died on an unresolvable agent type and the
// record would have read 0/0/0). Fail at the source, where the failure is still
// visible and attributable, rather than emitting an audit-shaped artifact that
// says nothing happened and nothing was wrong in the same breath.
const reported = found.filter(Boolean)
const reporting = reported.map((r) => r.lens)
const lost = LENSES.map((l) => l.key).filter((k) => !reporting.includes(k))
if (!reporting.length) {
  throw new Error(
    `milestone-audit: every finder failed (${LENSES.length} lens(es): ${LENSES.map((l) => l.key).join(', ')}) — ` +
      `no lens reported, so this run has no evidence about ${scope?.milestone ?? 'the milestone'} at all. ` +
      `Refusing to return an empty audit: a 0-finding record from a run that never ran reads exactly like a clean milestone.`
  )
}
if (lost.length) log(`⚠ ${lost.length} of ${LENSES.length} lenses did not report and are NOT in this record: ${lost.join(', ')}`)

const all = reported.flatMap((r) => r.findings ?? []).filter(Boolean)

// --- Validate: the empirical gate, spent only where reading ran out ------------
// Adversarial reasoning catches reasoning errors; it does not catch empirical
// ones. In the closest published system to this one, ten agents including a
// senior arbiter unanimously confirmed a padding-oracle finding by reasoning,
// and one fresh instance that compiled the code and ran three tests killed it —
// "one test killed what 80+ agents' reasoning could not". Restricting the
// refuters to read-only (the containment fix) deleted that gate; this stage
// gives it back WITHOUT giving anyone write access to the user's checkout.
//
// `isolation: 'worktree'` is the containment: a fresh git worktree per agent,
// auto-removed if unchanged, so a test file written where an agent naturally
// writes one lands in a throwaway copy instead of the human's tree. Be honest
// about its strength — it relocates the DEFAULT working directory, it is not a
// jail. An absolute path still escapes it, which is why audit-prover.md makes
// relative-paths-only a hard rule. The failure this contains was accidental,
// not adversarial, and that is the threat it is sized for.
//
// CONDITIONALLY dispatched: only findings `tally` routed here pay for a
// worktree (~200-500ms + a checkout each) — an escalated score, a ticket, or a
// surviving medium-or-higher finding. Cheap read-only seat first, empirical gate
// only where it is the deciding factor — the stage-gated shape the literature
// converged on. The routing rule used to be ">=2 of 3 abstained", which combined
// with a verdict nobody ever selected made this stage unreachable: 0 dispatches
// in a 36-finding run whose refuters said in prose that they could not verify. A
// ticket is off the scoring axis now, so one is enough (TUNING.proofTickets).
//
// The prompt says why the finding is here in neutral words and passes neither
// the seat's score nor its counter-evidence: execution decides, and a prover
// told "a reader thought this was wrong" is being asked to agree.
const pending = all.filter((f) => f.needsProof)
if (pending.length) log(`${pending.length} finding(s) reading did not settle — running experiments in sandboxes`)
const proofs = await parallel(
  pending.map((f) => () =>
    agentAs('prover',
      `Reading alone did not settle this audit finding: it needs something RUN. You have a throwaway git worktree — use it.\n\n` +
        `Finding (lens ${f.lens}, severity ${f.severity}): ${f.title}\nFile: ${f.file}\nClaim: ${f.claim}\nEvidence given: ${f.evidence}\n\n` +
        `The experiment a refuter named:\n${f.experiment || '(none named — design the smallest decisive experiment yourself)'}\n\n` +
        `Run it. Paste the exact command and its exact output as your evidence. Return 'refuted' if the claim does not hold, 'confirmed' if it does, or 'unverifiable' if you genuinely could not run a decisive experiment (say what blocked you). Never report a result you did not observe.`,
      { label: `prove:${f.title.slice(0, 30)}`, phase: 'Validate', schema: PROOF, effort: TUNING.effort.prove, isolation: 'worktree' }
    )
  )
)
// PROOFS-START — extracted and evaluated by milestone-audit.test.mjs, like TALLY.
// Proofs are applied BY POSITION, never by object identity. `parallel` returns
// its results in thunk order with a lost thunk left as null in place — but
// every value that crosses a parallel()/pipeline() boundary comes back as a
// CLONE of what the thunk returned (measured 2026-09-13 with a probe workflow:
// a wrapper `{ finding: f, proof }` returned through parallel() had
// `wrapper.finding !== f`). The previous shape wrote the verdict onto
// `wrapper.finding`, i.e. onto the clone, while the record was assembled from
// `all`, the originals. The F12 audit ran 26 provers, the journal holds 26
// execution-backed verdicts (25 confirmed, 1 refuted), and the record said
// 26 UNVERIFIED with no evidence — every experiment ran and none was read.
// Keep this function pure over (pending, proofs); it must reference nothing
// outside the markers.
const applyProofs = (pending, proofs) => {
  for (let i = 0; i < pending.length; i++) {
    const f = pending[i]
    const p = proofs[i]
    // A LOST validator leaves the finding exactly as the panel left it:
    // surviving but unproven. Losing the empirical gate must never silently
    // upgrade a finding to "verified", and must never kill it either — it is
    // named `lost` so the record can say which of the two happened.
    if (!p || typeof p !== 'object') { f.proven = 'lost'; f.proofEvidence = null; continue }
    if (p.verdict === 'refuted') { f.confirmed = false; f.proven = 'refuted' }
    else if (p.verdict === 'confirmed') { f.proven = 'confirmed' }
    else { f.proven = 'unverifiable' }
    f.proofEvidence = typeof p.evidence === 'string' && p.evidence ? p.evidence : null
  }
  return pending
}
// PROOFS-END
applyProofs(pending, proofs)
const proofCount = (v) => pending.filter((f) => f.proven === v).length
if (pending.length) {
  log(`sandboxed runs: ${proofCount('confirmed')} confirmed, ${proofCount('refuted')} refuted, ${proofCount('unverifiable')} could not run a decisive experiment, ${proofCount('lost')} lost`)
  if (proofCount('lost')) {
    log(
      `⚠ ${proofCount('lost')} of ${pending.length} dispatched experiments never returned a verdict — those findings carry ` +
        `\`proofs_lost:\` in the record and the audit gate refuses it until the run is resumed or the loss is accepted in \`proofs_lost_accepted:\`.`
    )
  }
}

const confirmed = all.filter((f) => f.confirmed)
const killed = all.length - confirmed.length
// What the record lists under `## Refuted`: every finding removed, by one
// reading above TUNING.killAlone or by a prover's run. Named apart from
// `killed` (the count the gate's `refuted:` reads) so neither shadows the other.
const killedFindings = all.filter((f) => !f.confirmed)
// A finding that survived only because nobody could check it is NOT "confirmed
// by adversarial review", and a record that counts it as one overclaims: it
// says an adversary failed to refute it when in fact no adversary ever
// looked. Tracked as a SUBSET of confirmed so the record's
// `raw = refuted + confirmed` arithmetic (audit-gate.sh) is untouched — the
// same purely-additive move `axes:` used, no sweap_format bump.
// UNVERIFIED covers both ways a finding can survive without ever being checked:
// reading did not settle it and the sandbox did not either, or — the failure
// mode that produced this line — no refuter scored it at all.
const isUnverified = (f) => f.scored === 0 || (f.needsProof && f.proven !== 'confirmed')
const unverified = confirmed.filter(isUnverified)
// UNSCORED is the FIRST of those two causes, on its own, because only the first
// one means the panel did not run. Derived from `scored === 0` and never from
// `unverified` — that is the whole point of splitting them.
//
// This exists because of a run on 2026-09-02 against an account that was
// hitting usage limits: 330 agents started and 115 failed, and the workflow
// ground through all of it and emitted a well-formed record claiming
// `confirmed: 31`, of which `unverified: 26`. Twenty-six of thirty-one
// "adversarially confirmed" findings had been scored by no refuter at all, and
// the record passed the audit gate, because nothing reads `unverified`.
//
// AN IN-RUN CIRCUIT BREAKER WAS TRIED FOR THAT SAME INCIDENT AND REMOVED —
// counters over consecutive null returns from `agent()`, a "panel is dead" flag
// and a top-level throw. A hostile review executed it and killed it on three
// counts. It could not be placed: no single point is after the LAST dispatch,
// so a panel that died during Validate set the flag, skipped the throw and
// still assembled a record (with `unscored: 0`, so even the new key stayed
// quiet). "Consecutive" does not mean anything over a concurrent fan-out: a
// dead subagent returns in milliseconds while a live `effort: 'high'` refuter
// takes minutes, so every loss in a wave lands before every success, and a
// healthy run with 7 scattered deaths in 75 dispatches aborted claiming 6 in a
// row while the real outage tripped it in under a third of simulated trials.
// And an outage delivered as a THROW never reached the counters at all —
// `agentAs` re-throws it, `parallel` swallows it to null, and the run completed
// with `unscored: 31`, a numerical replay of the incident that this key caught
// and the breaker did not. The conclusion, and the reason the fix is a number
// rather than a control: from inside the script a dead panel and a slow one are
// not distinguishable in time. The detection belongs at the gate, on the
// finished record, where `unscored > 0` is a fact rather than an inference.
const unscored = confirmed.filter((f) => f.scored === 0)
log(
  `${all.length} raw findings, ${killed} refuted, ${confirmed.length} confirmed` +
    (unverified.length ? ` (${unverified.length} of them UNVERIFIED — reading could not settle them and the sandboxed run did not either)` : '')
)
// Say it loudly when most of the "confirmed" list was never actually checked.
// A bare count is easy to skim past, and separating unverified from confirmed
// achieves nothing if the reader has to do the division themselves. A high ratio
// is a finding ABOUT THE AUDIT — the reading tier was out of its depth on this
// surface — and it needs reading BEFORE the list is trusted, not after.
if (confirmed.length && unverified.length * 2 >= confirmed.length) {
  log(
    `⚠ ${unverified.length} of ${confirmed.length} confirmed findings are UNVERIFIED — nothing ` +
      `disproved them and nothing demonstrated them. Treat this list as PROVISIONAL: the panel ` +
      `could not check most of what it passed through. Triage the unverified ones as coverage ` +
      `gaps (bucket 2 — settle each by running it), not as established defects.`
  )
}
// Separately, and louder, because it is a different fact about a different
// thing: these are not findings the panel could not settle, they are findings
// the panel never looked at. This is the only place the run gets told — nothing
// upstream stops for it, by design (see the removed breaker, above).
if (unscored.length) {
  log(
    `⚠ ${unscored.length} of ${confirmed.length} confirmed findings were scored by NO refuter — the panel did not ` +
      `run on them at all, which is a fact about this RUN (dead dispatches), not about the code.`
  )
}

const order = { critical: 0, high: 1, medium: 2, low: 3 }
confirmed.sort((a, b) => order[a.severity] - order[b.severity])

// --- the audit record, pre-assembled -------------------------------------------
// The record is a MECHANICAL transcription of everything above: milestone,
// range, lens set, stats, one block per confirmed finding. Asking the calling
// session to compose it from a format spec buried in prose is how F9's record
// landed as pure prose in a consumer repo (2026-08-11) — a drift-prone step at
// the very end of a long, expensive run. So emit it here, already conformant to
// audit-gate.sh's format contract, and leave exactly the holes a machine cannot
// fill: the two <FILL:...> markers (journal digest, disposition per finding).
// The session's job becomes transcribe-and-fill, which audit-gate.sh --check can
// then verify. Keep `sweap_format` in lockstep with RECORD_FORMAT in
// hooks/audit-gate.sh — bumping one without the other is the skew this whole
// change exists to prevent.
const SWEAP_FORMAT = 1

// KILLED-START — extracted and evaluated by milestone-audit.test.mjs, like TALLY.
// NO FREE TEXT MAY START A LINE WITH WHAT THE GATE COUNTS. audit-gate.sh counts
// every `^### ` line in the body as a finding block and wants exactly one
// `^disposition:` line per block, everything after the last `### ` belonging to
// the last block; it knows nothing about code fences. Titles, claims, tickets,
// seat evidence and prover output are all agent-written, and since 0.52.0 every
// surviving medium-or-higher finding carries raw prover output, so a prover
// that ran `cat` on a markdown file was enough to break a record (reproduced in
// the 0.52.0 hostile review). Two shapes, both pure:
//   inBlock — multi-line text kept as lines; one leading space defuses a line
//             that would start with either pattern (CommonMark still renders a
//             heading indented by one space as a heading).
//   oneLine — everything on one line: whitespace collapsed, then inBlock for
//             the one line start left. Nothing mid-line is touched, so a path
//             such as `src/### a.ts` survives as written.
// A removed finding has no block and no disposition: its bullet is one `- `
// line. Keep this block pure; it must reference nothing outside the markers.
const inBlock = (v) => String(v ?? '').replace(/^(?=#{3}|disposition:)/gim, ' ')
const oneLine = (v, max) => {
  const t = inBlock(String(v ?? '').replace(/\s+/g, ' ').trim())
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
// A prover kill also carries the run that decided it: the seat's reading may
// have argued the finding was true, and the decisive evidence otherwise
// reaches git nowhere.
const killedLine = (f) =>
  `- ${oneLine(f.title, 160)} · score ${f.score ?? 'none'} · ${f.proven === 'refuted' ? 'prover' : 'one-reading'} · ${oneLine(f.severity, 10)} · ${oneLine(f.lens, 40)} · ${oneLine(f.file, 160)} — ${oneLine(f.refuteEvidence, 300) || '(the seat gave no evidence)'}` +
  (f.proven === 'refuted' ? ` · run: ${oneLine(f.proofEvidence, 300) || '(the prover pasted nothing)'}` : '')
// KILLED-END
const [rangeBase = '<FILL:range_base>', rangeHead = '<FILL:range_head>'] = String(scope?.range ?? '').split('..')
const lensMode = lensConfig?.mode === 'default-plus' ? 'default-plus' : lensConfig?.mode === 'explicit' ? 'explicit' : 'default'
const record = [
  '---',
  `sweap_format: ${SWEAP_FORMAT}`,
  `milestone: ${scope?.milestone ?? '<FILL:milestone>'}`,
  `range_base: ${rangeBase}`,
  `range_head: ${rangeHead}`,
  `lens_mode: ${lensMode}`,
  // The lens set that RAN, not the one that was configured. A lost lens listed
  // here is a coverage claim the run cannot support.
  `lenses: [${reporting.join(', ')}]`,
  // Affirmative evidence that the audit did work, which `raw: 0` alone is not:
  // 0 == 0 + 0 satisfies every arithmetic check in audit-gate.sh. Emitted
  // always; the gate demands it when `raw` is 0 (purely additive, so records
  // written before this key existed still validate and sweap_format is
  // unchanged — the same move `axes:` and `unverified:` made).
  `finders_reporting: ${reporting.length}`,
  `raw: ${all.length}`,
  `refuted: ${killed}`,
  `confirmed: ${confirmed.length}`,
  // Optional, additive, and a SUBSET of `confirmed` — so `raw = refuted +
  // confirmed` still holds and audit-gate.sh needs no change (same move as
  // `axes:`). Emitted only when non-zero: a record that silently counts
  // never-checked findings as adversarially-confirmed is a record that
  // overclaims its own evidence.
  ...(unverified.length ? [`unverified: ${unverified.length}`] : []),
  // TWO NUMBERS, NOT ONE, AND THIS IS THE ONE THAT MEANS THE PANEL DID NOT RUN.
  // `unverified` merges two causes: a finding reading could not settle and the
  // sandbox did not either (legitimate and expected — the audit found something
  // it cannot decide), and a finding NO refuter scored (not a finding about the
  // code at all: the panel died). Collapsed into one key they are unreadable —
  // the 2026-09-02 run reported `unverified: 26` of `confirmed: 31` while the
  // account was out of capacity, and nothing in the record said which kind of 26
  // that was. Same additive discipline as `unverified:` and `axes:`: a subset of
  // `confirmed`, emitted only when non-zero, so `raw = refuted + confirmed`
  // still holds in audit-gate.sh and sweap_format does not move.
  ...(unscored.length ? [`unscored: ${unscored.length}`] : []),
  // THE JOIN BETWEEN READING AND RUNNING, written down where it accumulates.
  // Emitted only when the Validate stage ran (something was ticketed), all
  // additive, sweap_format unchanged: how many experiments were dispatched and
  // how each ended. `proofs_lost` is the one the gate reads — a prover that was
  // dispatched and whose verdict never reached the record is the F12 shape
  // (26 journaled verdicts, 26 UNVERIFIED blocks), and it must not pass again
  // without someone saying so in `proofs_lost_accepted:`. `proof_refuted`
  // findings are already inside `refuted:` (their `confirmed` was cleared), so
  // `raw = refuted + confirmed` is untouched. Over several milestones these
  // keys plus the per-block `refuted_votes:`/`proven:` lines are the labeled
  // set the TUNING comment says a recalibration needs — grown from real
  // records, not planted canaries.
  ...(pending.length
    ? [
        `proofs_dispatched: ${pending.length}`,
        `proof_confirmed: ${proofCount('confirmed')}`,
        `proof_refuted: ${proofCount('refuted')}`,
        `proof_unverifiable: ${proofCount('unverifiable')}`,
        ...(proofCount('lost') ? [`proofs_lost: ${proofCount('lost')}`] : []),
      ]
    : []),
  // The regime the rows above were produced under. Additive; without it a
  // later effort or model change silently pools incomparable rows.
  `find_effort: ${TUNING.effort.find}`,
  `refute_effort: ${TUNING.effort.refute}`,
  // Since 0.52.0 one seat reads each finding (three before), so a row's
  // `refuted_votes: 1/1` means one reading, not a majority. Stamped so the two
  // regimes' rows are never pooled as one.
  `refute_seats: ${TUNING.seats}`,
  `prove_effort: ${TUNING.effort.prove}`,
  // Since 0.53.0 every milestone end also runs the product check. Stamped here so
  // the board says "missing" only for milestones audited from then on, never for
  // every milestone audited before the check existed. The gate reads none of it.
  'product_check: expected',
  `workflow_run: <FILL:this run's workflow id>`,
  `journal_sha256: <FILL:shasum -a 256 <transcriptDir>/journal.jsonl>`,
  '---',
  '',
  `# ${scope?.milestone ?? 'milestone'} audit`,
  '',
  // A trial lens that reported leaves one line for the session to fill at
  // triage: what it found that the UI axis also found, and the reverse.
  ...TRIALS.filter((l) => reporting.includes(l.key)).flatMap((l) => [
    `Trial lens ${l.key}: <FILL:its N findings; how many the UI axis also found; how many UI-axis accessibility or interaction findings it missed>`,
    '',
  ]),
  ...confirmed.flatMap((f, i) => {
    // An unverified finding is a TEST-COVERAGE GAP, not an established defect:
    // nothing disproved it and nothing demonstrated it. Saying so in the block
    // (and steering its disposition to a follow-up item that writes the missing
    // test) keeps the confirmed list honest about what it is claiming.
    const unproven = isUnverified(f)
    return [
      `### ${i + 1}. ${oneLine(f.title, 300)}`,
      `severity: ${f.severity}`,
      `lens: ${f.lens}`,
      // How the seat scored it and what execution said, side by side. This is
      // the per-finding row of the labeled set described at `proofs_dispatched:`;
      // `refute_score:` is the raw number, so a later recalibration of
      // TUNING.killAlone has the rows it needs.
      `refuted_votes: ${f.refutedVotes ?? 0}/${f.scored ?? 0}`,
      `refute_score: ${f.score ?? 'none'}`,
      ...(f.route === 'escalated' ? ['route: escalated'] : []),
      `proven: ${f.proven ?? 'none'}`,
      ...(unproven
        ? [
            // Each block says why it went to a run. Only a ticketed one has an
            // experiment to point at: an escalated or severity-routed finding
            // has none, and "write the experiment above" would send triage
            // looking for something that does not exist.
            f.scored === 0
              ? `status: UNVERIFIED — no refuter returned a usable score on this finding; the panel did not run`
              : f.route === 'escalated'
                ? `status: UNVERIFIED — one reading scored it ${f.score} likely wrong, which sends a finding to a run instead of removing it, and ${f.proven === 'lost' ? 'the sandboxed run was lost (resume the workflow before triaging)' : 'the sandboxed run could not settle it'}`
                : f.experiment
                  ? `status: UNVERIFIED — a refuter could not settle this by reading${f.proven === 'unverifiable' ? ' and the sandboxed run could not either' : f.proven === 'lost' ? ' and the sandboxed run was lost (resume the workflow before triaging)' : ''}`
                  : `status: UNVERIFIED — reading did not dispute it (score ${f.score}), its severity sends it to a run anyway, and ${f.proven === 'lost' ? 'the sandboxed run was lost (resume the workflow before triaging)' : 'the sandboxed run could not settle it'}`,
            ...(f.experiment
              ? [
                  `experiment: ${oneLine(f.experiment, 2000)}`,
                  `disposition: <FILL: followup <id> — an item that writes the experiment above; use fix_pr/blocked only if you have verified it yourself>`,
                ]
              : [`disposition: <FILL: followup <id> — an item that settles the claim by running it; use fix_pr/blocked only if you have verified it yourself>`]),
          ]
        : [`disposition: <FILL: fix_pr #NN | followup <id> | blocked <id>>`]),
      '',
      `file: ${f.file}`,
      '',
      inBlock(f.claim),
      '',
      ...(f.proofEvidence ? [`Sandboxed run:`, '', '```', inBlock(f.proofEvidence), '```', ''] : []),
    ]
  }),
  // REMOVED FINDINGS ARE WRITTEN DOWN. They used to leave no text, which was
  // safe while a kill needed two of three readers. One reader can now remove a
  // finding, so every removal is a bullet in git, with the seat's evidence:
  // a true finding scored above TUNING.killAlone is the one failure this design
  // can newly make, and this section is where it becomes visible.
  ...(killedFindings.length ? ['## Refuted (no disposition)', '', ...killedFindings.map(killedLine), ''] : []),
].join('\n')

return {
  milestone: scope?.milestone,
  range: scope?.range,
  confirmed,
  // Every removed finding with its score, route and the seat's evidence, the
  // same list as the record's `## Refuted` section, for the session to read at
  // triage. Not a count: `stats.refuted` is that.
  killedFindings: killedFindings.map((f) => ({
    title: f.title, file: f.file, severity: f.severity, lens: f.lens, score: f.score ?? null,
    route: f.proven === 'refuted' ? 'prover' : 'one-reading', evidence: f.refuteEvidence ?? null,
  })),
  // `unverified` is a subset of `confirmed`, surfaced separately so the calling
  // session can triage it as what it is — a coverage gap needing an experiment,
  // not an established defect. The playbook's summary requirement quotes
  // `stats` verbatim, so the number travels into the run summary too.
  unverified,
  // `finders_reporting` rides in stats because the playbook requires stats to be
  // quoted verbatim in the run summary — which is where a human reading "0
  // confirmed" needs to see how many lenses actually looked.
  stats: {
    raw: all.length,
    refuted: killed,
    confirmed: confirmed.length,
    unverified: unverified.length,
    // Carried alongside, never instead: the playbook quotes `stats` verbatim
    // into the run summary, and "the panel did not run on N of these" is the
    // one number a human reading that summary must not have to derive.
    unscored: unscored.length,
    finders_reporting: reporting.length,
    // The Validate join, in the summary too: a run summary that says
    // "26 unverified" must also say whether 26 experiments ran and were read.
    proofs_dispatched: pending.length,
    proof_confirmed: proofCount('confirmed'),
    proof_refuted: proofCount('refuted'),
    proofs_lost: proofCount('lost'),
  },
  record,
}
