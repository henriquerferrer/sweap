// sweap-setup.test.mjs — `sweap-setup check` and `sweap-setup github` against
// real git repos and a fake `gh` on PATH. Nothing here talks to GitHub.
// Run: node --test plugin/tools/sweap-setup.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, mkdirSync, symlinkSync, existsSync, realpathSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import {
  parseOrigin, parseSweapConfig, justfileStubs, ciYmlStubs, compareVersions, allowPresent, optedOut,
  rulesetBody, RULESET_NAME, runCheck, runGithub, makeGh,
} from "./sweap-setup.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, "..");
const SCAFFOLD = join(PLUGIN, "hooks", "scaffold.sh");
const BIN = join(PLUGIN, "bin", "sweap-setup");

const tmp = (p) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const sh = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const git = (cwd, ...args) => sh(cwd, "git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args]);

// --- the fake gh -----------------------------------------------------------------
// Routes are "METHOD path" (query string dropped) -> {status, body} or a list of
// them (the Nth call to that route gets the Nth entry, the last one repeats).
// An unrouted call is a 404, which is what GitHub says for an absent resource.
// `network: true` (global or per route) fails like a dead connection; `hang`
// sleeps 30 s, `delayMs` sleeps that long first; `pages` answers a
// --paginate --slurp call with those pages.
const FAKE = `#!/usr/bin/env node
const fs = require("fs");
const fx = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FX, "utf8"));
const a = process.argv.slice(2);
if (a[0] !== "api") { process.stderr.write("unexpected gh " + a.join(" ") + "\\n"); process.exit(1); }
let method = "GET", path = null, input = null;
for (let i = 1; i < a.length; i++) {
  if (a[i] === "-X" || a[i] === "--method") method = a[++i];
  else if (a[i] === "--input") input = a[++i];
  else if (a[i] === "-H") i++;
  else if (path === null) path = a[i];
}
const body = input === "-" ? fs.readFileSync(0, "utf8") : null;
const log = process.env.FAKE_GH_LOG;
const prior = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").filter(Boolean).map(JSON.parse) : [];
fs.appendFileSync(log, JSON.stringify({ method, path, body }) + "\\n");
const key = method + " " + path.split("?")[0];
let r = (fx.routes || {})[key];
if (Array.isArray(r)) { const n = prior.filter((p) => p.method + " " + p.path.split("?")[0] === key).length; r = r[Math.min(n, r.length - 1)]; }
if (fx.hang || (r && r.hang)) require("child_process").execSync("sleep 30");
if (fx.delayMs || (r && r.delayMs)) require("child_process").execSync("sleep " + ((fx.delayMs || r.delayMs) / 1000));
if (fx.network || (r && r.network)) { process.stderr.write("error connecting to api.github.com\\ncheck your internet connection or https://githubstatus.com\\n"); process.exit(1); }
if (!r) r = { status: 404, body: { message: "Not Found" } };
const slurp = a.includes("--slurp");
const out = slurp && r.pages ? JSON.stringify(r.pages) : JSON.stringify(slurp && r.status < 300 ? [r.body === undefined ? [] : r.body] : (r.body === undefined ? {} : r.body));
if (r.status >= 200 && r.status < 300) { process.stdout.write(out); process.exit(0); }
process.stdout.write(out);
process.stderr.write("gh: " + ((r.body && r.body.message) || "error") + " (HTTP " + r.status + ")\\n");
process.exit(1);
`;

function fakeGh(routes, extra = {}) {
  const dir = tmp("fakegh-");
  writeFileSync(join(dir, "gh"), FAKE); chmodSync(join(dir, "gh"), 0o755);
  writeFileSync(join(dir, "fx.json"), JSON.stringify({ routes, ...extra }));
  process.env.FAKE_GH_FX = join(dir, "fx.json");
  process.env.FAKE_GH_LOG = join(dir, "log.jsonl");
  const calls = () => (existsSync(join(dir, "log.jsonl")) ? readFileSync(join(dir, "log.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { gh: makeGh({ bin: join(dir, "gh") }), calls, bin: join(dir, "gh"), dir };
}
const writes = (calls) => calls().filter((c) => c.method !== "GET");

const OK = (body) => ({ status: 200, body });
const repoInfo = (over = {}) => ({ full_name: "me/proj", private: false, visibility: "public", default_branch: "main", fork: false, owner: { login: "me", type: "User" }, permissions: { admin: true, push: true, pull: true }, ...over });
const pinned = (id = 7) => ({ type: "required_status_checks", ruleset_source_type: "Repository", ruleset_source: "me/proj", ruleset_id: id, parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: "audit-gate", integration_id: 15368 }] } });

function bareRepo(origin = "git@github.com:me/proj.git") {
  const d = tmp("setup-repo-");
  git(d, "init", "-q", "-b", "main");
  if (origin) git(d, "remote", "add", "origin", origin);
  return d;
}

// A project scaffolded by the REAL scaffold, then filled in the way a session
// does it, so the stub checks are tested against the real template text.
function filledProject({ fill = true, commit = true } = {}) {
  const d = bareRepo();
  const out = spawnSync("bash", [SCAFFOLD], { input: JSON.stringify({ cwd: d, source: "init-command" }), encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: d } });
  assert.equal(out.status, 0, `scaffold failed: ${out.stdout}${out.stderr}`);
  if (fill) {
    const jf = join(d, "justfile");
    const real = { lint: "pnpm exec eslint .", typecheck: "pnpm exec tsc --noEmit", test: "pnpm exec vitest run {{ args }}", e2e: "pnpm exec playwright test {{ args }}" };
    writeFileSync(jf, readFileSync(jf, "utf8").replace(/^(\s+)echo "(\w+): <fill in for your stack>" && exit 1$/gm, (m, ind, name) => ind + real[name]));
    const ci = join(d, ".github", "workflows", "ci.yml");
    writeFileSync(ci, readFileSync(ci, "utf8")
      .replace(/echo "TODO: install toolchain for your stack" && exit 1/g, "corepack enable && pnpm install --frozen-lockfile")
      .replace(/echo "TODO: install e2e prerequisites for your stack" && exit 1/g, "pnpm exec playwright install --with-deps chromium")
      .replace(/path: "<fill in for your stack>"/, 'path: "e2e/report/"'));
  }
  if (commit) {
    git(d, "add", "-A"); git(d, "commit", "-q", "-m", "scaffold");
    git(d, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(d, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  }
  return d;
}

const pluginsDir = (version) => {
  const d = tmp("plugins-");
  const mk = join(d, "marketplaces", "sweap");
  mkdirSync(join(mk, ".claude-plugin"), { recursive: true });
  mkdirSync(join(mk, "plugin", ".claude-plugin"), { recursive: true });
  writeFileSync(join(mk, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "sweap", plugins: [{ name: "sweap", source: "./plugin" }] }));
  writeFileSync(join(mk, "plugin", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "sweap", version }));
  writeFileSync(join(d, "known_marketplaces.json"), JSON.stringify({ sweap: { source: { source: "github", repo: "example/sweap" }, installLocation: mk } }));
  return d;
};
const INSTALLED = JSON.parse(readFileSync(join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8")).version;
const lineOf = (r, fact) => r.lines.find((l) => new RegExp(`^\\S+\\s+${fact}( \\[\\w+\\])?:`).test(l)) || "";
const stateOf = (r, fact) => lineOf(r, fact).split(/\s+/)[0];

// --- pure ------------------------------------------------------------------------

test("parseOrigin reads ssh, scp-like and https remotes, and refuses junk", () => {
  assert.deepEqual(parseOrigin("git@github.com:me/proj.git"), { host: "github.com", owner: "me", repo: "proj" });
  assert.deepEqual(parseOrigin("https://github.com/me/proj"), { host: "github.com", owner: "me", repo: "proj" });
  assert.deepEqual(parseOrigin("https://x-access-token:abc@github.com/me/proj.git"), { host: "github.com", owner: "me", repo: "proj" });
  assert.deepEqual(parseOrigin("ssh://git@github.com/me/proj.git"), { host: "github.com", owner: "me", repo: "proj" });
  assert.equal(parseOrigin("git@ghe.example.com:me/proj.git").host, "ghe.example.com");
  assert.equal(parseOrigin("/srv/git/proj.git"), null);
});

test("parseSweapConfig: values, inline comments, waivers, and a reason-less waiver rejected", () => {
  const md = "# p\n\n## sweap config (read by pipeline commands)\n```\nverify.lint:      just lint   # a comment\nreview.focus:     # only a comment\nsetup.waive: review-secret — no reviewer on this repo\nsetup.waive: token-permissions\nsetup.waive: plugin-version — <reason>\n# verify.e2e: commented out\n```\n";
  const c = parseSweapConfig(md);
  assert.equal(c.values.get("verify.lint"), "just lint");
  assert.equal(c.values.get("review.focus"), "");
  assert.equal(c.values.has("verify.e2e"), false);
  assert.deepEqual(c.waivers, [{ fact: "review-secret", reason: "no reviewer on this repo" }]);
  assert.equal(c.badWaivers.length, 2);
});

test("stub detection matches the REAL templates' executable stubs and nothing else", () => {
  const jf = readFileSync(join(PLUGIN, "templates", "justfile"), "utf8");
  assert.deepEqual(justfileStubs(jf), ["lint", "typecheck", "test", "e2e"], "services-up/-down echo without exit 1: optional, not counted");
  const ci = readFileSync(join(PLUGIN, "templates", ".github", "workflows", "ci.yml"), "utf8");
  assert.ok(ciYmlStubs(ci).length >= 5, "toolchain x4, e2e prerequisites, artifact path");
  assert.deepEqual(ciYmlStubs("# <fill in for your stack>: comment only\n      # TODO: install toolchain for your stack\nrun: just lint\n"), []);
  assert.deepEqual(justfileStubs("# echo \"x: <fill in for your stack>\" && exit 1\nlint:\n    pnpm lint\n"), []);
});

test("compareVersions orders numerically, not as strings", () => {
  assert.equal(compareVersions("0.60.0", "0.9.9"), 1);
  assert.equal(compareVersions("0.59.0", "0.60.0"), -1);
  assert.equal(compareVersions("1.0.0", "1.0"), 0);
});

test("allowlist matching: `:*` and ` *` count; deny/ask on the bare name opt out; a longer name does not", () => {
  assert.ok(allowPresent(["Bash(sweap-merge:*)"], "sweap-merge"));
  assert.ok(allowPresent(["Bash(sweap-merge *)"], "sweap-merge"));
  assert.ok(!allowPresent(["Bash(sweap-merge)"], "sweap-merge"));
  assert.ok(optedOut(["Bash(sweap-merge watch:*)"], "sweap-merge"));
  assert.ok(optedOut(["Bash(sweap-merge)"], "sweap-merge"));
  assert.ok(!optedOut(["Bash(sweap-merge-other:*)"], "sweap-merge"));
});

test("the ruleset body: one required check, audit-gate from the Actions app, on main, no review rule, not strict", () => {
  const b = rulesetBody();
  assert.equal(b.name, RULESET_NAME);
  assert.equal(b.enforcement, "active");
  assert.deepEqual(b.conditions.ref_name.include, ["refs/heads/main"]);
  assert.deepEqual(b.rules.map((r) => r.type), ["required_status_checks"]);
  assert.deepEqual(b.rules[0].parameters.required_status_checks, [{ context: "audit-gate", integration_id: 15368 }]);
  assert.equal(b.rules[0].parameters.strict_required_status_checks_policy, false);
  assert.deepEqual(b.bypass_actors, []);
});

// --- github ----------------------------------------------------------------------

const publicRoutes = (over = {}) => ({
  "GET repos/me/proj": OK(repoInfo()),
  "GET repos/me/proj/rules/branches/main": [OK([]), OK([pinned(7)])],
  "GET repos/me/proj/contents/.github/workflows/audit-gate.yml": OK({ name: "audit-gate.yml" }),
  "GET repos/me/proj/rulesets": OK([]),
  "POST repos/me/proj/rulesets": { status: 201, body: { id: 7, name: RULESET_NAME } },
  "GET repos/me/proj/actions/permissions/workflow": OK({ default_workflow_permissions: "read", can_approve_pull_request_reviews: false }),
  ...over,
});

test("github, public repo: creates sweap's ruleset with the fixed body, reads it back, exit 0", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes());
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0, r.lines.join("\n"));
  assert.match(lineOf(r, "required-check"), /^PASS\s+required-check: created the ruleset "sweap: audit-gate required" \(id 7\)/);
  assert.match(lineOf(r, "token-permissions"), /^PASS/);
  const w = writes(f.calls);
  assert.equal(w.length, 1);
  assert.equal(w[0].path, "repos/me/proj/rulesets");
  assert.deepEqual(JSON.parse(w[0].body), rulesetBody());
  assert.equal(r.lines[0], "repo: me/proj (from git remote origin)");
});

test("github, private repo on Free: N/A with the pre-merge-gate explanation, nothing written, exit 0", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes({
    "GET repos/me/proj": OK(repoInfo({ private: true, visibility: "private" })),
    "GET user": OK({ login: "me", plan: { name: "free" } }),
  }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0, r.lines.join("\n"));
  assert.match(lineOf(r, "required-check"), /^N\/A\s+required-check: me\/proj is private on GitHub Free.*pre-merge-gate\.sh.*web UI/);
  assert.deepEqual(writes(f.calls), []);
  assert.ok(!f.calls().some((c) => c.path.includes("/rulesets")), "the plan decided it: no rulesets probe");
});

