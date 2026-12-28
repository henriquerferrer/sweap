#!/usr/bin/env node
// sweap-setup — the setup steps that used to be a checklist the model walked,
// as code. Two subcommands:
//
//   sweap-setup check [--offline]   one line per setup fact, each PASS / FAIL /
//                                   WARN / UNKNOWN / WAIVED / N/A; every FAIL is
//                                   tagged [agent] (a session can fix it) or
//                                   [owner] (only the human can). Exit 1 only on
//                                   a FAIL. --offline makes no network call.
//   sweap-setup github              makes `audit-gate` a required check where
//                                   GitHub allows it, checks the default
//                                   GITHUB_TOKEN is read-only, and records the
//                                   outcome in <git-common-dir>/sweap/
//                                   required-check (the SessionStart scaffold
//                                   re-runs it from there). Exit 0 on PASS /
//                                   N/A / DEFERRED / WAIVED, 1 on a FAIL, 2 on an
//                                   UNKNOWN with no FAIL. Bad usage exits 64.
//   sweap-setup stack-state         does this repo have a stack yet? Two lines:
//                                   the evidence (`none` or `present (<n> files):
//                                   <paths>`) and the verdict (`ask: yes (…)` or
//                                   `ask: no (…)`), exit 0; `unknown (<why>)`
//                                   alone, exit 1, outside a git repo.
//                                   /sweap:roadmap asks the stack exactly on
//                                   `ask: yes` (see stackState below).
//
// WHY THIS EXISTS. /sweap:init used to end in a prose checklist. Measured over
// four observed inits: two skipped the allowlist, one of the two applicable
// skipped the required check, and every skip was handed back to the owner as a
// question or a to-do, one of which was never done. The scaffold's own repair
// path printed nothing when it could do nothing, and that silence was read as
// "no drift". So each step is now a fact this tool states, and the init loop
// ends when only [owner] lines remain.
//
// RULES THE CODE KEEPS (each one is a refuted first draft):
// - The repo comes from `git remote get-url origin`, never gh's `{owner}/{repo}`
//   placeholder: in a fork clone gh resolves that to the UPSTREAM repo, so a
//   write would land on someone else's repository.
// - "Rulesets are not available" is decided from visibility + plan (private on
//   Free), with the 403 body "Upgrade to GitHub Pro" only as a fallback when the
//   plan cannot be read. A bare 403 is never read as "Free": SSO, a token
//   without the scope, and rate limits 403 too.
// - The required check is only created when the default branch is `main`
//   (audit-gate.yml triggers on pull requests to main only) and audit-gate.yml
//   is already ON main: a required check whose workflow never reports holds
//   every PR forever. Both cases DEFER, said plainly, exit 0.
// - sweap creates ONE ruleset with a fixed name and never edits any other.
//   Whether the check is already required is read from the branch's EFFECTIVE
//   rules (every ruleset, repo or org level), not by ruleset name.
// - A network failure is UNKNOWN, never FAIL and never N/A. Every gh call is
//   capped at 10 s, and a whole command at 45 s.
//
// The scaffold stays the one implementation of the managed-file stamp and the
// allowlist: this tool asks hooks/scaffold.sh for them (--stamp, --managed-list,
// --print-allowlist) rather than keeping a second copy that would drift.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, lstatSync, statSync, accessSync, constants, realpathSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

export const RULESET_NAME = "sweap: audit-gate required";
export const ACTIONS_APP_ID = 15368;       // the GitHub Actions app on github.com
export const CHECK_CONTEXT = "audit-gate"; // the job id in audit-gate.yml (it has no name:)
export const GH_TIMEOUT_MS = 10000;
export const BUDGET_MS = 45000;
export const SSH_TIMEOUT_MS = 5000;
export const SECRET_NAME = "CLAUDE_CODE_OAUTH_TOKEN";
export const FACTS = ["remote", "default-branch", "scaffold", "managed", "managed-committed", "allowlist", "verify", "stubs", "ci-scripts", "required-check", "token-permissions", "review-secret", "plugin-version"];

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(HERE, "..");

// The one ruleset sweap owns. `refs/heads/main`, not `~DEFAULT_BRANCH`: the
// workflow triggers on main, so a ruleset that followed a renamed default
// branch would require a check that never reports there.
export function rulesetBody() {
  return {
    name: RULESET_NAME,
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
    rules: [{
      type: "required_status_checks",
      parameters: {
        strict_required_status_checks_policy: false, // true would make every PR rebase before merge, on top of the driver's own logic
        do_not_enforce_on_create: false,
        required_status_checks: [{ context: CHECK_CONTEXT, integration_id: ACTIONS_APP_ID }],
      },
    }],
  };
}

// --- pure helpers --------------------------------------------------------------

