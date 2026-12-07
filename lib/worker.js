"use strict";

// A worker thread that hosts engine instances, one at a time. It keeps one
// fresh instance ready; each run uses that instance once, after which the
// instance is dropped and a new one is created for the next run. Instances
// are never reused, as in tsbox-go; only the thread is.
//
// Host calls block: the guest calls tsbox.host_call synchronously, so this
// thread posts the call to the main thread and waits on a shared flag
// (Atomics.wait) until the handler's answer is ready, then takes it with
// receiveMessageOnPort. The main thread runs the (async) handler meanwhile.
// The interrupt flag lets the main thread stop a running script at its
// deadline, through QuickJS's interrupt handler.
//
// Messages to the main thread: ready | error | call | log | done.

const { parentPort, workerData, receiveMessageOnPort } = require("node:worker_threads");

const { engineModule, jsLimit, stackLimit, signals, replyPort, fixedNowMs, setup } = workerData;
const flags = new Int32Array(signals); // [0] reply ready, [1] interrupt
const REPLY = 0;
const INTERRUPT = 1;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ERRNO_BADF = 8;
const ERRNO_INVAL = 28;
const ERRNO_SPIPE = 70;

let runId = 0; // the run the current instance serves; tags outgoing messages

// createInstance instantiates the engine with its own linear memory and
// imports, initializes QuickJS and runs the setup prelude.
function createInstance() {
  let memory = null;
  let pending = null;
  const view = () => new DataView(memory.buffer);
  const bytes = (ptr, len) => new Uint8Array(memory.buffer, ptr, len);
  const readString = (ptr, len) => decoder.decode(bytes(ptr, len));

  // WASI is only there because wasi-libc links against it: no files, no
  // environment, no arguments. Writes to stdout/stderr are discarded.
  const wasi = {
    clock_time_get(id, _precision, out) {
      if (id !== 0 && id !== 1) return ERRNO_INVAL; // only realtime and monotonic
      let ns;
      if (fixedNowMs !== null) ns = BigInt(fixedNowMs) * 1000000n;
      else if (id === 0) ns = BigInt(Date.now()) * 1000000n;
      else ns = process.hrtime.bigint();
      view().setBigUint64(out, ns, true);
      return 0;
    },
    fd_write(fd, iovs, iovsLen, nwritten) {
      if (fd !== 1 && fd !== 2) return ERRNO_BADF;
      const dv = view();
      let total = 0;
      for (let i = 0; i < iovsLen; i++) total += dv.getUint32(iovs + i * 8 + 4, true);
      dv.setUint32(nwritten, total, true);
      return 0;
    },
    fd_close(fd) { return fd <= 2 ? 0 : ERRNO_BADF; },
    fd_fdstat_get(fd, buf) {
      if (fd > 2) return ERRNO_BADF;
      bytes(buf, 24).fill(0);
      view().setUint8(buf, 2); // character device
      return 0;
    },
    fd_seek(fd) { return fd <= 2 ? ERRNO_SPIPE : ERRNO_BADF; },
  };

  const tsbox = {
    host_call(namePtr, nameLen, payloadPtr, payloadLen) {
      const name = readString(namePtr, nameLen);
      const payload = readString(payloadPtr, payloadLen);
      Atomics.store(flags, REPLY, 0);
      parentPort.postMessage({ type: "call", runId, name, payload });
      Atomics.wait(flags, REPLY, 0);
      let msg;
      while (!(msg = receiveMessageOnPort(replyPort))) Atomics.wait(flags, REPLY, 1, 1);
      const reply = msg.message;
      pending = encoder.encode(reply.ok ? reply.data : reply.error);
      return reply.ok ? pending.length : -pending.length - 1;
    },
    host_take(dst) {
      if (pending) bytes(dst, pending.length).set(pending);
      pending = null;
    },
    log(ptr, len) {
      parentPort.postMessage({ type: "log", runId, data: readString(ptr, len) });
    },
    // The main thread interrupts a run by storing its run id, so a late
    // interrupt never reaches the next instance (runId is 0 between runs).
    interrupt() {
      return runId !== 0 && Atomics.load(flags, INTERRUPT) === runId ? 1 : 0;
    },
  };

  const ex = new WebAssembly.Instance(engineModule, { tsbox, wasi_snapshot_preview1: wasi }).exports;
  memory = ex.memory;

  const evalJS = (code) => {
    const src = encoder.encode(code);
    const ptr = ex.tsbox_alloc(src.length + 1);
    if (ptr === 0) throw new Error("out of memory loading script");
    const dst = bytes(ptr, src.length + 1);
    dst.set(src);
    dst[src.length] = 0;
    const status = ex.tsbox_eval(ptr, src.length);
    ex.tsbox_free(ptr);
    const text = readString(ex.tsbox_result_ptr(), ex.tsbox_result_len());
    return status !== 0 ? { out: "", scriptErr: text } : { out: text, scriptErr: "" };
  };

  ex._initialize();
  const rc = ex.tsbox_init(jsLimit, stackLimit);
  if (rc !== 0) throw new Error(`initializing engine: code ${rc}`);
  const r = evalJS(setup);
  if (r.scriptErr) throw new Error(`engine setup script: ${r.scriptErr}`);
  return { evalJS };
}

let ready = null;

// prepare creates the next instance and tells the main thread this thread
// can take a run. If the engine can't start, the thread reports it and the
// main thread terminates it.
function prepare() {
  try {
    ready = createInstance();
    parentPort.postMessage({ type: "ready" });
  } catch (err) {
    ready = null;
    parentPort.postMessage({ type: "error", message: String(err && err.message || err) });
  }
}

parentPort.on("message", (msg) => {
  if (msg.type !== "run") return;
  runId = msg.runId;
  const inst = ready;
  ready = null; // single use: dropped after this run
  let result;
  try {
    if (!inst) throw new Error("no engine instance ready");
    const p = inst.evalJS(msg.prelude);
    result = p.scriptErr ? { engineErr: `prelude: ${p.scriptErr}` } : inst.evalJS(msg.js);
  } catch (err) {
    result = { engineErr: `engine failure: ${err && err.message || err}` };
  }
  parentPort.postMessage({ type: "done", runId, ...result });
  runId = 0;
  prepare();
});

prepare();