test("github, private repo whose plan cannot be read: only the 'Upgrade to GitHub Pro' 403 means N/A", () => {
  const d = bareRepo();
  const org = (probe) => fakeGh(publicRoutes({
    "GET repos/me/proj": OK(repoInfo({ private: true, owner: { login: "me", type: "Organization" } })),
    "GET orgs/me": OK({ login: "me" }), // no plan field: not an org admin
    "GET repos/me/proj/rulesets": probe,
  }));
  let f = org({ status: 403, body: { message: "Upgrade to GitHub Pro or make this repository public to enable this feature." } });
  let r = runGithub({ cwd: d, gh: f.gh });
  assert.match(lineOf(r, "required-check"), /^N\/A/);
  f = org({ status: 403, body: { message: "Resource protected by organization SAML enforcement." } });
  r = runGithub({ cwd: d, gh: f.gh });
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[owner\]: .*SSO/, "an SSO 403 is not a plan answer");
  assert.equal(r.exit, 1);
  f = org({ status: 403, body: { message: "Resource not accessible by personal access token" } });
  r = runGithub({ cwd: d, gh: f.gh });
  assert.match(lineOf(r, "required-check"), /^UNKNOWN/, "a scope 403 is not a plan answer either");
  assert.equal(r.exit, 2, "UNKNOWN with no FAIL exits 2");
});

test("github, fork clone: every call names origin's repo, never upstream's", () => {
  const d = bareRepo("git@github.com:me/proj.git");
  git(d, "remote", "add", "upstream", "https://github.com/them/orig.git");
  const f = fakeGh(publicRoutes({ "GET repos/me/proj": OK(repoInfo({ fork: true })) }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0, r.lines.join("\n"));
  assert.ok(f.calls().length > 3);
  assert.ok(f.calls().every((c) => c.path.startsWith("repos/me/proj")), JSON.stringify(f.calls()));
  assert.ok(!f.calls().some((c) => c.path.includes("them/orig") || c.path.includes("{owner}")));
});

test("github, default branch not main: DEFERRED with the reason, nothing written, exit 0", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes({ "GET repos/me/proj": OK(repoInfo({ default_branch: "trunk" })), "GET repos/me/proj/rules/branches/trunk": OK([]) }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0);
  assert.match(lineOf(r, "required-check"), /^DEFERRED\s+required-check: the default branch is trunk, and audit-gate\.yml runs on pull requests to main only/);
  assert.deepEqual(writes(f.calls), []);
});

test("github, audit-gate.yml not on the default branch yet: DEFERRED, nothing written, exit 0", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes({ "GET repos/me/proj/contents/.github/workflows/audit-gate.yml": { status: 404, body: { message: "Not Found" } } }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0);
  assert.match(lineOf(r, "required-check"), /^DEFERRED\s+required-check: \.github\/workflows\/audit-gate\.yml is not on main yet/);
  assert.deepEqual(writes(f.calls), []);
});

test("github, an existing non-sweap ruleset: a separate sweap ruleset is created and theirs is never touched", () => {
  const d = bareRepo();
  const theirs = { id: 3, name: "main gate", target: "branch", source_type: "Repository", source: "me/proj", enforcement: "active" };
  const f = fakeGh(publicRoutes({
    "GET repos/me/proj/rules/branches/main": [OK([{ type: "deletion", ruleset_id: 3 }, { type: "non_fast_forward", ruleset_id: 3 }]), OK([{ type: "deletion", ruleset_id: 3 }, pinned(9)])],
    "GET repos/me/proj/rulesets": OK([theirs]),
    "POST repos/me/proj/rulesets": { status: 201, body: { id: 9 } },
  }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0, r.lines.join("\n"));
  assert.deepEqual(writes(f.calls).map((c) => `${c.method} ${c.path}`), ["POST repos/me/proj/rulesets"]);
  assert.ok(!f.calls().some((c) => c.path.includes("rulesets/3")));
});

test("github, a non-sweap ruleset that already requires the pinned check: PASS, nothing written", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes({ "GET repos/me/proj/rules/branches/main": OK([pinned(3)]) }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0);
  assert.match(lineOf(r, "required-check"), /^PASS\s+required-check: audit-gate is required on main, pinned to the GitHub Actions app \(15368\), by ruleset 3/);
  assert.deepEqual(writes(f.calls), []);
});

test("github, an audit-gate requirement that is NOT pinned to the Actions app does not count", () => {
  const d = bareRepo();
  const any = { type: "required_status_checks", ruleset_id: 3, parameters: { required_status_checks: [{ context: "audit-gate" }] } };
  const f = fakeGh(publicRoutes({ "GET repos/me/proj/rules/branches/main": [OK([any]), OK([any, pinned(7)])] }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0);
  assert.equal(writes(f.calls).length, 1, "an any-source requirement is forgeable by a commit status");
});

test("github, classic branch protection already requiring the pinned check: PASS, nothing written", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes({
    "GET repos/me/proj/rules/branches/main": OK([]),
    "GET repos/me/proj/branches/main/protection/required_status_checks": OK({ strict: false, checks: [{ context: "audit-gate", app_id: 15368 }] }),
  }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.match(lineOf(r, "required-check"), /^PASS.*by branch protection/);
  assert.deepEqual(writes(f.calls), []);
});

test("github, sweap's own ruleset in effect: PASS, nothing written (idempotent)", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes({ "GET repos/me/proj/rules/branches/main": OK([pinned(7)]), "GET repos/me/proj/rulesets": OK([{ id: 7, name: RULESET_NAME, enforcement: "active" }]) }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0);
  assert.match(lineOf(r, "required-check"), /^PASS/);
  assert.deepEqual(writes(f.calls), []);
});

test("github, sweap's own ruleset active but edited: restored by PUT to ITS id; disabled: left alone, FAIL [owner]", () => {
  const d = bareRepo();
  let f = fakeGh(publicRoutes({
    "GET repos/me/proj/rules/branches/main": [OK([]), OK([pinned(7)])],
    "GET repos/me/proj/rulesets": OK([{ id: 7, name: RULESET_NAME, enforcement: "active" }]),
    "PUT repos/me/proj/rulesets/7": OK({ id: 7 }),
  }));
  let r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0, r.lines.join("\n"));
  assert.match(lineOf(r, "required-check"), /^PASS\s+required-check: restored/);
  assert.deepEqual(writes(f.calls).map((c) => `${c.method} ${c.path}`), ["PUT repos/me/proj/rulesets/7"]);
  assert.deepEqual(JSON.parse(writes(f.calls)[0].body), rulesetBody());

  f = fakeGh(publicRoutes({ "GET repos/me/proj/rulesets": OK([{ id: 7, name: RULESET_NAME, enforcement: "disabled" }]) }));
  r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 1);
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[owner\]: sweap's ruleset .* enforcement is disabled/);
  assert.deepEqual(writes(f.calls), []);
});

test("github, a write that does not show up on read-back is FAIL [agent], never PASS", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes({ "GET repos/me/proj/rules/branches/main": OK([]) }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 1);
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[agent\]: created ruleset 7, but main's rules do not show audit-gate/);
});

test("github, a write that loses a race to another session: main's rules show it on re-read, so PASS, never a false [owner] FAIL", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes({
    "GET repos/me/proj/rules/branches/main": [OK([]), OK([pinned(9)])],
    "POST repos/me/proj/rulesets": { status: 422, body: { message: "Validation Failed: Name must be unique" } },
  }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0, r.lines.join("\n"));
  assert.match(lineOf(r, "required-check"), /^PASS\s+required-check: .*write failed \(HTTP 422\) but main's rules already show it/);
});

test("github, network failure: UNKNOWN, never N/A or FAIL, nothing written, exit 2", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes(), { network: true });
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 2);
  assert.match(lineOf(r, "required-check"), /^UNKNOWN\s+required-check: reading me\/proj: could not reach GitHub/);
  assert.deepEqual(writes(f.calls), []);
});

test("github, a network failure in the middle (on the write) is UNKNOWN too", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes({ "POST repos/me/proj/rulesets": { network: true } }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 2);
  assert.match(lineOf(r, "required-check"), /^UNKNOWN\s+required-check: writing the ruleset: could not reach GitHub/);
});

test("github, needs admin: no admin permission is FAIL [owner] with no write; a 403/404 on the write is the same", () => {
  const d = bareRepo();
  let f = fakeGh(publicRoutes({ "GET repos/me/proj": OK(repoInfo({ permissions: { admin: false, push: true, pull: true } })), "GET repos/me/proj/actions/permissions/workflow": { status: 403, body: { message: "Must have admin rights to Repository." } } }));
  let r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 1);
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[owner\]: .*needs admin on me\/proj/);
  assert.match(lineOf(r, "token-permissions"), /^UNKNOWN\s+token-permissions: .*needs admin/);
  assert.deepEqual(writes(f.calls), []);
  f = fakeGh(publicRoutes({ "GET repos/me/proj/rules/branches/main": OK([]), "POST repos/me/proj/rulesets": { status: 404, body: { message: "Not Found" } } }));
  r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 1);
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[owner\]: GitHub refused to write the ruleset \(HTTP 404/);
});

test("github, no origin remote: FAIL [owner], gh never called; origin on another host: FAIL [owner]", () => {
  let d = bareRepo(null);
  let f = fakeGh(publicRoutes());
  let r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 1);
  assert.match(r.lines.join("\n"), /FAIL\s+required-check \[owner\]: this repo has no `origin` remote/);
  assert.deepEqual(f.calls(), []);
  d = bareRepo("git@ghe.example.com:me/proj.git");
  r = runGithub({ cwd: d, gh: f.gh });
  assert.match(r.lines.join("\n"), /origin is on ghe\.example\.com, not github\.com/);
  assert.deepEqual(f.calls(), []);
});

test("github, origin names a repo gh cannot see: FAIL [owner] saying to create it", () => {
  const d = bareRepo();
  const f = fakeGh({});
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 1);
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[owner\]: origin names me\/proj, but gh sees no such GitHub repo/);
});

test("github, a writable default GITHUB_TOKEN is FAIL [owner] with the fix, and is never changed", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes({ "GET repos/me/proj/actions/permissions/workflow": OK({ default_workflow_permissions: "write" }), "GET repos/me/proj/rules/branches/main": OK([pinned(7)]) }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 1);
  assert.match(lineOf(r, "token-permissions"), /^FAIL\s+token-permissions \[owner\]: the default GITHUB_TOKEN is write.*default_workflow_permissions=read/);
  assert.deepEqual(writes(f.calls), []);
});

test("github, a setup.waive for required-check writes no ruleset and says so", () => {
  const d = bareRepo();
  writeFileSync(join(d, "CLAUDE.md"), "# p\n\n## sweap config\n```\nsetup.waive: required-check — merges here go through a merge queue we run ourselves\n```\n");
  const f = fakeGh(publicRoutes());
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.match(lineOf(r, "required-check"), /^WAIVED\s+required-check: merges here go through a merge queue/);
  assert.deepEqual(writes(f.calls), []);
  assert.equal(r.exit, 0);
});

// --- check -----------------------------------------------------------------------

test("check --offline on a filled-in project scaffolded from the real templates: 0 FAIL", () => {
  const d = filledProject();
  const r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  const fails = r.lines.filter((l) => l.startsWith("FAIL"));
  assert.deepEqual(fails, [], r.lines.join("\n"));
  assert.equal(r.exit, 0);
  for (const f of ["remote", "default-branch", "scaffold", "managed", "managed-committed", "allowlist", "verify", "stubs", "ci-scripts", "plugin-version"]) assert.equal(stateOf(r, f), "PASS", `${f}: ${lineOf(r, f)}`);
  for (const f of ["required-check", "token-permissions", "review-secret"]) assert.match(lineOf(r, f), /^UNKNOWN.*--offline/);
  assert.match(r.lines.at(-1), /^sweap-setup check --offline: \d+ PASS, 0 FAIL/);
});

test("check on a freshly scaffolded, unfilled project: the justfile and ci.yml stubs WARN (they enforce themselves), the defaults pass verify", () => {
  const d = filledProject({ fill: false });
  const r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "stubs"), /^WARN\s+stubs: justfile recipe\(s\) lint, typecheck, test, e2e still `exit 1`.*ci\.yml still has template stubs/);
  assert.match(lineOf(r, "stubs"), /The gate recipe fails on purpose, so no PR can merge until the recipes are filled for this project's stack \(in a new repo, \/sweap:roadmap's toolchain PR fills them\)\./);
  assert.ok(!r.lines.some((l) => /^FAIL\s+stubs/.test(l)), "never a FAIL: a new project's first run must be able to start");
  assert.equal(stateOf(r, "verify"), "PASS", "the template now ships just typecheck / just lint / just ci-local");
});

test("check online, private Free with the secret: required-check N/A, token and secret PASS, a newer release WARNs", () => {
  const d = filledProject();
  const f = fakeGh({
    "GET repos/me/proj": OK(repoInfo({ private: true })),
    "GET user": OK({ login: "me", plan: { name: "free" } }),
    "GET repos/me/proj/actions/permissions/workflow": OK({ default_workflow_permissions: "read" }),
    "GET repos/me/proj/actions/secrets": OK({ total_count: 1, secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN" }] }),
  });
  const r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir("99.0.0") });
  assert.equal(r.exit, 0, r.lines.join("\n"));
  assert.equal(stateOf(r, "required-check"), "N/A");
  assert.equal(stateOf(r, "token-permissions"), "PASS");
  assert.match(lineOf(r, "review-secret"), /^PASS.*presence only/);
  assert.match(lineOf(r, "plugin-version"), /^WARN\s+plugin-version: installed .*, but 99\.0\.0 is released/);
  assert.deepEqual(writes(f.calls), [], "check never writes");
});

