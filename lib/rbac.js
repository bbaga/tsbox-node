"use strict";

// Permissions are "resource:action", e.g. "recipes:read". Grants may use
// wildcards: "recipes:*" or "*". A Policy maps role names to granted
// permissions: { viewer: ["recipes:read"], admin: ["*"] }.
//
// A Principal is who an execution runs as: { id, roles }. Authenticate the
// caller in your server and build it from your user store; never take it
// from the request body.

class PermissionSet {
  constructor(perms = []) { this.set = new Set(perms); }

  has(want) {
    if (this.set.has("*") || this.set.has(want)) return true;
    const i = want.indexOf(":");
    return i >= 0 && this.set.has(want.slice(0, i) + ":*");
  }
}

// resolve returns the union of grants for the principal's roles. Unknown
// roles grant nothing.
function resolve(policy, principal) {
  const perms = [];
  for (const role of (principal && principal.roles) || []) {
    if (Object.prototype.hasOwnProperty.call(policy, role)) perms.push(...policy[role]);
  }
  return new PermissionSet(perms);
}

// validatePolicy throws if the policy grants a permission no registered
// function requires and that isn't a wildcard: catches typos like "recipe:read".
function validatePolicy(policy, registry) {
  const known = new Set();
  const resources = new Set();
  for (const f of registry.funcs.values()) {
    known.add(f.requires);
    resources.add(f.requires.split(":")[0]);
  }
  for (const [role, perms] of Object.entries(policy)) {
    for (const perm of perms) {
      if (perm === "*" || known.has(perm)) continue;
      const i = perm.indexOf(":");
      if (i >= 0 && perm.slice(i + 1) === "*" && resources.has(perm.slice(0, i))) continue;
      throw new Error(`role ${JSON.stringify(role)} grants ${JSON.stringify(perm)}, which no function requires`);
    }
  }
}

// The context a host function receives: the run's AbortSignal, the calling
// principal, and the caller's own context (e.g. the HTTP request).
function withPrincipal(ctx, principal) {
  return { ...(ctx || {}), principal };
}

// principalFrom returns the principal of the execution calling a host
// function, or undefined.
function principalFrom(ctx) {
  return ctx ? ctx.principal : undefined;
}

module.exports = { PermissionSet, resolve, validatePolicy, withPrincipal, principalFrom };
