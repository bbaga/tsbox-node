"use strict";

// End-to-end tests of the sandbox, ported from tsbox-go's sandbox_e2e_test.go.
// They need the engine: TSBOX_ENGINE_PATH and TSBOX_ENGINE_SHA256.

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const tsbox = require("../lib");

const { t } = tsbox;
const skip = process.env.TSBOX_ENGINE_PATH && process.env.TSBOX_ENGINE_SHA256 ? false : "needs TSBOX_ENGINE_PATH and TSBOX_ENGINE_SHA256";
const open = [];
after(() => Promise.all(open.map((sb) => sb.close())));

const EchoIn = t.struct("echoIn", { msg: t.string() });
const EchoOut = t.struct("echoOut", { msg: t.string() });

async function testSandbox(mutate = {}) {
  const reg = tsbox.newRegistry();
  tsbox.register(reg, { name: "echo", requires: "things:read", doc: "echo", input: EchoIn, output: EchoOut },
    async (ctx, input) => ({ msg: `${input.msg} from ${tsbox.principalFrom(ctx).id}` }));
  tsbox.register(reg, { name: "getRow", requires: "things:read", doc: "fetch a row by id", input: t.object({ id: t.int() }), output: t.map(t.any()) },
    async (ctx, input) => {
      if (input.id < 1 || input.id > 3) throw new Error(`row ${input.id} not found`);
      return { id: input.id, name: `row-${input.id}` };
    });
  tsbox.register(reg, { name: "nuke", requires: "things:delete", input: EchoIn, output: EchoOut }, async () => ({ msg: "nuked" }));
  const sb = await tsbox.newSandbox(reg, { viewer: ["things:read"], admin: ["*"] }, { timeoutMs: 1000, ...mutate });
  open.push(sb);
  return sb;
}

const viewer = { id: "v", roles: ["viewer"] };
const admin = { id: "a", roles: ["admin"] };
const nobody = { id: "n", roles: [] };

test("TypeScript and host calls", { skip }, async () => {
  const sb = await testSandbox();
  const r = await sb.execute(viewer, "const m: string = (await api.echo({ msg: 'hi' })).msg; return m", undefined);
  assert.equal(r.result, "hi from v");
  assert.equal(r.hostCalls, 1);
});

test("RBAC: only granted functions exist, and the host re-checks", { skip }, async () => {
  const sb = await testSandbox();
  assert.deepEqual((await sb.execute(viewer, "return Object.keys(api).sort()")).result, ["echo", "getRow"]);
  assert.deepEqual((await sb.execute(nobody, "return Object.keys(api)")).result, []);
  assert.match((await sb.execute(viewer, "return await api.nuke({ msg: '' })")).error, /not a function/);
  assert.equal((await sb.execute(admin, "return (await api.nuke({ msg: '' })).msg")).result, "nuked");
  assert.match(sb.declarations(viewer), /getRow\(input: \{\n  id: number;\n\}\): Promise<Record<string, unknown>>;/);
  assert.doesNotMatch(sb.declarations(viewer), /nuke/);
});

test("one prepared script, different roles", { skip }, async () => {
  const sb = await testSandbox();
  const id = sb.prepare("return Object.keys(api).length");
  assert.equal((await sb.run(viewer, id)).result, 2);
  assert.equal((await sb.run(admin, id)).result, 3);
});

test("fixed clock", { skip }, async () => {
  const ts = new Date(Date.UTC(2030, 0, 2, 3, 4, 5));
  const sb = await testSandbox({ now: tsbox.fixedClock(ts) });
  const r = await sb.execute(admin, "return [Date.now(), new Date().toISOString()]");
  assert.deepEqual(r.result, [ts.getTime(), "2030-01-02T03:04:05.000Z"]);
});

test("console formatting", { skip }, async () => {
  const sb = await testSandbox();
  const r = await sb.execute(admin, 'console.log("a", 1, {b: [2]}, null, undefined); console.error("e"); return 1');
  assert.equal(r.logs, 'a 1 {"b":[2]} null undefined\ne\n');
});

test("memory limit", { skip }, async () => {
  const sb = await testSandbox({ memoryLimit: 16 << 20 });
  const r = await sb.execute(admin, "const a = []; for (;;) a.push(new Array(1e5).fill(a.length)); return 1");
  assert.match(r.error, /out of memory/);
});

test("no state leaks between runs", { skip }, async () => {
  const sb = await testSandbox();
  await sb.execute(admin, "(globalThis as any).leak = 1; return 1");
  assert.equal((await sb.execute(admin, "return typeof (globalThis as any).leak")).result, "undefined");
});

test("caller cancellation", { skip }, async () => {
  const sb = await testSandbox({ timeoutMs: 10000 });
  const start = Date.now();
  const r = await sb.execute(admin, "while (true) {}", undefined, { signal: AbortSignal.timeout(200) });
  assert.equal(r.error, "execution timed out");
  assert.ok(Date.now() - start < 2000);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  assert.equal((await sb.execute(admin, "while (true) {}", undefined, { signal: ac.signal })).error, "execution cancelled");
});

test("concurrent runs are isolated", { skip }, async () => {
  const sb = await testSandbox();
  const id = sb.prepare("(globalThis as any).seen = ((globalThis as any).seen ?? 0) + 1; await api.getRow({ id: input.id }); return [(globalThis as any).seen, input.id];");
  const runs = Array.from({ length: 50 }, (_, i) => {
    const n = (i % 3) + 1;
    return sb.run(viewer, id, JSON.stringify({ id: n })).then((r) => assert.deepEqual(r.result, [1, n], r.error));
  });
  await Promise.all(runs);
});