test("check online, public repo without the ruleset: FAIL [agent] run sweap-setup github; without the secret: FAIL [owner]", () => {
  const d = filledProject();
  const f = fakeGh({
    "GET repos/me/proj": OK(repoInfo()),
    "GET repos/me/proj/rules/branches/main": OK([]),
    "GET repos/me/proj/contents/.github/workflows/audit-gate.yml": OK({}),
    "GET repos/me/proj/actions/permissions/workflow": OK({ default_workflow_permissions: "read" }),
    "GET repos/me/proj/actions/secrets": OK({ total_count: 0, secrets: [] }),
  });
  const r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir(INSTALLED) });
  assert.equal(r.exit, 1);
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[agent\]: .*Run `sweap-setup github`/);
  assert.match(lineOf(r, "review-secret"), /^FAIL\s+review-secret \[owner\]: CLAUDE_CODE_OAUTH_TOKEN is not set/);
  assert.match(r.lines.at(-1), /2 FAIL \(1 agent, 1 owner\)/);
  assert.deepEqual(writes(f.calls), []);
});

test("check online, an org repo whose secret is set at the organization: PASS", () => {
  const d = filledProject();
  const f = fakeGh({
    "GET repos/me/proj": OK(repoInfo({ private: true, owner: { login: "me", type: "Organization" } })),
    "GET orgs/me": OK({ login: "me", plan: { name: "free" } }),
    "GET repos/me/proj/actions/permissions/workflow": OK({ default_workflow_permissions: "read" }),
    "GET repos/me/proj/actions/secrets": OK({ total_count: 0, secrets: [] }),
    "GET repos/me/proj/actions/organization-secrets": OK({ total_count: 1, secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN" }] }),
  });
  const r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "review-secret"), /^PASS\s+review-secret: CLAUDE_CODE_OAUTH_TOKEN is set as an organization secret/);
  assert.equal(stateOf(r, "required-check"), "N/A", "a Free org's private repo has no rulesets either");
});

test("check online, audit-gate.yml not on main yet: required-check is an [owner] FAIL (merge the scaffold), not an [agent] loop", () => {
  const d = filledProject();
  const f = fakeGh({ "GET repos/me/proj": OK(repoInfo()), "GET repos/me/proj/rules/branches/main": OK([]) });
  const r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[owner\]: \.github\/workflows\/audit-gate\.yml is not on main yet/);
});

test("check online, network down: GitHub facts UNKNOWN, no FAIL, exit 0", () => {
  const d = filledProject();
  const f = fakeGh({}, { network: true });
  const r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir(INSTALLED) });
  assert.equal(r.exit, 0, r.lines.join("\n"));
  for (const k of ["required-check", "token-permissions", "review-secret"]) assert.match(lineOf(r, k), /^UNKNOWN.*could not reach GitHub/);
  assert.equal(stateOf(r, "remote"), "PASS");
});

test("check: waivers print WAIVED with the reason on every run; a malformed or unknown waiver WARNs", () => {
  const d = filledProject({ commit: false });
  const md = readFileSync(join(d, "CLAUDE.md"), "utf8").replace("turns.default:", "setup.waive: review-secret — this repo wants no PR reviewer\nsetup.waive: nonsense — x\nsetup.waive: stubs\nturns.default:");
  writeFileSync(join(d, "CLAUDE.md"), md);
  const f = fakeGh({ "GET repos/me/proj": OK(repoInfo({ private: true })), "GET user": OK({ login: "me", plan: { name: "free" } }), "GET repos/me/proj/actions/permissions/workflow": OK({ default_workflow_permissions: "read" }), "GET repos/me/proj/actions/secrets": OK({ secrets: [] }) });
  const r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "review-secret"), /^WAIVED\s+review-secret: this repo wants no PR reviewer \(setup\.waive in CLAUDE\.md; unwaived it reads FAIL \[owner\]/);
  assert.ok(r.lines.some((l) => /^WARN\s+waivers: setup\.waive names "nonsense"/.test(l)));
  assert.ok(r.lines.some((l) => /^WARN\s+waivers: setup\.waive: stubs is ignored/.test(l)));
});

test("check: allowlist gaps are FAIL [agent]; a deny rule opts out; a symlinked settings file is FAIL [owner]", () => {
  const d = filledProject({ commit: false });
  const sf = join(d, ".claude", "settings.json");
  const s = JSON.parse(readFileSync(sf, "utf8"));
  s.permissions.allow = s.permissions.allow.filter((x) => x !== "Bash(sweap-merge:*)");
  writeFileSync(sf, JSON.stringify(s, null, 2));
  let r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "allowlist"), /^FAIL\s+allowlist \[agent\]: 1 sweap command\(s\) are not allowlisted \(Bash\(sweap-merge:\*\)\)/);
  s.permissions.deny = ["Bash(sweap-merge:*)"];
  writeFileSync(sf, JSON.stringify(s, null, 2));
  r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "allowlist"), /^PASS.*Opted out by a deny or ask rule, so left alone: sweap-merge/);
  delete s.permissions.deny;
  const real = join(d, "shared.json"); writeFileSync(real, JSON.stringify(s, null, 2));
  rmSync(sf); symlinkSync(real, sf);
  r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "allowlist"), /^FAIL\s+allowlist \[owner\]: \.claude\/settings\.json is a symlink/);
});

test("check: allowlisted in the working tree but not committed is WARN", () => {
  const d = filledProject();
  const sf = join(d, ".claude", "settings.json");
  const s = JSON.parse(readFileSync(sf, "utf8"));
  const full = s.permissions.allow.slice();
  s.permissions.allow = full.filter((x) => x !== "Bash(sweap-setup:*)");
  writeFileSync(sf, JSON.stringify(s, null, 2));
  git(d, "commit", "-qam", "older allowlist"); git(d, "update-ref", "refs/remotes/origin/main", "HEAD");
  s.permissions.allow = full; writeFileSync(sf, JSON.stringify(s, null, 2));
  const r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "allowlist"), /^WARN\s+allowlist: every sweap command is allowlisted in the working tree, but origin\/main's committed/);
});

test("check: a hand-edited managed file is FAIL [agent]; a stale committed copy is WARN", () => {
  const d = filledProject();
  const gate = join(d, ".github", "scripts", "audit-gate.sh");
  const orig = readFileSync(gate, "utf8");
  writeFileSync(gate, orig + "# tampered\n");
  let r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "managed"), /^FAIL\s+managed \[agent\]: \.github\/scripts\/audit-gate\.sh \(differs\)/);
  assert.equal(stateOf(r, "managed-committed"), "PASS");
  git(d, "commit", "-qam", "stale gate"); git(d, "update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(gate, orig);
  r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.equal(stateOf(r, "managed"), "PASS");
  assert.match(lineOf(r, "managed-committed"), /^WARN\s+managed-committed: 1 sweap-managed file\(s\) on origin\/main differ.*audit-gate\.sh/);
});

test("check: missing ci-status.sh is FAIL [agent]; no origin is FAIL [owner]; a non-main default branch is FAIL [owner]", () => {
  let d = filledProject({ commit: false });
  rmSync(join(d, ".github", "scripts", "ci-status.sh"));
  git(d, "remote", "remove", "origin");
  let r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "ci-scripts"), /^FAIL\s+ci-scripts \[agent\]: \.github\/scripts\/ci-status\.sh missing/);
  assert.match(lineOf(r, "remote"), /^FAIL\s+remote \[owner\]: this repo has no `origin` remote/);
  d = filledProject();
  const f = fakeGh({ "GET repos/me/proj": OK(repoInfo({ default_branch: "trunk" })), "GET repos/me/proj/rules/branches/trunk": OK([]) });
  r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "default-branch"), /^FAIL\s+default-branch \[owner\]: the default branch is trunk/);
  assert.match(lineOf(r, "required-check"), /^WARN\s+required-check: deferred: the default branch is trunk/);
});

test("check outside a git repo: FAIL [owner], exit 1", () => {
  const d = tmp("nogit-");
  const r = runCheck({ cwd: d, offline: true });
  assert.equal(r.exit, 1);
  assert.match(r.lines[0], /^FAIL\s+git \[owner\]: this folder is not a git repository/);
});

test("bin/sweap-setup runs through the wrapper (as a session would), resolves its root from its own path, and rejects bad usage", () => {
  const d = filledProject();
  const env = { ...process.env, SWEAP_PLUGINS_DIR: pluginsDir(INSTALLED) };
  delete env.CLAUDE_PLUGIN_ROOT;
  const ok = spawnSync(BIN, ["check", "--offline"], { cwd: d, encoding: "utf8", env });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /PASS\s+managed: \d+ sweap-managed files match/);
  const bad = spawnSync(BIN, ["frobnicate"], { cwd: d, encoding: "utf8", env });
  assert.equal(bad.status, 64);
  assert.match(bad.stderr, /usage: sweap-setup check/);
  // github through the wrapper with the fake gh
  const f = fakeGh(publicRoutes({ "GET repos/me/proj/rules/branches/main": OK([pinned(7)]) }));
  const gh = spawnSync(BIN, ["github"], { cwd: d, encoding: "utf8", env: { ...env, SWEAP_SETUP_GH: f.bin, FAKE_GH_FX: process.env.FAKE_GH_FX, FAKE_GH_LOG: process.env.FAKE_GH_LOG } });
  assert.equal(gh.status, 0, gh.stdout + gh.stderr);
  assert.match(gh.stdout, /^repo: me\/proj \(from git remote origin\)\nPASS\s+required-check/);
});

// --- 0.60.0 fix round ------------------------------------------------------------

import { readMarker, markerPath, writeMarker, placeholderRecipes, findJustfile, scaffoldSettingsState, allowlistFact } from "./sweap-setup.mjs";
const NAMES = execFileSync("bash", [SCAFFOLD, "--print-allowlist"], { encoding: "utf8" }).split("\n").filter(Boolean);

test("github records its outcome in <git-common-dir>/sweap/required-check, for every state", () => {
  const d = bareRepo();
  let f = fakeGh(publicRoutes());
  runGithub({ cwd: d, gh: f.gh });
  let m = readMarker(d);
  assert.equal(m.state, "PASS"); assert.equal(m.repo, "me/proj"); assert.match(m.at, /^\d{4}-\d\d-\d\dT/); assert.match(m.epoch, /^\d+$/);
  assert.ok(markerPath(d).startsWith(join(d, ".git")), "under the git common dir, never in the working tree");
  f = fakeGh(publicRoutes({ "GET repos/me/proj/contents/.github/workflows/audit-gate.yml": { status: 404, body: { message: "Not Found" } } }));
  runGithub({ cwd: d, gh: f.gh });
  m = readMarker(d); assert.equal(m.state, "DEFERRED"); assert.equal(m.cause, "workflow-absent");
  f = fakeGh(publicRoutes({ "GET repos/me/proj": OK(repoInfo({ permissions: { admin: false } })) }));
  runGithub({ cwd: d, gh: f.gh });
  m = readMarker(d); assert.equal(m.state, "FAIL"); assert.equal(m.tag, "owner"); assert.match(m.reason, /needs admin/);
  f = fakeGh({}, { network: true });
  runGithub({ cwd: d, gh: f.gh });
  assert.equal(readMarker(d).state, "UNKNOWN");
  writeFileSync(join(d, "CLAUDE.md"), "## sweap config\n```\nsetup.waive: required-check — a merge queue we run ourselves\n```\n");
  runGithub({ cwd: d, gh: fakeGh(publicRoutes()).gh });
  assert.equal(readMarker(d).state, "WAIVED");
  // a worktree shares the main checkout's marker
  git(d, "commit", "-q", "--allow-empty", "-m", "x");
  const wt = join(tmp("wt-"), "w"); git(d, "worktree", "add", "-q", wt);
  assert.equal(readMarker(wt).state, "WAIVED");
});

test("check --offline reads the marker: PASS/N/A cached with the date, FAIL [owner] as recorded, UNKNOWN only with no marker", () => {
  const d = filledProject();
  let r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "required-check"), /^UNKNOWN.*has not recorded a run/);
  writeMarker(d, { state: "PASS", text: "audit-gate is required on main" }, "me/proj", new Date("2026-12-20T10:00:00Z"));
  r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "required-check"), /^PASS\s+required-check: audit-gate is required on main \(recorded by sweap-setup github at 2026-12-20T10:00:00\.000Z\)/);
  writeMarker(d, { state: "FAIL", tag: "owner", text: "needs admin on me/proj" }, "me/proj");
  r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[owner\]: needs admin/);
  writeMarker(d, { state: "DEFERRED", cause: "workflow-absent", text: "not on main yet" }, "me/proj");
  r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "required-check"), /^WARN\s+required-check: deferred/, "the workflow is on origin/main now: sweap retries it by itself");
  git(d, "rm", "-q", ".github/workflows/audit-gate.yml"); git(d, "commit", "-qm", "drop"); git(d, "update-ref", "refs/remotes/origin/main", "HEAD");
  r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[owner\]: not on main yet/);
});

// The SessionStart scaffold relaunches `github` from the marker. FOREGROUND so
// the launch is observable; one test runs it detached.
function sessionStart(d, f, { source = "startup", foreground = true } = {}) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: d, SWEAP_SETUP_GH: f.bin, FAKE_GH_FX: process.env.FAKE_GH_FX, FAKE_GH_LOG: process.env.FAKE_GH_LOG };
  delete env.CLAUDE_PLUGIN_ROOT;
  if (foreground) env.SWEAP_SETUP_FOREGROUND = "1"; else delete env.SWEAP_SETUP_FOREGROUND;
  const t0 = Date.now();
  const r = spawnSync("bash", [SCAFFOLD], { input: JSON.stringify({ source }), encoding: "utf8", env });
  return { ...r, ms: Date.now() - t0 };
}
const launchedFile = (d) => join(d, ".git", "sweap", "required-check.launched");

