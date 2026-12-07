"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Worker, MessageChannel } = require("node:worker_threads");

// The same engine build tsbox-go expects (see engine/build.sh).
const ENGINE_VERSION = "tsbox-engine-1 (QuickJS-ng v0.18.0, wasi-sdk 34)";
// SHA-256 of the official engine build for this version; empty until the
// first official engine is released, like tsbox-go's EngineSHA256.
const ENGINE_SHA256 = "";

const ENV_ENGINE_PATH = "TSBOX_ENGINE_PATH";
const ENV_ENGINE_SHA256 = "TSBOX_ENGINE_SHA256";
const ENGINE_HELP = "see https://github.com/bbaga/tsbox#installing-the-engine";

// loadEngine resolves, reads and verifies the engine module.
function loadEngine(cfg) {
  let bin = cfg.engine;
  let src = "config.engine";
  if (!bin) {
    let p = cfg.enginePath;
    src = "config.enginePath";
    if (!p) {
      p = process.env[ENV_ENGINE_PATH];
      src = ENV_ENGINE_PATH;
    }
    if (!p) {
      throw new Error(`tsbox: no engine configured: set config.enginePath, config.engine or ${ENV_ENGINE_PATH} (${ENGINE_HELP})`);
    }
    try {
      bin = fs.readFileSync(p);
    } catch (err) {
      throw new Error(`tsbox: reading engine from ${src}: ${err.message} (${ENGINE_HELP})`);
    }
  }
  const want = cfg.engineSHA256 || process.env[ENV_ENGINE_SHA256] || ENGINE_SHA256;
  const got = crypto.createHash("sha256").update(bin).digest("hex");
  if (!want) {
    throw new Error(`tsbox: no expected engine hash; set config.engineSHA256 or ${ENV_ENGINE_SHA256} to ${got} if you trust this file`);
  }
  if (want.toLowerCase() !== got) {
    throw new Error(`tsbox: engine from ${src} has sha256 ${got}, want ${want} (this tsbox version expects ${ENGINE_VERSION}; ${ENGINE_HELP})`);
  }
  return Buffer.from(bin);
}

// ---- Memory cap ----
// wazero caps the instance's linear memory with WithMemoryLimitPages. V8 has
// no such setting, so the same cap is written into the module's memory
// section (its maximum), after the hash check. Growing past it fails inside
// the engine exactly like it does under wazero.

function readU32(buf, pos) {
  let result = 0;
  let shift = 0;
  for (;;) {
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return { value: result >>> 0, pos };
}

function writeU32(n) {
  const out = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n !== 0) b |= 0x80;
    out.push(b);
  } while (n !== 0);
  return out;
}

function capMemory(bin, maxPages) {
  let pos = 8;
  while (pos < bin.length) {
    const id = bin[pos];
    const size = readU32(bin, pos + 1);
    const start = size.pos;
    const end = start + size.value;
    if (id === 5) {
      let p = start;
      const count = readU32(bin, p);
      p = count.pos;
      const body = [...writeU32(count.value)];
      for (let i = 0; i < count.value; i++) {
        const flags = bin[p++];
        const min = readU32(bin, p);
        p = min.pos;
        let max = maxPages;
        if (flags & 1) {
          const m = readU32(bin, p);
          p = m.pos;
          max = Math.min(m.value, maxPages);
        }
        if (min.value > maxPages) {
          throw new Error(`tsbox: engine needs ${min.value} memory pages, more than the limit of ${maxPages}`);
        }
        body.push((flags & ~1 & 0xff) | 1, ...writeU32(min.value), ...writeU32(max));
      }
      return Buffer.concat([
        bin.subarray(0, pos),
        Buffer.from([5, ...writeU32(body.length), ...body]),
        bin.subarray(end),
      ]);
    }
    pos = end;
  }
  throw new Error("tsbox: engine has no memory section");
}

