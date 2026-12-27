// milestone-audit.test.mjs — guards the audit's READ-ONLY property.
//
// Run: node --test plugin/workflows/milestone-audit.test.mjs
//
// The workflow script cannot be imported: it runs against Workflow-provided
// globals (agent/pipeline/parallel/phase/log/args) and has top-level awaits and
// throws. So these are source-level assertions. That is the right level anyway —
// the defect being guarded was not a logic bug but a WIRING gap: `agentType` was
// simply never passed, while three documents asserted the property it would have
// provided. A test that reads the wiring is exactly the guard for that class, and
// it fails loudly for anyone who adds a stage and forgets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(HERE, "milestone-audit.js"), "utf8");
const AGENT = readFileSync(join(HERE, "..", "agents", "audit-reader.md"), "utf8");
const PROVER = readFileSync(join(HERE, "..", "agents", "audit-prover.md"), "utf8");
const MANIFEST = JSON.parse(readFileSync(join(HERE, "..", ".claude-plugin", "plugin.json"), "utf8"));
const MARKETPLACE = JSON.parse(readFileSync(join(HERE, "..", "..", ".claude-plugin", "marketplace.json"), "utf8"));

// Option-object literals that name a phase. Matched line-scoped rather than
// brace-balanced because the labels contain `${...}` interpolations; every
// agent() options object in this file is written on one line. If that ever
// changes, this test fails loudly rather than silently passing — which is the
// correct direction for a guard.
const optionObjects = [...SRC.matchAll(/\{[^\n]*phase:\s*'([A-Za-z]+)'[^\n]*\}/g)];

// Which dispatcher a stage went through: the nearest `agentAs('<role>'` or bare
// `agent(` opening before its options object. `agentAs` is what binds a
// constrained agent type; a bare `agent(` with no agentType gets the default
// toolset, which can Write.
const dispatcherFor = (index) => {
  const opens = [...SRC.slice(0, index).matchAll(/\bagentAs\('(\w+)'|\bagent\(/g)];
  const last = opens[opens.length - 1];
  return last ? (last[1] ?? "agent") : null;
};

test("every Find and Refute agent is dispatched through the read-only resolver", () => {
  const constrained = optionObjects.filter(([, phase]) => phase === "Find" || phase === "Refute");
  assert.ok(constrained.length >= 2, "expected at least the finder and refuter dispatches");
  for (const m of constrained) {
    const phase = m[1];
    assert.equal(dispatcherFor(m.index), "reader",
      `a ${phase} agent is not dispatched via agentAs('reader', ...) — a bare agent() call with no agentType gets the default toolset, which can Write: ${m[0]}`);
  }
});

// --- addressability, not string equality ------------------------------------
// The previous version of this file asserted that the dispatched string equalled
// the agent file's `name:` frontmatter. Both sides were the bare name, so it
// passed while every plugin install was broken: a plugin agent is addressable
// only under its SCOPED name (`<plugin>:<agent>`), and a consumer's F11 audit lost
// all eleven finders to `agent type 'audit-reader' not found`. The property is
// "the workflow can address the agent in whatever install it lands in", which
// two strings I wrote cannot demonstrate.
test("the resolver can address the agent in a plugin install AND in a local repo", () => {
  const names = SRC.match(/const AUDIT_AGENTS = \{([^}]*)\}/);
  assert.ok(names, "expected an AUDIT_AGENTS map of role -> bare agent name");
  for (const [file, doc] of [["audit-reader.md", AGENT], ["audit-prover.md", PROVER]]) {
    const bare = doc.match(/^name:\s*(\S+)$/m);
    assert.ok(bare, `${file} must declare a name:`);
    assert.ok(names[1].includes(`'${bare[1]}'`),
      `${file} declares name: ${bare[1]}, which the workflow never tries to address`);
  }
  // A LOCAL definition under .claude/agents/ registers bare...
  assert.match(SRC, /queue = \[[^\n]*,\s*bare\]/, "the bare name must be a candidate — that is how a repo-local .claude/agents/ definition registers");
  // ...and a plugin-shipped one registers under the plugin's namespace, which
  // must be THIS plugin's name (marketplace entry included: the docs say a
  // marketplace may list a plugin under a different name, and that name is what
  // the namespace follows).
  const scoped = SRC.match(/const PLUGIN_NAME = '([^']+)'/);
  assert.ok(scoped, "expected a PLUGIN_NAME for the scoped candidate");
  assert.equal(scoped[1], MANIFEST.name, "the scoped candidate must follow plugin.json's name");
  assert.deepEqual(MARKETPLACE.plugins.map((p) => p.name), [MANIFEST.name],
    "the marketplace lists this plugin under a different name, so the scoped candidate would be wrong");
  assert.match(SRC, /\$\{PLUGIN_NAME\}:\$\{bare\}/, "the scoped candidate must be built from PLUGIN_NAME");
});

test("an unresolvable agent type is a thrown error, never an unconstrained dispatch", () => {
  // Falling back to no agentType would silently restore the default toolset —
  // the exact regression the read-only lockdown exists to prevent. Every
  // candidate must end in one of the audit agents' names.
  const resolver = SRC.slice(SRC.indexOf("const agentAs ="), SRC.indexOf("// TALLY-START"));
  assert.match(resolver, /throw new Error\(/, "exhausting the candidates must throw");
  assert.doesNotMatch(resolver, /agentType:\s*(undefined|null|''|""|)\s*[,}]/, "the resolver must never dispatch without an agent type");
  assert.match(resolver, /n === bare \|\| n\.endsWith\(`:\$\{bare\}`\)/,
    "a name harvested from the runtime's error must still be one of the audit agents");
});

test("the resolver learns the real name from what the runtime says it has", () => {
  // Robustness to a rename this script cannot see: it has no filesystem access,
  // so it cannot read plugin.json, but the not-found error lists every agent
  // that does exist. Simulated here against the verbatim message from the F11
  // run that exposed the bug.
  const resolverSrc = SRC.slice(SRC.indexOf("const PLUGIN_NAME ="), SRC.indexOf("// TALLY-START"));
  const REAL = "acme-fork:audit-reader";
  const calls = [];
  const agent = async (_prompt, opts) => {
    calls.push(opts.agentType);
    if (opts.agentType !== REAL) {
      throw new Error(`agent type '${opts.agentType}' not found. Available agents: claude, Explore, general-purpose, ${REAL}, acme-fork:audit-prover, acme-fork:reviewer`);
    }
    return { findings: [] };
  };
  const agentAs = new Function("agent", `${resolverSrc}; return agentAs;`)(agent);
  return agentAs("reader", "p", { label: "l" }).then((out) => {
    assert.deepEqual(out, { findings: [] });
    assert.equal(calls[calls.length - 1], REAL, "the resolver must land on the name the runtime offered");
    assert.ok(calls.every((c) => c && c.endsWith("audit-reader")), `it must never try an unrelated agent type: ${calls}`);
  });
});

test("audit-reader grants no tool that can modify the repo", () => {
  const tools = AGENT.match(/^tools:\s*(.+)$/m);
  assert.ok(tools, "audit-reader.md must declare a tools: line — without it the agent inherits everything");
  const granted = tools[1].split(",").map((t) => t.trim());
  // Bash is excluded deliberately: `echo > file` writes just as well as Write.
  for (const forbidden of ["Write", "Edit", "NotebookEdit", "Bash"]) {
    assert.ok(!granted.includes(forbidden), `audit-reader must not be granted ${forbidden}`);
  }
  assert.deepEqual(granted, ["Read", "Grep", "Glob"]);
});