test("SessionStart: no launch while audit-gate.yml is not on origin/<default>", () => {
  const d = filledProject({ commit: false });
  git(d, "commit", "-q", "--allow-empty", "-m", "empty"); git(d, "update-ref", "refs/remotes/origin/main", "HEAD");
  const f = fakeGh(publicRoutes());
  sessionStart(d, f);
  assert.deepEqual(f.calls(), []);
  assert.ok(!existsSync(launchedFile(d)));
});

test("SessionStart: once audit-gate.yml is on origin/main it runs github, records PASS, then never again", () => {
  const d = filledProject();
  const f = fakeGh(publicRoutes());
  const r = sessionStart(d, f);
  assert.equal(r.status, 0);
  assert.equal(readMarker(d).state, "PASS");
  assert.equal(writes(f.calls).length, 1, "the ruleset was created");
  const n = f.calls().length;
  writeFileSync(launchedFile(d), "1 x\n"); // even with the 24 h window long past
  sessionStart(d, f);
  assert.equal(f.calls().length, n, "PASS is final: no second run");
});

test("SessionStart: one launch at a time across sessions (an atomic lock); a lock older than 10 minutes is stale", () => {
  const d = filledProject();
  const lock = join(d, ".git", "sweap", "required-check.lock");
  mkdirSync(lock, { recursive: true });
  const f = fakeGh(publicRoutes());
  sessionStart(d, f);
  assert.deepEqual(f.calls(), [], "another session holds the lock: no second launch");
  assert.ok(!existsSync(launchedFile(d)), "a skipped launch is not recorded as an attempt");
  const old = new Date(Date.now() - 11 * 60 * 1000);
  utimesSync(lock, old, old);
  sessionStart(d, f);
  assert.equal(readMarker(d).state, "PASS", "a stale lock does not block forever");
  assert.ok(!existsSync(lock), "the lock is removed when the run ends");
});

test("SessionStart: N/A and WAIVED are final too", () => {
  for (const state of ["N/A", "WAIVED"]) {
    const d = filledProject();
    writeMarker(d, { state, text: "x" }, "me/proj", new Date("2020-01-01T00:00:00Z"));
    const f = fakeGh(publicRoutes());
    sessionStart(d, f);
    assert.deepEqual(f.calls(), [], state);
  }
});

test("SessionStart: a non-final marker is retried at most once per 24 h", () => {
  const d = filledProject();
  const now = Math.floor(Date.now() / 1000);
  writeMarker(d, { state: "UNKNOWN", text: "could not reach GitHub" }, "me/proj", new Date((now - 3600) * 1000));
  const f = fakeGh(publicRoutes(), { network: true });
  sessionStart(d, f);
  assert.deepEqual(f.calls(), [], "an attempt an hour ago: wait");
  writeMarker(d, { state: "UNKNOWN", text: "could not reach GitHub" }, "me/proj", new Date((now - 90000) * 1000));
  sessionStart(d, f);
  assert.ok(f.calls().length > 0, "25 h later: retry");
  const n = f.calls().length;
  sessionStart(d, f);
  assert.equal(f.calls().length, n, "and not again in the same 24 h");
});

test("SessionStart: a deferral for the missing workflow retries as soon as the workflow lands, once", () => {
  const d = filledProject();
  writeMarker(d, { state: "DEFERRED", cause: "workflow-absent", text: "not on main yet" }, "me/proj", new Date());
  const f = fakeGh(publicRoutes({ "GET repos/me/proj/contents/.github/workflows/audit-gate.yml": { status: 404, body: { message: "Not Found" } } }));
  sessionStart(d, f);
  const n = f.calls().length;
  assert.ok(n > 0, "the cause is gone locally: retry now, not in 24 h");
  assert.equal(readMarker(d).state, "DEFERRED");
  sessionStart(d, f);
  assert.equal(f.calls().length, n, "a repeated deferral does not fire on every session");
});

test("SessionStart: a recorded FAIL [owner] is named in one line, at most once a day", () => {
  const d = filledProject();
  writeMarker(d, { state: "FAIL", tag: "owner", text: "creating the ruleset needs admin on me/proj" }, "me/proj", new Date());
  const f = fakeGh(publicRoutes());
  let r = sessionStart(d, f);
  assert.match(r.stdout, /audit-gate is not a required check on me\/proj yet, and only you can fix it: creating the ruleset needs admin/);
  r = sessionStart(d, f);
  assert.equal(r.stdout, "", "not every session");
});

test("SessionStart: compact/clear and /sweap:init never launch it", () => {
  const d = filledProject();
  const f = fakeGh(publicRoutes());
  sessionStart(d, f, { source: "compact" });
  spawnSync("bash", [SCAFFOLD], { input: JSON.stringify({ cwd: d, source: "init-command" }), encoding: "utf8", env: { ...process.env, SWEAP_SETUP_GH: f.bin, SWEAP_SETUP_FOREGROUND: "1" } });
  assert.deepEqual(f.calls(), []);
});

test("SessionStart: the launch is detached, so a slow GitHub never delays the session start", async () => {
  const d = filledProject();
  const f = fakeGh(publicRoutes(), { delayMs: 1500 });
  const r = sessionStart(d, f, { foreground: false });
  assert.equal(r.status, 0);
  assert.ok(r.ms < 1400, `the hook returned in ${r.ms} ms`);
  for (let i = 0; i < 100 && !(readMarker(d) && readMarker(d).state === "PASS"); i++) await new Promise((res) => setTimeout(res, 200));
  assert.equal(readMarker(d).state, "PASS", "the detached run finished and recorded PASS");
});

test("check: a disabled sweap ruleset is FAIL [owner] in check too, and a recorded owner FAIL stays [owner]", () => {
  const d = filledProject();
  const base = { "GET repos/me/proj": OK(repoInfo()), "GET repos/me/proj/rules/branches/main": OK([]), "GET repos/me/proj/contents/.github/workflows/audit-gate.yml": OK({}) };
  let f = fakeGh({ ...base, "GET repos/me/proj/rulesets": OK([{ id: 7, name: RULESET_NAME, enforcement: "disabled" }]) });
  let r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[owner\]: sweap's ruleset .* enforcement is disabled/);
  writeMarker(d, { state: "FAIL", tag: "owner", text: "GitHub rejected the ruleset (HTTP 422: x)" }, "me/proj");
  f = fakeGh({ ...base, "GET repos/me/proj/rulesets": OK([]) });
  r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[owner\]: GitHub rejected the ruleset/);
});

test("check: gh signed out or SSO on the repo read is FAIL [owner] (as in github), and default-branch falls back to origin/HEAD", () => {
  const d = filledProject();
  for (const body of [{ status: 401, body: { message: "Bad credentials" } }, { status: 403, body: { message: "Resource protected by organization SAML enforcement." } }]) {
    const f = fakeGh({ "GET repos/me/proj": body });
    const r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir(INSTALLED) });
    assert.match(lineOf(r, "remote"), /^FAIL\s+remote \[owner\]: reading me\/proj: (gh is not signed in|the gh token is not authorized for this organization's SSO)/);
    assert.equal(stateOf(r, "default-branch"), "PASS");
  }
});

// S1: the refusal fixtures are [owner], never [agent].
function noJqPath() {
  const dir = tmp("nojq-");
  for (const b of ["/usr/bin", "/bin"]) for (const f of execFileSync("ls", [b], { encoding: "utf8" }).split("\n")) if (f && f !== "jq") { try { symlinkSync(join(b, f), join(dir, f)); } catch { /* dup */ } }
  return dir;
}
test("check: every settings file the scaffold refuses is an [owner] FAIL with its reason (the init loop can end)", () => {
  const cases = [
    ["env-shape", '{"env": "inherit"}\n', /has an "env" that is not an object/],
    ["perm-shape", '{"permissions": "all"}\n', /has a "permissions" that is not an object/],
    ["perm-list", '{"permissions": {"allow": {"x": 1}}}\n', /permissions\.allow, deny or ask that is not an array/],
    ["top-array", "[1, 2]\n", /has a top level that is not an object/],
    ["not-json", '{"env": {', /is not valid JSON/],
    ["crlf", '{\r\n  "env": {}\r\n}\r\n', /uses CRLF line endings/],
  ];
  for (const [name, content, why] of cases) {
    const d = filledProject({ commit: false });
    writeFileSync(join(d, ".claude", "settings.json"), content);
    const r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
    assert.match(lineOf(r, "allowlist"), /^FAIL\s+allowlist \[owner\]: /, name);
    assert.match(lineOf(r, "allowlist"), why, name);
  }
  // .claude/ not writable and no settings.json
  const d = filledProject({ commit: false });
  rmSync(join(d, ".claude", "settings.json")); chmodSync(join(d, ".claude"), 0o555);
  let r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  chmodSync(join(d, ".claude"), 0o755);
  assert.match(lineOf(r, "allowlist"), /^FAIL\s+allowlist \[owner\]: .*\.claude\/ is missing or not writable/);
  // jq absent: the scaffold cannot edit at all
  const e = filledProject({ commit: false });
  rmSync(join(e, ".claude", "settings.json"));
  const save = process.env.PATH; process.env.PATH = noJqPath();
  try { r = runCheck({ cwd: e, offline: true, pluginsDir: pluginsDir(INSTALLED) }); } finally { process.env.PATH = save; }
  assert.match(lineOf(r, "allowlist"), /^FAIL\s+allowlist \[owner\]: .*jq is not installed/);
});