const ALLOWED_IMPORT_MODULES = new Set(["tsbox", "wasi_snapshot_preview1"]);
const REQUIRED_EXPORTS = ["tsbox_init", "tsbox_eval", "tsbox_alloc", "tsbox_free", "tsbox_result_ptr", "tsbox_result_len"];

// Engine is a compiled engine module plus the worker threads that host its
// instances. Each thread runs one script at a time (a host call blocks it)
// and keeps one fresh instance ready; instances are single use, threads are
// reused. Up to cfg.poolSize idle threads are kept warm; more are started
// when runs need them, and the extra ones are stopped when they go idle.
class Engine {
  constructor(module, cfg, setup) {
    this.module = module;
    this.cfg = cfg;
    this.setup = setup;
    // QuickJS heap limit below the wasm cap, leaving room for the C stack and
    // allocator overhead, so scripts get a clean "out of memory" error before
    // linear memory is exhausted. Same numbers as tsbox-go.
    this.jsLimit = Math.max(cfg.memoryLimit - (8 << 20), Math.floor(cfg.memoryLimit / 2));
    this.stackLimit = Math.min(cfg.maxStackSize, 3 << 20); // linked with a 4 MiB stack
    const now = cfg.now;
    if (now && typeof now.fixedMs !== "number") {
      throw new Error("tsbox: config.now must be null or come from fixedClock");
    }
    this.fixedNowMs = now ? now.fixedMs : null;
    this.idle = [];
    this.threads = new Set();
    this.closed = false;
  }

  static create(bin, cfg, setup) {
    const maxPages = Math.floor(cfg.memoryLimit / (64 << 10));
    let module;
    try {
      module = new WebAssembly.Module(capMemory(bin, maxPages));
    } catch (err) {
      throw new Error(`tsbox: compiling engine: ${err.message}`);
    }
    for (const imp of WebAssembly.Module.imports(module)) {
      if (!ALLOWED_IMPORT_MODULES.has(imp.module)) {
        throw new Error(`tsbox: engine imports unexpected function ${imp.module}.${imp.name}`);
      }
    }
    const exports = new Set(WebAssembly.Module.exports(module).map((e) => e.name));
    for (const name of REQUIRED_EXPORTS) {
      if (!exports.has(name)) throw new Error(`tsbox: engine does not export ${name}; is it a tsbox engine? (${ENGINE_HELP})`);
    }
    return new Engine(module, cfg, setup);
  }

  // acquire returns a thread with a never-used instance ready: an idle one
  // if there is one, otherwise a new thread.
  acquire() {
    const th = this.idle.pop();
    return th ? Promise.resolve(th) : this.spawn();
  }

  // release takes back a thread whose next instance is ready.
  release(th) {
    if (th.dead) return;
    if (this.closed || this.idle.length >= this.cfg.poolSize) th.kill();
    else this.idle.push(th);
  }

  // warm starts threads until poolSize are idle, in the background.
  warm() {
    const missing = this.cfg.poolSize - this.idle.length;
    for (let i = 0; i < missing; i++) this.spawn().then((th) => this.release(th), () => {});
  }

  spawn() {
    if (this.closed) return Promise.reject(new Error("sandbox closed"));
    return new Promise((resolve, reject) => {
      const th = new Thread(this, resolve, reject);
      this.threads.add(th);
    });
  }

  forget(th) {
    this.threads.delete(th);
    this.idle = this.idle.filter((x) => x !== th);
  }

  close() {
    this.closed = true;
    for (const th of [...this.threads]) th.kill();
  }
}

let lastRunId = 0;

