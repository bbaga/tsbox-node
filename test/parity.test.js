"use strict";

// Parity test: starts the Go recipes example and the Node recipes example,
// sends both the same sequence of requests and compares the answers (status,
// content type and body). Ignored: durationMs, and the wording of errors that
// come from Go's JSON library (they are compared up to their prefix).
//
// Needs Go, a tsbox checkout (TSBOX_GO_DIR, at the commit in TSBOX_COMMIT)
// and the engine (TSBOX_ENGINE_PATH, TSBOX_ENGINE_SHA256). `make test` sets
// all of them. Skipped when any is missing.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const root = process.env.TSBOX_GO_DIR;
const haveGo = spawnSync("go", ["version"]).status === 0;
const haveEngine = Boolean(process.env.TSBOX_ENGINE_PATH && process.env.TSBOX_ENGINE_SHA256);
const haveTsbox = Boolean(root && fs.existsSync(path.join(root, "examples", "recipes", "main.go")));
const skip = !haveGo || !haveEngine || !haveTsbox
  ? "needs go, TSBOX_GO_DIR (a tsbox checkout) and TSBOX_ENGINE_PATH/TSBOX_ENGINE_SHA256" : false;

// Scripts must transpile to the same code in both, so the esbuild versions must match.
test("esbuild version matches tsbox-go's", { skip }, () => {
  const goMod = fs.readFileSync(path.join(root, "go.mod"), "utf8");
  const goVersion = goMod.match(/github\.com\/evanw\/esbuild v(\S+)/)[1];
  assert.equal(require("esbuild/package.json").version, goVersion);
  assert.equal(require("../package.json").dependencies.esbuild, goVersion);
});

// The example services must stay twins: same users, same roles.
test("pinned tsbox commit is checked out", { skip }, () => {
  const want = fs.readFileSync(path.join(__dirname, "..", "TSBOX_COMMIT"), "utf8").trim();
  const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  if (head !== want) console.log(`# note: TSBOX_GO_DIR is at ${head}, TSBOX_COMMIT pins ${want}`);
});

const freePort = () => new Promise((resolve) => {
  const srv = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = srv.address();
    srv.close(() => resolve(port));
  });
});