test("check: the loop terminates — every [agent] FAIL fixture is cleared by the fix its line names", () => {
  const init = (d) => spawnSync("bash", [SCAFFOLD], { input: JSON.stringify({ cwd: d, source: "init-command" }), encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: d } });
  const cases = [
    ["scaffold", (d) => rmSync(join(d, "justfile")), init, /Run \/sweap:init/],
    ["managed", (d) => writeFileSync(join(d, ".github", "scripts", "ci-lane.sh"), "tampered\n"), init, /Run \/sweap:init/],
    ["allowlist", (d) => { const p = join(d, ".claude", "settings.json"); const j = JSON.parse(readFileSync(p, "utf8")); j.permissions.allow = j.permissions.allow.slice(3); writeFileSync(p, JSON.stringify(j, null, 2)); }, init, /Run \/sweap:init/],
    ["ci-scripts", (d) => rmSync(join(d, ".github", "scripts", "ci-summary.sh")), init, /Run \/sweap:init/],
    ["verify", (d) => { const p = join(d, "CLAUDE.md"); writeFileSync(p, readFileSync(p, "utf8").replace("verify.lint:      just lint", "verify.lint:      <your lint cmd>")); },
      (d) => { const p = join(d, "CLAUDE.md"); writeFileSync(p, readFileSync(p, "utf8").replace("<your lint cmd>", "just lint")); }, /template defaults are/],
  ];
  for (const [fact, breakIt, fix, names] of cases) {
    const d = filledProject({ commit: false });
    breakIt(d);
    let r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
    assert.match(lineOf(r, fact), new RegExp(`^FAIL\\s+${fact} \\[agent\\]: `), `${fact} starts as an [agent] FAIL`);
    assert.match(lineOf(r, fact), names, `${fact} names its fix`);
    fix(d);
    r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
    assert.equal(stateOf(r, fact), "PASS", `${fact} after its fix: ${lineOf(r, fact)}`);
  }
  // required-check [agent] → run sweap-setup github → PASS
  const d = filledProject();
  const f = fakeGh(publicRoutes({ "GET repos/me/proj/actions/secrets": OK({ secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN" }] }) }));
  let r = runCheck({ cwd: d, gh: makeGh({ bin: f.bin }), pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[agent\]: .*Run `sweap-setup github`/);
  runGithub({ cwd: d, gh: f.gh });
  r = runCheck({ cwd: d, gh: makeGh({ bin: f.bin }), pluginsDir: pluginsDir(INSTALLED) });
  assert.equal(stateOf(r, "required-check"), "PASS", lineOf(r, "required-check"));
});

test("check and scaffold: ci.yaml, Justfile and .justfile count; the scaffold never adds a second one beside them", () => {
  for (const [from, to] of [[".github/workflows/ci.yml", ".github/workflows/ci.yaml"], ["justfile", ".justfile"], ["justfile", "Justfile"]]) {
    const d = filledProject({ commit: false });
    execFileSync("mv", [join(d, from), join(d, to + ".tmp")]); execFileSync("mv", [join(d, to + ".tmp"), join(d, to)]);
    let r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
    assert.equal(stateOf(r, "scaffold"), "PASS", `${to}: ${lineOf(r, "scaffold")}`);
    assert.equal(stateOf(r, "stubs"), "PASS", `${to} is the file the stubs are read from`);
    spawnSync("bash", [SCAFFOLD], { input: JSON.stringify({ cwd: d, source: "init-command" }), encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: d } });
    const names = readdirSync(dirname(join(d, to)));
    assert.equal(names.filter((n) => n.toLowerCase() === basename(from).toLowerCase() || n.toLowerCase() === basename(to).toLowerCase()).length, 1, `${to}: ${names.join(" ")}`);
  }
  assert.equal(findJustfile(tmp("nojf-")), null);
});

test("check: a gate recipe that only echoes is a WARN on stubs, never a FAIL", () => {
  const d = filledProject({ commit: false });
  const p = join(d, "justfile");
  writeFileSync(p, readFileSync(p, "utf8").replace("pnpm exec eslint .", "echo lint ok").replace("pnpm exec tsc --noEmit", "true"));
  const r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "stubs"), /^WARN\s+stubs: justfile recipe\(s\) lint, typecheck only echo or do nothing, so `just lint` runs nothing real/);
  assert.equal(r.exit, 0);
  assert.deepEqual(placeholderRecipes("lint: lint-js lint-css\nlint-js:\n    eslint .\n"), [], "a recipe of dependencies is real");
});

test("origin through an ssh alias that resolves to github.com is github.com; ssh.github.com:443 too; other hosts still FAIL", () => {
  const bin = tmp("fakessh-");
  writeFileSync(join(bin, "ssh"), '#!/bin/sh\n[ "$1" = -G ] || exit 2\ncase "$2" in github-work) echo "hostname github.com";; *) echo "hostname $2";; esac\necho "port 22"\n');
  chmodSync(join(bin, "ssh"), 0o755);
  const save = process.env.PATH; process.env.PATH = `${bin}:${save}`;
  try {
    for (const url of ["git@github-work:me/proj.git", "ssh://git@ssh.github.com:443/me/proj.git"]) {
      const d = bareRepo(url);
      const f = fakeGh(publicRoutes());
      const r = runGithub({ cwd: d, gh: f.gh });
      assert.equal(r.lines[0], "repo: me/proj (from git remote origin)", url);
      assert.equal(r.exit, 0, r.lines.join("\n"));
    }
    const d = bareRepo("git@gitlab-alias:me/proj.git");
    const r = runGithub({ cwd: d, gh: fakeGh({}).gh });
    assert.match(r.lines.join("\n"), /origin is on gitlab-alias, not github\.com/);
  } finally { process.env.PATH = save; }
});

test("a hanging gh is cut at the cap: UNKNOWN within it (in process, and through the wrapper's env override)", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes(), { hang: true });
  let t0 = Date.now();
  const r = runGithub({ cwd: d, gh: makeGh({ bin: f.bin, timeoutMs: 300 }) });
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms`);
  assert.match(lineOf(r, "required-check"), /^UNKNOWN.*gh gave no answer within 0\.3 s/);
  t0 = Date.now();
  const w = spawnSync(BIN, ["github"], { cwd: d, encoding: "utf8", env: { ...process.env, SWEAP_SETUP_GH: f.bin, SWEAP_SETUP_GH_TIMEOUT_MS: "300" } });
  assert.ok(Date.now() - t0 < 4000, `wrapper took ${Date.now() - t0} ms`);
  assert.equal(w.status, 2);
  assert.match(w.stdout, /UNKNOWN\s+required-check: .*gh gave no answer within 0\.3 s/);
});

test("the whole command has a time budget: past it, the remaining facts are UNKNOWN at once", () => {
  const d = bareRepo();
  const f = fakeGh(publicRoutes(), { delayMs: 400 });
  const t0 = Date.now();
  const r = runGithub({ cwd: d, gh: makeGh({ bin: f.bin, budgetMs: 1000 }) });
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
  assert.match(r.lines.join("\n"), /time budget for GitHub calls is used up|gh gave no answer/);
  assert.equal(r.exit, 2);
});

test("the rulesets list is paginated: sweap's ruleset on page 2 is found, not duplicated", () => {
  const d = bareRepo();
  const many = Array.from({ length: 100 }, (_, i) => ({ id: 100 + i, name: `other ${i}`, enforcement: "active" }));
  const f = fakeGh(publicRoutes({
    "GET repos/me/proj/rules/branches/main": [OK([]), OK([pinned(7)])],
    "GET repos/me/proj/rulesets": { status: 200, pages: [many, [{ id: 7, name: RULESET_NAME, enforcement: "active" }]] },
    "PUT repos/me/proj/rulesets/7": OK({ id: 7 }),
  }));
  const r = runGithub({ cwd: d, gh: f.gh });
  assert.equal(r.exit, 0, r.lines.join("\n"));
  assert.deepEqual(writes(f.calls).map((c) => `${c.method} ${c.path}`), ["PUT repos/me/proj/rulesets/7"]);
});

test("ciYmlStubs: a trailing YAML comment is not a stub; a quoted '#' is not a comment", () => {
  assert.deepEqual(ciYmlStubs('path: dist/report # <fill in for your stack>\n'), []);
  assert.deepEqual(ciYmlStubs('run: echo "a # <fill in for your stack>"\n'), [1]);
});

test("the default gh cap is 10 s and the budget 45 s (the spec's numbers)", async () => {
  const m = await import("./sweap-setup.mjs");
  assert.equal(m.GH_TIMEOUT_MS, 10000);
  assert.equal(m.BUDGET_MS, 45000);
  assert.match(readFileSync(join(HERE, "sweap-setup.mjs"), "utf8"), /timeout: cap,/);
});

test("check: someone else's DISABLED ruleset is not sweap's — the line stays [agent] run sweap-setup github", () => {
  const d = filledProject();
  const f = fakeGh({ "GET repos/me/proj": OK(repoInfo()), "GET repos/me/proj/rules/branches/main": OK([]), "GET repos/me/proj/contents/.github/workflows/audit-gate.yml": OK({}),
    "GET repos/me/proj/rulesets": OK([{ id: 3, name: "main gate", enforcement: "disabled" }, { id: 4, name: "tags", enforcement: "active" }]) });
  const r = runCheck({ cwd: d, gh: f.gh, pluginsDir: pluginsDir(INSTALLED) });
  assert.match(lineOf(r, "required-check"), /^FAIL\s+required-check \[agent\]: audit-gate is not a required check on main yet/);
});

// --- 0.62.0: the stack question ---------------------------------------------------
// `sweap-setup stack-state` is the trigger for /sweap:roadmap's stack question.
// `present` needs POSITIVE evidence (a manifest, lockfile or build file, or a
// source file) outside dot-folders, the scaffold's own files and the backlog.
// The nine shapes mirror the cases the rule was measured on; the rest are the
// hostile review's reproductions.

import { stackState, stackAllowlist, stackEvidence } from "./sweap-setup.mjs";

const put = (d, rel, text = "x\n") => { mkdirSync(dirname(join(d, rel)), { recursive: true }); writeFileSync(join(d, rel), text); };
const commitAll = (d) => { git(d, "add", "-A"); git(d, "commit", "-q", "-m", "c"); };
function shape({ fill = false, commit = true, files = [] } = {}) {
  const d = filledProject({ fill, commit: false });
  for (const f of files) put(d, f);
  if (commit) commitAll(d);
  return d;
}
const state = (d) => stackState({ cwd: d });

const SHAPES = [
  { name: "a fresh scaffold, committed", files: [], want: "none" },
  { name: "a scaffold plus README and LICENSE, nothing committed yet", commit: false, files: ["README.md", "LICENSE"], want: "none" },
  { name: "a shell-only plugin repo with no manifest", files: ["AGENTS.md", "docs/research/memo.md", "test.sh", "scripts/check.sh", "plugin/bin/tool"], want: "present (2 files): test.sh, scripts/check.sh" },
  { name: "an Xcode app with no manifest", files: ["App.xcodeproj/project.pbxproj", "App/App.swift"], want: "present (2 files): App.xcodeproj/project.pbxproj, App/App.swift" },
  { name: "a polyglot monorepo with no root manifest, untracked", commit: false, files: ["apps/web/package.json", "apps/api/go.mod"], want: "present (2 files): apps/api/go.mod, apps/web/package.json" },
  { name: "code written but not committed", commit: false, files: ["src/index.ts"], want: "present (1 file): src/index.ts" },
  { name: "a Go service with a Dockerfile and an e2e package", files: ["go.mod", "go.sum", "cmd/server/main.go", "Dockerfile", "e2e/package-lock.json"], want: "present (5 files): Dockerfile, go.mod, go.sum, e2e/package-lock.json, cmd/server/main.go" },
  { name: "a JS workspace monorepo", files: ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "turbo.json", "apps/web/src/main.ts", "packages/ui/index.ts", "packages/ui/button.ts"], want: "present (6 files): package.json, pnpm-lock.yaml, pnpm-workspace.yaml, packages/ui/button.ts, packages/ui/index.ts, …" },
  { name: "a single package whose toolchain PR landed (stubs filled)", fill: true, files: ["package.json", "tsconfig.json", "test/status.test.ts"], want: "present (3 files): package.json, tsconfig.json, test/status.test.ts" },
  // 0.63.0: shapes that read a false `none` before. Each new entry is the only evidence in its shape.
  { name: "a Godot project with scenes and no script", files: ["project.godot", "scenes/main.tscn", "icon.svg"], want: "present (1 file): project.godot" },
  { name: "Godot scripts without the project file", files: ["scripts/player.gd", "scenes/main.tscn"], want: "present (1 file): scripts/player.gd" },
  { name: "an Unreal Blueprint-only project", files: ["Game.uproject", "Content/Maps/Main.umap", "Config/DefaultEngine.ini"], want: "present (1 file): Game.uproject" },
  { name: "a Unity project before its first script", files: ["ProjectSettings/ProjectVersion.txt", "Assets/Scenes/Main.unity", "Packages/manifest.json"], want: "present (1 file): ProjectSettings/ProjectVersion.txt" },
  // Infrastructure and notebooks lean to `none`: a product repo often starts with its hosting or an
  // exploration before any app code, and a false `present` would skip the stack question.
  { name: "infrastructure first (infra/*.tf) and a README", files: ["README.md", "infra/main.tf", "infra/variables.tf"], want: "none" },
  { name: "an exploratory notebook in docs/research/", files: ["README.md", "docs/research/explore.ipynb"], want: "none" },
  { name: "a .tf snippet in docs/", files: ["README.md", "docs/examples/deploy.tf"], want: "none" },
  { name: "a ProjectVersion.txt outside ProjectSettings/", files: ["docs/ProjectVersion.txt"], want: "none" },
  // The residue no list can see reads `none`; the verdict still asks while its gate recipes are stubs (whether its files earn a Keep option is the Keep rule's call, not this list's).
  { name: "a markdown-only site kept in docs/", files: ["docs/_config.yml", "docs/index.md", "docs/about.md"], want: "none" },
];
for (const s of SHAPES) {
  test(`stack-state, ${s.name}: ${s.want.split(":")[0]}`, () => {
    const r = state(shape(s));
    assert.equal(r.line, s.want, r.files.join("\n"));
    assert.equal(r.ask, s.fill ? "ask: no (recipes filled)" : ASK_STUBS, "every shape is scaffolded, so its gate recipes decide");
    assert.equal(r.exit, 0);
  });
}

test("stack-state: OS, editor and tool clutter, community files and .github/ metadata are not a stack (review B1)", () => {
  const clutter = [".DS_Store", "Thumbs.db", ".idea/workspace.xml", ".idea/misc.xml", ".vscode/settings.json", "proj.code-workspace",
    "CONTRIBUTING.md", "CHANGELOG.md", "SECURITY.md", "CODE_OF_CONDUCT.md", ".editorconfig",
    ".github/CODEOWNERS", ".github/pull_request_template.md", ".github/ISSUE_TEMPLATE/bug.md", ".github/dependabot.yml", ".github/FUNDING.yml",
    ".github/workflows/deploy.yml", ".superpowers/brainstorm/abc123/content/layout.html", ".superpowers/brainstorm/abc123/.last-port",
    "docs/a.md", "docs/logo.png", "notes.txt", "design/mock.png"];
  for (const f of clutter) assert.equal(state(shape({ files: [f] })).line, "none", f);
  assert.equal(state(shape({ files: clutter })).line, "none", "all of it at once");
});

test("stack-state: a docs/ site and root files that only start with README or LICENSE are a stack (review S7)", () => {
  assert.equal(state(shape({ files: ["docs/Gemfile", "docs/_config.yml", "docs/index.html"] })).line, "present (2 files): docs/Gemfile, docs/index.html");
  assert.equal(state(shape({ files: ["readme_tool.py", "LICENSE_check.sh"] })).line, "present (2 files): LICENSE_check.sh, readme_tool.py");
});

test("stack-state: the exclusions are prefixes, never substrings (review S6)", () => {
  assert.equal(state(shape({ files: ["src/docs/app.ts"] })).line, "present (1 file): src/docs/app.ts");
  assert.equal(state(shape({ files: ["apps/roadmap/x.go"] })).line, "present (1 file): apps/roadmap/x.go");
  assert.equal(state(shape({ files: ["roadmap/server.ts"] })).line, "none", "the backlog folder itself is sweap's, by design");
});

test("stack-state: present names up to five evidence paths, manifests first", () => {
  const files = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts", "lib/x/package.json"];
  assert.equal(state(shape({ files })).line, "present (7 files): lib/x/package.json, src/a.ts, src/b.ts, src/c.ts, src/d.ts, …");
});

test("stackEvidence: manifests by name, source by extension, nothing in a dot-folder", () => {
  for (const f of ["requirements-dev.txt", "api/App.csproj", "Foo.sln", "build.gradle.kts", "Dockerfile.prod", "x.gemspec", "web/App.vue", "web/Page.svelte", "site/index.htm", "a/b/c.rs", "Main.JAVA"]) assert.ok(stackEvidence(f), f);
  for (const f of ["README", "README.md", "notes.txt", "config.yml", "data.json", "logo.svg", ".eslintrc.js", ".storybook/main.ts", ".github/scripts/deploy.sh", "Makefile.md", "go.mod.bak"]) assert.ok(!stackEvidence(f), f);
});

test("stack-state: ignored files never count (dependencies, env files)", () => {
  const d = shape({ files: [] });
  writeFileSync(join(d, ".gitignore"), readFileSync(join(d, ".gitignore"), "utf8") + "node_modules/\nvendor/\n");
  put(d, "node_modules/left-pad/index.js"); put(d, "vendor/lib.rb");
  assert.equal(state(d).line, "none");
});

test("stack-state: .claude/ is not a stack, a worktree under it either; inside the worktree its own code counts", () => {
  const d = shape({ files: [".claude/settings.local.json", ".claude/hooks/app.py", ".claude/agents/helper.md"] });
  assert.equal(state(d).line, "none");
  git(d, "worktree", "add", "-q", ".claude/worktrees/wt", "-b", "wt");
  put(join(d, ".claude", "worktrees", "wt"), "src/main.go");
  assert.equal(state(d).line, "none", "the main checkout ignores Claude Code's worktree folder");
  assert.equal(state(join(d, ".claude", "worktrees", "wt")).line, "present (1 file): src/main.go");
});

test("stack-state: the backlog paths come from the sweap config", () => {
  const d = shape({ files: [] });
  writeFileSync(join(d, "CLAUDE.md"), readFileSync(join(d, "CLAUDE.md"), "utf8").replace(/^backlog\.file:.*$/m, "backlog.file:     PLAN.md").replace(/^backlog\.dir:.*$/m, "backlog.dir:      backlog/"));
  put(d, "backlog/tool.py");
  assert.equal(state(d).line, "none");
  put(d, "roadmap/tool.py");
  assert.equal(state(d).line, "present (1 file): roadmap/tool.py", "roadmap/ is not the backlog here");
});

test("stack-state: the same answer from a subdirectory", () => {
  const d = shape({ files: ["docs/a.md"] });
  assert.equal(state(join(d, "docs")).line, "none");
  put(d, "src/a.c");
  assert.equal(state(join(d, "docs")).line, "present (1 file): src/a.c");
});

test("stack-state: a path in a merge conflict is listed once per stage by git, and counted once", () => {
  const d = shape({ files: ["main.c"] });
  git(d, "checkout", "-q", "-b", "side"); put(d, "main.c", "side\n"); commitAll(d);
  git(d, "checkout", "-q", "main"); put(d, "main.c", "main\n"); commitAll(d);
  spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "merge", "-q", "side"], { cwd: d, encoding: "utf8" });
  assert.ok(sh(d, "git", ["ls-files", "-c"]).split("\n").filter((l) => l === "main.c").length > 1, "the fixture really is conflicted");
  assert.equal(state(d).line, "present (1 file): main.c");
});

test("stack-state outside a git repo: unknown, exit 1, never none", () => {
  const r = state(tmp("nogit-stack-"));
  assert.equal(r.line, "unknown (this folder is not a git repository)");
  assert.equal(r.exit, 1);
  assert.equal(r.state, "unknown");
});

test("stack-state's scaffold set is derived from the scaffold: every template file and every managed file is excluded", () => {
  const d = shape({ files: ["docs/agentic-loop-playbook.md"] });
  const allowed = stackAllowlist(d);
  const tmplFiles = execFileSync("find", [".", "-type", "f"], { cwd: join(PLUGIN, "templates"), encoding: "utf8" }).split("\n").filter(Boolean).map((p) => p.replace(/^\.\//, ""));
  assert.ok(tmplFiles.length >= 9, tmplFiles.join(" "));
  const managed = execFileSync("bash", [SCAFFOLD, "--managed-list", d], { encoding: "utf8" }).split("\n").filter(Boolean).map((l) => l.split("\t")[1]);
  assert.ok(managed.includes(".github/scripts/audit-gate.sh"), managed.join(" "));
  for (const rel of [...tmplFiles, ...managed, ".gitignore", ".claude/settings.json", "Justfile", ".justfile", ".github/workflows/ci.yaml", "ROADMAP.md", "roadmap/F1.1.md"]) assert.ok(allowed(rel), `${rel} is the scaffold's or the backlog's`);
  for (const rel of [".github/scripts/deploy.sh", ".github/workflows/release.yml", "templates/justfile", "src/justfile", "src/roadmap/x.ts"]) assert.ok(!allowed(rel), `${rel} is not`);
});

test("bin/sweap-setup stack-state runs through the wrapper with CLAUDE_PLUGIN_ROOT unset", () => {
  const env = { ...process.env };
  delete env.CLAUDE_PLUGIN_ROOT;
  const d = shape({ files: [] });
  const none = spawnSync(BIN, ["stack-state"], { cwd: d, encoding: "utf8", env });
  assert.equal(none.status, 0, none.stderr);
  assert.equal(none.stdout, "none\nask: yes (stubs: lint, typecheck, test, e2e)\n");
  put(d, "main.py");
  const present = spawnSync(BIN, ["stack-state"], { cwd: d, encoding: "utf8", env });
  assert.equal(present.status, 0, present.stderr);
  assert.equal(present.stdout, "present (1 file): main.py\nask: yes (stubs: lint, typecheck, test, e2e)\n");
  const nogit = spawnSync(BIN, ["stack-state"], { cwd: tmp("nogit-bin-"), encoding: "utf8", env });
  assert.equal(nogit.status, 1);
  assert.equal(nogit.stdout, "unknown (this folder is not a git repository)\n");
  const bad = spawnSync(BIN, ["stack-state", "--verbose"], { cwd: d, encoding: "utf8", env });
  assert.equal(bad.status, 64);
  assert.match(bad.stderr, /sweap-setup stack-state/);
});

// The prose: where the question is asked, how, and where the rule is repeated.
const flatText = (s) => s.replace(/\s+/g, " ");
const RMD = flatText(readFileSync(join(PLUGIN, "commands", "roadmap.md"), "utf8"));
const ASK_LINE = "No stack yet? It is the owner's call: /sweap:roadmap asks it (unattended, file a direction note). Never pick one yourself.";
const sentences = (t) => t.split(/(?<=[.:;!?])\s+/);
// 0.63.0: whether to ask is code (stack-state's line plus one open-PR check), stated once and exactly.
const ASK_WHEN = "Then run `sweap-setup stack-state` (a plugin command on the Bash PATH), and ask the stack question exactly when its second line starts `ask: yes`.";
const NO_STUBS = "On `ask: no`, the repo already has a stack: name it in one line from the printed paths, or from the justfile recipes when line 1 is `none`, and ask nothing.";
const NEVER = "Whether the stack is asked is decided by code, in this order, never by you.";
const LIST_PRS = "First list the toolchain PRs: `gh pr list --head sweap/toolchain --state all --json number,state`.";
const GH_FAIL = "If that command fails (any non-zero exit: offline, signed out, no GitHub remote), stop and report its error.";
const OPEN_PR = "If one is OPEN, the stack was already answered: name it from that PR's body, ask nothing, and see the toolchain rule in step 3, which covers that PR.";
const FF = "Otherwise bring this checkout up to date, so a toolchain PR merged since the last run is read: `git fetch origin`, then `git merge --ff-only origin/<default branch>`; if git cannot fast-forward, stop and report its message (never reset, stash or force).";
const CLOSED = "A toolchain PR closed without merging means the person rejected that answer: the stack counts as not answered, and the question names the rejected stack.";
// Wording that would hand the ask/no-ask decision back to the model (0.63's first draft had both directions).
const OVERRIDE = /did not recognise|treat it as `present`|open no toolchain PR|already show a stack|the person answers that|unless you|use your judg|if you think|at your discretion|asked and chosen|only on `none`/i;
const KEEP_RULE = "Read the printed paths and the files git lists only to write the options: the first, recommended option is \"Keep <stack> (<paths>)\" only when those files hold the product's own code: an app's manifest or build file, or its source, recognised or not. A helper or setup script, a sample or mockup page, a container file, or infrastructure code on its own is not the product's stack: it never becomes a Keep option, and the recommendation comes from the product's needs as for an empty repo. A Keep option names tools only for the recipes still stubbed.";
const RECOMMEND = "A recommendation must come from what the repo already holds (a Keep option) or what this decide phase settled about the product (its platform, users, data, hosting), never from habit and never from what sweap itself can run. When there is no Keep option and what was settled singles out a stack, that option comes first, marked recommended, with that reason.";
const NO_PICK = "When it does not, mark no option recommended, make the options genuinely different stacks that fit what was settled, list them in alphabetical order of their main language (so no stack gets the first place by default), and say in the question that nothing settled so far picks one.";
const ORDER = "The order, in one rule: a Keep option counts as what the repo already settled, so it comes first and is the recommended one; otherwise a stack what this decide phase settled singles out comes first, marked recommended; otherwise none is marked recommended and the options go in alphabetical order of their main language; and \"You pick\" takes the first option in whichever order applies.";
const YOU_PICK = "\"You pick\" is an answer: take that first option, and say in the toolchain PR that it was delegated and which rule put it first.";
const RUN_FACT = "which options keep the parts of sweap that run the product working: `/sweap:demo` needs a Node `@playwright/test` 1.61 or newer e2e package against the app on localhost; the product check's live arm needs a Node `@playwright/test` e2e harness of any version; a web app tested another way (another language's port of that library, another browser tool) keeps neither; on other platforms the product check reads the code only and the UI audit records `ui.skipped`.";

// The version the stack question states is the one the demo recorder refuses below.
test("/sweap:roadmap: the stack question's minimum version is film.sh's", () => {
  const film = readFileSync(join(PLUGIN, "skills", "demo", "film.sh"), "utf8");
  const m = film.match(/\[ "\$major" -lt (\d+) \] \|\| \{ \[ "\$major" -eq \1 \] && \[ "\$minor" -lt (\d+) \]; \}/);
  assert.ok(m, "film.sh's version check has the shape this test reads");
  const said = RUN_FACT.match(/`\/sweap:demo` needs a Node `@playwright\/test` (\d+)\.(\d+) or newer/);
  assert.deepEqual([said[1], said[2]], [m[1], m[2]], "the floor is the demo's");
  assert.equal((RUN_FACT.match(/\d+\.\d+ or newer/g) || []).length, 1, "and only the demo has one: the live arm checks no version");
  assert.ok(RMD.includes(RUN_FACT));
  // The fact and the live arm's gate tell the same truth: only a Node @playwright/test harness is driven.
  const pc = readFileSync(join(PLUGIN, "workflows", "product-check.js"), "utf8");
  assert.ok(pc.includes("ok only when ALL hold: a Node \\`@playwright/test\\` e2e harness (the live arm drives only through it)"), "the gate names the harness the arm drives");
  assert.ok(!/or equivalent\) e2e harness/.test(pc), "no 'or equivalent' harness");
  assert.match(pc, /headless Chromium from the project's installed @playwright\/test/);
});

test("/sweap:roadmap: the order is stated once, at the top of step 1", () => {
  const decide = RMD.slice(RMD.indexOf("1. **Decide**"), RMD.indexOf("2. **Cross-check**"));
  assert.ok(decide.startsWith("1. **Decide** — with the human. The order of this command is fixed: decide (the stack, when it is asked, is its last question) → cross-check → reconcile → the toolchain PR (when the stack question was answered, or one is open) → the plan PR."));
  assert.match(decide, /Lock the core decisions and draft items \(after the stack question, when there is one: the end of this step\)/);
  assert.ok(flatText(decide).includes("Read before you ask: never ask what the repo already answers (the stack question is the exception: code decides it, step 1's last paragraph)."), "the general rule points at the stack rule");
});

test("/sweap:roadmap: the stack paragraph is the LAST text of the decide step, asked by code's condition, as one whole-stack question with no house defaults", () => {
  const decide = RMD.slice(RMD.indexOf("1. **Decide**"), RMD.indexOf("2. **Cross-check**")).trimEnd();
  const at = decide.indexOf("**The stack comes last.**");
  assert.ok(at > decide.indexOf("If the milestone is UI-heavy") && at > decide.indexOf("Ask, explicitly, what in this milestone is NOT an agent's to do"), "after every other decide block");
  const st = decide.slice(at);
  assert.ok(st.endsWith("Any `unknown (…)` output: stop and report the reason it gives."), "nothing follows the stack paragraph inside step 1");
  assert.equal(st.match(/\*\*/g).length, 2, "no other bold block inside it, so no later block hides in the paragraph");
  assert.match(st, /run `sweap-setup stack-state` \(a plugin command on the Bash PATH\)/);
  assert.ok(!/CLAUDE_PLUGIN_ROOT[^`]*stack-state/.test(RMD), "never through ${CLAUDE_PLUGIN_ROOT}, which is unset in a model's Bash call");
  assert.ok(st.includes(NEVER));
  assert.ok(st.includes("with the unit and e2e tools named inside each option, never asked apart, and every option names a tool for every recipe the second line lists."), "every option names a tool for every listed recipe");
  assert.ok(st.includes(ORDER), "one precedence rule for the first place");
  assert.match(st, /The stack question is the LAST decide question, asked after every other one and before any item is drafted: ONE `AskUserQuestion` whose options are each a whole stack, covering only the parts this product needs/);
  assert.ok(st.includes(KEEP_RULE), "the model writes the options, nothing more; a Keep option only for the product's own code");
  assert.ok(!/when they show a stack, recognised or not, the first, recommended option/.test(st), "the old Keep wording, which fired on incidental files");
  assert.ok(st.includes("A README, CLAUDE.md or other doc may shape the recommendation; it never skips the question."), "prose never skips");
  assert.ok(st.includes("The question text says: \"If the repo already is a stack the options miss, answer Other and name it.\""), "\"already X\" goes through Other");
  assert.ok(!/It already is <stack>|"It already is/.test(st), "no fixed placeholder option");
  assert.ok(st.includes(RECOMMEND), "a recommendation only from what was settled, never from what sweap can run");
  assert.ok(st.includes(NO_PICK), "nothing settled: no option recommended, alphabetical order");
  assert.ok(st.includes("Every option names its trade-off, and, inside each option's trade-off only, the question says as a fact " + RUN_FACT), "the run-the-product fact, word for word, inside the trade-off");
  assert.ok(!/The recommended option comes first|take the recommendation and/.test(st), "no sentence assumes there is always a recommendation");
  assert.match(st, /Each pick says where it came from: the product's need .*what the repo already holds, or the person's own instructions \(a preference they wrote down is theirs: honour it and say so\)\./);
  assert.match(st, /sweap has no preferred tools: never recommend from habit, and never suggest writing preferences down\./);
  assert.ok(st.includes(YOU_PICK), "\"you pick\" with no recommendation takes the first in alphabetical order");
});

