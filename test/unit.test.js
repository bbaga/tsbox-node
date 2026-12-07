"use strict";

// Unit tests of the pure logic; no engine needed. Ported from tsbox-go's unit_test.go.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const tsbox = require("../lib");
const { LRU } = require("../lib/lru");
const { decode, encode } = require("../lib/types");
const { loadEngine, capMemory } = require("../lib/engine");
const { transpile, preludeRun } = require("../lib/sandbox");

const { t } = tsbox;

test("LRU evicts least recently used by bytes", () => {
  const c = new LRU(30);
  c.add("a", "1234567890"); // 11 bytes
  c.add("b", "1234567890");
  c.get("a"); // b is now the oldest
  c.add("c", "1234567890");
  assert.equal(c.get("b"), undefined);
  assert.equal(c.get("a"), "1234567890");
  assert.deepEqual(c.stats(), { entries: 2, bytes: 22 });
});

test("LRU rejects oversized entries and dedupes", () => {
  const c = new LRU(10);
  assert.equal(c.add("k", "x".repeat(20)), false);
  assert.equal(c.add("k", "v"), true);
  assert.equal(c.add("k", "v"), true);
  assert.deepEqual(c.stats(), { entries: 1, bytes: 2 });
});

test("permission sets and wildcards", () => {
  const p = new tsbox.PermissionSet(["recipes:read", "prices:*"]);
  assert.ok(p.has("recipes:read"));
  assert.ok(!p.has("recipes:write"));
  assert.ok(p.has("prices:read"));
  assert.ok(new tsbox.PermissionSet(["*"]).has("anything:at-all"));
});

test("policy resolve and validate", () => {
  const reg = tsbox.newRegistry();
  const io = { input: t.object({}), output: t.bool() };
  tsbox.register(reg, { name: "a", requires: "recipes:read", ...io }, async () => true);
  const perms = tsbox.resolve({ v: ["recipes:read"], e: ["prices:read"] }, { id: "x", roles: ["v", "unknown"] });
  assert.ok(perms.has("recipes:read"));
  assert.ok(!perms.has("prices:read"));
  tsbox.validatePolicy({ v: ["recipes:read", "recipes:*", "*"] }, reg);
  assert.throws(() => tsbox.validatePolicy({ v: ["recipe:read"] }, reg), /role "v" grants "recipe:read", which no function requires/);
});

test("register validates the spec", () => {
  const reg = tsbox.newRegistry();
  const io = { input: t.object({}), output: t.bool() };
  assert.throws(() => tsbox.register(reg, { name: "bad name", requires: "x:y", ...io }, async () => true), /invalid function name/);
  assert.throws(() => tsbox.register(reg, { name: "f", ...io }, async () => true), /must declare a required permission/);
  tsbox.register(reg, { name: "f", requires: "x:y", ...io }, async () => true);
  assert.throws(() => tsbox.register(reg, { name: "f", requires: "x:y", ...io }, async () => true), /duplicate function "f"/);
});

test("host function input decoding follows Go's rules", async () => {
  const reg = tsbox.newRegistry();
  const In = t.struct("In", { name: t.string(), n: { type: t.int(), optional: true }, tags: t.array(t.string()), when: t.nullable(t.time()) });
  tsbox.register(reg, { name: "f", requires: "x:y", input: In, output: In }, async (ctx, input) => input);
  const f = reg.funcs.get("f");
  // Missing fields get zero values; case-insensitive names; nil slice -> null; omitempty drops 0.
  assert.equal(await f.call({}, '{"NAME":"a"}'), '{"name":"a","tags":null,"when":null}');
  assert.equal(await f.call({}, "null"), '{"name":"","tags":null,"when":null}');
  assert.equal(await f.call({}, '{"name":"a","n":3,"tags":[],"when":"2030-01-02T03:04:05Z"}'),
    '{"name":"a","n":3,"tags":[],"when":"2030-01-02T03:04:05Z"}');
  await assert.rejects(f.call({}, '{"name":"a","x":1}'), { message: 'invalid input for f: json: unknown field "x"' });
  await assert.rejects(f.call({}, '{"name":1}'), { message: "invalid input for f: json: cannot unmarshal number into Go struct field In.name of type string" });
  await assert.rejects(f.call({}, '{"n":1.5}'), { message: "invalid input for f: json: cannot unmarshal number 1.5 into Go struct field In.n of type int" });
  await assert.rejects(f.call({}, '"x"'), { message: "invalid input for f: json: cannot unmarshal string into Go value of type In" });
});

