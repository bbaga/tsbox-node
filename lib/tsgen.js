"use strict";

// TypeScript declarations for a set of host functions: what you put in the
// tool description so the model knows the API it can call. Same output as
// tsbox-go's tsgen.go for equivalent types.

function declarations(funcs) {
  const defs = new Map();
  const typeOf = (type) => {
    switch (type.kind) {
      case "time": return "string /* RFC 3339 */";
      case "nullable": return typeOf(type.elem) + " | null";
      case "bool": return "boolean";
      case "int": case "number": return "number";
      case "string": return "string";
      case "bytes": return "string /* base64 */";
      case "array": {
        let elem = typeOf(type.elem);
        if (elem.includes("|") || elem.includes("/*")) elem = `(${elem})`;
        return elem + "[]";
      }
      case "map": return `Record<string, ${typeOf(type.elem)}>`;
      case "struct": {
        if (type.name === "") return structBody(type, "");
        if (!defs.has(type.name)) {
          defs.set(type.name, ""); // reserve first: handles recursive types
          defs.set(type.name, `interface ${type.name} ${structBody(type, "")}\n`);
        }
        return type.name;
      }
      default: return "unknown";
    }
  };
  const structBody = (type, indent) => {
    let b = "{\n";
    for (const f of type.fields) {
      if (f.doc) b += `${indent}  /** ${f.doc} */\n`;
      b += `${indent}  ${f.name}${f.optional ? "?" : ""}: ${typeOf(f.type)};\n`;
    }
    return b + indent + "}";
  };

  let api = "declare const api: {\n";
  for (const f of funcs) {
    const input = typeOf(f.input);
    const output = typeOf(f.output);
    if (f.doc) api += `  /** ${f.doc.replaceAll("*/", "* /")} */\n`;
    api += `  ${f.name}(input: ${input}): Promise<${output}>;\n`;
  }
  api += "};\n";

  let out = "";
  for (const k of [...defs.keys()].sort()) out += defs.get(k) + "\n";
  return out + api;
}

module.exports = { declarations };
