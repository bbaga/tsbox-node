"use strict";

// tsbox for Node: runs untrusted TypeScript in a hardened, per-execution
// sandbox, in the spirit of Cloudflare's Code Mode. A port of tsbox-go with
// the same engine, the same script environment, the same limits and the same
// HTTP API (see README.md for the differences).
//
// Isolation layers, from the inside out:
//  1. Capability API with role-based access: the only bridge to the host is
//     the frozen global `api`, holding just the functions the principal's
//     roles grant; the host re-checks on every call.
//  2. The engine (QuickJS-ng compiled to WebAssembly): no std/os modules, no
//     filesystem, network, environment or timers; a JS heap limit, a stack
//     limit, and an interrupt check that stops scripts cleanly.
//  3. WebAssembly: the guest can only touch its own linear memory, capped at
//     memoryLimit; the only imports are tsbox's own and WASI with nothing granted.
//  4. Lifecycle: every execution gets a never-used engine instance in its own
//     worker thread that is destroyed afterwards, a hard wall-clock timeout,
//     call/input/output/code size caps, and a bound on concurrent executions.

const crypto = require("node:crypto");
const esbuild = require("esbuild");
const { LRU } = require("./lru");
const { resolve, validatePolicy } = require("./rbac");
const { loadEngine, Engine } = require("./engine");

const DEFAULT_CONFIG = Object.freeze({
  engine: null,
  enginePath: "",
  engineSHA256: "",
  timeoutMs: 5000,          // wall clock per execution, including host calls
  memoryLimit: 64 << 20,    // max linear memory per execution (engine + JS heap)
  maxStackSize: 1 << 20,    // JS stack bytes (at most 3 MiB)
  maxCodeBytes: 64 << 10,
  maxInputBytes: 64 << 10,
  maxOutputBytes: 256 << 10, // cap for console output and for the JSON result, each
  maxHostCalls: 100,         // per execution
  maxConcurrent: 16,
  // Bounds runs whose deadline passed while a handler was still running. Such
  // runs return "execution timed out" at the deadline and free their
  // maxConcurrent slot; while this many are still stuck, new runs fail fast
  // with "sandbox overloaded". 0 means maxConcurrent.
  maxAbandoned: 0,
  poolSize: 8,               // idle engine threads kept warm, each with an instance ready; 0 disables the pool
  maxCacheBytes: 32 << 20,   // in-memory budget for prepared (transpiled) scripts
  now: null,                 // clock seen by scripts: null = real time, or fixedClock(date)
});

function defaultConfig() { return { ...DEFAULT_CONFIG }; }

// How long a run waits after its deadline before abandoning it. Scripts in
// pure JS stop within milliseconds via the engine's interrupt; only runs
// stuck inside a handler outlast it.
const ABANDON_GRACE_MS = 50;

const ERR_UNKNOWN_SCRIPT = "unknown script id (not prepared or evicted)";
const UNKNOWN = Symbol("tsbox.unknownScript");

// isUnknownScript reports whether a Result failed because its script id was
// never prepared or has been evicted: the client should prepare it again.
const isUnknownScript = (res) => Boolean(res && res[UNKNOWN]);

// A Result serializes to the same JSON as tsbox-go's Result. Script failures
// (exceptions, timeouts, permission errors, invalid input) are in error;
// result is set on success.
function newResult(fields) {
  return {
    scriptId: fields.scriptId || undefined,
    result: fields.result,
    logs: fields.logs || undefined,
    error: fields.error || undefined,
    hostCalls: fields.hostCalls || 0,
    durationMs: fields.durationMs || 0,
  };
}

const elapsedMs = (start) => Math.floor(Number(process.hrtime.bigint() - start) / 1000) / 1000;
const deadlineError = () => Object.assign(new Error("context deadline exceeded"), { name: "TimeoutError" });
const cancelError = () => Object.assign(new Error("context canceled"), { name: "AbortError" });
const isDeadline = (signal) => Boolean(signal && signal.aborted && signal.reason && signal.reason.name === "TimeoutError");

// Semaphore bounding concurrent runs.
class Semaphore {
  constructor(n) { this.free = n; this.waiters = []; }

  acquire(signal) {
    if (this.free > 0) {
      this.free--;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const w = { resolve: () => { cleanup(); resolve(); } };
      const onAbort = () => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(signal.reason);
      };
      const cleanup = () => signal && signal.removeEventListener("abort", onAbort);
      if (signal) {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(w);
    });
  }

  release() {
    const w = this.waiters.shift();
    if (w) w.resolve();
    else this.free++;
  }
}

