import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import vm from "node:vm";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { phoneState, turnOn, turnOff } from "./sweap-phone.mjs";
import { createServer } from "./sweap-board.mjs";
import { renderPage } from "./sweap-board.page.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "sweap-phone-"));
const FILE = [".config", "sweap", "phone"];

test("off, on, off: one private file, a fresh unguessable name each time", () => {
  const home = tmp();
  assert.deepEqual(phoneState(home), { mode: "off" });
  const a = turnOn(home);
  assert.equal(a.mode, "on"); assert.equal(a.server, "https://ntfy.sh");
  assert.match(a.name, /^sweap(-[a-km-np-z2-9]{4}){4}$/);
  assert.equal(readFileSync(join(home, ...FILE), "utf8"), `https://ntfy.sh/${a.name}\n`);
  assert.equal(statSync(join(home, ...FILE)).mode & 0o777, 0o600);
  assert.deepEqual(phoneState(home), a);
  assert.deepEqual(turnOff(home), { mode: "off" });
  assert.equal(existsSync(join(home, ...FILE)), false);
  assert.deepEqual(turnOff(home), { mode: "off" });
  assert.notEqual(turnOn(home).name, a.name);
  rmSync(home, { recursive: true });
});

test("a name from another computer, alone or with its server; a bad one changes nothing", () => {
  const home = tmp();
  assert.equal(turnOn(home, "  other-computer-aaaa-bbbb ").name, "other-computer-aaaa-bbbb");
  const own = turnOn(home, "http://alerts.local:8080/some-long-private-name");
  assert.deepEqual(own, { mode: "on", server: "http://alerts.local:8080", name: "some-long-private-name" });
  for (const bad of ["short", "has spaces in the middle", "file:///etc/passwd", 'https://ntfy.sh/aaaaaaaaaaaaaaaaaa"x', "a".repeat(65), "https://ntfy.sh/", "aaaaaaaaaaaaaaaaaaaa\nurl=x"]) {
    assert.throws(() => turnOn(home, bad), /name/, bad);
  }
  assert.deepEqual(phoneState(home), own);
  rmSync(home, { recursive: true });
});

test("the owner's own command is reported; a file that cannot run is not one", () => {
  const home = tmp(); turnOn(home);
  const own = join(home, ".config", "sweap", "notify");
  writeFileSync(own, "#!/bin/sh\n"); chmodSync(own, 0o644);
  assert.equal(phoneState(home).mode, "on");
  chmodSync(own, 0o755);
  assert.deepEqual(phoneState(home), { mode: "own" });
  rmSync(home, { recursive: true });
});

async function server(opts = {}) {
  const dir = tmp(), home = tmp();
  writeFileSync(join(dir, "CLAUDE.md"), "## sweap config\n"); mkdirSync(join(dir, "roadmap"));
  const srv = createServer({ projectDir: dir, home, git: async () => ({ stdout: "", code: 0 }), gh: async () => ({ stdout: "[]", code: 0 }), audit: async () => ({ stdout: "", code: 0 }), ...opts });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const post = (body, headers = {}) => fetch(`http://127.0.0.1:${port}/phone`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { home, port, post, close: async () => { await new Promise((r) => srv.close(r)); rmSync(dir, { recursive: true }); rmSync(home, { recursive: true }); } };
}

test("the board turns alerts on and off, and says whether a test was sent", async () => {
  const asked = []; let works = true;
  const s = await server({ phoneTest: async (h) => { asked.push(h); return works; } });
  const on = await (await s.post({ action: "on" })).json();
  assert.equal(on.mode, "on");
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${s.port}/phone`)).json(), on);
  assert.deepEqual(await (await s.post({ action: "test" })).json(), { sent: true });
  works = false;
  assert.deepEqual(await (await s.post({ action: "test" })).json(), { sent: false });
  assert.deepEqual(asked, [s.home, s.home]);
  const bad = await s.post({ action: "on", name: "short" });
  assert.equal(bad.status, 400); assert.match((await bad.json()).error, /too short/);
  assert.equal((await s.post({ action: "nope" })).status, 400);
  assert.equal((await s.post(null)).status, 400);
  assert.deepEqual(await (await s.post({ action: "off" })).json(), { mode: "off" });
  // The name is a secret, and the board's state is not.
  await s.post({ action: "on" });
  const state = await (await fetch(`http://127.0.0.1:${s.port}/state.json`)).text();
  assert.ok(!state.includes(phoneState(s.home).name));
  await s.close();
});

test("another site can neither read the alert name nor change the setting", async () => {
  const s = await server(); const on = turnOn(s.home);
  const viaHost = (method) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: "/phone", method, headers: { host: "evil.example" } }, (res) => { let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve([res.statusCode, b])); });
    req.on("error", reject); req.end(method === "POST" ? '{"action":"off"}' : undefined);
  });
  for (const m of ["GET", "POST"]) { const [code, body] = await viaHost(m); assert.equal(code, 403); assert.ok(!body.includes(on.name)); }
  for (const origin of ["https://evil.example", "null"]) assert.equal((await s.post({ action: "off" }, { origin })).status, 403);
  assert.deepEqual(phoneState(s.home), on);
  await s.close();
});