test("encode keeps declared order and shapes values", () => {
  const T = t.struct("T", { b: t.int(), a: { type: t.string(), optional: true }, m: t.map(t.int()), raw: t.bytes() });
  assert.equal(encode(T, { a: "", m: { z: 1, a: 2 }, b: 7, extra: 1, raw: Buffer.from("hi") }), '{"b":7,"m":{"a":2,"z":1},"raw":"aGk="}');
  assert.throws(() => encode(T, { b: "7" }), /expected int/);
  assert.deepEqual(decode(T, { b: 1, raw: "aGk=" }).raw, Buffer.from("hi"));
});

test("declarations", () => {
  const reg = tsbox.newRegistry();
  const Item = t.struct("Item", {
    id: t.int(),
    note: { type: t.nullable(t.string()), optional: true, doc: "free text" },
    at: t.time(),
    tags: t.array(t.nullable(t.string())),
    data: t.bytes(),
    inner: t.object({ x: t.number() }),
    parent: t.nullable(t.struct("Item2", { id: t.int() })),
  });
  tsbox.register(reg, { name: "get", requires: "x:y", doc: "Get an item. Not a */ comment end.", input: t.object({ id: t.int() }), output: Item }, async () => ({}));
  tsbox.register(reg, { name: "all", requires: "x:y", input: t.object({}), output: t.map(t.array(Item)) }, async () => ({}));
  assert.equal(reg.declarations(reg.allowed(new tsbox.PermissionSet(["*"]))), `interface Item {
  id: number;
  /** free text */
  note?: string | null;
  at: string /* RFC 3339 */;
  tags: (string | null)[];
  data: string /* base64 */;
  inner: {
  x: number;
};
  parent: Item2 | null;
}

interface Item2 {
  id: number;
}

declare const api: {
  all(input: {
}): Promise<Record<string, Item[]>>;
  /** Get an item. Not a * / comment end. */
  get(input: {
  id: number;
}): Promise<Item>;
};
`);
});

test("engine sources and hash verification", () => {
  const bin = Buffer.from("not really an engine");
  const sum = crypto.createHash("sha256").update(bin).digest("hex");
  const saved = { path: process.env.TSBOX_ENGINE_PATH, sum: process.env.TSBOX_ENGINE_SHA256 };
  delete process.env.TSBOX_ENGINE_PATH;
  delete process.env.TSBOX_ENGINE_SHA256;
  try {
    assert.throws(() => loadEngine({}), /no engine configured: set config.enginePath, config.engine or TSBOX_ENGINE_PATH/);
    assert.throws(() => loadEngine({ enginePath: "/nonexistent/engine.wasm" }), /reading engine from config.enginePath/);
    assert.throws(() => loadEngine({ engine: bin }), new RegExp(`no expected engine hash; .* ${sum} if you trust this file`));
  } finally {
    if (saved.path !== undefined) process.env.TSBOX_ENGINE_PATH = saved.path;
    if (saved.sum !== undefined) process.env.TSBOX_ENGINE_SHA256 = saved.sum;
  }
  assert.throws(() => loadEngine({ engine: bin, engineSHA256: "00" }), /has sha256 .* want 00/);
  assert.deepEqual(loadEngine({ engine: bin, engineSHA256: sum.toUpperCase() }), bin);
});

test("memory cap is written into the module", () => {
  // (module (memory 2) (export "memory" (memory 0)))
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 0, 2, 7, 10, 1, 6, 109, 101, 109, 111, 114, 121, 2, 0]);
  const capped = capMemory(wasm, 300);
  const inst = new WebAssembly.Instance(new WebAssembly.Module(capped));
  const mem = inst.exports.memory;
  assert.equal(mem.buffer.byteLength, 2 * 65536);
  mem.grow(298);
  assert.throws(() => mem.grow(1), RangeError);
  assert.throws(() => capMemory(wasm, 1), /needs 2 memory pages/);
});

test("transpile strips types and reports compile errors with positions", () => {
  assert.equal(transpile("const x: number = 1; return x"), "__run(async () => {\n  const x = 1;\n  return x;\n});\n");
  assert.throws(() => transpile("return ("), /^Error: compile error: line 2:0: Unexpected "}"/);
});

test("preludeRun embeds names and input as data", () => {
  assert.equal(preludeRun(["a", "b"], '{"x":"\\"); evil()"}'), '__setup(["a","b"], "{\\"x\\":\\"\\\\\\"); evil()\\"}");');
  assert.equal(preludeRun(null, "null"), '__setup([], "null");');
});
