// schema-size.test.mjs — every schema a workflow hands to agent() stays under
// Claude Code's cap. From 2027-02-16 a Workflow agent() whose schema is over
// 4,096 characters, "excluding descriptions", resolves to null in auto mode
// (code.claude.com/docs/en/workflows, the note under agent() schema). That
// stops a run or a product check with a reason that names no cause, so the
// bound is checked here.
//
// Run: node --test plugin/workflows/schema-size.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS = readdirSync(HERE).filter((f) => f.endsWith(".js")).sort();
const CAP = 4096;

// The cap counts the schema without its descriptions. How Claude Code
// serialises it is not documented (2.1.358 has no such check yet), so measure
// the larger reading: pretty-printed with a 2-space indent. Compact JSON is
// about half that, which is the margin.
const stripDescriptions = (v) =>
  Array.isArray(v) ? v.map(stripDescriptions)
  : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !(k === "description" && typeof x === "string")).map(([k, x]) => [k, stripDescriptions(x)]))
    : v;
export const measure = (schema) => JSON.stringify(stripDescriptions(schema), null, 2).length;

// The text of `const NAME = <literal>` (at the start of a line, indented or
// not) up to the bracket that closes it.
const literalOf = (src, name) => {
  const m = new RegExp(`^\\s*const ${name} = `, "m").exec(src);
  if (!m) return null;
  let i = m.index + m[0].length, depth = 0;
  const start = i;
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"' || c === "`") { const q = c; i++; while (src[i] !== q) { if (src[i] === "\\") i++; i++; } continue; }
    if (c === "{" || c === "[") depth++;
    if (c === "}" || c === "]") { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  return null;
};

// Evaluate a schema constant, resolving the constants it refers to.
const resolve = (src, name, seen = {}) => {
  if (name in seen) return seen[name];
  const text = literalOf(src, name);
  assert.ok(text, `no \`const ${name} = {…}\` at the start of a line to measure`);
  for (let tries = 0; tries < 20; tries++) {
    try {
      const names = Object.keys(seen);
      seen[name] = new Function(...names, `return (${text})`)(...names.map((n) => seen[n]));
      return seen[name];
    } catch (e) {
      const dep = /^(\w+) is not defined$/.exec(e.message)?.[1];
      if (!dep) throw e;
      resolve(src, dep, seen);
    }
  }
  throw new Error(`could not resolve ${name}`);
};

// Every schema each workflow passes: `schema: NAME`. `arm.schema` reads the
// ARMS table, whose own `schema: NAME` entries are matched here too. Any other
// shape (`{ schema }`, `schema: A || B`, a ternary, a quoted key) is reported,
// so nothing reaches agent() unmeasured.
const schemasOf = (src) => {
  const refs = [...src.matchAll(/['"]?\bschema['"]?\s*:\s*([^,}\n]+)/g)].map((m) => m[1].trim());
  const shorthand = [...src.matchAll(/[{,]\s*schema\s*(?=[,}])/g)].map(() => "{ schema } shorthand");
  const named = refs.filter((r) => r !== "arm.schema");
  return { refs, named: [...new Set([...named, ...shorthand])] };
};
const declarations = (src, name) => (src.match(new RegExp(`^\\s*const ${name} = `, "gm")) || []).length;

for (const file of WORKFLOWS) {
  const src = readFileSync(join(HERE, file), "utf8");
  const { refs, named } = schemasOf(src);

  test(`${file}: every schema is a named constant, so this test can measure it`, () => {
    assert.ok(refs.length > 0, "found no schema at all: the pattern no longer matches this file");
    for (const r of named) assert.match(r, /^[A-Z][A-Z0-9_]*$/, `schema: ${r} — an inline or computed schema is not measured here; make it a named const`);
  });

  test(`${file}: each schema name is declared once, so the one measured is the one passed`, () => {
    for (const r of named.filter((n) => /^[A-Z][A-Z0-9_]*$/.test(n))) assert.equal(declarations(src, r), 1, `const ${r} is declared ${declarations(src, r)} times`);
  });

  for (const name of named.filter((n) => /^[A-Z][A-Z0-9_]*$/.test(n))) {
    test(`${file}: ${name} is under the ${CAP}-character cap`, () => {
      const size = measure(resolve(src, name));
      assert.ok(size < CAP, `${name} measures ${size} (descriptions stripped, pretty-printed), over the ${CAP} cap: derive a field in code instead of asking for it, or split the call`);
    });
  }
}

test("the measure strips descriptions and counts the rest", () => {
  const s = { type: "object", properties: { a: { type: "string", description: "x".repeat(9000) }, description: { type: "string" } } };
  const m = measure(s);
  assert.ok(m < 200, `descriptions should not count (got ${m})`);
  assert.ok(m > measure({ type: "object", properties: { a: { type: "string" } } }), "a property named description is still counted");
});