class Sandbox {
  constructor(registry, policy, cfg, engine) {
    this.registry = registry;
    this.policy = policy;
    this.cfg = cfg;
    this.engine = engine;
    this.sem = new Semaphore(Math.max(cfg.maxConcurrent, 1));
    this.scripts = new LRU(cfg.maxCacheBytes);
    this.abandoned = new Map(); // stuck runs by the handler they're stuck in
    this.abandonedNow = 0;
    this.abandonedTotal = 0;
  }

  // declarations returns the TypeScript API surface this principal may use:
  // show it to the model in the execute tool's description.
  declarations(principal) {
    return this.registry.declarations(this.registry.allowed(resolve(this.policy, principal))) +
      "/** JSON input of this run (null if none). Deeply frozen. */\ndeclare const input: any;\n";
  }

  // close stops every engine thread, ending runs still in progress.
  async close() {
    this.engine.close();
  }

  // ---- Script cache ----

  // prepare validates and transpiles code once and caches it. The returned
  // id is the content hash, so preparing the same code twice is free.
  // Throws on oversized code or a compile error.
  prepare(code) {
    if (Buffer.byteLength(code) > this.cfg.maxCodeBytes) {
      throw new Error(`code exceeds ${this.cfg.maxCodeBytes} bytes`);
    }
    const id = crypto.createHash("sha256").update(code).digest().subarray(0, 16).toString("hex");
    if (this.scripts.get(id) !== undefined) return id;
    const js = transpile(code);
    if (!this.scripts.add(id, js)) throw new Error("script too large for the cache");
    return id;
  }

  cacheStats() { return this.scripts.stats(); }