// The page's real script against a small DOM and a pretend server.
async function page(first) {
  const els = new Map(), calls = [], answers = { first };
  const el = (id) => { if (!els.has(id)) els.set(id, { innerHTML: "", textContent: "", className: "", value: "", l: {}, addEventListener(t, f) { this.l[t] = f; } }); return els.get(id); };
  const ctx = { document: { getElementById: el }, navigator: {}, console, setInterval: () => 0, setTimeout: () => 0,
    fetch: async (url, o) => { if (url !== "/phone") throw new Error("offline"); const b = o && o.body ? JSON.parse(o.body) : null; if (b) calls.push(b); const a = b ? answers.next : answers.first; return { ok: !a.error, status: a.error ? 400 : 200, json: async () => a }; } };
  vm.createContext(ctx); vm.runInContext(renderPage().match(/<script>([\s\S]*?)<\/script>/)[1], ctx);
  const settle = () => new Promise((r) => setImmediate(r)); await settle();
  const click = async (phone, next, data = {}) => { answers.next = next; const btn = { dataset: { phone, ...data } }; btn.closest = () => btn; await el("phone").l.click({ target: btn }); await settle(); };
  return { el, calls, click };
}

test("the card is an offer when off, setup steps when on, and gives way to their own command", async () => {
  const p = await page({ mode: "off" });
  assert.match(p.el("phone").innerHTML, /Phone alerts \(optional\)/);
  assert.match(p.el("phone").innerHTML, /Turn on phone alerts/);
  await p.click("on", { mode: "on", server: "https://ntfy.sh", name: "sweap-<b>" });
  assert.deepEqual(p.calls, [{ action: "on", name: "" }]);
  assert.match(p.el("phone").innerHTML, /<details open>/);
  assert.match(p.el("phone").innerHTML, /sweap-&lt;b&gt;/);
  assert.doesNotMatch(p.el("phone").innerHTML, /another server/);
  await p.click("test", { sent: true }); assert.match(p.el("phone-msg").textContent, /^Sent\./);
  await p.click("test", { sent: false }); assert.match(p.el("phone-msg").textContent, /^Not sent/); assert.equal(p.el("phone-msg").className, "bad");
  await p.click("off", { mode: "off" }); assert.match(p.el("phone").innerHTML, /Turn on phone alerts/);
  await p.click("join", {}); assert.equal(p.calls.length, 4, "an empty name is not sent");
  p.el("phone-name").value = "short"; await p.click("join", { error: "too short" });
  assert.equal(p.el("phone-msg").textContent, "too short"); assert.match(p.el("phone").innerHTML, /Turn on phone alerts/);

  const later = await page({ mode: "on", server: "https://alerts.example", name: "n" });
  assert.match(later.el("phone").innerHTML, /<details><summary>Phone setup/); assert.match(later.el("phone").innerHTML, /another server/);
  const own = await page({ mode: "own" });
  assert.match(own.el("phone").innerHTML, /your own command/); assert.doesNotMatch(own.el("phone").innerHTML, /<button/);
});
