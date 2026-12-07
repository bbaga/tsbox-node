"use strict";

// HTTP endpoints for a Sandbox, the same as tsbox-go's httpapi package.
//
// Routes, relative to the mount prefix:
//
//   GET  /api.d.ts            TypeScript declarations for the caller's role
//   POST /execute             {"code", "input"?} -> Result  (one request, on demand)
//   POST /scripts             {"code"} -> {"scriptId"}     (register once...)
//   POST /scripts/{id}/run    {"input"?} -> Result         (...run many times)
//   GET  /stats               cache and abandoned-run statistics
//
// Script failures (exceptions, timeouts, permission errors) are reported in
// the Result's "error" field with status 200: the request itself succeeded.
// Transport-level problems use status codes: 400 bad body, 401/403 from the
// authenticate hook, 404 unknown (or evicted) script id, 413 body too large,
// 422 code that doesn't compile when registering.

const { isUnknownScript } = require("./sandbox");

// Options:
//   authenticate(req) -> principal (or a promise of one). Required: there is
//     no anonymous access. Throwing rejects the request with 401, or with the
//     error's statusCode if it has one.
//   maxBodyBytes: caps request bodies. Default 256 KiB.
//   disableScripts: turns off the register-then-run endpoints, leaving only
//     /execute, /api.d.ts and /stats.
//   onResult(req, principal, result): called after every execution (audit logs, metrics).
function newHandler(sb, opts = {}) {
  if (!sb) throw new Error("httpapi: nil sandbox");
  if (typeof opts.authenticate !== "function") throw new Error("httpapi: options.authenticate is required");
  const o = { maxBodyBytes: 256 << 10, disableScripts: false, ...opts };
  if (!(o.maxBodyBytes > 0)) o.maxBodyBytes = 256 << 10;
  return new Handler(sb, o);
}

class Handler {
  constructor(sb, opts) {
    this.sb = sb;
    this.opts = opts;
    this.routes = [
      { method: "GET", path: ["api.d.ts"], fn: (c) => this.declarations(c) },
      { method: "POST", path: ["execute"], fn: (c) => this.execute(c) },
      { method: "GET", path: ["stats"], fn: (c) => this.stats(c) },
    ];
    if (!opts.disableScripts) {
      this.routes.push(
        { method: "POST", path: ["scripts"], fn: (c) => this.prepare(c) },
        { method: "POST", path: ["scripts", "{id}", "run"], fn: (c) => this.run(c) },
      );
    }
  }

  // mount returns a request listener for the routes under prefix (e.g.
  // "/internal/code") that answers and returns true for a request it routes,
  // and returns false (writing nothing) for any other path, so it can sit in
  // front of an existing server's own routing.
  mount(prefix = "") {
    let p = prefix.replace(/\/+$/, "");
    if (p !== "" && !p.startsWith("/")) p = "/" + p;
    return (req, res) => {
      const url = new URL(req.url, "http://localhost");
      if (p !== "" && !(url.pathname === p || url.pathname.startsWith(p + "/"))) return false;
      return this.dispatch(req, res, url.pathname.slice(p.length));
    };
  }

  // serveHTTP serves the routes relative to "/", answering 404 for anything
  // else: use it as the listener of a server of its own.
  serveHTTP(req, res) {
    const url = new URL(req.url, "http://localhost");
    if (!this.dispatch(req, res, url.pathname)) {
      writeText(res, 404, "404 page not found");
    }
  }