  // stats returns cache and abandoned-run statistics, as JSON like tsbox-go's Stats.
  stats() {
    const { entries, bytes } = this.scripts.stats();
    const st = { cachedScripts: entries, cacheBytes: bytes, abandonedRuns: this.abandonedNow };
    if (this.abandoned.size > 0) {
      st.abandonedByFunction = Object.fromEntries([...this.abandoned].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    st.abandonedRunsTotal = this.abandonedTotal;
    return st;
  }

  maxAbandoned() {
    return this.cfg.maxAbandoned > 0 ? this.cfg.maxAbandoned : Math.max(this.cfg.maxConcurrent, 1);
  }

  overloaded() {
    if (this.abandonedNow < this.maxAbandoned()) return "";
    const parts = [...this.abandoned].map(([fn, n]) => `${fn}: ${n}`).sort();
    return `sandbox overloaded: ${this.abandonedNow} handler calls haven't returned after their run timed out (${parts.join(", ")})`;
  }

  markAbandoned(fn, delta) {
    this.abandonedNow += delta;
    const n = (this.abandoned.get(fn) || 0) + delta;
    if (n <= 0) this.abandoned.delete(fn);
    else this.abandoned.set(fn, n);
    if (delta > 0) this.abandonedTotal += delta;
  }

  // execute prepares (or reuses) code and runs it once with input.
  // opts: { signal, context } as for run.
  async execute(principal, code, input, opts = {}) {
    const start = process.hrtime.bigint();
    let id;
    try {
      id = this.prepare(code);
    } catch (err) {
      return newResult({ error: err.message, durationMs: elapsedMs(start) });
    }
    const res = await this.run(principal, id, input, opts);
    res.durationMs = elapsedMs(start);
    return res;
  }

  // run executes a prepared script as principal with the given JSON input
  // (JSON text as a string or Buffer; undefined means null), available to the
  // script as the global `input`. The script body may use `await` and
  // `return`s a JSON-serializable result. Only functions the principal's
  // roles grant are callable. Permissions are applied per run, so one cached
  // script can safely be shared by principals with different roles.
  //
  // opts.signal: the caller's AbortSignal (cancellation or deadline).
  // opts.context: passed to handlers as ctx.caller (e.g. the HTTP request).
  async run(principal, scriptId, input, opts = {}) {
    const start = process.hrtime.bigint();
    const res = newResult({ scriptId });
    const done = (fields) => {
      for (const k of ["logs", "error"]) if (k in fields) res[k] = fields[k] || undefined;
      if ("result" in fields) res.result = fields.result;
      if ("hostCalls" in fields) res.hostCalls = fields.hostCalls;
      res.durationMs = elapsedMs(start);
      return res;
    };

    const js = this.scripts.get(scriptId);
    if (js === undefined) {
      Object.defineProperty(res, UNKNOWN, { value: true });
      return done({ error: ERR_UNKNOWN_SCRIPT });
    }
    let raw = input === undefined || input === null ? "null" : Buffer.isBuffer(input) ? input.toString("utf8") : String(input);
    if (raw.length === 0) raw = "null";
    if (Buffer.byteLength(raw) > this.cfg.maxInputBytes) {
      return done({ error: `input exceeds ${this.cfg.maxInputBytes} bytes` });
    }
    try {
      JSON.parse(raw);
    } catch {
      return done({ error: "input is not valid JSON" });
    }

    const busy = this.overloaded();
    if (busy) return done({ error: busy });

    const callerSignal = opts.signal;
    try {
      await this.sem.acquire(callerSignal);
    } catch (reason) {
      return done({ error: "sandbox busy: " + (reason && reason.name === "TimeoutError" ? "context deadline exceeded" : "context canceled") });
    }
    // Freed when run returns, which is at the deadline at the latest, even if
    // a handler is still running (see maxAbandoned).
    try {
      return await this.runAcquired(principal, js, raw, opts, done);
    } finally {
      this.sem.release();
    }
  }

  async runAcquired(principal, js, raw, opts, done) {
    const ac = new AbortController();
    const signal = ac.signal;
    const timer = setTimeout(() => ac.abort(deadlineError()), this.cfg.timeoutMs);
    const callerSignal = opts.signal;
    const onCallerAbort = () => ac.abort(isDeadline(callerSignal) ? deadlineError() : cancelError());
    if (callerSignal) {
      if (callerSignal.aborted) onCallerAbort();
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const cleanup = () => {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
    };
    const classify = (msg) => {
      if (isDeadline(signal)) return "execution timed out";
      if (signal.aborted) return "execution cancelled";
      return msg;
    };

    const ctx = { signal, principal, caller: opts.context };
    const perms = resolve(this.policy, principal);

    // A thread with a never-used instance ready: from the pool, or started now.
    let th;
    const acquiring = this.engine.acquire();
    try {
      th = await Promise.race([
        acquiring,
        new Promise((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
    } catch (err) {
      acquiring.then((late) => this.engine.release(late), () => {});
      cleanup();
      return done({ error: classify(err && err.message || String(err)) });
    }

    let logs = "";
    let logBytes = 0;
    let truncated = false;
    const max = this.cfg.maxOutputBytes;
    const log = (text) => {
      const chunk = Buffer.from(text + "\n");
      const room = max - logBytes;
      if (room > 0) {
        const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
        logs += part.toString("utf8");
        logBytes += part.length;
      }
      if (logBytes >= max && !truncated) {
        truncated = true;
        logs += "\n[output truncated]";
      }
    };

    let calls = 0;
    let inHandler = null; // name of the handler currently running, if any
    const call = async (name, payload) => {
      if (signal.aborted) return { ok: false, error: "execution timed out" }; // no new handler calls after the deadline
      if (++calls > this.cfg.maxHostCalls) {
        return { ok: false, error: `host call limit (${this.cfg.maxHostCalls}) exceeded` };
      }
      const fn = this.registry.funcs.get(name);
      if (!fn || !perms.has(fn.requires)) { // re-check: never trust the guest-side api object
        return { ok: false, error: "permission denied: " + name };
      }
      inHandler = name;
      try {
        return { ok: true, data: await fn.call(ctx, payload) };
      } catch (err) {
        return { ok: false, error: String(err && err.message || err) };
      } finally {
        inHandler = null;
      }
    };

    const prelude = preludeRun(this.registry.allowed(perms), raw);
    const running = th.run(prelude, js, { call, log });
    signal.addEventListener("abort", () => th.interrupt(), { once: true });

    // Wait for the run, or for the deadline plus a short grace period.
    let o = await Promise.race([
      running,
      new Promise((resolve) => {
        const onAbort = () => setTimeout(() => resolve(null), ABANDON_GRACE_MS);
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    if (o === null) {
      if (inHandler !== null) {
        // Stuck in a handler that ignores its signal: answer now. When (if
        // ever) the handler returns, the interrupted script ends and the
        // thread goes back to the pool by itself.
        const fn = inHandler;
        this.markAbandoned(fn, 1);
        running.then(() => this.markAbandoned(fn, -1));
        cleanup();
        return done({
          logs, hostCalls: calls,
          error: `execution timed out (handler ${fn} did not return in time; it may still complete)`,
        });
      }
      // Stuck in the engine without reaching an interrupt check: kill the
      // thread, as wazero closes the instance when its context is done.
      th.kill();
      o = await running;
    }
    cleanup(); // the used instance is dropped by the thread itself

    const base = { logs, hostCalls: calls };
    if (o.engineErr) return done({ ...base, error: classify(o.engineErr) });
    if (o.scriptErr) return done({ ...base, error: classify(o.scriptErr) });
    let result;
    try {
      result = JSON.parse(o.out);
    } catch {
      return done({ ...base, error: "result is not JSON-serializable" });
    }
    if (Buffer.byteLength(o.out) > max) {
      return done({ ...base, error: `result exceeds ${max} bytes` });
    }
    return done({ ...base, result });
  }
}

// newSandbox validates the policy against the registry, loads and verifies
// the engine and starts the instance pool. Config fields not given take
// their defaults (see defaultConfig).
async function newSandbox(registry, policy, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  validatePolicy(policy, registry);
  if (cfg.memoryLimit < 16 << 20) throw new Error("tsbox: memoryLimit must be at least 16 MiB");
  const bin = loadEngine(cfg);
  const engine = Engine.create(bin, cfg, PRELUDE_SETUP);
  // Fail fast if the engine can't start.
  let th;
  try {
    th = await engine.acquire();
  } catch (err) {
    throw new Error(`tsbox: starting engine: ${err.message}`);
  }
  engine.release(th);
  engine.warm();
  return new Sandbox(registry, policy, cfg, engine);
}

// transpile strips TypeScript types (no type-checking) and wraps the body in
// an async function handed to the prelude's __run, so `await` and `return`
// work. Static imports are a syntax error inside the wrapper, which is
// intended. Same esbuild version and options as tsbox-go.
function transpile(code) {
  const wrapped = "__run(async () => {" + code + "\n});";
  try {
    return esbuild.transformSync(wrapped, { loader: "ts", target: "es2022", sourcefile: "script.ts" }).code;
  } catch (err) {
    const msgs = (err.errors || [{ text: err.message }]).map((e) =>
      e.location ? `line ${e.location.line}:${e.location.column}: ${e.text}` : e.text);
    throw new Error("compile error: " + msgs.join("; "));
  }
}

// The same prelude as tsbox-go, so scripts see the same environment. It runs
// once in every new engine instance, when it is created. It captures the
// engine's private __host/__log bridges in closures and removes them, defines
// the frozen globals every run needs (console, __run), and leaves a one-shot
// __setup that installs the per-run globals.
const PRELUDE_SETUP = `(() => {
  "use strict";
  const host = globalThis.__host, log = globalThis.__log;
  delete globalThis.__host;
  delete globalThis.__log;
  // Captured now so user code can't tamper with them later.
  const stringify = JSON.stringify, parse = JSON.parse, toString = String;
  const freeze = Object.freeze, isFrozen = Object.isFrozen, values = Object.values;
  const defineProperty = Object.defineProperty, create = Object.create;
  const lock = (name, value) => defineProperty(globalThis, name, {
    value, writable: false, configurable: false, enumerable: false,
  });

  const fmt = (v) => {
    if (typeof v === "string") return v;
    try { const s = stringify(v); return s === undefined ? toString(v) : s; } catch { return toString(v); }
  };
  const out = (...args) => log(args.map(fmt).join(" "));
  lock("console", freeze({ log: out, info: out, warn: out, error: out, debug: out }));

  lock("__run", (fn) => fn().then((v) => stringify(v === undefined ? null : v)));

  const deepFreeze = (o) => {
    if (o !== null && typeof o === "object" && !isFrozen(o)) {
      freeze(o);
      for (const v of values(o)) deepFreeze(v);
    }
    return o;
  };

  // One-shot: called by preludeRun right before the user's script, then gone.
  defineProperty(globalThis, "__setup", {
    configurable: true, enumerable: false,
    value: (names, rawInput) => {
      delete globalThis.__setup;
      lock("input", deepFreeze(parse(rawInput)));
      const api = create(null);
      for (const name of names) {
        api[name] = async (arg) => parse(host(name, stringify(arg === undefined ? null : arg)));
      }
      lock("api", freeze(api));
    },
  });
})();`;

// preludeRun installs this run's globals: the permitted api functions and
// the input (embedded as a JSON string literal, then parsed; never as code).
function preludeRun(names, input) {
  return "__setup(" + JSON.stringify(names || []) + ", " + JSON.stringify(input) + ");";
}

module.exports = {
  Sandbox, newSandbox, defaultConfig, transpile, preludeRun, PRELUDE_SETUP,
  ERR_UNKNOWN_SCRIPT, isUnknownScript,
};