test("/sweap:roadmap: the ask condition is stated once and exactly, and nothing lets the model change it", () => {
  const decide = RMD.slice(RMD.indexOf("1. **Decide**"), RMD.indexOf("2. **Cross-check**"));
  const st = decide.slice(decide.indexOf("**The stack comes last.**"));
  // B1: the PR list (all states), its failure, the open case, the fast-forward, the closed case, then stack-state.
  const steps = [["never by you", NEVER], ["list PRs", LIST_PRS], ["gh fails", GH_FAIL], ["open PR", OPEN_PR], ["fast-forward", FF], ["closed PR", CLOSED], ["ask when", ASK_WHEN], ["ask: no", NO_STUBS]];
  for (const [name, text] of steps) assert.equal(st.split(text).length - 1, 1, name);
  for (let i = 1; i < steps.length; i++) assert.ok(st.indexOf(steps[i - 1][1]) < st.indexOf(steps[i][1]), `${steps[i - 1][0]} before ${steps[i][0]}`);
  assert.ok(st.indexOf(NO_STUBS) < st.indexOf("AskUserQuestion"), "the decision comes before the question");
  assert.ok(!/--state open/.test(RMD), "the PR list reads every state, so a merged toolchain PR is seen");
  // The no-ask sentences ask nothing; the only sentence that asks is the condition's.
  for (const sn of [OPEN_PR, FF, NO_STUBS]) for (const piece of sentences(sn.replace(/`[^`]*`/g, "``"))) assert.ok(!/AskUserQuestion|confirm|\bask(?! nothing)|question/i.test(piece), piece);
  assert.equal((decide.match(/AskUserQuestion/g) || []).length, 1, "one AskUserQuestion in step 1");
  assert.equal((st.match(/`ask: yes`/g) || []).length, 1, "the verdict that asks appears once, in the condition");
  assert.equal((st.match(/`ask: no`/g) || []).length, 1, "and the one that does not, once, in its negation");
  assert.ok(!/; stubs:|`none`, or `present/.test(st), "the paragraph reads the verdict, never re-derives it from line 1");
  for (const t of [st, RMD]) assert.ok(!OVERRIDE.test(t), `model-override wording: ${(t.match(OVERRIDE) || [])[0]}`);
});

test("/sweap:roadmap: the critic gets the stack decision, so it never asks again", () => {
  const cc = RMD.slice(RMD.indexOf("2. **Cross-check**"), RMD.indexOf("3. **Reconcile**"));
  assert.ok(flatText(cc).includes('Its brief carries the stack decision: the stack the human chose (or "asked; the human delegated: <stack>"), "answered in the open toolchain PR <n>: <stack>", "the repo already has one: <paths>", or "the repo already has one, from its justfile recipes: <recipes>", so the critic never asks it again.'), "every outcome has a form");
  const lens = readFileSync(join(PLUGIN, "skills", "milestone-cross-check", "SKILL.md"), "utf8");
  assert.match(lens, /^- the stack decision from the decide phase \(what the human chose, that they\n {2}delegated it, that the open toolchain PR answered it, or that the repo already\n {2}has one, from its paths or its justfile recipes; lens 11 reads it\),$/m);
  assert.match(lens, /^11\. \*\*Stack\.\*\* Only when the brief records no stack decision AND `sweap-setup stack-state`'s second line is `ask: yes \(…\)`: flag the stack as a fork; recommend from the product's needs, never from habit\.$/m);
});

test("/sweap:roadmap: the toolchain lands in its own human-merged PR when the question was answered and stubs remain, or a toolchain PR is open; after reconcile and before the plan PR, green on real smoke tests", () => {
  const rec = flatText(RMD.slice(RMD.indexOf("3. **Reconcile**"), RMD.indexOf("4. **Merge + clean up**")));
  assert.ok(rec.includes("**When the stack question was answered, or a toolchain PR is open, the toolchain lands first, in its own PR**."), "the rule covers a re-run with the PR open");
  assert.ok(rec.includes("When the question was answered in this run (an option, Other, or a delegated \"you pick\") and stub or missing recipes remain (`sweap-setup check --offline` still prints its `stubs` fact as a WARN), open it on the branch `sweap/toolchain` after reconcile, since a reconcile answer can still change what the product needs."), "the answered trigger, word for word");
  assert.ok(rec.includes("When a `sweap/toolchain` PR is already open (a re-run), push any change this run makes to the toolchain to that PR, never open a second, and wait for it as below."), "the open-PR case is reachable");
  assert.equal((RMD.match(/the toolchain lands first/g) || []).length, 1, "one toolchain-PR rule");
  assert.ok(flatText(RMD).includes("the toolchain PR (when the stack question was answered, or one is open) → the plan PR."), "the order line agrees");
  assert.ok(rec.includes("Its body names the answered stack and where each pick came from."));
  assert.ok(rec.includes("It fills the stubbed recipes with the answered stack's tools and adds any gate recipe the justfile lacks."), "missing recipes are added");
  assert.ok(rec.includes("When an Other answer named no tool for a recipe, it uses what the named stack or framework sets up itself, and the PR body lists each such pick as \"not named in the answer: <recipe> → <tool>, from <stack>'s own setup\": the human merges this PR, so they see every one. There is no second stack question."), "a part nobody named: the stack's own setup, listed, never a second question");
  assert.ok(!/is asked, never picked/.test(RMD), "the old second-question sentence is gone");
  assert.ok(rec.includes("A gate recipe this product honestly has nothing to run for gets a body of `true` under a comment `# not applicable: <reason>`."), "the declared not-applicable form");
  assert.ok(rec.includes("It adds only what those recipes need to pass honestly: the stack's manifest and lockfile when the repo has none, the tools' config, the justfile recipes, the ci.yml toolchain steps, the framework's own starter file(s) and one real smoke test per recipe it fills"));
  assert.match(rec, /one real smoke test per recipe it fills, so lint, typecheck, test and e2e go green honestly\. No product feature, and no flag that passes on zero tests \(`--passWithNoTests`, `--pass-with-no-tests`, `passWithNoTests: true`\)\./);
  assert.match(rec, /Open the plan PR only once it is on main: until then the plan PR's CI runs the stubs and cannot go green\./);
  assert.match(rec, /It touches `\.github\/`, so a human merges it \(the plan PR still merges without one, step 4\): run `sweap-merge watch <n>`, which checks everything else and then denies with the exact `!` merge line; give the human that line, and once it lands run `sweap-merge watch <n>` again, which sees the merge and cleans up\./);
  const gate = readFileSync(join(PLUGIN, "hooks", "pre-merge-gate.sh"), "utf8");
  assert.ok(gate.includes("In a /sweap:handoff or /sweap:unblock walk, and for the toolchain PR of /sweap:roadmap (it has no item), the human is at the prompt"), "the gate's deny hands the ! line over for the toolchain PR too");
});

// The justfile reading behind the verdict and the check's `stubs` fact (the stack review's shapes).
const GATES_OK = "lint:\n    go vet ./...\ntypecheck:\n    go build ./...\ntest:\n    go test ./...\ne2e:\n    go test ./e2e/...\n";
const STUBL = (n) => `    echo "${n}: <fill in for your stack>" && exit 1`;
function verdictOf(justfile, files = {}) {
  const d = shape({ files: ["main.go"], commit: false });
  if (justfile === null) rmSync(join(d, "justfile")); else writeFileSync(join(d, "justfile"), justfile);
  for (const [rel, text] of Object.entries(files)) put(d, rel, text);
  return state(d).ask;
}
test("justfile reading: a default parameter is still a recipe header (S1)", () => {
  assert.equal(verdictOf(GATES_OK.replace("e2e:\n    go test ./e2e/...", `e2e browser="chromium":\n${STUBL("e2e")}`)), "ask: yes (stubs: e2e)", "the stub is the e2e recipe's");
  assert.equal(verdictOf(GATES_OK.replace("test:\n    go test ./...", `test filter="":\n${STUBL("test")}`)), "ask: yes (stubs: test)", "never credited to the recipe above");
  assert.equal(verdictOf(GATES_OK.replace("e2e:", 'e2e browser="chromium":')), "ask: no (recipes filled)", "a filled recipe with a default");
  assert.equal(verdictOf("x := 'a'\nexport Y := 'b'\nset shell := [\"bash\", \"-uc\"]\nalias t := test\n" + GATES_OK), "ask: no (recipes filled)", "assignments are not headers");
});
test("justfile reading: an echo that chains a real command, or a comment that quotes the stub, is filled; echo-only, a bare exit 1 and false are stubs (S2, N1, N2)", () => {
  for (const body of ['echo "==> lint" && go vet ./...', "printf 'linting\\n' && go vet ./...", "echo start; go vet ./...", 'go vet ./...  # was: echo "<fill in for your stack>" && exit 1'])
    assert.equal(verdictOf(GATES_OK.replace("    go vet ./...", `    ${body}`)), "ask: no (recipes filled)", body);
  for (const body of ['echo "TODO lint"; exit 1', "exit 1", "false", 'echo "lint: later"', "true", 'echo "a && b; c"'])
    assert.equal(verdictOf(GATES_OK.replace("    go vet ./...", `    ${body}`)), "ask: yes (stubs: lint)", body);
});
test("justfile reading: a declared not-applicable gate, or an alias to a real recipe, is filled (S3)", () => {
  const na = (comment, body = "true") => GATES_OK.replace("e2e:\n    go test ./e2e/...", `e2e:\n    ${comment}\n    ${body}`);
  assert.equal(verdictOf(na("# not applicable: a library with no UI")), "ask: no (recipes filled)");
  assert.equal(verdictOf(na("# not applicable: a library with no UI", "@true")), "ask: no (recipes filled)");
  assert.equal(verdictOf(na("# not applicable: none")), "ask: yes (stubs: e2e)", "a reason shorter than 8 characters is no reason");
  assert.equal(verdictOf(na("# nothing to do")), "ask: yes (stubs: e2e)", "true without the declaration is a stub");
  assert.equal(verdictOf(na("# not applicable: a library with no UI", 'echo "no e2e"')), "ask: yes (stubs: e2e)", "the form is a body of true, nothing else");
  assert.equal(verdictOf(GATES_OK.replace("lint:\n    go vet ./...", "alias lint := vet\nvet:\n    go vet ./...")), "ask: no (recipes filled)", "an alias to a real recipe");
  assert.equal(verdictOf(GATES_OK.replace("lint:\n    go vet ./...", `alias lint := vet\nvet:\n${STUBL("vet")}`)), "ask: yes (stubs: lint)", "an alias to a stub");
  const tmpl = readFileSync(join(PLUGIN, "templates", "justfile"), "utf8").replace(/^# ?/gm, "");
  assert.ok(flatText(tmpl).includes("A gate recipe this project honestly has nothing to run for: a body of `true` under `# not applicable: <reason>`."), "the template documents the form");
});
test("justfile reading: a gate recipe of dependencies is a stub when any recipe in its chain is; cycles end (S4)", () => {
  assert.equal(verdictOf(GATES_OK.replace("lint:\n    go vet ./...", `lint: lint-go\nlint-go:\n${STUBL("lint")}`)), "ask: yes (stubs: lint)", "one level");
  assert.equal(verdictOf(GATES_OK.replace("lint:\n    go vet ./...", `lint: lint-a lint-b\nlint-a:\n    go vet ./...\nlint-b: lint-c\nlint-c:\n    echo nothing`)), "ask: yes (stubs: lint)", "two levels, second dependency");
  assert.equal(verdictOf(GATES_OK.replace("lint:\n    go vet ./...", "lint: (vet \"x\") && fmt\nvet arg:\n    go vet {{ arg }}\nfmt:\n    gofmt -l .")), "ask: no (recipes filled)", "parameterised and post dependencies, all real");
  assert.equal(verdictOf(GATES_OK.replace("lint:\n    go vet ./...", "lint: a\na: b\nb: a\n")), "ask: no (recipes filled)", "a cycle ends; nothing in it is a stub");
  assert.equal(verdictOf(GATES_OK.replace("lint:\n    go vet ./...", "lint: nowhere\n")), "ask: yes (stubs: lint)", "a dependency that does not exist fails just, so it is a stub");
});
test("justfile reading: import, import? and mod are read; an include that cannot be read never reads `ask: no` (S5)", () => {
  const gates = GATES_OK.replace("    go vet ./...", STUBL("lint"));
  assert.equal(verdictOf("import 'just/gates.just'\n", { "just/gates.just": gates }), "ask: yes (stubs: lint)", "import, relative to the justfile");
  assert.equal(verdictOf("import 'just/gates.just'\n", { "just/gates.just": "import 'more.just'\n", "just/more.just": GATES_OK }), "ask: no (recipes filled)", "nested, relative to the importing file");
  assert.equal(verdictOf("import? 'local.just'\n" + GATES_OK), "ask: no (recipes filled)", "an optional import that is absent is fine");
  assert.equal(verdictOf("import 'just/gone.just'\n" + GATES_OK), "ask: yes (unreadable import: just/gone.just)");
  assert.equal(verdictOf("mod gates\n\nci-local:\n    just gates::lint\n", { "gates.just": gates }), "ask: yes (stubs: lint)", "mod name.just");
  assert.equal(verdictOf("mod gates\n", { "gates/mod.just": GATES_OK }), "ask: no (recipes filled)", "mod name/mod.just");
  assert.equal(verdictOf("mod gates\n" + GATES_OK), "ask: yes (unreadable import: gates.just)", "a mod with no file");
  assert.equal(verdictOf("import 'a.just'\n", { "a.just": "import 'justfile'\n" + GATES_OK }), "ask: no (recipes filled)", "an import cycle ends");
});
test("justfile reading: a justfile missing a gate recipe asks (CI runs every one); stubs and missing are listed together (N7)", () => {
  assert.equal(verdictOf(GATES_OK.replace("e2e:\n    go test ./e2e/...\n", "")), "ask: yes (missing: e2e)");
  assert.equal(verdictOf(GATES_OK.replace("e2e:\n    go test ./e2e/...\n", "").replace("    go vet ./...", STUBL("lint"))), "ask: yes (stubs: lint; missing: e2e)");
  assert.equal(verdictOf(null), "ask: no (stack present)", "no justfile at all: line 1 decides");
});
test("check's stubs fact reads the same justfile as the verdict", () => {
  const d = filledProject({ commit: false });
  const p = join(d, "justfile");
  const filled = readFileSync(p, "utf8");
  const stubsOf = () => lineOf(runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) }), "stubs");
  writeFileSync(p, filled.replace("lint:\n", "lint: lint-js\n\nlint-js:\n    echo \"lint: <fill in for your stack>\" && exit 1\n\nlint-old:\n"));
  assert.match(stubsOf(), /^WARN\s+stubs: justfile recipe\(s\) lint still `exit 1` on the template stub/, "a stub in the dependency chain");
  writeFileSync(p, filled.replace(/^e2e \*args:\n.*\n.*\n/m, ""));
  assert.match(stubsOf(), /^WARN\s+stubs: justfile has no e2e recipe\(s\), and CI runs every gate recipe\./, "a missing gate recipe");
  writeFileSync(p, filled.replace(/^(e2e \*args:\n)(.*\n)(.*\n)/m, "$1    # not applicable: a command-line tool with no browser\n    true\n"));
  assert.match(stubsOf(), /^PASS\s+stubs/, "the declared not-applicable form");
});