// Thread is one worker thread hosting engine instances (see worker.js).
class Thread {
  constructor(engine, onReady, onFail) {
    this.engine = engine;
    this.dead = false;
    this.current = null; // { runId, hooks, finish } while a run is in progress
    this.starting = { onReady, onFail };
    const signals = new SharedArrayBuffer(8);
    this.flags = new Int32Array(signals);
    const { port1, port2 } = new MessageChannel();
    this.replyPort = port1;
    this.worker = new Worker(path.join(__dirname, "worker.js"), {
      workerData: {
        engineModule: engine.module,
        jsLimit: engine.jsLimit,
        stackLimit: engine.stackLimit,
        signals,
        replyPort: port2,
        fixedNowMs: engine.fixedNowMs,
        setup: engine.setup,
      },
      transferList: [port2],
      // Wasm frames live on the thread's native stack; QuickJS enforces its
      // own (smaller) stack limit, so give the thread plenty of room.
      resourceLimits: { stackSizeMb: 64 },
      stdout: true,
      stderr: true,
    });
    this.worker.unref();
    this.worker.on("message", (msg) => this.onMessage(msg));
    this.worker.on("error", (err) => this.fail(`engine failure: ${err && err.message || err}`));
    this.worker.on("exit", () => this.fail("engine failure: instance closed"));
  }

  onMessage(msg) {
    switch (msg.type) {
      case "ready":
        if (this.starting) {
          const { onReady } = this.starting;
          this.starting = null;
          onReady(this);
        } else {
          this.engine.release(this);
        }
        return;
      case "error":
        this.fail(msg.message);
        return;
    }
    const cur = this.current;
    if (!cur || msg.runId !== cur.runId) return; // from an earlier run: ignore
    switch (msg.type) {
      case "log":
        cur.hooks.log(msg.data);
        break;
      case "call":
        Promise.resolve()
          .then(() => cur.hooks.call(msg.name, msg.payload))
          .catch((err) => ({ ok: false, error: String(err && err.message || err) }))
          .then((reply) => this.reply(reply));
        break;
      case "done":
        this.current = null;
        cur.finish(msg);
        break;
    }
  }

  // run evaluates the prelude, then the script, in the thread's ready
  // instance. hooks.call(name, payload) returns a promise of { ok, data } or
  // { ok: false, error }; hooks.log(text) receives console output. Resolves
  // to { out, scriptErr } or { engineErr }. After the run the thread prepares
  // a new instance and returns to the engine by itself.
  run(prelude, js, hooks) {
    return new Promise((finish) => {
      lastRunId = lastRunId >= 0x7fffffff ? 1 : lastRunId + 1;
      const runId = lastRunId;
      Atomics.store(this.flags, 1, 0);
      this.current = { runId, hooks, finish };
      this.worker.postMessage({ type: "run", runId, prelude, js });
    });
  }

  reply(reply) {
    if (this.dead) return;
    this.replyPort.postMessage(reply);
    Atomics.store(this.flags, 0, 1);
    Atomics.notify(this.flags, 0);
  }

  // interrupt makes QuickJS raise its uncatchable "interrupted" error at the
  // next check, for the current run only.
  interrupt() {
    if (this.current) Atomics.store(this.flags, 1, this.current.runId);
  }

  fail(message) {
    if (this.starting) {
      const { onFail } = this.starting;
      this.starting = null;
      onFail(new Error(message));
    }
    const cur = this.current;
    this.current = null;
    if (cur) cur.finish({ engineErr: message });
    this.kill();
  }

  // kill stops the thread, ending any run in it.
  kill() {
    if (this.dead) return;
    this.dead = true;
    this.engine.forget(this);
    this.replyPort.close();
    this.worker.terminate().catch(() => {});
    const cur = this.current;
    this.current = null;
    if (cur) cur.finish({ engineErr: "engine failure: instance closed" });
  }
}

// fixedClock returns a config.now clock that never moves, for deterministic scripts.
function fixedClock(date) {
  const ms = date instanceof Date ? date.getTime() : new Date(date).getTime();
  const now = () => new Date(ms);
  now.fixedMs = ms;
  return now;
}

module.exports = { ENGINE_VERSION, ENGINE_SHA256, loadEngine, capMemory, Engine, Thread, fixedClock };