export function parseOrigin(url) {
  const u = String(url || "").trim();
  let m = u.match(/^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):(?!\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/); // git@host:o/r.git
  if (!m) m = u.match(/^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([A-Za-z0-9.-]+)(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (!m) return null;
  return { host: m[1].toLowerCase(), owner: m[2], repo: m[3] };
}

// The `## sweap config` fence of CLAUDE.md: `key: value  # comment` lines.
// `setup.waive: <fact> — <reason>` may repeat; its text is never comment-stripped.
export function parseSweapConfig(md) {
  const out = { present: false, values: new Map(), waivers: [], badWaivers: [] };
  const lines = String(md || "").replace(/\r\n?/g, "\n").split("\n");
  const h = lines.findIndex((l) => /^##\s+sweap config\b/.test(l));
  if (h < 0) return out;
  out.present = true;
  let i = h + 1;
  while (i < lines.length && !/^```/.test(lines[i]) && !/^##?\s/.test(lines[i])) i++;
  if (i >= lines.length || !/^```/.test(lines[i])) return out;
  for (i = i + 1; i < lines.length && !/^```/.test(lines[i]); i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith("#")) continue;
    const m = t.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!m) continue;
    if (m[1] === "setup.waive") {
      const w = m[2].trim().match(/^(\S+)\s+(?:—|–|--|-)\s+(.+)$/) || m[2].trim().match(/^([^\s:]+)\s*:\s*(.+)$/);
      if (w && w[2].trim() && !/^<.*>$/.test(w[2].trim())) out.waivers.push({ fact: w[1], reason: w[2].trim() });
      else out.badWaivers.push(m[2].trim());
      continue;
    }
    const value = m[2].replace(/(^|\s+)#.*$/, "").trim();
    if (!out.values.has(m[1])) out.values.set(m[1], value);
  }
  return out;
}

export const isPlaceholder = (v) => !v || /^<[^>]*>$/.test(String(v).trim());

// --- the justfile's gate recipes: one reading for `check` and `stack-state` ---------
// A recipe header: a name, optional parameters (a default value may hold `=`, so
// only `:` ends them), then `:` that is not `:=`. Assignments (`x := …`,
// `export X := …`, `alias t := test`, `set shell := […]`) never match.
export const RECIPE_HEADER = /^@?([A-Za-z_][A-Za-z0-9_-]*)(?:\s[^:]*)?:(?!=)/;
const STUB_PHRASE = "<fill in for your stack>";
// The code of a line: a trailing ` # …` outside quotes is a comment (so a filled
// line that quotes the old stub in a comment is not a stub).
const codeOf = (line) => {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === "\\") i++; else if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd();
  }
  return line;
};
// A line that runs nothing real: every command in it (split on && || ; |, quotes
// blanked first) is an echo or printf, `exit [n]`, `true`, `false` or `:`. An echo
// that chains a real command (`echo "==> lint" && eslint .`) is real.
const runsNothing = (code) => code.replace(/^[@-]+/, "").replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""')
  .split(/&&|\|\||;|\|/).map((x) => x.trim()).filter(Boolean)
  .every((x) => /^(echo|printf)(\s|$)/.test(x) || /^exit(\s+\d+)?$/.test(x) || x === "true" || x === "false" || x === ":");
// A gate recipe that honestly has nothing to run declares it: a body of exactly
// `true` (or `@true`) and a comment `# not applicable: <reason, 8+ characters>`.
const NOT_APPLICABLE = /^#\s*not applicable:\s*(.{8,})$/i;
// One recipe's own body: "template" (a line still runs the template's `exit 1`
// stub), "placeholder" (every line runs nothing real: echo-only, `true`, a bare
// `exit 1`), "filled" (a real command, the declared not-applicable form, or no
// body at all: then its dependencies decide).
export function recipeKind(body) {
  const lines = body.map((l) => l.trim()).filter(Boolean);
  const comments = lines.filter((l) => l.startsWith("#"));
  const code = lines.filter((l) => !l.startsWith("#")).map(codeOf).filter(Boolean);
  if (code.length === 1 && /^@?true$/.test(code[0]) && comments.some((c) => NOT_APPLICABLE.test(c))) return "filled";
  if (code.some((l) => l.includes(STUB_PHRASE) && /\bexit 1\b/.test(l))) return "template";
  if (code.length && code.every(runsNothing)) return "placeholder";
  return "filled";
}
// Recipes, aliases and imports of one justfile text.
function parseJustfileText(text) {
  const recipes = new Map(), aliases = new Map(), includes = [];
  let cur = null;
  for (const line of String(text || "").replace(/\r\n?/g, "\n").split("\n")) {
    const h = line.match(RECIPE_HEADER);
    if (h) {
      const rest = line.slice(h[0].length).replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "").replace(/#.*$/, "");
      const deps = [...rest.matchAll(/\(\s*([A-Za-z_][\w-]*(?:::[\w-]+)?)[^)]*\)|([A-Za-z_][\w-]*(?:::[\w-]+)?)/g)].map((m) => m[1] || m[2]);
      cur = { deps, body: [] };
      if (!recipes.has(h[1])) recipes.set(h[1], cur);
      continue;
    }
    if (/^\S/.test(line)) {
      cur = null;
      const a = line.match(/^alias\s+([A-Za-z_][\w-]*)\s*:=\s*([A-Za-z_][\w-]*(?:::[\w-]+)?)/);
      if (a && !aliases.has(a[1])) aliases.set(a[1], a[2]);
      const im = line.match(/^import(\?)?\s+(["'])(.+?)\2/);
      if (im) includes.push({ kind: "import", optional: !!im[1], paths: [im[3]] });
      const md = line.match(/^mod(\?)?\s+([A-Za-z_][\w-]*)(?:\s+(["'])(.+?)\3)?/);
      if (md) includes.push({ kind: "mod", optional: !!md[1], paths: md[4] ? [md[4]] : [`${md[2]}.just`, `${md[2]}/mod.just`] });
      continue;
    }
    if (cur && line.trim()) cur.body.push(line);
  }
  return { recipes, aliases, includes };
}
// A recipe is stubbed when its own body is, or any recipe in its dependency
// closure is (cycle-safe); a dependency that does not exist fails `just` too.
function stubbedIn(model, name, seen = new Set()) {
  const bare = name.includes("::") ? name.split("::").pop() : name;
  const target = model.aliases.get(bare) || bare;
  if (seen.has(target)) return null;
  seen.add(target);
  const r = model.recipes.get(target);
  if (!r) return "missing";
  const k = recipeKind(r.body);
  if (k !== "filled") return k;
  for (const d of r.deps) { const x = stubbedIn(model, d, seen); if (x) return x === "missing" ? "placeholder" : x; }
  return null;
}
// The gate recipes of the project's justfile, with every `import` / `import?`
// (relative to the file that names it, recursively) and every `mod` (name.just
// or name/mod.just) read in. A required include that cannot be read is
// reported, never guessed. No justfile: null.
export function analyzeJustfile(projectDir) {
  const jf = findJustfile(projectDir);
  if (!jf) return null;
  const model = { recipes: new Map(), aliases: new Map() };
  const unreadable = [];
  const seen = new Set();
  const read = (abs, rel) => {
    if (seen.has(abs)) return true;
    const text = readText(abs);
    if (text === null) return false;
    seen.add(abs);
    const m = parseJustfileText(text);
    for (const [k, v] of m.recipes) if (!model.recipes.has(k)) model.recipes.set(k, v);
    for (const [k, v] of m.aliases) if (!model.aliases.has(k)) model.aliases.set(k, v);
    for (const inc of m.includes) {
      const hit = inc.paths.find((p) => read(resolve(dirname(abs), p), join(dirname(rel), p)));
      if (!hit && !inc.optional) unreadable.push(join(dirname(rel), inc.paths[0]));
    }
    return true;
  };
  read(join(projectDir, jf), jf);
  const kinds = GATE_RECIPES.map((g) => [g, stubbedIn(model, g)]);
  return {
    justfile: jf,
    unreadable,
    missing: kinds.filter(([, k]) => k === "missing").map(([g]) => g),
    stubs: kinds.filter(([, k]) => k === "template" || k === "placeholder").map(([g]) => g),
    template: kinds.filter(([, k]) => k === "template").map(([g]) => g),
  };
}

// The text-level helpers the check and its tests have always called, on the
// same reading: recipes whose own body still runs the template's `exit 1` stub
// (any recipe; the optional services stubs echo without `exit 1`), and gate
// recipes whose own body runs nothing real. A recipe of dependencies is real.
export function justfileStubs(text) {
  return [...parseJustfileText(text).recipes].filter(([, r]) => recipeKind(r.body) === "template").map(([n]) => n);
}

// just reads `justfile` under any capitalisation, or `.justfile`.
export function findJustfile(dir) {
  let names = [];
  try { names = readdirSync(dir); } catch { return null; }
  return names.find((n) => n.toLowerCase() === "justfile") || names.find((n) => n.toLowerCase() === ".justfile") || null;
}

export const GATE_RECIPES = ["lint", "typecheck", "test", "e2e"];
export function placeholderRecipes(text) {
  const { recipes } = parseJustfileText(text);
  return GATE_RECIPES.filter((g) => recipes.has(g) && recipeKind(recipes.get(g).body) !== "filled");
}

export function ciYmlStubs(text) {
  const found = [];
  String(text || "").replace(/\r\n?/g, "\n").split("\n").forEach((line, i) => {
    // A YAML comment starts a line, or follows whitespace outside a "…" string.
    let t = line.trim();
    let inq = false;
    for (let k = 0; k < t.length; k++) {
      if (t[k] === '"' && t[k - 1] !== "\\") inq = !inq;
      else if (t[k] === "#" && !inq && /\s/.test(t[k - 1] || " ")) { t = t.slice(0, k).trim(); break; }
    }
    if (!t) return;
    if (t.includes("<fill in for your stack>") || /TODO: install .* for your stack/.test(t)) found.push(i + 1);
  });
  return found;
}

export function compareVersions(a, b) {
  const pa = String(a).split(".").map((x) => parseInt(x, 10) || 0), pb = String(b).split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}

// The allowlist read-back. Same matching rules as scaffold.sh's jq pass:
// present = `Bash(<name>:*)` or `Bash(<name> *)`; opted out = any deny/ask rule
// whose specifier starts with the bare name.
export const allowPresent = (allow, name) => allow.includes(`Bash(${name}:*)`) || allow.includes(`Bash(${name} *)`);
export const optedOut = (rules, name) => rules.some((r) => typeof r === "string" && new RegExp(`^Bash\\(${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([: *)]|$)`).test(r));

export function formatLine(f) {
  return `${String(f.state).padEnd(8)} ${f.fact}${f.tag ? ` [${f.tag}]` : ""}: ${f.text}`;
}

export function applyWaivers(facts, waivers) {
  const out = facts.map((f) => {
    const w = waivers.find((x) => x.fact === f.fact);
    if (!w) return f;
    const was = `${f.state}${f.tag ? ` [${f.tag}]` : ""}`;
    return { fact: f.fact, state: "WAIVED", text: `${w.reason} (setup.waive in CLAUDE.md; unwaived it reads ${was}: ${f.text})` };
  });
  return out;
}

// --- process helpers -------------------------------------------------------------

const short = (s, n = 160) => { const t = String(s || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

const envMs = (k, dflt) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : dflt; };

// Every gh call is capped at GH_TIMEOUT_MS (SWEAP_SETUP_GH_TIMEOUT_MS overrides,
// in ms), and the whole command at BUDGET_MS (SWEAP_SETUP_BUDGET_MS): past the
// budget, every remaining call answers "network" at once, so its fact is UNKNOWN.
export function makeGh({ bin = process.env.SWEAP_SETUP_GH || "gh", timeoutMs = envMs("SWEAP_SETUP_GH_TIMEOUT_MS", GH_TIMEOUT_MS), budgetMs = envMs("SWEAP_SETUP_BUDGET_MS", BUDGET_MS) } = {}) {
  const deadline = Date.now() + budgetMs;
  return function gh(args, { input } = {}) {
    const left = deadline - Date.now();
    if (left <= 0) return { ok: false, kind: "network", err: `the ${budgetMs / 1000} s time budget for GitHub calls is used up` };
    const cap = Math.min(timeoutMs, left);
    try {
      const out = execFileSync(bin, args, { encoding: "utf8", input, timeout: cap, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
      let json; try { json = out.trim() ? JSON.parse(out) : null; } catch { json = undefined; }
      // --paginate --slurp wraps the pages in an array; a list endpoint's pages are arrays too.
      if (args.includes("--slurp") && Array.isArray(json) && json.every(Array.isArray)) json = json.flat();
      return { ok: true, status: 200, out, json };
    } catch (e) {
      if (e && e.code === "ENOENT") return { ok: false, kind: "network", err: "gh is not installed" };
      if (e && (e.signal || e.code === "ETIMEDOUT")) return { ok: false, kind: "network", err: `gh gave no answer within ${Math.round(cap) / 1000} s` };
      const stderr = String((e && e.stderr) || ""), stdout = String((e && e.stdout) || "");
      let json; try { json = stdout.trim() ? JSON.parse(stdout) : null; } catch { json = undefined; }
      const message = String((json && json.message) || stderr.replace(/^gh: /m, "")).trim();
      const m = stderr.match(/\(HTTP (\d{3})\)/);
      if (m) return { ok: false, kind: "http", status: Number(m[1]), message, json };
      if (/gh auth login|not logged in|authentication required/i.test(stderr)) return { ok: false, kind: "auth", err: stderr.trim() };
      return { ok: false, kind: "network", err: stderr.trim() || String((e && e.message) || e) };
    }
  };
}

function git(dir, args, { buffer = false } = {}) {
  try {
    const out = execFileSync("git", ["-C", dir, ...args], { encoding: buffer ? undefined : "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return { ok: true, out };
  } catch { return { ok: false, out: buffer ? Buffer.alloc(0) : "" }; }
}

function scaffold(root, args) {
  return execFileSync("bash", [join(root, "hooks", "scaffold.sh"), ...args], { stdio: ["ignore", "pipe", "pipe"] });
}

const readText = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
const readJson = (p) => { const t = readText(p); if (t == null) return { missing: true }; try { return { value: JSON.parse(t), text: t }; } catch { return { invalid: true, text: t }; } };

// --- GitHub facts ----------------------------------------------------------------

// An ssh host can be an alias (`git@github-work:o/r.git`, a second account in
// ~/.ssh/config) or GitHub's port-443 endpoint `ssh.github.com`. `ssh -G` prints
// the resolved config locally (no connection), so an alias that resolves to
// github.com IS github.com.
export function resolveSshHost(host) {
  try {
    const out = execFileSync(process.env.SWEAP_SETUP_SSH || "ssh", ["-G", host], { encoding: "utf8", timeout: SSH_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] });
    const m = out.match(/^hostname\s+(\S+)/m);
    return m ? m[1].toLowerCase() : null;
  } catch { return null; }
}
const GITHUB_HOSTS = new Set(["github.com", "ssh.github.com"]);

export function originRepo(projectDir) {
  const r = git(projectDir, ["remote", "get-url", "origin"]);
  if (!r.ok || !r.out.trim()) return { problem: "none" };
  const url = r.out.trim();
  const p = parseOrigin(url);
  if (!p) return { problem: "unparsed" };
  let host = p.host;
  if (!GITHUB_HOSTS.has(host) && !/^https?:\/\//i.test(url)) host = resolveSshHost(host) || host;
  if (!GITHUB_HOSTS.has(host)) return { problem: "host", host: p.host };
  return { slug: `${p.owner}/${p.repo}`, owner: p.owner, repo: p.repo };
}

export function originProblemFact(fact, o) {
  if (o.problem === "none") return { fact, state: "FAIL", tag: "owner", text: "this repo has no `origin` remote. Create the GitHub repo (`gh repo create`, public or private is your call) and push, then re-run." };
  if (o.problem === "host") return { fact, state: "FAIL", tag: "owner", text: `origin is on ${o.host}, not github.com. sweap's CI, review and merge driver need a github.com repo (the Actions app id 15368 is github.com's).` };
  return { fact, state: "FAIL", tag: "owner", text: "origin's URL is not a GitHub owner/repo URL sweap can read." };
}

function httpProblem(fact, res, what) {
  if (res.kind === "network") return { fact, state: "UNKNOWN", text: `${what}: could not reach GitHub (${short(res.err)})` };
  if (res.kind === "auth" || res.status === 401) return { fact, state: "FAIL", tag: "owner", text: `${what}: gh is not signed in. Run \`gh auth login\`.` };
  if (res.status === 403 && /SAML|SSO/i.test(res.message)) return { fact, state: "FAIL", tag: "owner", text: `${what}: the gh token is not authorized for this organization's SSO. Authorize it (\`gh auth refresh\`, or the token's SSO settings), then re-run.` };
  if (res.status === 403 && /rate limit/i.test(res.message)) return { fact, state: "UNKNOWN", text: `${what}: GitHub's rate limit (${short(res.message)})` };
  return { fact, state: "UNKNOWN", text: `${what}: GitHub answered HTTP ${res.status} (${short(res.message)})` };
}

// One GET on the repo, shared by every GitHub fact.
export function inspectRepo(gh, origin) {
  const r = gh(["api", `repos/${origin.slug}`]);
  if (r.ok && r.json && typeof r.json === "object") return { slug: origin.slug, info: r.json };
  if (!r.ok && r.status === 404) return { slug: origin.slug, missing: true };
  return { slug: origin.slug, problem: r };
}

export function repoProblemFact(fact, repo) {
  if (repo.missing) return { fact, state: "FAIL", tag: "owner", text: `origin names ${repo.slug}, but gh sees no such GitHub repo. Create it (\`gh repo create\`) and push, or check \`gh auth status\`.` };
  return httpProblem(fact, repo.problem || { kind: "network", err: "no answer" }, `reading ${repo.slug}`);
}

function ownerPlan(gh, info) {
  const owner = info.owner || {};
  if (owner.type === "Organization") {
    const o = gh(["api", `orgs/${owner.login}`]);
    return o.ok && o.json && o.json.plan && o.json.plan.name ? String(o.json.plan.name).toLowerCase() : null;
  }
  const u = gh(["api", "user"]);
  if (u.ok && u.json && u.json.plan && String(u.json.login || "").toLowerCase() === String(owner.login || "").toLowerCase()) return String(u.json.plan.name).toLowerCase();
  return null;
}

// Every page: a repo with more than 100 rulesets must not get a second sweap one.
function listRulesets(gh, slug) {
  return gh(["api", `repos/${slug}/rulesets?includes_parents=false&per_page=100`, "--paginate", "--slurp"]);
}

const pinnedAuditGate = (checks, idKey) => (checks || []).some((c) => c && c.context === CHECK_CONTEXT && Number(c[idKey]) === ACTIONS_APP_ID);

export function effectiveRequirement(gh, slug, branch) {
  const r = gh(["api", `repos/${slug}/rules/branches/${encodeURIComponent(branch)}?per_page=100`]);
  if (!r.ok) return { problem: r };
  const rules = Array.isArray(r.json) ? r.json : [];
  const hit = rules.find((x) => x && x.type === "required_status_checks" && pinnedAuditGate((x.parameters || {}).required_status_checks, "integration_id"));
  if (hit) return { found: true, source: hit.ruleset_id ? `ruleset ${hit.ruleset_id}` : "a ruleset" };
  // Classic branch protection can require it too. Unreadable (no admin) or
  // absent (404 "Branch not protected") is simply "not found here".
  const p = gh(["api", `repos/${slug}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`]);
  if (p.ok && p.json && pinnedAuditGate(p.json.checks, "app_id")) return { found: true, source: "branch protection" };
  return { found: false };
}

const disabledText = (r) => `sweap's ruleset "${RULESET_NAME}" (id ${r.id}) exists but its enforcement is ${r.enforcement}, so audit-gate is not required. sweap leaves that as you set it: make it active in the repo's Settings → Rules, or record \`setup.waive: required-check — <reason>\` in CLAUDE.md's sweap config.`;

const NA_TEXT = (slug) => `${slug} is private on GitHub Free, where rulesets and branch protection are not available. The enforcement is pre-merge-gate.sh, which refuses any \`gh pr merge\` whose checks are not all green (audit-gate included), and there is nothing to configure. A merge from the GitHub web UI bypasses that hook and is caught only afterwards by post-merge-auditcheck.sh.`;

// The required-check fact. apply=false is the read-only answer `check` gives;
// apply=true is `github`, which creates (or restores) sweap's own ruleset.
export function requiredCheckFact(gh, repo, { apply = false } = {}) {
  const fact = "required-check";
  const { slug, info } = repo;
  if (info.private) {
    let plan = ownerPlan(gh, info);
    if (plan == null) {
      const probe = gh(["api", `repos/${slug}/rulesets?per_page=1`]);
      if (!probe.ok && probe.status === 403 && /Upgrade to GitHub Pro/i.test(probe.message)) plan = "free";
      else if (!probe.ok) return httpProblem(fact, probe, "reading rulesets");
    }
    if (plan === "free") return { fact, state: "N/A", text: NA_TEXT(slug) };
  }
  const branch = info.default_branch || "main";
  const eff = effectiveRequirement(gh, slug, branch);
  if (eff.problem) return httpProblem(fact, eff.problem, `reading ${branch}'s rules`);
  if (eff.found) return { fact, state: "PASS", text: `audit-gate is required on ${branch}, pinned to the GitHub Actions app (${ACTIONS_APP_ID}), by ${eff.source}.` };
  if (branch !== "main") return { fact, state: "DEFERRED", text: `the default branch is ${branch}, and audit-gate.yml runs on pull requests to main only, so requiring the check on ${branch} would hold every PR forever. Rename the default branch to main (or change the workflow's trigger), then re-run \`sweap-setup github\`.` };
  const wf = gh(["api", `repos/${slug}/contents/.github/workflows/audit-gate.yml?ref=main`]);
  if (!wf.ok && wf.status === 404) return { fact, state: "DEFERRED", text: `.github/workflows/audit-gate.yml is not on main yet, and a required check whose workflow is missing never reports, which holds every PR. Commit and merge the scaffold's files: the next session start then runs \`sweap-setup github\` by itself.`, cause: "workflow-absent" };
  if (!wf.ok) return httpProblem(fact, wf, "looking for audit-gate.yml on main");
  const admin = !!(info.permissions && info.permissions.admin);
  if (!admin) return { fact, state: "FAIL", tag: "owner", text: `audit-gate is not a required check on main, and making it one needs admin on ${slug}, which gh's account does not have. Ask an admin to run \`sweap-setup github\` in this repo.` };
  if (!apply) {
    // Read-only: only a write could fail, so ask what `github` would meet.
    const l = listRulesets(gh, slug);
    const own = l.ok && Array.isArray(l.json) ? l.json.find((x) => x && x.name === RULESET_NAME) : null;
    if (own && own.enforcement && own.enforcement !== "active") return { fact, state: "FAIL", tag: "owner", text: disabledText(own) };
    const m = repo.marker;
    if (m && m.state === "FAIL" && m.tag === "owner") return { fact, state: "FAIL", tag: "owner", text: `${m.reason} (recorded by sweap-setup github at ${m.at})` };
    return { fact, state: "FAIL", tag: "agent", text: "audit-gate is not a required check on main yet. Run `sweap-setup github` (it also runs by itself at a session start once audit-gate.yml is on main)." };
  }

  const list = listRulesets(gh, slug);
  if (!list.ok) return httpProblem(fact, list, "listing rulesets");
  const mine = (Array.isArray(list.json) ? list.json : []).find((x) => x && x.name === RULESET_NAME);
  const input = JSON.stringify(rulesetBody());
  let res, verb;
  if (mine) {
    // sweap's own ruleset, but not in effect. A non-active enforcement is the
    // owner's choice and stays; an active one whose body was edited is restored.
    if (mine.enforcement && mine.enforcement !== "active") return { fact, state: "FAIL", tag: "owner", text: disabledText(mine) };
    res = gh(["api", "-X", "PUT", `repos/${slug}/rulesets/${mine.id}`, "--input", "-"], { input });
    verb = "restored";
  } else {
    res = gh(["api", "-X", "POST", `repos/${slug}/rulesets`, "--input", "-"], { input });
    verb = "created";
  }
  if (!res.ok) {
    // Another writer (a second session's launch) may have won a race: if main's
    // rules now show the pinned requirement, the step is done.
    if (res.kind !== "network") {
      const raced = effectiveRequirement(gh, slug, "main");
      if (raced.found) return { fact, state: "PASS", text: `audit-gate is required on main, pinned to the GitHub Actions app (${ACTIONS_APP_ID}); this run's write failed (HTTP ${res.status}) but main's rules already show it, read back.` };
    }
    if (res.kind === "http" && (res.status === 403 || res.status === 404) && !/SAML|SSO|rate limit/i.test(res.message)) return { fact, state: "FAIL", tag: "owner", text: `GitHub refused to write the ruleset (HTTP ${res.status}: ${short(res.message)}). That needs admin on ${slug}: ask an admin to run \`sweap-setup github\`.` };
    if (res.kind === "http" && res.status === 422) return { fact, state: "FAIL", tag: "owner", text: `GitHub rejected the ruleset (HTTP 422: ${short(res.message)}).` };
    return httpProblem(fact, res, "writing the ruleset");
  }
  const id = (res.json && res.json.id) || (mine && mine.id) || "?";
  const back = effectiveRequirement(gh, slug, "main");
  if (back.found) return { fact, state: "PASS", text: `${verb} the ruleset "${RULESET_NAME}" (id ${id}): audit-gate is now required on main, pinned to the GitHub Actions app (${ACTIONS_APP_ID}), with no review rule. Read back from main's rules.`, changed: true };
  return { fact, state: "FAIL", tag: "agent", text: `${verb} ruleset ${id}, but main's rules do not show audit-gate as required when read back. Re-run \`sweap-setup github\`.` };
}

export function tokenFact(gh, repo) {
  const fact = "token-permissions";
  const r = gh(["api", `repos/${repo.slug}/actions/permissions/workflow`]);
  if (!r.ok) {
    if (r.kind === "http" && (r.status === 403 || r.status === 404)) return { fact, state: "UNKNOWN", text: `reading the default GITHUB_TOKEN permission needs admin on ${repo.slug} (HTTP ${r.status}).` };
    return httpProblem(fact, r, "reading the workflow permissions");
  }
  const p = r.json && r.json.default_workflow_permissions;
  if (p === "read") return { fact, state: "PASS", text: "the default GITHUB_TOKEN is read-only." };
  return { fact, state: "FAIL", tag: "owner", text: `the default GITHUB_TOKEN is ${p || "not read-only"}, so a workflow run could edit the gate out of its own way. Set it to read in Settings → Actions → General → Workflow permissions (or \`gh api -X PUT repos/${repo.slug}/actions/permissions/workflow -f default_workflow_permissions=read\`), after checking no workflow relies on the default token writing.` };
}

export function secretFact(gh, repo) {
  const fact = "review-secret";
  const has = (r) => r.ok && r.json && Array.isArray(r.json.secrets) && r.json.secrets.some((s) => s && s.name === SECRET_NAME);
  const r = gh(["api", `repos/${repo.slug}/actions/secrets?per_page=100`]);
  if (!r.ok) {
    if (r.kind === "http" && (r.status === 403 || r.status === 404)) return { fact, state: "UNKNOWN", text: `reading the repo's secret names needs collaborator access with secrets read on ${repo.slug} (HTTP ${r.status}).` };
    return httpProblem(fact, r, "listing the repo's secrets");
  }
  if (has(r)) return { fact, state: "PASS", text: `${SECRET_NAME} is set (presence only: an expired token passes this check).` };
  if (repo.info && repo.info.owner && repo.info.owner.type === "Organization") {
    const o = gh(["api", `repos/${repo.slug}/actions/organization-secrets?per_page=100`]);
    if (has(o)) return { fact, state: "PASS", text: `${SECRET_NAME} is set as an organization secret (presence only).` };
    if (!o.ok) return httpProblem(fact, o, "listing the organization secrets this repo can use");
  }
  return { fact, state: "FAIL", tag: "owner", text: `${SECRET_NAME} is not set, so the \`review\` check goes green without reviewing anything. In a terminal, run \`claude setup-token\`, then \`gh secret set ${SECRET_NAME} -R ${repo.slug}\` (keep the token out of any session). A repo that wants no reviewer records \`setup.waive: review-secret — <reason>\`.` };
}

// --- local facts -----------------------------------------------------------------

function defaultBranchLocal(projectDir) {
  const r = git(projectDir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  return r.ok && r.out.trim().startsWith("origin/") ? r.out.trim().slice("origin/".length) : null;
}

function committedRef(projectDir, branch) {
  for (const ref of [`origin/${branch}`, branch]) {
    if (git(projectDir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]).ok) return ref;
  }
  return null;
}

function settingsState(projectDir) {
  const p = join(projectDir, ".claude", "settings.json");
  let link = false;
  try { link = lstatSync(p).isSymbolicLink(); } catch { /* absent */ }
  const j = readJson(p);
  let writable = true;
  if (!j.missing) { try { accessSync(p, constants.W_OK); } catch { writable = false; } }
  const crlf = !!(j.text && j.text.includes("\r"));
  return { link, crlf, writable, ...j };
}

const listOf = (o, k) => (o && o.permissions && Array.isArray(o.permissions[k]) ? o.permissions[k] : []);

// What the scaffold's settings pass would do, read-only: one implementation of
// the refusal rules (scaffold.sh --settings-state).
export function scaffoldSettingsState(root, projectDir) {
  try {
    const [action, detail, missing, optout] = scaffold(root, ["--settings-state", projectDir]).toString("utf8").trim().split("|");
    const list = (x) => (x ? x.split(",").filter(Boolean) : []);
    return { action, detail, missing: list(missing), optout: list(optout) };
  } catch { return { action: "unknown", detail: "", missing: [], optout: [] }; }
}

// Each refusal the scaffold makes on purpose, as the owner-facing reason. The
// scaffold will not edit the file in any of these, so re-running /sweap:init
// fixes nothing: an [agent] tag here would make the init loop spin forever.
const SETTINGS_REFUSALS = {
  "blocked-symlink": "is a symlink",
  "blocked-not-regular": "is not a regular file",
  "blocked-unreadable": "cannot be read",
  "blocked-readonly": "is not writable",
  "blocked-no-jq": "cannot be edited because jq is not installed (install jq, then run /sweap:init)",
  "blocked-crlf": "uses CRLF line endings",
  "blocked-dir-unwritable": "cannot be written because .claude/ is missing or not writable",
  "blocked-not-json": "is not valid JSON",
  "blocked-shape": "has a top level that is not an object",
  "blocked-env-shape": "has an \"env\" that is not an object",
  "blocked-perm-shape": "has a \"permissions\" that is not an object",
  "blocked-perm-list": "has a permissions.allow, deny or ask that is not an array",
};

export function allowlistFact(projectDir, names, ref, root = PLUGIN_ROOT) {
  const fact = "allowlist";
  const st = scaffoldSettingsState(root, projectDir);
  const s = settingsState(projectDir);
  const local = readJson(join(projectDir, ".claude", "settings.local.json"));
  const objs = [s.value, local.value].filter((o) => o && typeof o === "object" && !Array.isArray(o));
  const allow = objs.flatMap((o) => listOf(o, "allow"));
  const no = objs.flatMap((o) => [...listOf(o, "deny"), ...listOf(o, "ask")]);
  const out = st.optout.length ? st.optout : names.filter((n) => optedOut(no, n));
  const outText = out.length ? ` Opted out by a deny or ask rule, so left alone: ${out.join(", ")}.` : "";
  const refusal = SETTINGS_REFUSALS[st.action];
  if (refusal) {
    const missing = names.filter((n) => !out.includes(n) && !allowPresent(allow, n));
    if (!missing.length) return { fact, state: "PASS", text: `all ${names.length - out.length} sweap commands are allowlisted (the scaffold would not edit .claude/settings.json: it ${refusal}).${outText}` };
    const rules = missing.map((n) => `Bash(${n}:*)`).join(", ");
    return { fact, state: "FAIL", tag: "owner", text: `.claude/settings.json ${refusal}, so the scaffold will not edit it. Fix that, or add ${rules} to its permissions.allow by hand.${outText}` };
  }
  if (st.action === "would-create" || st.action === "would-write") {
    if (st.missing.length) {
      const rules = st.missing.map((n) => `Bash(${n}:*)`).join(", ");
      return { fact, state: "FAIL", tag: "agent", text: `${st.missing.length} sweap command(s) are not allowlisted (${rules}). Run /sweap:init: the scaffold adds them to .claude/settings.json.${outText}` };
    }
  } else if (st.action !== "unchanged") {
    return { fact, state: "UNKNOWN", text: `could not ask the scaffold about .claude/settings.json (${st.action}).` };
  }
  if (ref) {
    const c = git(projectDir, ["show", `${ref}:.claude/settings.json`]);
    let committed = null; try { committed = c.ok ? JSON.parse(c.out) : null; } catch { committed = null; }
    const callow = [...listOf(committed, "allow"), ...listOf(local.value, "allow")], cno = [...listOf(committed, "deny"), ...listOf(committed, "ask"), ...listOf(local.value, "deny"), ...listOf(local.value, "ask")];
    const uncommitted = names.filter((n) => !out.includes(n) && !optedOut(cno, n) && !allowPresent(callow, n));
    if (uncommitted.length) return { fact, state: "WARN", text: `every sweap command is allowlisted in the working tree, but ${ref}'s committed .claude/settings.json lacks ${uncommitted.length} of them, and a worktree or a fresh clone reads the committed copy. Commit .claude/settings.json.${outText}` };
  }
  return { fact, state: "PASS", text: `all ${names.length - out.length} sweap commands are allowlisted.${outText}` };
}

export function managedFacts(projectDir, root, ref) {
  const pairs = scaffold(root, ["--managed-list", projectDir]).toString("utf8").split("\n").filter(Boolean).map((l) => l.split("\t"));
  const drift = [], missing = [], behind = [];
  for (const [src, rel] of pairs) {
    const want = scaffold(root, ["--stamp", src, rel]);
    let have = null; try { have = readFileSync(join(projectDir, rel)); } catch { have = null; }
    if (have == null) missing.push(rel);
    else if (!have.equals(want)) drift.push(rel);
    if (ref) {
      const c = git(projectDir, ["show", `${ref}:${rel}`], { buffer: true });
      if (!c.ok || !Buffer.from(c.out).equals(want)) behind.push(rel);
    }
  }
  const wt = missing.length || drift.length
    ? { fact: "managed", state: "FAIL", tag: "agent", text: `${[...missing.map((r) => `${r} (missing)`), ...drift.map((r) => `${r} (differs)`)].join(", ")} do not match the installed plugin's copy. Run /sweap:init to re-sync them.` }
    : { fact: "managed", state: "PASS", text: `${pairs.length} sweap-managed files match the installed plugin.` };
  let committed;
  if (!ref) committed = { fact: "managed-committed", state: "WARN", text: "the default branch has no commit to compare with yet. Commit the scaffold's files." };
  else if (behind.length) committed = { fact: "managed-committed", state: "WARN", text: `${behind.length} sweap-managed file(s) on ${ref} differ from the installed plugin (${behind.join(", ")}), and CI runs the committed copy. Commit the synced files: a .github/ PR, which a human merges.` };
  else committed = { fact: "managed-committed", state: "PASS", text: `the copies committed on ${ref} match.` };
  return [wt, committed];
}

export function pluginVersionFact(root, { gh = null, pluginsDir } = {}) {
  const fact = "plugin-version";
  const installed = (readJson(join(root, ".claude-plugin", "plugin.json")).value || {}).version;
  if (!installed) return { fact, state: "UNKNOWN", text: "could not read the installed plugin's version." };
  const dir = pluginsDir || process.env.SWEAP_PLUGINS_DIR || join(homedir(), ".claude", "plugins");
  const known = readJson(join(dir, "known_marketplaces.json")).value || {};
  let latest = null, where = null, update = null, tried = false;
  for (const [name, entry] of Object.entries(known)) {
    const loc = entry && entry.installLocation;
    if (!loc) continue;
    const mk = (readJson(join(loc, ".claude-plugin", "marketplace.json")).value || {});
    const p = (mk.plugins || []).find((x) => x && x.name === "sweap");
    if (!p || typeof p.source !== "string") continue;
    tried = true;
    update = `\`claude plugin marketplace update ${name}\`, then \`claude plugin update sweap@${name} --scope project\``;
    const localV = (readJson(join(loc, p.source, ".claude-plugin", "plugin.json")).value || {}).version;
    if (localV && (!latest || compareVersions(localV, latest) > 0)) { latest = localV; where = "this machine's marketplace copy"; }
    if (gh && entry.source && entry.source.source === "github" && entry.source.repo) {
      const path = `${p.source.replace(/^\.\//, "").replace(/\/$/, "")}/.claude-plugin/plugin.json`;
      const r = gh(["api", `repos/${entry.source.repo}/contents/${path}`, "-H", "Accept: application/vnd.github.raw+json"]);
      const v = r.ok && r.json && r.json.version;
      if (v && (!latest || compareVersions(v, latest) > 0)) { latest = v; where = "the marketplace on GitHub"; }
    }
  }
  if (!tried || !latest) return { fact, state: "UNKNOWN", text: `installed ${installed}; could not find a released version to compare with.` };
  if (compareVersions(installed, latest) < 0) return { fact, state: "WARN", text: `installed ${installed}, but ${latest} is released (${where}). Update with ${update}, then restart the session.` };
  return { fact, state: "PASS", text: `installed ${installed}, not behind the newest release known here (${latest}, ${where}).` };
}

// --- the two commands ------------------------------------------------------------

// The required-check marker: what `sweap-setup github` last found, under the
// git common dir (shared by every worktree, never committed). The SessionStart
// scaffold reads it to decide whether to run `github` again; `check --offline`
// reads it instead of the network.
export function markerPath(projectDir) {
  const r = git(projectDir, ["rev-parse", "--git-common-dir"]);
  if (!r.ok || !r.out.trim()) return null;
  return join(resolve(projectDir, r.out.trim()), "sweap", "required-check");
}
export function readMarker(projectDir) {
  const p = markerPath(projectDir);
  const t = p && readText(p);
  if (!t) return null;
  const m = {};
  for (const line of t.split("\n")) { const x = line.match(/^([a-z]+): ?(.*)$/); if (x && !(x[1] in m)) m[x[1]] = x[2]; }
  return m.state ? m : null;
}
export function writeMarker(projectDir, f, slug, now = new Date()) {
  const p = markerPath(projectDir);
  if (!p) return false;
  const one = (v) => String(v || "").replace(/[\r\n]+/g, " ").trim();
  try {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, [`state: ${one(f.state)}`, `tag: ${one(f.tag)}`, `cause: ${one(f.cause)}`, `repo: ${one(slug)}`, `at: ${now.toISOString()}`, `epoch: ${Math.floor(now.getTime() / 1000)}`, `reason: ${one(f.text)}`, ""].join("\n"));
    return true;
  } catch { return false; }
}

export function projectDirOf(cwd) {
  const r = git(cwd, ["rev-parse", "--show-toplevel"]);
  return r.ok ? r.out.trim() : null;
}

// --offline: the required check as `sweap-setup github` last recorded it.
export function markerFact(proj, branch) {
  const fact = "required-check";
  const m = readMarker(proj);
  if (!m) return { fact, state: "UNKNOWN", text: "not checked (--offline), and `sweap-setup github` has not recorded a run here." };
  const when = `recorded by sweap-setup github at ${m.at}`;
  if (m.state === "PASS" || m.state === "N/A" || m.state === "WAIVED") return { fact, state: m.state, text: `${m.reason} (${when})` };
  if (m.state === "FAIL") return { fact, state: "FAIL", tag: m.tag === "agent" ? "agent" : "owner", text: `${m.reason} (${when})` };
  if (m.state === "DEFERRED") {
    const landed = git(proj, ["rev-parse", "--verify", "-q", `origin/${branch}:.github/workflows/audit-gate.yml`]).ok;
    if (m.cause === "workflow-absent" && !landed) return { fact, state: "FAIL", tag: "owner", text: `${m.reason} (${when})` };
    return { fact, state: "WARN", text: `deferred: ${m.reason} (${when}; sweap runs it again by itself at a session start)` };
  }
  return { fact, state: "UNKNOWN", text: `${m.reason} (${when})` };
}

export function runCheck({ cwd = process.cwd(), offline = false, gh = makeGh(), root = PLUGIN_ROOT, pluginsDir } = {}) {
  const lines = [];
  const proj = projectDirOf(cwd);
  if (!proj) {
    lines.push(formatLine({ fact: "git", state: "FAIL", tag: "owner", text: "this folder is not a git repository. Run `git init` (sweap also needs a GitHub repo), then /sweap:init." }));
    return { lines, exit: 1 };
  }
  const facts = [];
  const md = readText(join(proj, "CLAUDE.md"));
  const cfg = parseSweapConfig(md);
  const origin = originRepo(proj);
  facts.push(origin.problem ? originProblemFact("remote", origin) : { fact: "remote", state: "PASS", text: `origin is ${origin.slug} on github.com.` });

  let repo = null;
  if (!offline && !origin.problem) repo = inspectRepo(gh, origin);
  const repoOk = repo && repo.info;
  if (repoOk) repo.marker = readMarker(proj);
  if (repo && !repoOk) {
    // A missing repo, gh signed out, or SSO: the owner's to fix, as in `github`.
    const pf = repoProblemFact("remote", repo);
    if (pf.state === "FAIL") facts[0] = pf;
  }

  let branch = (repoOk && repo.info.default_branch) || defaultBranchLocal(proj);
  if (!branch) facts.push({ fact: "default-branch", state: "UNKNOWN", text: offline ? "origin/HEAD is not recorded locally (`git remote set-head origin --auto` records it)." : "could not read the default branch." });
  else if (branch === "main") facts.push({ fact: "default-branch", state: "PASS", text: "the default branch is main." });
  else facts.push({ fact: "default-branch", state: "FAIL", tag: "owner", text: `the default branch is ${branch}; sweap's workflows trigger on main only. Rename it to main, or record \`setup.waive: default-branch — <reason>\`.` });
  const ref = committedRef(proj, branch || "main");

  const backlogFile = cfg.values.get("backlog.file") || "ROADMAP.md";
  const backlogDir = (cfg.values.get("backlog.dir") || "roadmap/").replace(/\/?$/, "/");
  const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
  const absent = [];
  if (!cfg.present) absent.push("CLAUDE.md's `## sweap config` block");
  if (!existsSync(join(proj, backlogFile))) absent.push(backlogFile);
  if (!isDir(join(proj, backlogDir))) absent.push(backlogDir);
  const justfile = findJustfile(proj);
  const ciFile = [".github/workflows/ci.yml", ".github/workflows/ci.yaml"].find((f) => existsSync(join(proj, f)));
  if (!justfile) absent.push("justfile");
  if (!ciFile) absent.push(".github/workflows/ci.yml");
  facts.push(absent.length
    ? { fact: "scaffold", state: "FAIL", tag: "agent", text: `missing: ${absent.join(", ")}. Run /sweap:init (it creates what is absent and never overwrites).` }
    : { fact: "scaffold", state: "PASS", text: `CLAUDE.md config, backlog, ${justfile} and ${ciFile} are present.` });

  facts.push(...managedFacts(proj, root, ref));

  const names = scaffold(root, ["--print-allowlist"]).toString("utf8").split("\n").filter(Boolean);
  facts.push(allowlistFact(proj, names, ref, root));

  const unfilled = ["verify.typecheck", "verify.lint", "verify.e2e"].filter((k) => isPlaceholder(cfg.values.get(k)));
  facts.push(!cfg.present
    ? { fact: "verify", state: "FAIL", tag: "agent", text: "CLAUDE.md has no `## sweap config` block. Run /sweap:init." }
    : unfilled.length
      ? { fact: "verify", state: "FAIL", tag: "agent", text: `${unfilled.join(", ")} still unset in CLAUDE.md's sweap config. The template defaults are \`just typecheck\`, \`just lint\` and \`just ci-local\`.` }
      : { fact: "verify", state: "PASS", text: "verify.typecheck, verify.lint and verify.e2e are set." });

  // The same reading as stack-state's verdict (analyzeJustfile), so the two never
  // disagree about which gate recipes are still stubs.
  const jg = justfile ? analyzeJustfile(proj) : null;
  const jstubs = jg ? jg.template : [];
  const cstubs = ciFile ? ciYmlStubs(readText(join(proj, ciFile))) : [];
  const stubParts = [];
  if (jstubs.length) stubParts.push(`${justfile} recipe(s) ${jstubs.join(", ")} still \`exit 1\` on the template stub`);
  if (cstubs.length) stubParts.push(`${ciFile} still has template stubs on line(s) ${cstubs.join(", ")}`);
  const fakes = jg ? jg.stubs.filter((r) => !jstubs.includes(r)) : [];
  const gaps = jg ? [jg.missing.length && `${justfile} has no ${jg.missing.join(", ")} recipe(s), and CI runs every gate recipe`, jg.unreadable.length && `${justfile} imports ${jg.unreadable.join(", ")}, which cannot be read`].filter(Boolean) : [];
  // A WARN, never a FAIL (0.61.0). A stub still `exit 1`s, so no PR (CI runs
  // lint, typecheck and test on every one) can merge until the recipes are
  // filled, in a new repo by /sweap:roadmap's toolchain PR: it enforces itself. As a FAIL
  // it made a new project's first run unstartable (the kickoff hook refuses on
  // any FAIL) while its own text said a project with no code keeps the stub.
  if (stubParts.length) facts.push({ fact: "stubs", state: "WARN", text: `${stubParts.join("; ")}. The gate recipe fails on purpose, so no PR can merge until the recipes are filled for this project's stack (in a new repo, /sweap:roadmap's toolchain PR fills them). No stack yet? It is the owner's call: /sweap:roadmap asks it (unattended, file a direction note). Never pick one yourself.` });
  else if (fakes.length || gaps.length) facts.push({ fact: "stubs", state: "WARN", text: [fakes.length && `${justfile} recipe(s) ${fakes.join(", ")} only echo or do nothing, so \`just ${fakes[0]}\` runs nothing real and CI's gate passes without checking anything. Put the stack's real command there (or, for a gate with nothing to run, a body of \`true\` under \`# not applicable: <reason>\`).`, ...gaps.map((g) => `${g}.`)].filter(Boolean).join(" ") });
  else facts.push({ fact: "stubs", state: "PASS", text: "no unfilled template stub in the justfile or the CI workflow." });

  const ciMissing = ["ci-status.sh", "ci-summary.sh"].filter((f) => !existsSync(join(proj, ".github", "scripts", f)));
  facts.push(ciMissing.length
    ? { fact: "ci-scripts", state: "FAIL", tag: "agent", text: `.github/scripts/${ciMissing.join(" and ")} missing, and ci.yml calls them from every job. Run /sweap:init (it copies the plugin's templates when absent).` }
    : { fact: "ci-scripts", state: "PASS", text: "ci-status.sh and ci-summary.sh are present." });

  if (offline) {
    facts.push(markerFact(proj, branch || "main"));
    for (const f of ["token-permissions", "review-secret"]) facts.push({ fact: f, state: "UNKNOWN", text: "not checked (--offline)." });
  } else if (origin.problem || !repoOk) {
    const why = origin.problem ? "no GitHub repo to check (see remote)" : repoProblemFact("x", repo).text;
    for (const f of ["required-check", "token-permissions", "review-secret"]) facts.push({ fact: f, state: "UNKNOWN", text: `not checked: ${why}` });
  } else {
    const rc = requiredCheckFact(gh, repo, { apply: false });
    if (rc.state === "DEFERRED") {
      facts.push(rc.cause === "workflow-absent"
        ? { fact: rc.fact, state: "FAIL", tag: "owner", text: rc.text }
        : { fact: rc.fact, state: "WARN", text: `deferred: ${rc.text}` });
    } else facts.push(rc);
    facts.push(tokenFact(gh, repo));
    facts.push(secretFact(gh, repo));
  }
  facts.push(pluginVersionFact(root, { gh: offline ? null : gh, pluginsDir }));

  const known = new Set(FACTS);
  const waived = applyWaivers(facts, cfg.waivers);
  for (const w of cfg.waivers) if (!known.has(w.fact)) waived.push({ fact: "waivers", state: "WARN", text: `setup.waive names "${w.fact}", which is not a fact this check reports (${FACTS.join(", ")}).` });
  for (const b of cfg.badWaivers) waived.push({ fact: "waivers", state: "WARN", text: `setup.waive: ${b || "(empty)"} is ignored: write \`setup.waive: <fact> — <reason>\` with a real reason.` });

  for (const f of waived) lines.push(formatLine(f));
  const count = (s) => waived.filter((f) => f.state === s).length;
  const fails = waived.filter((f) => f.state === "FAIL");
  const agent = fails.filter((f) => f.tag === "agent").length;
  lines.push(`sweap-setup check${offline ? " --offline" : ""}: ${count("PASS")} PASS, ${fails.length} FAIL (${agent} agent, ${fails.length - agent} owner), ${count("WARN")} WARN, ${count("UNKNOWN")} UNKNOWN, ${count("WAIVED")} WAIVED, ${count("N/A")} N/A`);
  return { lines, exit: fails.length ? 1 : 0, facts: waived };
}

export function runGithub({ cwd = process.cwd(), gh = makeGh() } = {}) {
  const lines = [];
  const proj = projectDirOf(cwd);
  if (!proj) {
    lines.push(formatLine({ fact: "git", state: "FAIL", tag: "owner", text: "this folder is not a git repository." }));
    return { lines, exit: 1 };
  }
  const cfg = parseSweapConfig(readText(join(proj, "CLAUDE.md")));
  const origin = originRepo(proj);
  if (origin.problem) {
    const f = originProblemFact("required-check", origin);
    writeMarker(proj, f, "");
    lines.push(formatLine(f));
    return { lines, exit: 1 };
  }
  lines.push(`repo: ${origin.slug} (from git remote origin)`);
  const repo = inspectRepo(gh, origin);
  const facts = [];
  if (!repo.info) facts.push(repoProblemFact("required-check", repo));
  else {
    const rcWaiver = cfg.waivers.find((w) => w.fact === "required-check");
    // A waived required check is not written: the owner said why not.
    facts.push(rcWaiver
      ? { fact: "required-check", state: "WAIVED", text: `${rcWaiver.reason} (setup.waive in CLAUDE.md, so no ruleset was written)` }
      : requiredCheckFact(gh, repo, { apply: true }));
    facts.push(tokenFact(gh, repo));
  }
  const all = applyWaivers(facts, cfg.waivers.filter((w) => w.fact !== "required-check"));
  const rc = all.find((f) => f.fact === "required-check");
  if (rc) writeMarker(proj, rc, origin.slug);
  for (const f of all) lines.push(formatLine(f));
  // 0: PASS / N/A / DEFERRED / WAIVED; 1: a FAIL; 2: no FAIL but an UNKNOWN.
  const exit = all.some((f) => f.state === "FAIL") ? 1 : all.some((f) => f.state === "UNKNOWN") ? 2 : 0;
  return { lines, exit, facts: all };
}

// --- stack-state -------------------------------------------------------------------
//
// Does this repo have a stack yet? /sweap:roadmap asks the stack (language and
// framework, package manager and repo shape, lint and format, hosting when the
// product needs it) as its LAST decide question exactly when the second line
// says `ask: yes` (and no sweap/toolchain PR is open). The decision is this
// code's, never the model's: the model only writes the options.
//
// Line 1 is the evidence: `none` or `present (<n> files): <paths>`. Line 2 is
// the verdict, and whenever a justfile exists its gate recipes (lint,
// typecheck, test, e2e) decide it, whatever line 1 says (analyzeJustfile reads
// its `import`s and `mod`s too):
//   `ask: yes (unreadable import: <path>)` when a required include cannot be
//   read: never `ask: no` on a guess;
//   `ask: yes (stubs: …; missing: …)` while a gate recipe, or a recipe in its
//   dependency chain, is a stub (a template line, an echo-only body, a bare
//   `exit 1`), or a gate recipe is missing (CI runs every one);
//   `ask: no (recipes filled)` otherwise. A gate with nothing honest to run is
//   filled by a body of `true` under `# not applicable: <reason>`.
// A stub is usually a recipe no tool has been chosen for (/sweap:init fills
// what it can derive from code), so a repo whose files the list below misses,
// or that holds only incidental files (an infra folder, a notebook), is asked
// once; and a repo whose recipes are filled, a stack the list misses included
// (a Gleam app reads `none`), is never asked again, on any milestone.
// With no justfile at all, line 1 decides: `ask: yes (no stack evidence)` on
// `none`, `ask: no (stack present)` on `present`. `unknown` prints no verdict.
//
// The rule is POSITIVE evidence. A repo reads `present` only when some file git
// lists (`git ls-files -co --exclude-standard`: tracked or untracked, never
// ignored) is real stack evidence:
//   - a known manifest, lockfile or build file, by name (STACK_MANIFESTS), or
//   - a file with a source-code extension, web formats included (STACK_SOURCE).
// Evidence counts anywhere, docs/ included: a Pages site in docs/ is a stack.
// Not evidence, ever:
//   - a file the scaffold installs, at the path it installs it: every file under
//     templates/ (scaffold.sh step 5) and every managed file (`scaffold.sh
//     --managed-list`, step 3b), derived from the scaffold, never copied;
//   - the backlog (backlog.file and backlog.dir from CLAUDE.md's sweap config);
//   - any path with a segment that starts with a dot: .claude/ (Claude Code's own
//     folder, its worktrees included), .github/ (CI plumbing and repo metadata),
//     .idea/, .vscode/, .superpowers/ and every other tool's folder, and dotfiles.
// Everything else that is not evidence is clutter and reads `none`: .DS_Store,
// prose, images, community files, editor settings, YAML and JSON config.
//
// Why lean to `none`: line 1 decides only where no gate recipe exists, and
// there a false `none` costs one question ("it is already X" answers it) while
// a false `present` skips it, the outcome this exists to prevent.
// Measured shapes (an empty scaffold, a scaffold plus README and LICENSE, a
// shell-only plugin, an Xcode app, a polyglot monorepo with no root manifest,
// uncommitted code, Go and JS repos) all read right; a manifest-at-the-root rule
// misread four of them.
//
// `present` prints the evidence (manifests first, up to five paths) so the agent
// can always name the stack from real files. Outside a git repository the answer
// is `unknown (<why>)`, exit 1, never `none`.

const STACK_MANIFESTS = new Set([
  // JavaScript / TypeScript
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", "bun.lock", "bun.lockb",
  "deno.json", "deno.jsonc", "deno.lock", "tsconfig.json", "jsconfig.json",
  // Python
  "pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "Pipfile.lock", "poetry.lock", "uv.lock", "environment.yml",
  // Go, Rust, Ruby, PHP, Elixir, Erlang, Dart, Swift
  "go.mod", "go.sum", "go.work", "Cargo.toml", "Cargo.lock", "Gemfile", "Gemfile.lock", "composer.json", "composer.lock",
  "mix.exs", "mix.lock", "rebar.config", "pubspec.yaml", "pubspec.lock", "Package.swift", "Podfile", "Cartfile",
  // JVM
  "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradlew", "build.sbt", "project.clj", "deps.edn",
  // C / C++ / Zig / others
  "CMakeLists.txt", "Makefile", "makefile", "GNUmakefile", "meson.build", "build.zig", "stack.yaml", "dune-project", "Project.toml",
  "WORKSPACE", "MODULE.bazel", "BUILD.bazel",
  // containers
  "Dockerfile", "Containerfile",
  // game engines
  "project.godot",
]);
const STACK_MANIFEST_PATTERNS = [/^requirements.*\.txt$/, /\.(csproj|fsproj|vbproj|vcxproj|sln|gemspec|cabal)$/, /^Dockerfile\./, /\.uproject$/];
const STACK_SOURCE = new Set([
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte", "astro", "html", "htm", "css", "scss", "sass", "less",
  "liquid", "njk", "hbs", "ejs", "erb",
  "py", "pyi", "rb", "go", "rs", "java", "kt", "kts", "scala", "groovy", "clj", "cljs", "cljc", "swift", "m", "mm",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "fs", "vb", "php", "ex", "exs", "erl", "hrl", "dart", "lua",
  "pl", "pm", "r", "jl", "hs", "ml", "mli", "elm", "zig", "nim", "cr", "sol", "sh", "bash", "zsh", "fish", "ps1",
  "gd",
]);
const STACK_XCODE = /\.(xcodeproj|xcworkspace)\//;
// A Unity project before its first script: the version file every project
// keeps. A path rule, because manifests match by base name.
const STACK_UNITY = /(^|\/)ProjectSettings\/ProjectVersion\.txt$/;

// Is this path stack evidence? (Exclusions are applied before this.)
export function stackEvidence(rel) {
  if (rel.split("/").some((seg) => seg.startsWith("."))) return false;
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  if (STACK_MANIFESTS.has(base) || STACK_MANIFEST_PATTERNS.some((re) => re.test(base)) || STACK_XCODE.test(rel) || STACK_UNITY.test(rel)) return true;
  const dot = base.lastIndexOf(".");
  return dot > 0 && STACK_SOURCE.has(base.slice(dot + 1).toLowerCase());
}
const isManifest = (rel) => { const b = rel.slice(rel.lastIndexOf("/") + 1); return STACK_MANIFESTS.has(b) || STACK_MANIFEST_PATTERNS.some((re) => re.test(b)) || STACK_XCODE.test(rel) || STACK_UNITY.test(rel); };

function templateFiles(dir, prefix = "") {
  const out = [];
  for (const e of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...templateFiles(dir, rel));
    else out.push(rel);
  }
  return out;
}

// The predicate "is this path the scaffold's or the backlog's?" for one project:
// such a path is never evidence, whatever its name.
export function stackAllowlist(projectDir, root = PLUGIN_ROOT) {
  const exact = new Set([".gitignore", ".claude/settings.json", ...templateFiles(join(root, "templates"))]);
  for (const l of scaffold(root, ["--managed-list", projectDir]).toString("utf8").split("\n")) {
    const dest = l.split("\t")[1];
    if (dest) exact.add(dest);
  }
  if (exact.has(".github/workflows/ci.yml")) exact.add(".github/workflows/ci.yaml");
  const cfg = parseSweapConfig(readText(join(projectDir, "CLAUDE.md")));
  const backlogFile = cfg.values.get("backlog.file") || "ROADMAP.md";
  const backlogDir = (cfg.values.get("backlog.dir") || "roadmap/").replace(/^\.\//, "").replace(/\/?$/, "/");
  exact.add(backlogFile);
  return (rel) => exact.has(rel)
    || /^\.?justfile$/i.test(rel)
    || (backlogDir !== "/" && rel.startsWith(backlogDir));
}

export function stackState({ cwd = process.cwd(), root = PLUGIN_ROOT } = {}) {
  const proj = projectDirOf(cwd);
  if (!proj) return { state: "unknown", files: [], line: "unknown (this folder is not a git repository)", exit: 1 };
  let listed, excluded;
  try {
    // A big repo lists more than execFileSync's 1 MB default buffer.
    listed = execFileSync("git", ["-C", proj, "ls-files", "-z", "-c", "-o", "--exclude-standard"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return { state: "unknown", files: [], line: "unknown (git ls-files failed here)", exit: 1 }; }
  try { excluded = stackAllowlist(proj, root); } catch { return { state: "unknown", files: [], line: "unknown (could not read the scaffold's file list from the plugin)", exit: 1 }; }
  // A conflicted path is listed once per stage: count each path once.
  const files = [...new Set(listed.split("\0").filter(Boolean))].filter((f) => !excluded(f) && stackEvidence(f));
  const g = analyzeJustfile(proj);
  const verdict = (present) => {
    if (!g) return present ? "ask: no (stack present)" : "ask: yes (no stack evidence)";
    if (g.unreadable.length) return `ask: yes (unreadable import: ${g.unreadable.join(", ")})`;
    const why = [g.stubs.length && `stubs: ${g.stubs.join(", ")}`, g.missing.length && `missing: ${g.missing.join(", ")}`].filter(Boolean);
    return why.length ? `ask: yes (${why.join("; ")})` : "ask: no (recipes filled)";
  };
  const stubs = g ? g.stubs : [];
  if (!files.length) return { state: "none", files, stubs, line: "none", ask: verdict(false), exit: 0 };
  const shown = [...files].sort((x, y) => (isManifest(y) - isManifest(x)) || (x.split("/").length - y.split("/").length) || (x < y ? -1 : x > y ? 1 : 0)).slice(0, 5);
  const more = files.length > shown.length ? ", …" : "";
  return { state: "present", files, stubs, line: `present (${files.length} file${files.length === 1 ? "" : "s"}): ${shown.join(", ")}${more}`, ask: verdict(true), exit: 0 };
}

export function runStackState({ cwd = process.cwd(), root = PLUGIN_ROOT } = {}) {
  const r = stackState({ cwd, root });
  return { lines: r.ask ? [r.line, r.ask] : [r.line], exit: r.exit, state: r.state, files: r.files, ask: r.ask };
}

const USAGE = `usage: sweap-setup check [--offline]
       sweap-setup github
       sweap-setup stack-state
check        one line per setup fact (PASS/FAIL/WARN/UNKNOWN/WAIVED/N/A); exit 1 on any FAIL, else 0
github       require the audit-gate check where GitHub allows it, and record the outcome;
             exit 0 PASS/N/A/DEFERRED/WAIVED, 1 a FAIL, 2 an UNKNOWN (no FAIL)
stack-state  line 1 \`none\` or \`present (<n> files): <evidence paths>\`, line 2 \`ask: yes (…)\` or \`ask: no (…)\`, exit 0;
             \`unknown (<why>)\` alone, exit 1 (not a git repo)
bad usage exits 64
`;

const isMain = (() => { try { return realpathSync(process.argv[1] || "") === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  let r;
  if (cmd === "check" && rest.every((a) => a === "--offline")) r = runCheck({ offline: rest.includes("--offline") });
  else if (cmd === "github" && rest.length === 0) r = runGithub({});
  else if (cmd === "stack-state" && rest.length === 0) r = runStackState({});
  else if (cmd === "-h" || cmd === "--help") { process.stdout.write(USAGE); process.exit(0); }
  else { process.stderr.write(USAGE); process.exit(64); }
  process.stdout.write(r.lines.join("\n") + "\n");
  process.exit(r.exit);
}
