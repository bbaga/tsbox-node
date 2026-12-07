"use strict";

// Type descriptors: the Node counterpart of the Go structs tsbox reflects on.
// One descriptor does three jobs, like a Go type does in tsbox-go:
//   - it renders the TypeScript declarations (tsgen.js),
//   - it checks and normalizes the JSON input of a host function (decode),
//   - it shapes the handler's result before it goes back to the script (encode).
//
// Go semantics kept: unknown input fields are rejected, missing fields get
// their zero value, field names match case-insensitively, optional fields
// (omitempty) are left out of the output when empty, and fields keep their
// declared order.

const KIND = Symbol("tsbox.type");

function make(kind, props = {}) {
  return Object.freeze({ [KIND]: true, kind, ...props });
}

const isType = (v) => v !== null && typeof v === "object" && v[KIND] === true;

// A field is a type, or { type, optional, doc }.
function normalizeFields(fields, where) {
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
    throw new TypeError(`${where}: fields must be an object of name -> type`);
  }
  return Object.entries(fields).map(([name, spec]) => {
    const f = isType(spec) ? { type: spec } : spec;
    if (!f || !isType(f.type)) throw new TypeError(`${where}: field "${name}" has no valid type`);
    return Object.freeze({ name, type: f.type, optional: f.optional === true, doc: f.doc || "" });
  });
}

const t = {
  string: () => make("string"),
  bool: () => make("bool"),
  int: () => make("int"),
  number: () => make("number"),
  time: () => make("time"),
  bytes: () => make("bytes"),
  any: () => make("any"),
  array: (elem) => make("array", { elem: must(elem, "array") }),
  map: (elem) => make("map", { elem: must(elem, "map") }),
  nullable: (elem) => make("nullable", { elem: must(elem, "nullable") }),
  // A named struct becomes an `interface Name` in the declarations.
  struct: (name, fields) => {
    if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new TypeError(`struct name must be an identifier, got ${JSON.stringify(name)}`);
    }
    return make("struct", { name, fields: normalizeFields(fields, `struct ${name}`) });
  },
  // An anonymous struct is declared inline.
  object: (fields) => make("struct", { name: "", fields: normalizeFields(fields, "object") }),
};

function must(elem, what) {
  if (!isType(elem)) throw new TypeError(`t.${what}() needs an element type`);
  return elem;
}

// The type's name in error messages.
function typeName(type) {
  switch (type.kind) {
    case "number": return "float64";
    case "time": return "time.Time";
    case "bytes": return "[]uint8";
    case "any": return "interface {}";
    case "array": return "[]" + typeName(type.elem);
    case "map": return "map[string]" + typeName(type.elem);
    case "nullable": return "*" + typeName(type.elem);
    case "struct": return type.name || "struct";
    default: return type.kind;
  }
}

const ZERO_TIME = new Date(Date.UTC(1, 0, 1));
ZERO_TIME.setUTCFullYear(1);

function zero(type) {
  switch (type.kind) {
    case "string": return "";
    case "bool": return false;
    case "int": case "number": return 0;
    case "time": return new Date(ZERO_TIME.getTime());
    case "struct": {
      const o = {};
      for (const f of type.fields) o[f.name] = zero(f.type);
      return o;
    }
    default: return null; // bytes, any, array, map, nullable
  }
}

// ---- Decoding: JSON value -> normalized input ----

class DecodeError extends Error {}

const kindOf = (v) => {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "boolean") return "bool";
  return typeof v; // string, number, object
};

function typeError(value, type, ctx) {
  const what = typeof value === "number" && ["int", "number"].includes(type.kind) ? `number ${value}` : kindOf(value);
  const into = ctx.struct !== null
    ? `Go struct field ${ctx.struct}.${ctx.path.join(".")}`
    : "Go value";
  return new DecodeError(`json: cannot unmarshal ${what} into ${into} of type ${typeName(type)}`);
}