  dispatch(req, res, rel) {
    if (!rel.startsWith("/")) return false;
    const segs = rel.slice(1).split("/");
    const params = {};
    const matching = this.routes.filter((r) => matchPath(r.path, segs, params));
    if (matching.length === 0) return false;
    const route = matching.find((r) => r.method === req.method || (r.method === "GET" && req.method === "HEAD"));
    if (!route) {
      const allow = new Set();
      for (const r of matching) {
        allow.add(r.method);
        if (r.method === "GET") allow.add("HEAD");
      }
      res.setHeader("Allow", [...allow].sort().join(", "));
      writeText(res, 405, "Method Not Allowed");
      return true;
    }
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableFinished) ac.abort(); });
    const c = { req, res, params, signal: ac.signal, principal: null };
    this.authed(c, route.fn).catch((err) => {
      if (!res.headersSent) writeError(res, 500, String(err && err.message || err));
      else res.destroy(err);
    });
    return true;
  }

  async authed(c, fn) {
    let principal;
    try {
      principal = await this.opts.authenticate(c.req);
    } catch (err) {
      let status = 401;
      const sc = err && (typeof err.statusCode === "function" ? err.statusCode() : err.statusCode);
      if (Number.isInteger(sc)) status = sc;
      return writeError(c.res, status, String(err && err.message || err));
    }
    c.principal = principal;
    return fn(c);
  }

  declarations(c) {
    c.res.writeHead(200, { "Content-Type": "application/typescript; charset=utf-8" });
    c.res.end(c.req.method === "HEAD" ? undefined : this.sb.declarations(c.principal));
  }

  async execute(c) {
    const req = await this.decode(c, { code: "string", input: "raw" });
    if (!req) return;
    if (!req.code) return writeError(c.res, 400, "code is required");
    const res = await this.sb.execute(c.principal, req.code, req.input, { signal: c.signal, context: c.req });
    this.result(c, res);
  }

  async prepare(c) {
    const req = await this.decode(c, { code: "string" });
    if (!req) return;
    if (!req.code) return writeError(c.res, 400, "code is required");
    let id;
    try {
      id = this.sb.prepare(req.code);
    } catch (err) {
      return writeError(c.res, 422, err.message);
    }
    writeJSON(c.res, 200, { scriptId: id });
  }

  async run(c) {
    const req = await this.decode(c, { input: "raw" });
    if (!req) return;
    const res = await this.sb.run(c.principal, c.params.id, req.input, { signal: c.signal, context: c.req });
    if (isUnknownScript(res)) return writeError(c.res, 404, res.error);
    this.result(c, res);
  }

  stats(c) {
    writeJSON(c.res, 200, this.sb.stats());
  }

  result(c, res) {
    if (this.opts.onResult) this.opts.onResult(c.req, c.principal, res);
    writeJSON(c.res, 200, res);
  }

  // decode reads a JSON object body with only the given fields: "string"
  // fields must be strings, "raw" fields are kept as JSON text. Unknown
  // fields are rejected. Writes the error response and returns null on failure.
  async decode(c, fields) {
    let body;
    try {
      body = await readBody(c.req, this.opts.maxBodyBytes);
    } catch (err) {
      if (err.tooLarge) writeError(c.res, 413, "request body too large");
      else writeError(c.res, 400, "invalid JSON body: " + err.message);
      return null;
    }
    const fail = (msg) => { writeError(c.res, 400, "invalid JSON body: " + msg); return null; };
    const text = body.toString("utf8");
    if (text.trim() === "") return fail("EOF");
    let v;
    try {
      v = JSON.parse(text);
    } catch (err) {
      return fail(err.message);
    }
    const out = {};
    if (v === null) return out;
    if (typeof v !== "object" || Array.isArray(v)) {
      return fail(`json: cannot unmarshal ${Array.isArray(v) ? "array" : typeof v === "boolean" ? "bool" : typeof v} into a request object`);
    }
    for (const [key, val] of Object.entries(v)) {
      const name = Object.keys(fields).find((f) => f.toLowerCase() === key.toLowerCase());
      if (!name) return fail(`json: unknown field ${JSON.stringify(key)}`);
      if (fields[name] === "string") {
        if (val !== null && typeof val !== "string") {
          return fail(`json: cannot unmarshal ${Array.isArray(val) ? "array" : typeof val === "boolean" ? "bool" : typeof val} into Go struct field .${name} of type string`);
        }
        out[name] = val === null ? "" : val;
      } else {
        out[name] = JSON.stringify(val);
      }
    }
    return out;
  }
}

function matchPath(pattern, segs, params) {
  if (pattern.length !== segs.length) return false;
  const got = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i];
    if (p.startsWith("{")) {
      if (segs[i] === "") return false;
      got[p.slice(1, -1)] = decodeURIComponent(segs[i]);
    } else if (p !== segs[i]) {
      return false;
    }
  }
  Object.assign(params, got);
  return true;
}

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > max) {
        failed = true;
        reject(Object.assign(new Error("request body too large"), { tooLarge: true }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on("error", (err) => { if (!failed) { failed = true; reject(err); } });
  });
}

// Like Go's json.Encoder: HTML-sensitive characters and U+2028/U+2029 are
// escaped, and the document ends with a newline. These characters can only
// occur inside JSON strings, so replacing them in the text is safe.
const HTML_UNSAFE = new RegExp("[<>&\\u2028\\u2029]", "g");

function encodeJSON(v) {
  return JSON.stringify(v)
    .replace(HTML_UNSAFE, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")) + "\n";
}

function writeJSON(res, status, v) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(encodeJSON(v));
}

function writeError(res, status, msg) {
  writeJSON(res, status, { error: msg });
}

function writeText(res, status, msg) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
  res.end(msg + "\n");
}

module.exports = { newHandler, Handler, encodeJSON };