// stack-state's second line: the verdict /sweap:roadmap obeys. Where the justfile defines gate recipes
// they decide; otherwise line 1 does; `unknown` has no verdict.
const ASK_STUBS = "ask: yes (stubs: lint, typecheck, test, e2e)";
test("stack-state's verdict: the gate recipes decide whenever the justfile defines them, whatever line 1 says", () => {
  const filled = { lint: "cargo clippy", typecheck: "cargo check", test: "cargo test {{ args }}", e2e: "cargo test --test e2e {{ args }}" };
  const fillSome = (d, names) => {
    const jf = join(d, "justfile");
    writeFileSync(jf, readFileSync(jf, "utf8").replace(/^(\s+)echo "(\w+): <fill in for your stack>" && exit 1$/gm, (m, ind, name) => names.includes(name) ? ind + filled[name] : m));
  };
  const d = shape({ files: ["src/main.rs"], commit: false });
  assert.deepEqual([state(d).line, state(d).ask], ["present (1 file): src/main.rs", ASK_STUBS], "present + stubs: ask");
  fillSome(d, ["lint", "test"]);
  assert.equal(state(d).ask, "ask: yes (stubs: typecheck, e2e)", "only the recipes still stubbed, in gate order");
  fillSome(d, ["typecheck", "e2e"]);
  assert.equal(state(d).ask, "ask: no (recipes filled)", "present + filled: no");
  const jf = join(d, "justfile");
  // A gate recipe that only echoes is a stub too; the optional services recipes, which only echo by design, are not.
  writeFileSync(jf, readFileSync(jf, "utf8").replace("    cargo check", '    echo "typecheck: nothing yet"'));
  assert.equal(state(d).ask, "ask: yes (stubs: typecheck)");
  assert.match(readFileSync(jf, "utf8"), /services-up:\n\s+# <fill in for your stack>\n\s+echo "services-up: <fill in for your stack>"\n/, "the services stubs are still there, and not counted");
  // A recipe with a real line that still runs the template's `exit 1` stub is a stub as well.
  writeFileSync(jf, readFileSync(jf, "utf8").replace("    cargo clippy", '    cargo fmt --check\n    echo "lint: <fill in for your stack>" && exit 1'));
  assert.equal(state(d).ask, "ask: yes (stubs: lint, typecheck)");
  // `none` with stubs asks; `none` with every gate recipe filled does not (a stack the evidence list misses).
  const n = shape({ files: [], commit: false });
  assert.deepEqual([state(n).line, state(n).ask], ["none", ASK_STUBS], "none + stubs: ask");
  fillSome(n, ["lint", "typecheck", "test", "e2e"]);
  assert.deepEqual([state(n).line, state(n).ask], ["none", "ask: no (recipes filled)"], "none + filled: no");
});

test("stack-state's verdict: only a repo with no justfile at all lets line 1 decide; `unknown` prints none", () => {
  const n = shape({ files: [], commit: false });
  rmSync(join(n, "justfile"));
  assert.deepEqual([state(n).line, state(n).ask], ["none", "ask: yes (no stack evidence)"], "no justfile, none");
  put(n, "main.go");
  assert.deepEqual([state(n).line, state(n).ask], ["present (1 file): main.go", "ask: no (stack present)"], "no justfile, present");
  writeFileSync(join(n, "justfile"), "default:\n    just --list\n\nrelease:\n    ./release.sh\n");
  assert.equal(state(n).ask, "ask: yes (missing: lint, typecheck, test, e2e)", "a justfile with no gate recipe: CI runs every one, so they are missing");
  rmSync(join(n, "main.go"));
  assert.equal(state(n).ask, "ask: yes (missing: lint, typecheck, test, e2e)", "whatever line 1 says");
  const u = state(tmp("nogit-verdict-"));
  assert.equal(u.state, "unknown");
  assert.equal(u.ask, undefined, "no verdict on unknown");
});

// The refuters' s31/s32 shapes: after the toolchain PR merged, a stack the evidence list misses (Gleam)
// and one it sees (Go) are never asked again.
test("stack-state's verdict after a toolchain landed: Gleam (line 1 `none`) and Go (line 1 `present`) both read `ask: no`", () => {
  const real = "lint:\n    {L}\ntypecheck:\n    {T}\ntest:\n    {U}\ne2e:\n    {E}\n";
  const gleam = shape({ files: ["gleam.toml", "src/app.gleam", "README.md"], commit: false });
  writeFileSync(join(gleam, "justfile"), real.replace("{L}", "gleam format --check").replace("{T}", "gleam check").replace("{U}", "gleam test").replace("{E}", "gleam test"));
  assert.deepEqual([state(gleam).line, state(gleam).ask], ["none", "ask: no (recipes filled)"]);
  const go = shape({ files: ["go.mod", "cmd/main.go"], commit: false });
  writeFileSync(join(go, "justfile"), real.replace("{L}", "go vet ./...").replace("{T}", "go build ./...").replace("{U}", "go test ./...").replace("{E}", "go test ./e2e/..."));
  assert.deepEqual([state(go).line, state(go).ask], ["present (2 files): go.mod, cmd/main.go", "ask: no (recipes filled)"]);
});

test("the ask rule is ONE identical line wherever the agent reads it: justfile, ci.yml, init.md, the stubs WARN, the scaffold TODO", () => {
  for (const f of [["templates", "justfile"], ["templates", ".github", "workflows", "ci.yml"], ["commands", "init.md"]]) {
    const lines = readFileSync(join(PLUGIN, ...f), "utf8").split("\n").filter((l) => l.includes("No stack yet?"));
    assert.equal(lines.length, 1, `${f.join("/")}: exactly one line`);
    assert.equal(lines[0].replace(/^\s*#?\s*/, ""), ASK_LINE, f.join("/"));
  }
  const d = filledProject({ fill: false });
  const r = runCheck({ cwd: d, offline: true, pluginsDir: pluginsDir(INSTALLED) });
  assert.ok(lineOf(r, "stubs").endsWith(ASK_LINE), lineOf(r, "stubs"));
  const fresh = bareRepo();
  const out = spawnSync("bash", [SCAFFOLD], { input: JSON.stringify({ cwd: fresh, source: "startup" }), encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: fresh } });
  assert.ok(out.stdout.includes(ASK_LINE), "the SessionStart TODO carries the same line");
  for (const t of [readFileSync(join(PLUGIN, "commands", "init.md"), "utf8"), readFileSync(join(PLUGIN, "tools", "sweap-setup.mjs"), "utf8"), readFileSync(join(PLUGIN, "hooks", "scaffold.sh"), "utf8")]) assert.ok(!/in practice the first `?\/sweap:roadmap`? plan PR/.test(flatText(t)), "the first PR is no longer the plan PR");
});

// What the agent reads while planning and choosing names no framework, host,
// database, UI kit, test runner, package manager or linter, except where sweap's
// OWN tooling needs one (each exception names its file, the line and why).
// "axe" is not listed: it names the accessibility scan (an engine used from any
// stack), and the a11y gates are written in terms of it.
const BIAS = /\b(React|Next\.js|NextJS|Nuxt|Vue|Svelte|SvelteKit|Angular|SolidJS|Remix|Astro|Express|Fastify|Hono|NestJS|Django|Flask|FastAPI|Rails|Laravel|Spring Boot|Phoenix|TanStack|Vite|Webpack|Expo|Flutter|React Native|Electron|Tauri|Vercel|Netlify|Cloudflare|Fly\.io|Heroku|Railway|AWS|GCP|Azure|Supabase|Firebase|Postgres|PostgreSQL|MySQL|SQLite|MongoDB|Redis|Prisma|Drizzle|Tailwind|shadcn|Radix|MUI|Chakra|Bootstrap|Vitest|vitest|Jest|jest|Mocha|pytest|Playwright|playwright|Cypress|Puppeteer|Selenium|npm|npx|pnpm|Yarn|yarn|Bun|pip|Poetry|cargo|Composer|ESLint|eslint|Biome|biome|Prettier|prettier|Ruff|ruff|mypy|Flake8|Clippy|clippy|gofmt|RuboCop|tsc|Turborepo|turbo|Docker|TypeScript|JavaScript|Python|Rust|Ruby|Kotlin|Golang|setup-node|setup-python)\b/;
const BIAS_EXCEPTIONS = [
  // /sweap:demo and the live arm run only through a Node @playwright/test package: the stack question states it as a fact.
  { file: "commands/roadmap.md", line: "`/sweap:demo` needs a Node `@playwright/test` 1.61", term: "playwright" },
  { file: "commands/roadmap.md", line: "live arm needs a Node `@playwright/test` e2e harness", term: "playwright" },
  // services.up may start a daemon; sweap's own local-services mode drives Docker Desktop.
  { file: "playbook/agentic-loop-playbook.md", line: "daemon/Docker-based", term: "Docker" },
  // The UI loop's own screenshot tools (sweap's capture, not the project's e2e runner).
  { file: "skills/ui-design/SKILL.md", line: "Playwright/webapp-testing tools", term: "Playwright" },
  { file: "skills/ui-design/SKILL.md", line: "Screenshots at Playwright", term: "Playwright" },
  // The explain skill's live page: sweap's own screenshots and recordings.
  { file: "skills/explain/SKILL.md", line: "start a dev server or Playwright only", term: "Playwright" },
  { file: "skills/explain/SKILL.md", line: "Playwright screenshots of today's behaviour", term: "Playwright" },
  { file: "skills/explain/SKILL.md", line: "(a Playwright video or trace)", term: "Playwright" },
];
test("what the agent reads while planning names no tool, beyond sweap's own commented exceptions", () => {
  const tmplFiles = execFileSync("find", [".", "-type", "f"], { cwd: join(PLUGIN, "templates"), encoding: "utf8" }).split("\n").filter(Boolean).map((p) => "templates/" + p.replace(/^\.\//, ""));
  const files = ["commands/roadmap.md", "commands/init.md", "playbook/agentic-loop-playbook.md", "playbook/audit-record.template.md", "skills/milestone-cross-check/SKILL.md", "skills/ui-design/SKILL.md", "skills/explain/SKILL.md", ...tmplFiles];
  const hits = [];
  const used = new Set();
  for (const f of files) {
    readFileSync(join(PLUGIN, f), "utf8").split("\n").forEach((l, i) => {
      for (const m of l.matchAll(new RegExp(BIAS.source, "g"))) {
        const ex = BIAS_EXCEPTIONS.findIndex((e) => e.file === f && l.includes(e.line) && e.term === m[1]);
        if (ex >= 0) used.add(ex); else hits.push(`${f}:${i + 1}: ${m[1]}: ${l.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, []);
  assert.equal(used.size, BIAS_EXCEPTIONS.length, "every exception is still needed (a stale one would hide a future hit)");
});