test("cache byte budget", { skip }, async () => {
  const sb = await testSandbox({ maxCacheBytes: 4 << 10 });
  const ids = [];
  for (let i = 0; i < 50; i++) ids.push(sb.prepare(`return ${i} + ${JSON.stringify("x".repeat(200))}.length`));
  const { entries, bytes } = sb.cacheStats();
  assert.ok(bytes <= 4 << 10 && entries > 0 && entries < 50, `${entries} entries, ${bytes} bytes`);
  const oldest = await sb.run(viewer, ids[0]);
  assert.match(oldest.error, /unknown script/);
  assert.ok(tsbox.isUnknownScript(oldest));
  assert.equal((await sb.run(viewer, ids[49])).result, 249);
  assert.throws(() => sb.prepare("return '" + "y".repeat(5000) + "'"), /too large for the cache/);
});

test("handlers see the caller's context and the principal", { skip }, async () => {
  const reg = tsbox.newRegistry();
  tsbox.register(reg, { name: "whoami", requires: "me:read", input: t.object({}), output: t.map(t.string()) },
    async (ctx) => ({ user: tsbox.principalFrom(ctx).id, tenant: ctx.caller.tenant }));
  const sb = await tsbox.newSandbox(reg, { user: ["me:read"] });
  open.push(sb);
  const r = await sb.execute({ id: "u1", roles: ["user"] }, "return await api.whoami({})", undefined, { context: { tenant: "acme" } });
  assert.deepEqual(r.result, { tenant: "acme", user: "u1" });
});

// ---- Handlers that outlive the deadline ----

async function hangSandbox(mutate = {}) {
  let release;
  const released = new Promise((r) => { release = r; });
  const reg = tsbox.newRegistry();
  const none = t.object({});
  tsbox.register(reg, { name: "hang", requires: "x:read", input: none, output: t.int() }, async () => { await released; return 1; });
  tsbox.register(reg, { name: "polite", requires: "x:read", input: none, output: t.int() },
    (ctx) => new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))));
  tsbox.register(reg, { name: "fast", requires: "x:read", input: none, output: t.int() }, async () => 2);
  const sb = await tsbox.newSandbox(reg, { r: ["x:read"] }, { timeoutMs: 300, ...mutate });
  open.push(sb);
  // The 300 ms deadline includes waiting for an engine thread. Start from a
  // warm pool, so a slow machine starting threads can't use it all up.
  const deadline = Date.now() + 10000;
  while (sb.engine.idle.length < Math.min(sb.cfg.poolSize, 2) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return { sb, p: { id: "u", roles: ["r"] }, release };
}

async function waitAbandoned(sb, want) {
  const deadline = Date.now() + 5000;
  while (sb.stats().abandonedRuns !== want) {
    if (Date.now() > deadline) throw new Error(`abandoned = ${sb.stats().abandonedRuns}, want ${want}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("timeout returns while a handler hangs", { skip }, async () => {
  const { sb, p, release } = await hangSandbox();
  const start = Date.now();
  const r = await sb.execute(p, 'console.log("before"); return await api.hang({})');
  assert.ok(Date.now() - start < 1000);
  assert.match(r.error, /^execution timed out \(handler hang did not return in time/);
  assert.equal(r.logs, "before\n");
  assert.deepEqual(sb.stats(), { cachedScripts: 1, cacheBytes: sb.stats().cacheBytes, abandonedRuns: 1, abandonedByFunction: { hang: 1 }, abandonedRunsTotal: 1 });
  release();
  await waitAbandoned(sb, 0);
});

test("stuck handlers don't block other runs", { skip }, async () => {
  const { sb, p, release } = await hangSandbox({ maxConcurrent: 2, maxAbandoned: 4 });
  await Promise.all([sb.execute(p, "return await api.hang({})"), sb.execute(p, "return await api.hang({})")]);
  await waitAbandoned(sb, 2);
  const start = Date.now();
  const r = await sb.execute(p, "return await api.fast({})");
  assert.equal(r.result, 2);
  assert.ok(Date.now() - start < 200, `took ${Date.now() - start}ms`);
  release();
  await waitAbandoned(sb, 0);
});

test("fail fast when too many runs are abandoned, then recover", { skip }, async () => {
  const { sb, p, release } = await hangSandbox({ maxAbandoned: 1 });
  await sb.execute(p, "return await api.hang({})");
  await waitAbandoned(sb, 1);
  const start = Date.now();
  const r = await sb.execute(p, "return await api.fast({})");
  assert.match(r.error, /^sandbox overloaded: 1 handler calls.*hang: 1/);
  assert.ok(Date.now() - start < 50);
  assert.match(sb.declarations(p), /fast\(/);
  release(); // the stuck handler finally returns; its late result is discarded
  await waitAbandoned(sb, 0);
  assert.equal((await sb.execute(p, "return await api.fast({})")).result, 2);
  const st = sb.stats();
  assert.equal(st.abandonedRunsTotal, 1);
  assert.equal(st.abandonedByFunction, undefined);
});

test("a handler that respects its signal is not abandoned", { skip }, async () => {
  const { sb, p } = await hangSandbox();
  const start = Date.now();
  const r = await sb.execute(p, "return await api.polite({})");
  assert.equal(r.error, "execution timed out");
  assert.ok(Date.now() - start < 1000);
  assert.equal(sb.stats().abandonedRunsTotal, 0);
});