test("a lens that did not report is never counted as a clean lens", () => {
  // An audit whose finders all die produces raw: 0 — which passes every
  // arithmetic check in audit-gate.sh and reads as a clean milestone. The
  // workflow must fail at the source instead of emitting that artifact.
  assert.match(SRC, /if \(!reporting\.length\) \{[\s\S]*?throw new Error/, "the workflow must throw when no lens reported");
  assert.match(SRC, /lenses: \[\$\{reporting\.join/, "the record must list the lenses that RAN, not the ones configured");
  assert.match(SRC, /\.then\(\(findings\) => \(\{ lens: lens\.key, findings \}\)\)/,
    "which lenses reported must be read off the results, not inferred from array position");
  assert.match(SRC, /finders_reporting: \$\{reporting\.length\}/, "the record must carry affirmative evidence that finders ran");
  assert.match(SRC, /throw new Error\(`milestone-audit: the \$\{lens\.key\} finder returned no result`\)/,
    "a finder returning nothing must throw, so the pipeline records that lens as lost rather than empty");
});

test("finder and refuter prompts also state the constraint in words", () => {
  // The toolset is the mechanism; the sentence is the advisory layer above it,
  // and it is what tells an agent what to do INSTEAD of writing (say so in the
  // answer). Without it the agent hits a tool denial and improvises.
  assert.match(SRC, /const NO_WRITES\s*=/, "expected a shared NO_WRITES clause");
  const uses = SRC.match(/NO_WRITES/g) || [];
  assert.ok(uses.length >= 3, `NO_WRITES should be defined once and appended to both prompts (found ${uses.length} mentions)`);
});

test("the Validate stage is sandboxed and uses the prover, not the reader", () => {
  const validate = optionObjects.filter(([, phase]) => phase === "Validate");
  assert.equal(validate.length, 1, "expected exactly one Validate dispatch");
  assert.equal(dispatcherFor(validate[0].index), "prover", "the Validate stage must resolve the prover, not the reader");
  // For an agent that CAN write, containment is about WHERE it writes. Without
  // worktree isolation this stage reintroduces the bug it exists downstream of.
  assert.match(validate[0][0], /isolation:\s*'worktree'/, "the prover must run in a throwaway worktree");
});

test("audit-reader's restriction is declared in depth, not once", () => {
  // `tools:` alone is a definition-time restriction, and Claude Code's docs are
  // explicit that omitting it inherits EVERY tool without erroring — so a botched
  // edit fails wide open. disallowedTools is applied first and survives that;
  // audit-agent-guard.sh then denies at the moment of the call regardless.
  for (const t of ["Write", "Edit", "NotebookEdit", "Bash"]) {
    assert.match(AGENT, new RegExp(`^disallowedTools:.*\\b${t}\\b`, "m"), `disallowedTools must include ${t}`);
  }
});

test("a high unverified ratio is called out, not left as a number to divide", () => {
  assert.match(SRC, /unverified\.length \* 2 >= confirmed\.length/, "expected a ratio check on the unverified count");
  assert.match(SRC, /PROVISIONAL/, "the warning must say what to do with the list, not just report a number");
});

test("the record separates 'the panel did not run' from 'reading could not settle it'", () => {
  // The 2026-09-02 run: `confirmed: 31`, `unverified: 26`, while the account
  // was out of capacity. One key cannot say which kind of 26 that was —
  // `unverified` merges a finding no refuter scored (the panel died) with a
  // finding reading could not settle and the sandbox did not either (a real,
  // expected audit outcome). Only the first is an alarm about the RUN.
  assert.match(SRC, /const unscored = confirmed\.filter\(\(f\) => f\.scored === 0\)/,
    "unscored must be derived from the panel's own vote count, never from `unverified` — deriving it from the merged key reproduces the merge");
  assert.match(SRC, /const isUnverified = \(f\) => f\.scored === 0 \|\| \(f\.needsProof/,
    "`unverified` must keep BOTH causes: splitting the alarm out does not narrow the older key, which records already carry");
  // Additive, exactly like `unverified:` and `axes:` before it: a subset of
  // `confirmed`, emitted ONLY when non-zero, so `raw = refuted + confirmed`
  // still holds in audit-gate.sh and old records keep validating.
  assert.match(SRC, /\.\.\.\(unscored\.length \? \[`unscored: \$\{unscored\.length\}`\] : \[\]\)/,
    "unscored: must be emitted only when non-zero");
  assert.match(SRC, /\.\.\.\(unverified\.length \? \[`unverified: \$\{unverified\.length\}`\] : \[\]\)/,
    "unverified: must be left exactly as it was");
  assert.match(SRC, /const SWEAP_FORMAT = 1\b/,
    "a purely additive key must not bump sweap_format — bumping it without hooks/audit-gate.sh is the skew that contract exists to prevent");
  const fm = SRC.slice(SRC.indexOf("const record = ["), SRC.indexOf("workflow_run:"));
  assert.ok(fm.indexOf("unverified: ") < fm.indexOf("unscored: "),
    "the two counts must sit adjacent in the frontmatter — a reader compares them or the split bought nothing");
  // `unscored` is a SUBSET of `confirmed`, never a fourth bucket: the gate's
  // arithmetic is `raw == refuted + confirmed`, and a key that participated in
  // it would break every record written before it existed.
  assert.match(SRC, /`raw: \$\{all\.length\}`/);
  assert.match(SRC, /`refuted: \$\{killed\}`/);
  assert.match(SRC, /`confirmed: \$\{confirmed\.length\}`/);
  assert.match(SRC, /const unscored = confirmed\.filter/,
    "unscored must be filtered out of `confirmed`, so it can never disturb raw = refuted + confirmed");
});

test("the run does not try to detect a dead panel from inside itself", () => {
  // An in-run circuit breaker was built for this incident and removed after a
  // hostile review executed it. Do not rebuild it without reading the paragraph
  // above `const unscored`. Three reasons, all reproduced: there is no point in
  // the script that is after the LAST dispatch, so a panel dying in Validate
  // skipped the throw and assembled a record anyway; "consecutive nulls" is
  // meaningless over a concurrent fan-out where a dead subagent returns in
  // milliseconds and a live refuter takes minutes, so it fired on healthy runs
  // and coin-flipped on the outage; and an outage delivered as a THROW never
  // reached the counters at all, because `agentAs` re-throws and `parallel`
  // swallows it to null.
  //
  // The property that replaced it: detection at the gate, on the finished
  // record. This test is the guard on that decision — a re-introduced breaker
  // fails here and has to argue with the comment before it can ship.
  assert.doesNotMatch(SRC, /panelIsDead|deadPanelAfter|consecutiveEmptyDispatches/,
    "an in-run dead-panel breaker is back; it was removed as unplaceable, unsound under concurrency, and blind to thrown outages");
  assert.doesNotMatch(SRC, /let\s+\w*[Ee]mptyDispatches/, "module-level dispatch counters do not survive a resume and do not mean anything under a fan-out");
  assert.match(SRC, /from inside the script a dead panel and a slow one are\n\/\/ not distinguishable in time/,
    "the file must record WHY in-run detection was abandoned, or it gets rebuilt");
  // The one guard that does abort a run stays exactly as it was.
  assert.match(SRC, /if \(!reporting\.length\) \{\n\s*throw new Error\(/,
    "the no-lens guard is the workflow's only abort and must be untouched");
});

test("audit-prover may write and run, but only ever inside its own worktree", () => {
  const tools = PROVER.match(/^tools:\s*(.+)$/m);
  assert.ok(tools, "audit-prover.md must declare a tools: line");
  const granted = tools[1].split(",").map((t) => t.trim());
  assert.ok(granted.includes("Bash") && granted.includes("Write"), "the prover exists to run experiments; it needs both");
  // Worktree isolation relocates the default working directory — it is not a
  // jail, so an absolute path escapes it. That rule has to live in the agent's
  // own instructions, because nothing else enforces it.
  assert.match(PROVER, /absolute path/i, "audit-prover must forbid absolute paths explicitly");
  assert.match(PROVER, /[Nn]ever commit/, "audit-prover must forbid committing from its worktree");
});

test("the refuter verdict is a scalar, not a taxonomy", () => {
  // The regression this guards is measured: a categorical verdict took the kill
  // rate from 63-73% to 2.7% on one prompt change, while a frozen UI axis in the
  // same run held at 40%. Any re-introduction of a label the refuter picks from
  // puts the decision boundary back inside the model.
  assert.doesNotMatch(SRC, /enum:\s*\['refuted',\s*'stands',\s*'unverifiable'\]/, "the three-valued refuter verdict is back");
  assert.doesNotMatch(SRC, /refuted:\s*\{\s*type:\s*'boolean'/, "the binary verdict is back — it forces a guess from a judge with no evidence");
  assert.doesNotMatch(SRC, /Default to refuted=true/, "refute-by-default-on-uncertainty is back");
  const refutation = SRC.match(/const REFUTATION = \{[\s\S]*?\n\}/);
  assert.ok(refutation, "expected a REFUTATION schema for the refuter");
  assert.match(refutation[0], /confidence:\s*\{[\s\S]*?type:\s*'number'/, "the refuter must emit a scalar");
  assert.match(refutation[0], /minimum:\s*0[\s\S]*?maximum:\s*1/, "the scalar must be bounded 0..1");
  assert.doesNotMatch(refutation[0], /enum:/, "no enum may reappear on the refuter's output");
});

test("evidence is required symmetrically, for every answer", () => {
  // The sink was built by pricing the directions differently: two costly inlets
  // (a disproof, a named experiment) and one that required nothing. A required
  // list that does not branch on the score is what keeps that from re-forming.
  const refutation = SRC.match(/const REFUTATION = \{[\s\S]*?\n\}/)[0];
  const required = refutation.match(/required:\s*\[([^\]]*)\]/);
  assert.ok(required, "REFUTATION must declare a required list");
  const keys = required[1].split(",").map((k) => k.trim().replace(/'/g, ""));
  assert.deepEqual(keys.sort(), ["confidence", "evidence", "falsifier", "read"].sort(),
    "every answer must cite what it read, the code it found, what would falsify it, and a score");
  // Enforcement must be the schema (which forces a retry), never a demotion:
  // a demotion is a drain into whichever answer is cheapest, i.e. the bug.
  assert.match(SRC, /never a demotion|not a demotion|never as a demotion/i,
    "the file must say plainly that under-evidenced answers are a schema violation, not a demotion");
});

test("the refuted bar is reachable by reading, not by running", () => {
  // The shipped bar demanded "a positive, code-grounded disproof" from an agent
  // with no ability to run code — unearnable by construction.
  assert.doesNotMatch(SRC, /positive, code-grounded disproof/, "the unearnable refutation bar is back");
  assert.match(SRC, /READING standard, not a running standard/,
    "the prompt must tell the refuter that contradicting the claim is a reading standard");
});

test("the out-of-band ticket is not a verdict and cannot replace the score", () => {
  assert.match(SRC, /OUT-OF-BAND TICKET/, "expected the experiment field to be labelled as a ticket");
  assert.match(SRC, /it does not replace your score/, "the prompt must say the ticket does not substitute for scoring");
  // The old shape demoted an experiment-less abstention to 'stands'. Nothing may
  // demote on the ticket now, because it no longer competes with the score.
  assert.doesNotMatch(SRC, /counted as 'stands'/, "the abstention demotion is back");
});

test("strictness lives in the pipeline as named, tunable numbers", () => {
  assert.match(SRC, /const TUNING = \{/, "the cut must be a pipeline value, not an adjective in a prompt");
  // Stated numerically to the refuter, per the confidence-target prescription,
  // and INTERPOLATED so tuning the number cannot leave the prompt quoting a
  // stale price.
  assert.match(SRC, /\$\{TUNING\.refutedAt\}/, "the prompt must interpolate the live cut, not restate it");
  assert.match(SRC, /\$\{WRONG_CALL_PENALTY\}/, "the prompt must state the payoff numerically");
  assert.match(SRC, /t\/\(1-t\)/, "the payoff must be traceable to the rule it comes from");
});

// --- the refuter prompt, lifted and rendered --------------------------------
// The text checked is the text dispatched (and the text the canary scored).
const promptSrc = SRC.match(/\/\/ REFUTE-PROMPT-START[\s\S]*?\n(const refutePrompt[\s\S]*?)\n\/\/ REFUTE-PROMPT-END/);
assert.ok(promptSrc, "could not extract the refuter prompt — keep the REFUTE-PROMPT markers around `refutePrompt`");

test("the refuter is told it is the only reader, and nothing about the bands", () => {
  const NO_WRITES = "\n\n[no-writes]";
  const render = (tuning) => new Function("TUNING", "WRONG_CALL_PENALTY", "NO_WRITES", `${promptSrc[1]}; return refutePrompt;`)(
    tuning, Number((tuning.refutedAt / (1 - tuning.refutedAt)).toFixed(2)), NO_WRITES,
  )({ file: "src/a.ts:1", severity: "medium", title: "T", claim: "C", evidence: "E" }, "correctness");
  const text = render({ refutedAt: 0.5, killAlone: 0.9 });
  assert.match(text, /you are the only reader of this finding/);
  assert.match(text, /the pipeline, not you, decides what follows/);
  assert.match(text, /Score above 0\.5 when you judge it more likely than not/);
  assert.match(text, /costs 1 \(the t\/\(1-t\) rule at t = 0\.5\)/);
  assert.match(text, /\[no-writes\]$/, "NO_WRITES closes the prompt");
  // A seat told that a middle score goes to an experiment has a free deferral
  // region on its scoring axis: that is the 63% -> 2.7% mechanism.
  assert.doesNotMatch(text, /0\.9\b/, "the kill-alone cut must not be disclosed to the seat");
  assert.doesNotMatch(text, /independent refuters|2 of the 3|of the \d+ (independent )?refuters/i, "the panel wording is gone with the panel");
  assert.doesNotMatch(text, /escalat|sends it to an agent that runs an experiment before/i, "the escalation band must not be described to the seat");
  assert.doesNotMatch(promptSrc[1], /killAlone/, "the prompt must not interpolate the kill-alone cut");
  // The cut is live, not restated.
  assert.match(render({ refutedAt: 0.6, killAlone: 0.9 }), /Score above 0\.6 when/);
});

// --- the vote arithmetic, extracted and actually executed --------------------
// A Workflow script runs against injected globals with no module access, so it
// cannot be imported and the tally cannot live in a shared file. Extracting the
// marked block and evaluating it is how the arithmetic gets real behavioural
// coverage instead of a grep over its source. The WHOLE block is extracted (not
// just the function), because the tunables it defaults to are part of the
// behaviour under test.
const tallySrc = SRC.match(/\/\/ TALLY-START[\s\S]*?\n([\s\S]*?)\n\/\/ TALLY-END/);
assert.ok(tallySrc, "could not extract the TALLY block — keep the markers around the tunables and a single pure `tally`");
const { tally, TUNING } = new Function(`${tallySrc[1]}; return { tally, TUNING };`)();

test("the shipped tuning is the documented one", () => {
  // One seat, calibrated by the 2026-12-15 canary (24 seeded findings, three
  // seats each, 231 production seat scores): seats 2 and 3 were replicas of
  // seat 1. This assertion is here to be edited only by a new calibration.
  assert.equal(TUNING.seats, 1, "the seat count moved without a calibration set");
  // An empirical bet, not a guarantee: no true finding has scored above 0.30.
  assert.equal(TUNING.killAlone, 0.9, "the kill-alone cut moved without a calibration set");
  // 0.5 is the neutral cut — the only value that asserts nothing about the
  // relative cost of a wrong kill versus a wrong pass.
  assert.equal(TUNING.refutedAt, 0.5);
  assert.equal(TUNING.proofTickets, 1);
  assert.ok(TUNING.refutedAt < TUNING.killAlone && TUNING.killAlone < 1, "the cuts must be ordered: escalate above refutedAt, remove alone above killAlone");
  // Enumerated, so a tunable added without the comment that justifies it fails
  // here rather than shipping as an unexplained number. killVotes and the
  // doubt band are gone with the panel: seats are not votes any more.
  assert.deepEqual(Object.keys(TUNING).sort(), ["effort", "killAlone", "proofTickets", "refutedAt", "seats"], "a new tunable must be named here and stamped into the record (see the effort test)");
});

// A refuter's answer: evidence fields plus a score, and optionally a ticket.
const vote = (confidence, experiment, evidence = "src/x.ts:14 guards it") => ({
  read: "src/x.ts:1-20",
  evidence,
  falsifier: "a caller that skips the guard",
  confidence,
  ...(experiment ? { experiment } : {}),
});
const STANDS = vote(0.1);
const TICKET = vote(0.2, "pnpm test foo");
const one = (score, severity = "low", experiment) => tally([vote(score, experiment)], TUNING, severity);

test("tally: the routing boundary table", () => {
  // [score, severity, ticket?] -> route, confirmed, needsProof
  const rows = [
    [0.5, "low", null, "kept", true, false, "exactly on refutedAt is not a refutation (strictly greater)"],
    [0.51, "low", null, "escalated", true, true, "just above refutedAt goes to the prover, never killed by reading"],
    [0.9, "low", null, "escalated", true, true, "exactly on killAlone still goes to the prover (strictly greater)"],
    [0.9, "medium", null, "escalated", true, true, "a medium at 0.9 too"],
    [0.91, "low", null, "killed", false, false, "above killAlone, not severe: removed by one reading"],
    [0.91, "medium", null, "killed", false, false, "medium is not severe: removed by one reading"],
    [0.95, "high", null, "escalated", true, true, "a high is never removed by reading alone"],
    [0.95, "critical", null, "escalated", true, true, "nor a critical"],
    [0.2, "medium", null, "kept", true, true, "a surviving medium is proven without a ticket (F12 finding 23)"],
    [0.2, "high", null, "kept", true, true, "so is a surviving high"],
    [0.2, "low", null, "kept", true, false, "a surviving low with no ticket is kept and not proven"],
    [0.1, "low", "pnpm test foo", "kept", true, true, "a ticket on a survivor routes it to the prover"],
    [0.95, "low", "pnpm test foo", "killed", false, false, "a killed finding is not worth a sandbox, ticket or not"],
  ];
  for (const [s, sev, ticket, route, confirmed, needsProof, why] of rows) {
    const t = one(s, sev, ticket);
    assert.equal(t.route, route, `${s} ${sev}${ticket ? " +ticket" : ""}: route — ${why}`);
    assert.equal(t.confirmed, confirmed, `${s} ${sev}: confirmed — ${why}`);
    assert.equal(t.needsProof, needsProof, `${s} ${sev}${ticket ? " +ticket" : ""}: needsProof — ${why}`);
    assert.equal(t.score, s);
    assert.equal(t.scored, 1);
    assert.equal(t.refutedVotes, s > 0.5 ? 1 : 0, "refuted_votes keeps its n/scored shape, now n/1");
  }
  assert.equal(one(0.1, "low", "pnpm test foo").experiment, "pnpm test foo", "the named experiment must reach the prover");
});

test("tally: a lost seat is replaced, and the first usable score decides — never an average", () => {
  const replaced = tally([null, vote(0.1)], TUNING, "low");
  assert.equal(replaced.scored, 1, "the replacement's score counts");
  assert.equal(replaced.score, 0.1);
  assert.equal(replaced.route, "kept");
  const killedByReplacement = tally([{ read: "x", evidence: "y", falsifier: "z" }, vote(0.95)], TUNING, "low");
  assert.equal(killedByReplacement.route, "killed", "a scoreless first answer is a lost seat, and the replacement decides");
  // The replacement never runs when seat 1 scored, but the arithmetic must not
  // blend two numbers if it is ever handed two.
  assert.equal(tally([vote(0.1), vote(0.95)], TUNING, "low").score, 0.1);
  assert.equal(tally([vote(0.1), vote(0.95)], TUNING, "low").route, "kept");
});

test("tally: every scored finding carries the seat's evidence, killed ones included", () => {
  const k = tally([vote(0.95, undefined, "src/a.ts:9 already returns early")], TUNING, "low");
  assert.equal(k.route, "killed");
  assert.equal(k.refuteEvidence, "src/a.ts:9 already returns early", "a one-reading kill must carry the evidence the record shows for it");
  assert.equal(one(0.1).refuteEvidence, "src/x.ts:14 guards it");
  assert.equal(one(0.7).refuteEvidence, "src/x.ts:14 guards it");
  assert.equal(tally([null, null], TUNING, "low").refuteEvidence, null);
});

test("tally: a ticket carries no weight on the score", () => {
  // The old shape made abstention a THIRD VERDICT, so filing one was a way of
  // not scoring. Now the two axes are independent: a ticketing refuter still
  // scores, and its score counts exactly as much.
  assert.equal(one(0.95, "low", "pnpm test foo").confirmed, false, "a refuter that also ticketed still removes a finding above killAlone");
  // A ticket with no command is simply not a ticket — nothing to demote.
  assert.equal(one(0.1, "low", "   ").needsProof, false);
});

test("tally: the thresholds are parameters, not constants baked into the arithmetic", () => {
  // A new calibration's edit must be one number, so this asserts the numbers
  // are actually plumbed.
  assert.equal(tally([vote(0.95)], { ...TUNING, killAlone: 0.99 }, "low").route, "escalated", "killAlone must be honoured");
  assert.equal(tally([vote(0.6)], { ...TUNING, refutedAt: 0.7 }, "low").route, "kept", "refutedAt must be honoured");
  assert.equal(tally([TICKET], { ...TUNING, proofTickets: 2 }, "low").needsProof, false, "proofTickets must be honoured");
});

test("tally: `scored: 0` is the panel not running, and it is a different fact from `needsProof`", () => {
  // Why `unscored` had to become its own key. These two findings are both
  // `unverified`, and nothing else about them is alike: one is an audit result
  // (reading ran out, a ticket was filed, the sandbox is the next step), the
  // other is an outage wearing the first one's clothes.
  for (const sev of ["low", "medium", "critical"]) {
    const deadPanel = tally([null, null], TUNING, sev);
    assert.equal(deadPanel.confirmed, true, "a finding no refuter scored SURVIVES the arithmetic — that is exactly the hazard, and why it needs its own count");
    assert.equal(deadPanel.scored, 0);
    assert.equal(deadPanel.route, "unscored");
    assert.equal(deadPanel.needsProof, false, `an unscored ${sev} finding is resumed, not proven: the gate's unscored: check is the alarm`);
  }
  const unsettled = tally([TICKET], TUNING, "low");
  assert.equal(unsettled.scored, 1, "reading-could-not-settle is a FULLY scored finding");
  assert.equal(unsettled.needsProof, true);
});

test("tally: `scored` counts usable scores, so every shape of dead seat reaches `unscored`", () => {
  // The incident arrived in more than one costume, and `unscored` has to see
  // all of them: a subagent that returned null, a dispatch that THREW (the
  // seat's catch turns it into the same null), and an answer that came back
  // without a usable number.
  for (const dead of [
    [null, null],
    [undefined, undefined],
    [{ read: "x", evidence: "y", falsifier: "z" }, {}],
    [vote("high"), vote(NaN)],
  ]) {
    const t = tally(dead, TUNING, "low");
    assert.equal(t.scored, 0, `no usable score in ${JSON.stringify(dead)}, so scored must be 0`);
    assert.equal(t.confirmed, true, "and it still survives — which is precisely why the record has to say so");
  }
});

test("Refute dispatches one seat and replaces it once, per finding, only when it is lost", () => {
  const refute = SRC.slice(SRC.indexOf("(result, lens) =>"), SRC.indexOf("// A LENS THAT DID NOT REPORT"));
  assert.doesNotMatch(SRC, /REFUTER_SEATS/, "the three-seat panel is back");
  assert.match(refute, /const first = await seat\(1\)/, "one seat first");
  assert.match(refute, /Number\.isFinite\(first\?\.confidence\) \? \[first\] : \[first, await seat\(2\)\]/,
    "a replacement is dispatched only when the first seat gave no usable score");
  assert.match(refute, /\.catch\(\(\) => null\)/, "a thrown dispatch is a lost seat, caught at the seat");
  assert.match(refute, /tally\(votes, TUNING, f\.severity\)/, "severity must reach the routing");
  const resolver = SRC.slice(SRC.indexOf("const agentAs ="), SRC.indexOf("// TALLY-START"));
  assert.doesNotMatch(resolver, /\.catch\(/, "never catch inside agentAs: an unresolvable agent type must still throw");
});

// The dispatch, executed: a stub runtime stands in for agent(), and the refute
// thunk is lifted and run against it. Proves the replacement fires on a lost
// seat and never on a scored one.
test("the refute thunk runs a replacement only for a lost seat", async () => {
  const thunkSrc = SRC.match(/\(result\?\.findings \?\? \[\]\)\.map\(\(f\) => (async \(\) => \{[\s\S]*?\n {6}\})/);
  assert.ok(thunkSrc, "could not lift the per-finding refute thunk");
  const run = async (answers) => {
    const calls = [];
    const agentAs = async (_role, _prompt, opts) => {
      calls.push(opts.label);
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    };
    const make = new Function("agentAs", "refutePrompt", "TUNING", "tally", "REFUTATION", "f", "lens", `return ${thunkSrc[1]}`);
    const out = await make(agentAs, () => "p", TUNING, tally, {}, { title: "t", severity: "low" }, { key: "correctness" })();
    return { out, calls };
  };
  let r = await run([vote(0.1)]);
  assert.equal(r.calls.length, 1, "a scored seat is never replaced");
  assert.equal(r.out.score, 0.1);
  r = await run([null, vote(0.2)]);
  assert.equal(r.calls.length, 2, "a lost seat is replaced once");
  assert.equal(r.out.score, 0.2);
  r = await run([new Error("overloaded"), null]);
  assert.equal(r.calls.length, 2, "a thrown seat is a lost seat");
  assert.equal(r.out.scored, 0, "both lost: unscored, as before");
  assert.equal(r.out.lens, "correctness");
});

test("a range end that is not an immutable commit id is refused before the panel is paid for", () => {
  // The record is assembled from this string verbatim, so a ref here reaches
  // audit-gate.sh, where it makes every done-flip an ancestor of the range and
  // the coverage claim unfalsifiable.
  assert.match(SRC, /rangeEnds/, "expected the range to be split and checked")
  assert.match(SRC, /\^\[0-9a-f\]\{40\}\$/, "expected a full-SHA test on each end")
  const guard = SRC.indexOf("rangeEnds")
  const record = SRC.indexOf("const record = [")
  const finders = SRC.indexOf("const found = await pipeline(")
  assert.ok(guard > 0 && guard < finders, "the guard must run BEFORE the finders, not at record time")
  assert.ok(guard < record, "and certainly before the record is assembled")
  assert.match(SRC, /never a ref such as HEAD, a branch name or a tag/,
    "the SCOPE schema must ask for SHAs, so the guard is a backstop and not the only signal")
})

// --- Validate: proofs reach the record ------------------------------------------
// The F12 audit (2026-09-12, wf_880c48cf-167) dispatched 26 provers, every one
// returned an execution-backed verdict, and the record showed 26 UNVERIFIED with
// no evidence. Cause, measured with a probe workflow: a value returned through
// parallel() is a CLONE — `{ finding: f, proof }` came back with
// `wrapper.finding !== f` — so the loop wrote the verdict onto the clone and the
// record read the original. The block is applied by index and evaluated here
// against a structuredClone'd result array, the same shape the harness hands back.
const proofsSrc = SRC.match(/\/\/ PROOFS-START[\s\S]*?\n([\s\S]*?)\n\/\/ PROOFS-END/);
assert.ok(proofsSrc, "could not extract the PROOFS block — keep the markers around a single pure `applyProofs`");
const { applyProofs } = new Function(`${proofsSrc[1]}; return { applyProofs };`)();

const pendingFixture = () => [
  { title: "a", confirmed: true, needsProof: true, scored: 3 },
  { title: "b", confirmed: true, needsProof: true, scored: 3 },
  { title: "c", confirmed: true, needsProof: true, scored: 3 },
  { title: "d", confirmed: true, needsProof: true, scored: 3 },
];

test("prover verdicts are applied to the ORIGINAL findings even when the results come back cloned", () => {
  const pending = pendingFixture();
  const returned = structuredClone([
    { verdict: "confirmed", evidence: "$ just test x\n1 passed" },
    { verdict: "refuted", evidence: "$ just test y\nthe guard fires" },
    { verdict: "unverifiable", evidence: "needs live credentials" },
    null,
  ]);
  applyProofs(pending, returned);
  assert.equal(pending[0].proven, "confirmed");
  assert.equal(pending[0].confirmed, true);
  assert.equal(pending[0].proofEvidence, "$ just test x\n1 passed");
  assert.equal(pending[1].proven, "refuted");
  assert.equal(pending[1].confirmed, false, "an execution-backed refutation kills the finding");
  assert.equal(pending[2].proven, "unverifiable");
  assert.equal(pending[2].confirmed, true);
  assert.equal(pending[3].proven, "lost", "a null slot is a LOST validator, distinct from one that ran and could not settle");
  assert.equal(pending[3].confirmed, true, "losing the validator never kills and never verifies");
  assert.equal(pending[3].proofEvidence, null);
});

test("the Validate dispatch carries no object identity through parallel()", () => {
  const validate = SRC.slice(SRC.indexOf("const proofs = await parallel("), SRC.indexOf("// PROOFS-START"));
  assert.doesNotMatch(validate, /\.then\(\s*\(\w+\)\s*=>\s*\(\{\s*finding/,
    "wrapping the finding in the thunk's return value is the exact bug: the wrapper comes back cloned and the write lands on the clone");
  assert.match(SRC, /applyProofs\(pending, proofs\)/, "the block must be applied to `pending`, the same array the record is built from");
  assert.match(SRC, /const pending = all\.filter\(\(f\) => f\.needsProof\)/, "`pending` must be a filter over `all`, so its elements ARE the record's objects");
});

test("a lost sandboxed run is named in the record, apart from one that ran and could not settle", () => {
  assert.match(SRC, /f\.proven === 'lost' \? ' and the sandboxed run was lost/,
    "the record must tell a validator that never answered from one that answered `unverifiable`");
  const unverifiedRule = SRC.match(/const isUnverified = \(f\) => (.+)/);
  assert.ok(unverifiedRule);
  assert.match(unverifiedRule[1], /f\.proven !== 'confirmed'/, "`lost` and `unverifiable` must both count as unverified — only an execution-backed `confirmed` clears it");
});

test("the record writes the reading/running join down where it accumulates", () => {
  // Per block: how the panel voted and what execution said. Per record: how many
  // experiments were dispatched and how each ended. These are the labeled rows a
  // future recalibration of TUNING needs, grown from real records — and
  // `proofs_lost:` is the number the gate reads.
  assert.match(SRC, /`refuted_votes: \$\{f\.refutedVotes \?\? 0\}\/\$\{f\.scored \?\? 0\}`/, "each block must carry the panel's vote ratio");
  assert.match(SRC, /`proven: \$\{f\.proven \?\? 'none'\}`/, "each block must carry the execution verdict, or 'none' when nothing was ticketed");
  const fm = SRC.slice(SRC.indexOf("`finders_reporting: ${reporting.length}`"), SRC.indexOf("`workflow_run: <FILL"));
  assert.match(fm, /\.\.\.\(pending\.length\s*\?/, "the join keys are emitted only when the Validate stage ran");
  for (const k of ["proofs_dispatched", "proof_confirmed", "proof_refuted", "proof_unverifiable"]) {
    assert.match(fm, new RegExp("`" + k + ": "), `frontmatter must carry ${k}:`);
  }
  assert.match(fm, /\.\.\.\(proofCount\('lost'\) \? \[`proofs_lost: /, "`proofs_lost:` is emitted only when non-zero, like `unscored:` — presence is the signal the gate keys on");
  assert.match(SRC, /proofs_lost: proofCount\('lost'\),/, "stats must carry proofs_lost too, so the run summary cannot say '26 unverified' without saying whether the experiments were read");
});

test("a lost experiment is logged with the ⚠ shape and names the gate key", () => {
  assert.match(SRC, /if \(proofCount\('lost'\)\) \{\s*\n\s*log\(\s*\n\s*`⚠ /, "lost provers get the same loud shape as an unscored panel");
  assert.match(SRC, /proofs_lost_accepted/, "the log must name the discharge key so the operator knows the two honest exits");
});

test("effort is a named tunable stamped into the record, not a literal at the dispatch sites", () => {
  assert.deepEqual(TUNING.effort, { find: "xhigh", refute: "high", prove: "xhigh" }, "since 2026-09-27 the hunting stages run at xhigh and the refuter at high (records carry find_effort:, so earlier rows stay tellable apart)");
  const code = SRC.split("\n").filter((l) => !l.trimStart().startsWith("//")).join("\n");
  assert.doesNotMatch(code, /effort: 'x?high'/, "no dispatch may hard-code effort — the record could not say which regime produced its rows");
  for (const stage of ["find", "refute", "prove"]) {
    assert.match(SRC, new RegExp("effort: TUNING\\.effort\\." + stage), `the ${stage} dispatch must read TUNING.effort.${stage}`);
    assert.match(SRC, new RegExp("`" + stage + "_effort: \\$\\{TUNING\\.effort\\." + stage + "\\}`"), `frontmatter must stamp ${stage}_effort:`);
  }
});

// --- one finder per lens key, extracted and actually executed ------------------
const lensesSrc = SRC.match(/\/\/ LENSES-START\n([\s\S]*?)\/\/ LENSES-END/);
assert.ok(lensesSrc, "could not extract the LENSES block — keep the markers around a single pure `mergeLenses`");
const { mergeLenses } = new Function(`${lensesSrc[1]}; return { mergeLenses };`)();

test("mergeLenses: a project extra that repeats a default key replaces it — one finder per key", () => {
  const defaults = [{ key: "correctness", prompt: "d1" }, { key: "authz", prompt: "generic" }];
  const extra = [{ key: "tenancy", prompt: "p1" }, { key: "authz", prompt: "permissions.ts matrix" }];
  const out = mergeLenses(defaults, extra, "default-plus");
  assert.deepEqual(out.map((l) => l.key), ["correctness", "authz", "tenancy"]);
  assert.equal(out.find((l) => l.key === "authz").prompt, "permissions.ts matrix");
});

test("mergeLenses: default ignores extras; explicit replaces the defaults, and falls back to them when empty", () => {
  const defaults = [{ key: "correctness", prompt: "d1" }];
  assert.deepEqual(mergeLenses(defaults, [{ key: "x", prompt: "p" }], "default"), defaults);
  assert.deepEqual(mergeLenses(defaults, [{ key: "x", prompt: "p" }, { key: "x", prompt: "q" }], "explicit").map((l) => l.prompt), ["q"]);
  assert.deepEqual(mergeLenses(defaults, [], "explicit"), defaults);
  assert.deepEqual(mergeLenses(defaults, [], undefined), defaults);
});

// A quoted milestone ("F14" typed with its quotes) is the id inside the quotes.
// The helpers are pure, so they are lifted out of the source and run.
test("a milestone passed with its own quotes is the id inside them", () => {
  const lift = (name) => SRC.match(new RegExp(`const ${name} = \\(id\\) =>\\n[^\\n]*\\n`))?.[0];
  const unq = lift("unquoteMilestone"), norm = lift("normalizeMilestoneId");
  assert.ok(unq && norm, "both helpers are one-arrow consts the test can lift");
  const { unquoteMilestone, normalizeMilestoneId } = new Function(`${unq}${norm}return { unquoteMilestone, normalizeMilestoneId };`)();
  assert.equal(unquoteMilestone('"F14"'), "F14");
  assert.equal(unquoteMilestone(" 'F14' "), "F14");
  assert.equal(unquoteMilestone("F14"), "F14");
  assert.equal(unquoteMilestone('"F14'), '"F14', "an unbalanced quote is left for the guard to refuse");
  assert.equal(normalizeMilestoneId('"F14"'), normalizeMilestoneId("Milestone F14"));
  assert.match(SRC, /const requestedMilestone = unquoteMilestone\(/, "the requested id is unquoted before the Scope prompt sees it");
});

// --- escalation: the prover decides, and only its refutation removes ---------
test("an escalated finding is removed only by an execution-backed refutation", () => {
  const esc = () => [0, 1, 2, 3].map((i) => ({ title: `e${i}`, confirmed: true, needsProof: true, scored: 1, score: 0.7, route: "escalated" }));
  const pending = esc();
  applyProofs(pending, structuredClone([
    { verdict: "refuted", evidence: "$ node x\nguard fires" },
    { verdict: "confirmed", evidence: "$ node y\nreproduced" },
    { verdict: "unverifiable", evidence: "needs Postgres" },
    null,
  ]));
  assert.equal(pending[0].confirmed, false, "refuted by the prover: removed");
  assert.equal(pending[1].confirmed, true, "confirmed by the prover: kept");
  assert.equal(pending[2].confirmed, true, "the prover could not settle it: KEPT, never removed on one reading below killAlone");
  assert.equal(pending[2].proven, "unverifiable");
  assert.equal(pending[3].confirmed, true, "a lost prover never removes");
  assert.equal(pending[3].proven, "lost");
  // Same for a severe one at a high score, and for a medium proven by rule.
  const severe = [{ title: "s", confirmed: true, needsProof: true, scored: 1, score: 0.97, route: "escalated", severity: "critical" }];
  applyProofs(severe, [{ verdict: "unverifiable", evidence: "no creds" }]);
  assert.equal(severe[0].confirmed, true);
});

test("a kept finding sent to the prover (ticket or severity) is never removed by a lost or unsettled run", () => {
  // The guarantee that matters most: reading kept it, so only an
  // execution-backed `refuted` may remove it. A lost prover is an outage.
  const kept = () => [
    { title: "ticketed", confirmed: true, needsProof: true, scored: 1, score: 0.1, route: "kept", experiment: "pnpm test x", severity: "low" },
    { title: "medium", confirmed: true, needsProof: true, scored: 1, score: 0.2, route: "kept", experiment: null, severity: "medium" },
    { title: "high", confirmed: true, needsProof: true, scored: 1, score: 0.3, route: "kept", experiment: null, severity: "high" },
  ];
  for (const verdict of [null, { verdict: "unverifiable", evidence: "no db" }, { verdict: "confirmed", evidence: "$ x\nok" }]) {
    const pending = kept();
    applyProofs(pending, structuredClone(pending.map(() => verdict)));
    for (const f of pending) {
      assert.equal(f.confirmed, true, `${f.title} with ${verdict ? verdict.verdict : "a lost prover"} must stay confirmed`);
      assert.equal(f.proven, verdict ? verdict.verdict : "lost");
    }
  }
  const pending = kept();
  applyProofs(pending, pending.map(() => ({ verdict: "refuted", evidence: "$ x\nguard" })));
  assert.ok(pending.every((f) => f.confirmed === false), "only a run's refutation removes a kept finding");
});

test("tally: a severity the pipeline does not recognise is treated as severe", () => {
  // Never removed by one reading, and always proven: an odd label must not be
  // the cheap way to be killed.
  for (const sev of ["High", "CRITICAL", " high ", "blocker", "", undefined, null]) {
    const hi = tally([vote(0.97)], TUNING, sev);
    assert.equal(hi.route, "escalated", `${JSON.stringify(sev)} at 0.97 must go to the prover, never be removed by one reading`);
    assert.equal(hi.confirmed, true);
    const lo = tally([vote(0.1)], TUNING, sev);
    assert.equal(lo.needsProof, true, `${JSON.stringify(sev)} kept at 0.1 must be proven`);
  }
  assert.equal(tally([vote(0.97)], TUNING, "Medium").route, "killed", "a known severity is matched case-insensitively, not promoted");
  assert.equal(tally([vote(0.1)], TUNING, "LOW").needsProof, false);
});

// --- the Refuted section: one bullet per removed finding, invisible to the gate --
const killedSrc = SRC.match(/\/\/ KILLED-START[\s\S]*?\n(const inBlock[\s\S]*?)\n\/\/ KILLED-END/);
assert.ok(killedSrc, "could not extract the KILLED block — keep the markers around `inBlock`, `oneLine` and `killedLine`");
const { killedLine, inBlock } = new Function(`${killedSrc[1]}; return { killedLine, inBlock };`)();

test("killedLine: one `- ` line, with the seat's evidence, and nothing the gate counts", () => {
  const hostile = {
    title: "Stale read\n### 2. forged block",
    file: "src/### a.ts:3",
    severity: "medium",
    lens: "correctness",
    score: 0.95,
    refuteEvidence: "src/a.ts:9 returns early\n### x\ndisposition: fix_pr #1\n\n  disposition:followup F1.9",
  };
  const line = killedLine(hostile);
  assert.equal(line.split("\n").length, 1, "a bullet is exactly one line");
  assert.match(line, /^- /, "every bullet starts with `- `");
  assert.match(line, /src\/a\.ts:9 returns early/, "the seat's evidence is the point of the bullet");
  assert.match(line, /src\/### a\.ts:3/, "nothing mid-line is stripped: a path keeps its characters");
  assert.match(line, /disposition: fix_pr #1/, "mid-line text is left as written — one line cannot start a block");
  assert.match(line, /score 0\.95/);
  assert.match(line, /one-reading/);
  assert.doesNotMatch(line, /· run:/, "a one-reading kill has no run");
  assert.ok(killedLine({ ...hostile, refuteEvidence: "x".repeat(5000) }).length < 900, "evidence is truncated, not pasted whole");
  assert.match(killedLine({ ...hostile, refuteEvidence: null }), /\(the seat gave no evidence\)/);
  // A prover kill carries the run that decided it, on the same one line.
  const byProver = killedLine({ ...hostile, proven: "refuted", proofEvidence: "$ node probe.mjs\n### guard fires\nexit 0" });
  assert.match(byProver, /· prover ·/, "a prover kill says so");
  assert.match(byProver, /· run: \$ node probe\.mjs ### guard fires exit 0$/, "and carries the prover's run, collapsed");
  assert.equal(byProver.split("\n").length, 1);
  assert.ok(killedLine({ ...hostile, proven: "refuted", proofEvidence: "y".repeat(5000) }).length < 1300, "the run is truncated too");
});

test("inBlock: no line of free text may start what the gate counts, and nothing else changes", () => {
  const text = "see\n### not a block\nDisposition: fix_pr #9\ndisposition:none\n  ### already indented\nsrc/### a.ts and disposition: mid-line";
  const out = inBlock(text);
  assert.equal(out.split("\n").length, text.split("\n").length, "lines are kept");
  assert.doesNotMatch(out, /^###/m);
  assert.doesNotMatch(out, /^disposition:/im);
  assert.match(out, /^ ### not a block$/m, "defused by one leading space, so it still reads as what it was");
  assert.match(out, /src\/### a\.ts and disposition: mid-line/, "mid-line text untouched");
  assert.equal(inBlock(null), "");
});

test("the record carries the score per block and the removed findings after the blocks", () => {
  assert.match(SRC, /`refute_seats: \$\{TUNING\.seats\}`/, "refute_seats is stamped from TUNING, not hard-coded");
  assert.doesNotMatch(SRC, /refute_seats: 1/, "refute_seats must not be a literal");
  assert.match(SRC, /`refute_score: \$\{f\.score \?\? 'none'\}`/);
  assert.match(SRC, /\.\.\.\(f\.route === 'escalated' \? \['route: escalated'\] : \[\]\)/);
  assert.match(SRC, /`refuted: \$\{killed\}`/, "`refuted:` stays the count; the list is killedFindings");
  assert.match(SRC, /const killedFindings = all\.filter\(\(f\) => !f\.confirmed\)/);
  assert.match(SRC, /'## Refuted \(no disposition\)', '', \.\.\.killedFindings\.map\(killedLine\)/);
  assert.doesNotMatch(SRC, /refute_bands|doubtAbove|killVotes/, "the dropped tunables must not linger");
});

// --- the whole script, run against a stub runtime ------------------------------
// The extracted blocks above are pure; this is the wiring between them. A stub
// agent() answers each stage by label, parallel() and pipeline() clone what
// crosses them (as the runtime does), and the record that falls out is read.
const runWorkflow = async ({ findings, seats, proofs, range, args = { milestone: "F1" } }) => {
  const SHA = (c) => c.repeat(40);
  const provePrompts = {};
  const labels = [];
  const answer = async (prompt, opts) => {
    const l = opts.label;
    labels.push(l);
    if (l === "scope") return { milestone: "F1", range: range ?? `${SHA("a")}..${SHA("b")}`, summary: "s" };
    if (l === "lens-config") return { mode: "default", lenses: [] };
    if (l === "find:correctness") return { findings };
    if (l.startsWith("find:")) return { findings: [] };
    const title = findings.find((f) => l.endsWith(f.title.slice(0, 30)))?.title;
    if (l.startsWith("refute")) {
      const q = seats[title];
      const a = q.shift();
      if (a instanceof Error) throw a;
      return a;
    }
    if (l.startsWith("prove:")) { provePrompts[title] = prompt; return proofs[title] ?? null; }
    throw new Error(`unexpected dispatch ${l}`);
  };
  const settle = async (p) => { try { return structuredClone(await p); } catch { return null; } };
  const parallel = async (thunks) => Promise.all(thunks.map((t) => settle(Promise.resolve().then(t))));
  const pipeline = async (items, ...stages) => Promise.all(items.map((it) => settle(stages.reduce((acc, st) => acc.then((v) => st(v, it)), Promise.resolve(it)))));
  const logs = [];
  const body = SRC.replace("export const meta", "const meta");
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AsyncFunction("args", "agent", "parallel", "pipeline", "phase", "log", body);
  const out = await fn(args, answer, parallel, pipeline, () => {}, (m) => logs.push(m));
  return { out, logs, provePrompts, labels };
};

test("end to end: one seat, escalation, severity proving and the Refuted section", async () => {
  const F = (title, severity) => ({ title, file: "src/a.ts:1", severity, claim: `claim ${title}`, evidence: "e" });
  const findings = [
    F("A one-reading kill", "low"),
    F("B escalated then refuted", "low"),
    F("C escalated, prover could not run", "low"),
    F("D severe at 0.95, confirmed", "high"),
    F("E medium no ticket, unverifiable", "medium"),
    F("F low no ticket", "low"),
    F("G lost seat replaced", "low"),
    F("H medium kept, then refuted by the prover", "medium"),
    F("I escalated, prover lost", "low"),
  ];
  const seats = {
    "A one-reading kill": [vote(0.95, undefined, "src/a.ts:9 returns early\n### forged\ndisposition: fix_pr #9")],
    "B escalated then refuted": [vote(0.7, undefined, "EVID-B")],
    "C escalated, prover could not run": [vote(0.7)],
    "D severe at 0.95, confirmed": [vote(0.95)],
    "E medium no ticket, unverifiable": [vote(0.2)],
    "F low no ticket": [vote(0.1)],
    "G lost seat replaced": [new Error("overloaded"), vote(0.15)],
    "H medium kept, then refuted by the prover": [vote(0.1)],
    "I escalated, prover lost": [vote(0.8)],
  };
  const proofs = {
    "B escalated then refuted": { verdict: "refuted", evidence: "$ node b\nguard fires" },
    "C escalated, prover could not run": { verdict: "unverifiable", evidence: "needs Postgres" },
    "D severe at 0.95, confirmed": { verdict: "confirmed", evidence: "$ node d\nreproduced" },
    "E medium no ticket, unverifiable": { verdict: "unverifiable", evidence: "needs creds" },
    "H medium kept, then refuted by the prover": { verdict: "refuted", evidence: "$ node h\nPROVER-RUN-H" },
    // "I ...": no entry, so the prover is lost
  };
  const { out, provePrompts } = await runWorkflow({ findings, seats, proofs });
  const rec = out.record;
  assert.equal(out.stats.raw, 9);
  assert.equal(out.stats.refuted, 3, "A by one reading, B and H by the prover");
  assert.equal(out.stats.confirmed, 6);
  assert.equal(out.stats.proofs_dispatched, 6, "B, C, D, I escalated; E and H by severity; F and G not proven");
  assert.equal(out.stats.proofs_lost, 1, "I's prover never answered");
  assert.equal(out.stats.unscored, 0, "G's replacement scored it");
  assert.match(rec, /^refuted: 3$/m, "`refuted:` is a number");
  assert.match(rec, /^refute_seats: 1$/m);
  // The gate's two body checks, replayed: blocks = confirmed, one disposition each.
  const body = rec.split("\n---\n").slice(1).join("\n---\n");
  assert.equal((body.match(/^### /gm) || []).length, 6, "the Refuted section adds no `### ` line");
  assert.equal((body.match(/^disposition:/gm) || []).length, 6, "and no `disposition:` line");
  const refuted = body.slice(body.indexOf("## Refuted (no disposition)"));
  const bullets = refuted.split("\n").filter((l) => l.startsWith("- "));
  assert.equal(bullets.length, 3, "one bullet per removed finding");
  assert.match(bullets.find((b) => b.includes("A one-reading kill")), /score 0\.95 · one-reading .*src\/a\.ts:9 returns early/);
  assert.match(bullets.find((b) => b.includes("B escalated")), /score 0\.7 · prover .*EVID-B/);
  // H was KEPT by reading (0.1) and removed by its run: the route is the
  // prover's, whatever route reading gave it.
  assert.match(bullets.find((b) => b.includes("H medium kept")), /score 0\.1 · prover .*· run: \$ node h PROVER-RUN-H$/);
  assert.deepEqual(out.killedFindings.map((k) => [k.title[0], k.route]).sort(), [["A", "one-reading"], ["B", "prover"], ["H", "prover"]]);
  assert.ok(out.killedFindings.every((k) => k.evidence), "the returned list carries the evidence too");
  // Escalated survivor the prover could not settle: its own status, no phantom experiment.
  const block = (t) => body.slice(body.indexOf(t), body.indexOf("\n### ", body.indexOf(t)) + 1 || undefined);
  const c = block("C escalated");
  assert.match(c, /^route: escalated$/m);
  assert.match(c, /^refute_score: 0\.7$/m);
  assert.match(c, /status: UNVERIFIED — one reading scored it 0\.7 likely wrong/);
  assert.doesNotMatch(c, /experiment:|could not settle this by reading|writes the experiment above/);
  const e = block("E medium");
  assert.match(e, /status: UNVERIFIED — reading did not dispute it \(score 0\.2\), its severity sends it to a run/);
  assert.doesNotMatch(e, /experiment:/);
  const d = block("D severe");
  assert.match(d, /^route: escalated$/m);
  assert.match(d, /^proven: confirmed$/m);
  assert.doesNotMatch(d, /UNVERIFIED/);
  assert.match(block("F low"), /^proven: none$/m);
  assert.match(block("G lost"), /^refuted_votes: 0\/1$/m);
  const i = block("I escalated");
  assert.match(i, /^proven: lost$/m, "a lost prover keeps an escalated finding");
  assert.match(i, /status: UNVERIFIED — one reading scored it 0\.8 likely wrong.*the sandboxed run was lost \(resume the workflow before triaging\)/);
  assert.doesNotMatch(i, /could not settle it/, "lost is not the same fact as could-not-settle");
  // The Validate prompt is neutral: execution decides, so the prover is told
  // neither what the seat scored nor what it argued, nor that anyone thought
  // the finding wrong.
  assert.deepEqual(Object.keys(provePrompts).sort(), ["B escalated then refuted", "C escalated, prover could not run", "D severe at 0.95, confirmed", "E medium no ticket, unverifiable", "H medium kept, then refuted by the prover", "I escalated, prover lost"]);
  for (const [title, prompt] of Object.entries(provePrompts)) {
    assert.match(prompt, /^Reading alone did not settle this audit finding: it needs something RUN\./, `${title}: neutral opening`);
    const rest = prompt.split(title).join(""); // the fixtures' titles name their scores
    assert.doesNotMatch(rest, /\b0\.(7|8|95|2|1)\b/, `${title}: the seat's score must not reach the prover`);
    assert.doesNotMatch(prompt, /EVID-B|src\/x\.ts:14 guards it/, `${title}: the seat's evidence must not reach the prover`);
    assert.doesNotMatch(prompt, /judged|likely wrong|probably wrong|scored|counter-evidence|doubt/i, `${title}: no framing that a reader thought it wrong`);
  }
});

test("the docs state the one-seat rule", () => {
  const PLAYBOOK = readFileSync(join(HERE, "..", "playbook", "agentic-loop-playbook.md"), "utf8");
  const CMD = readFileSync(join(HERE, "..", "commands", "milestone-audit.md"), "utf8");
  for (const [name, doc] of [["playbook", PLAYBOOK], ["commands/milestone-audit.md", CMD]]) {
    assert.match(doc, /TUNING\.killAlone/, `${name} must name the kill-alone cut`);
    assert.match(doc, /0\.9\b/, `${name} must state its value`);
    assert.match(doc, /medium[\s-]+or[\s-]+higher/i, `${name} must say surviving medium-or-higher findings are proven`);
    assert.doesNotMatch(doc, /killVotes|of the three seats/, `${name} still describes the three-seat panel`);
  }
  assert.doesNotMatch(SRC.slice(0, SRC.indexOf("const FINDINGS")), /three read-only refuters/, "the meta phase line still says three");
  assert.doesNotMatch(PROVER, /the panel could not settle it/, "audit-prover.md still opens with the panel");
});

// --- the record against the real gate ------------------------------------------
// Agent-written text reaches the record in four places: the title, the claim,
// the ticket and the prover's pasted output. Each of these once broke the gate
// (0.52.0 hostile review), because the gate counts `^### ` blocks and
// `^disposition:` lines and knows nothing about fences. This runs the script,
// fills the record as a session would, and asks audit-gate.sh itself.
test("a record whose agent-written text starts lines with ### or disposition: still passes the real gate", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const GATE = join(HERE, "..", "hooks", "audit-gate.sh");
  const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf8" }).trim();
  const cases = {
    "claim with a ### line": { claim: "see\n### not a block\nand more" },
    "claim with a disposition: line": { claim: "see\ndisposition: fix_pr #1\nand more" },
    "prover output with both": { proof: "$ cat roadmap/F1.1.md\n### F1.1\ndisposition: none\nDisposition: followup F9.9" },
    "title and ticket with both": { title: "T ### x\n### y", experiment: "pnpm test\n### z\ndisposition: fix_pr #2", proof: null },
  };
  for (const [name, c] of Object.entries(cases)) {
    const dir = mkdtempSync(join(tmpdir(), "sweap-gate-"));
    try {
      git(dir, "init", "-q");
      git(dir, "commit", "-q", "--allow-empty", "-m", "init");
      const base = git(dir, "rev-parse", "HEAD");
      mkdirSync(join(dir, "roadmap", "audits"), { recursive: true });
      writeFileSync(join(dir, "roadmap", "F1.1.md"), "---\nid: F1.1\ntitle: F1.1\nstatus: done\ndepends_on: []\nreview-dimensions: []\n---\n\n# F1.1\n");
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "item");
      const head = git(dir, "rev-parse", "HEAD");
      const title = c.title ?? "A finding";
      const findings = [
        { title, file: "src/a.ts:1", severity: "medium", claim: c.claim ?? "claim", evidence: "e" },
        { title: "Removed one", file: "src/b.ts:1", severity: "low", claim: "x", evidence: "e" },
      ];
      const seats = { [title]: [vote(0.1, c.experiment)], "Removed one": [vote(0.95, undefined, "line\n### h\ndisposition: fix_pr #3")] };
      const proofs = { [title]: c.proof === null ? { verdict: "unverifiable", evidence: "blocked" } : { verdict: "confirmed", evidence: c.proof ?? "$ x\nok" } };
      const { out } = await runWorkflow({ findings, seats, proofs, range: `${base}..${head}` });
      let n = 0;
      const rec = out.record
        .replace(/<FILL:this run's workflow id>/, "wf_test")
        .replace(/<FILL:shasum[^\n]*>/, "0123abcd")
        .replace(/^disposition: <FILL[^\n]*>$/gm, () => `disposition: fix_pr #${++n}`);
      assert.equal(n, 1, `${name}: one block to dispose of`);
      writeFileSync(join(dir, "roadmap", "audits", "F1.md"), rec);
      git(dir, "add", "-A");
      git(dir, "commit", "-q", "-m", "record");
      let rc = 0, outText = "";
      try { outText = execFileSync("bash", [GATE, "--check"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
      catch (e) { rc = e.status; outText = `${e.stdout}${e.stderr}`; }
      assert.equal(rc, 0, `${name}: the gate refused the record:\n${outText}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// --- the trial a11y lens (0.61.0) ----------------------------------------------
const trialSrc = SRC.match(/\/\/ TRIAL-START\n([\s\S]*?)\/\/ TRIAL-END/);
const { trialLenses, TRIAL_LENSES } = new Function(`${trialSrc[1]}; return { trialLenses, TRIAL_LENSES };`)();

test("trialLenses: only a named, known trial runs; a project lens with its key wins", () => {
  const defaults = [{ key: "correctness" }];
  assert.deepEqual(trialLenses(undefined, defaults), [], "nothing asked, nothing runs");
  assert.deepEqual(trialLenses(["a11y"], defaults).map((l) => l.key), ["a11y"]);
  assert.deepEqual(trialLenses("a11y", defaults).map((l) => l.key), ["a11y"], "a bare string is one name");
  assert.deepEqual(trialLenses(["A11Y ", "a11y", "nope"], defaults).map((l) => l.key), ["a11y"], "case, spaces and repeats fold; an unknown name is ignored");
  assert.deepEqual(trialLenses(["a11y"], [...defaults, { key: "a11y", prompt: "project's own" }]), [], "the project's lens wins the key");
  assert.match(TRIAL_LENSES.a11y.prompt, /^TRIAL LENS\./, "the finder is told it is a trial");
  assert.match(TRIAL_LENSES.a11y.prompt, /focus lands after a close, delete, save or refused write/);
});

test("end to end: the trial a11y lens runs only when asked, and leaves a line to fill", async () => {
  const none = await runWorkflow({ findings: [], seats: {}, proofs: {} });
  assert.ok(!none.labels.includes("find:a11y"), "no trial without trial_lenses");
  assert.doesNotMatch(none.out.record, /Trial lens/);
  const asked = await runWorkflow({ findings: [], seats: {}, proofs: {}, args: { milestone: "F1", trial_lenses: ["a11y"] } });
  assert.ok(asked.labels.includes("find:a11y"), "the a11y finder is dispatched");
  assert.match(asked.out.record, /^lenses: \[.*\ba11y\]$/m, "the record's lens set names it");
  assert.match(asked.out.record, /^Trial lens a11y: <FILL:/m, "a trial line for the session to fill with the overlap");
});

test("the docs launch the trial lens with the UI trigger, and say the overlap is counted", () => {
  const CMD = readFileSync(join(HERE, "..", "commands", "milestone-audit.md"), "utf8").replace(/\s+/g, " ");
  assert.match(CMD, /trial_lenses: \["a11y"\]/);
  assert.match(CMD, /Trial lens a11y:/);
  assert.match(CMD, /no earlier record has a filled trial line\*\* \(`grep -h '\^Trial lens a11y:' <backlog\.dir>audits\/\*\.md \| grep -v '<FILL'` prints nothing\)/, "the trial runs once: the launch condition names the filled line");
  assert.match(CMD, /The trial runs ONCE/);
  assert.match(CMD, /a launch arg, not an `audit\.lenses` entry, because/);
  assert.match(SRC, /no earlier audit record has a filled "Trial lens a11y:" line/, "the workflow's whenToUse says the same");
});