function decodeValue(type, value, ctx) {
  if (value === null) {
    // null clears reference-like values and is ignored for the others.
    return ["nullable", "array", "map", "any", "bytes"].includes(type.kind) ? null : zero(type);
  }
  switch (type.kind) {
    case "any": return value;
    case "string":
      if (typeof value !== "string") throw typeError(value, type, ctx);
      return value;
    case "bool":
      if (typeof value !== "boolean") throw typeError(value, type, ctx);
      return value;
    case "int":
      if (typeof value !== "number" || !Number.isSafeInteger(value)) throw typeError(value, type, ctx);
      return value;
    case "number":
      if (typeof value !== "number") throw typeError(value, type, ctx);
      return value;
    case "time": {
      if (typeof value !== "string") throw typeError(value, type, ctx);
      const re = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
      const d = new Date(value);
      if (!re.test(value) || Number.isNaN(d.getTime())) {
        throw new DecodeError(`parsing time ${JSON.stringify(value)}: not an RFC 3339 time`);
      }
      return d;
    }
    case "bytes": {
      if (typeof value !== "string") throw typeError(value, type, ctx);
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
        throw new DecodeError("illegal base64 data");
      }
      return Buffer.from(value, "base64");
    }
    case "nullable": return decodeValue(type.elem, value, ctx);
    case "array":
      if (!Array.isArray(value)) throw typeError(value, type, ctx);
      return value.map((v) => decodeValue(type.elem, v, ctx));
    case "map": {
      if (kindOf(value) !== "object") throw typeError(value, type, ctx);
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = decodeValue(type.elem, v, ctx);
      return out;
    }
    case "struct": {
      if (kindOf(value) !== "object") throw typeError(value, type, ctx);
      const out = zero(type);
      for (const [key, v] of Object.entries(value)) {
        const f = type.fields.find((x) => x.name === key)
          || type.fields.find((x) => x.name.toLowerCase() === key.toLowerCase());
        if (!f) {
          if (ctx.disallowUnknown) throw new DecodeError(`json: unknown field ${JSON.stringify(key)}`);
          continue;
        }
        out[f.name] = decodeValue(f.type, v, { ...ctx, struct: type.name, path: [...ctx.path, f.name] });
      }
      return out;
    }
    default:
      throw new DecodeError(`unsupported type ${type.kind}`);
  }
}

// decode checks a parsed JSON value against type. Throws DecodeError.
function decode(type, value, { disallowUnknown = true } = {}) {
  return decodeValue(type, value, { disallowUnknown, struct: null, path: [] });
}

// ---- Encoding: handler result -> JSON-ready value ----

class EncodeError extends Error {}

function isEmpty(type, v) {
  if (v === null || v === undefined) return true;
  switch (type.kind) {
    case "string": return v === "";
    case "bool": return v === false;
    case "int": case "number": return v === 0;
    case "array": return v.length === 0;
    case "map": return Object.keys(v).length === 0;
    case "bytes": return v.length === 0;
    default: return false; // structs and times are never empty
  }
}

function rfc3339Nano(d) {
  const iso = d.toISOString(); // YYYY-MM-DDTHH:MM:SS.mmmZ (or ±YYYYYY-)
  return iso.replace(/\.(\d+)Z$/, (_, frac) => {
    const f = frac.replace(/0+$/, "");
    return f ? `.${f}Z` : "Z";
  });
}

function encodeValue(type, v, path) {
  if (v === undefined || v === null) {
    if (["nullable", "array", "map", "any", "bytes"].includes(type.kind)) return null;
    return encodeValue(type, zero(type), path);
  }
  const bad = () => new EncodeError(`${path || "result"}: expected ${typeName(type)}, got ${kindOf(v)}`);
  switch (type.kind) {
    case "any": return v;
    case "string": if (typeof v !== "string") throw bad(); return v;
    case "bool": if (typeof v !== "boolean") throw bad(); return v;
    case "int":
      if (typeof v !== "number" || !Number.isInteger(v)) throw bad();
      return v;
    case "number":
      if (typeof v !== "number") throw bad();
      if (!Number.isFinite(v)) throw new EncodeError(`json: unsupported value: ${v}`);
      return v;
    case "time": {
      const d = v instanceof Date ? v : new Date(v);
      if (Number.isNaN(d.getTime())) throw bad();
      return rfc3339Nano(d);
    }
    case "bytes":
      if (!(v instanceof Uint8Array)) throw bad();
      return Buffer.from(v).toString("base64");
    case "nullable": return encodeValue(type.elem, v, path);
    case "array":
      if (!Array.isArray(v)) throw bad();
      return v.map((x, i) => encodeValue(type.elem, x, `${path}[${i}]`));
    case "map": {
      if (kindOf(v) !== "object") throw bad();
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = encodeValue(type.elem, v[k], `${path}.${k}`);
      return out;
    }
    case "struct": {
      if (kindOf(v) !== "object") throw bad();
      const out = {};
      for (const f of type.fields) {
        const fv = v[f.name];
        if (f.optional && isEmpty(f.type, fv)) continue;
        out[f.name] = encodeValue(f.type, fv, path ? `${path}.${f.name}` : f.name);
      }
      return out;
    }
    default:
      throw new EncodeError(`unsupported type ${type.kind}`);
  }
}

// encode returns the JSON text of v shaped by type. Throws EncodeError.
function encode(type, v) {
  return JSON.stringify(encodeValue(type, v, ""));
}

module.exports = { t, isType, typeName, zero, decode, encode, DecodeError, EncodeError };