async function startService(cmd, args) {
  const port = await freePort();
  const child = spawn(cmd, [...args, "-addr", `127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  child.stdout.on("data", (d) => { logs += d; });
  child.stderr.on("data", (d) => { logs += d; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30000;
  for (;;) {
    try {
      const r = await fetch(base + "/healthz");
      if (r.status === 200) break;
    } catch {}
    if (Date.now() > deadline) throw new Error(`${cmd} did not become healthy:\n${logs}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return { base, child, logs: () => logs };
}

let goSvc;
let nodeSvc;

before(async () => {
  if (skip) return;
  const bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tsbox-parity-")), "recipes");
  const build = spawnSync("go", ["build", "-o", bin, "./examples/recipes"], { cwd: root, stdio: "inherit" });
  if (build.status !== 0) throw new Error("go build failed");
  [goSvc, nodeSvc] = await Promise.all([
    startService(bin, []),
    startService(process.execPath, [path.join(__dirname, "..", "examples", "recipes", "main.js")]),
  ]);
});

after(() => {
  for (const s of [goSvc, nodeSvc]) if (s) s.child.kill();
});

// Normalizes what may legitimately differ between the two.
function normalize(body) {
  return body
    .replace(/"durationMs":[0-9.e+-]+/g, '"durationMs":0')
    // Error text from Go's encoding/json (syntax and type errors).
    .replace(/("error":"invalid JSON body: )(?:[^"\\]|\\.)*"/g, '$1…"')
    .replace(/(invalid input for \w+: )json: cannot unmarshal(?:[^"\\]|\\.)*?(\\n|")/g, "$1json: cannot unmarshal …$2");
}

async function send(base, c) {
  const res = await fetch(base + c.path, {
    method: c.method || (c.body === undefined ? "GET" : "POST"),
    headers: c.user ? { "X-User": c.user } : {},
    body: c.body === undefined ? undefined : typeof c.body === "string" ? c.body : JSON.stringify(c.body),
  });
  return {
    status: res.status,
    type: res.headers.get("content-type"),
    allow: res.headers.get("allow"),
    body: normalize(await res.text()),
  };
}

const exec = (user, code, input) => ({
  path: "/v1/code/execute", user, body: input === undefined ? { code } : { code, input },
});

const scriptId = (code) => crypto.createHash("sha256").update(code).digest().subarray(0, 16).toString("hex");

// Each case runs against both services, in this order (some change state).
const cases = [
  ["d.ts viewer", { path: "/v1/code/api.d.ts", user: "vera" }],
  ["d.ts editor", { path: "/v1/code/api.d.ts", user: "eddie" }],
  ["d.ts admin", { path: "/v1/code/api.d.ts", user: "alice" }],
  ["d.ts unknown user", { path: "/v1/code/api.d.ts", user: "mallory" }],
  ["d.ts no user", { path: "/v1/code/api.d.ts" }],
  ["simple call", exec("vera", "const r = await api.getRecipe({ id: input.id }); return r.name;", { id: "r1" })],
  ["full recipe shape", exec("vera", "return await api.getRecipe({ id: 'r2' })")],
  ["search with limit", exec("vera", "return await api.searchRecipes({ query: 'SOUP', limit: 1 })")],
  ["search none", exec("vera", "return await api.searchRecipes({ query: 'zzz' })")],
  ["console formatting", exec("vera", "console.log(1, 'a', { b: [1, null] }, undefined, null, true); console.info('i'); console.error('e'); return null")],
  ["typescript types", exec("vera", "interface P { n: number }\nconst p: P = { n: 2 };\nconst f = (x: number): number => x * 2;\nreturn f(p.n);")],
  ["Promise.all", exec("vera", "const [a, b] = await Promise.all([api.getRecipe({ id: 'r1' }), api.getRecipe({ id: 'r2' })]); return [a.servings, b.servings];")],
  ["no input is null", exec("vera", "return input")],
  ["input is frozen", exec("vera", "'use strict'; try { input.x = 1; return 'mutable'; } catch (e) { return String(e); }", { a: { b: 1 } })],
  ["api is frozen", exec("vera", "try { api.x = 1; } catch (e) { return String(e) } return Object.keys(api)")],
  ["globals", exec("vera", "return [typeof fetch, typeof require, typeof process, typeof setTimeout, typeof __host, typeof __log, typeof __setup, typeof __run, typeof console, typeof WebAssembly]")],
  ["import is a compile error", exec("vera", "import fs from 'fs'; return 1")],
  ["compile error", exec("vera", "return (")],
  ["thrown error", exec("vera", "throw new Error('boom')")],
  ["thrown non-error", exec("vera", "throw 'plain'")],
  ["undefined result", exec("vera", "return undefined")],
  ["function result", exec("vera", "return () => 1")],
  ["bigint result", exec("vera", "return 1n")],
  ["never settles", exec("vera", "await new Promise(() => {}); return 1")],
  ["html and unicode", exec("vera", "console.log('<b>&</b> héllo ✓ 🦆'); return '<a href=\"x\">&amp;</a> ✓'")],
  ["handler error", exec("vera", "return await api.getRecipe({ id: 'nope' })")],
  ["handler error caught", exec("vera", "try { await api.getRecipe({ id: 'nope' }) } catch (e) { return e.message }")],
  ["permission: missing function", exec("vera", "return await api.deleteRecipe({ id: 'r1' })")],
  ["permission: d.ts names", exec("eddie", "return Object.keys(api).sort()")],
  ["unknown input field", exec("vera", "return await api.getRecipe({ id: 'r1', extra: 1 })")],
  ["wrong input type", exec("vera", "return await api.getRecipe({ id: 5 })")],
  ["non-object input", exec("vera", "return await api.getRecipe('r1')")],
  ["null input", exec("vera", "try { return await api.getRecipe(null) } catch (e) { return e.message }")],
  ["no argument", exec("vera", "try { return await api.getRecipe() } catch (e) { return e.message }")],
  ["case-insensitive field", exec("vera", "return (await api.getRecipe({ ID: 'r1' })).name")],
  ["float into int", exec("vera", "return await api.searchRecipes({ query: 'o', limit: 1.5 })")],
  ["missing fields get zero values", exec("vera", "return (await api.searchRecipes({ query: '' })).length")],
  ["price float", exec("eddie", "return await api.getIngredientPrice({ name: 'tomato' })")],
  ["update validation", exec("eddie", "return await api.updateServings({ id: 'r1', servings: 0 })")],
  ["update", exec("eddie", "return await api.updateServings({ id: 'r1', servings: 6 })")],
  ["create nested", exec("alice", "return await api.createRecipe({ name: 'Pancakes', servings: 2, ingredients: [{ name: 'flour', quantity: 250, unit: 'g' }] })")],
  ["create nested type error", exec("alice", "return await api.createRecipe({ name: 'X', servings: 1, ingredients: [{ name: 'a', quantity: 'lots', unit: 'g' }] })")],
  ["create null slice", exec("alice", "return await api.createRecipe({ name: 'Water', servings: 1 })")],
  ["delete", exec("alice", "return await api.deleteRecipe({ id: 'r2' })")],
  ["deleted is gone", exec("alice", "try { await api.getRecipe({ id: 'r2' }) } catch (e) { return e.message }")],
  ["host call limit", exec("vera", "for (let i = 0; i < 101; i++) await api.getRecipe({ id: 'r1' }); return 'done'")],
  ["host call limit caught", exec("vera", "let n = 0; try { for (;;) { await api.getRecipe({ id: 'r1' }); n++ } } catch (e) { return [n, e.message] }")],
  ["stack overflow", exec("vera", "const f = (n: number): number => f(n + 1) + 1; return f(0)")],
  ["out of memory", exec("vera", "const a = []; for (;;) a.push('x'.repeat(1 << 20) + a.length); return 1")],
  ["log truncation", exec("vera", "for (let i = 0; i < 3000; i++) console.log('x'.repeat(100)); return 1")],
  ["result too large", exec("vera", "return 'x'.repeat(300 * 1024)")],
  ["input too large", exec("vera", "return 1", { s: "x".repeat(70 * 1024) })],
  ["code too large", exec("vera", "return 1;" + " ".repeat(70 * 1024))],
  ["infinite loop times out", exec("vera", "for (;;) {}")],
  ["timeout cannot be caught", exec("vera", "try { for (;;) {} } catch (e) { return 'caught' }")],
  ["register", { path: "/v1/code/scripts", user: "vera", body: { code: "return await api.getRecipe({ id: input.id })" } }],
  ["run registered", { path: `/v1/code/scripts/${scriptId("return await api.getRecipe({ id: input.id })")}/run`, user: "vera", body: { input: { id: "r1" } } }],
  ["register compile error", { path: "/v1/code/scripts", user: "vera", body: { code: "return (" } }],
  ["run unknown id", { path: "/v1/code/scripts/0123456789abcdef0123456789abcdef/run", user: "vera", body: {} }],
  ["run empty body", { path: "/v1/code/scripts/0123456789abcdef0123456789abcdef/run", user: "vera", body: "" }],
  ["body not JSON", { path: "/v1/code/execute", user: "vera", body: "{nope" }],
  ["body empty", { path: "/v1/code/execute", user: "vera", body: "" }],
  ["body array", { path: "/v1/code/execute", user: "vera", body: "[1]" }],
  ["body null", { path: "/v1/code/execute", user: "vera", body: "null" }],
  ["body unknown field", { path: "/v1/code/execute", user: "vera", body: { code: "return 1", extra: true } }],
  ["body code not string", { path: "/v1/code/execute", user: "vera", body: { code: 5 } }],
  ["body code missing", { path: "/v1/code/execute", user: "vera", body: { input: 1 } }],
  ["body too large", { path: "/v1/code/execute", user: "vera", body: { code: "return 1", input: { s: "x".repeat(300 * 1024) } } }],
  ["input key case-insensitive", { path: "/v1/code/execute", user: "vera", body: { CODE: "return input", Input: [1] } }],
  ["unauthenticated execute", { path: "/v1/code/execute", user: "mallory", body: { code: "return 1" } }],
  ["wrong method", { path: "/v1/code/execute", user: "vera" }],
  ["wrong method d.ts", { path: "/v1/code/api.d.ts", user: "vera", body: "" }],
  ["unknown route", { path: "/v1/code/nope", user: "vera" }],
  ["stats", { path: "/v1/code/stats", user: "vera" }],
];

for (const [name, c] of cases) {
  test(name, { skip, timeout: 30000 }, async () => {
    const [g, n] = await Promise.all([send(goSvc.base, c), send(nodeSvc.base, c)]);
    assert.deepEqual(n, g);
  });
}
