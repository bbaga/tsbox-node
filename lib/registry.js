"use strict";

const { isType, decode, encode, DecodeError } = require("./types");
const { declarations } = require("./tsgen");

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Registry is the full catalogue of host functions. What a given execution
// can reach is the subset its principal is permitted (see the policy).
class Registry {
  constructor() { this.funcs = new Map(); }

  // allowed returns the sorted names of functions the permission set grants.
  allowed(perms) {
    const out = [];
    for (const [name, f] of this.funcs) if (perms.has(f.requires)) out.push(name);
    return out.sort();
  }

  declarations(names) {
    return declarations(names.map((n) => this.funcs.get(n)));
  }
}

function newRegistry() { return new Registry(); }

// register exposes fn to the sandbox as api.<name>(input).
//
//   spec: { name, doc?, requires, input, output }   (input/output: types from t)
//   fn:   async (ctx, input) => output
//
// Input is checked against spec.input; unknown fields are rejected and missing
// fields get their zero value. The result is shaped by spec.output. Handlers
// read the calling principal with principalFrom(ctx) for row-level checks,
// and should stop when ctx.signal aborts.
function register(registry, spec, fn) {
  const { name, doc = "", requires, input, output } = spec || {};
  if (typeof name !== "string" || !IDENT_RE.test(name)) {
    throw new Error(`sandbox: invalid function name ${JSON.stringify(name)}`);
  }
  if (!requires) throw new Error(`sandbox: ${name} must declare a required permission`);
  if (registry.funcs.has(name)) throw new Error(`sandbox: duplicate function ${JSON.stringify(name)}`);
  if (!isType(input) || !isType(output)) throw new Error(`sandbox: ${name} needs input and output types`);
  if (typeof fn !== "function") throw new Error(`sandbox: ${name} needs a handler function`);

  registry.funcs.set(name, Object.freeze({
    name, doc, requires, input, output,
    // call takes the JSON text from the script and returns JSON text.
    async call(ctx, raw) {
      let value;
      try {
        value = decode(input, JSON.parse(raw));
      } catch (err) {
        if (err instanceof DecodeError || err instanceof SyntaxError) {
          throw new Error(`invalid input for ${name}: ${err.message}`);
        }
        throw err;
      }
      return encode(output, await fn(ctx, value));
    },
  }));
}

module.exports = { Registry, newRegistry, register };
