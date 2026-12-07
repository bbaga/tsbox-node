"use strict";

// tsbox for Node: run untrusted TypeScript in a hardened, per-request
// sandbox against an API you define. A port of tsbox-go (github.com/bbaga/tsbox)
// with the same engine, script environment, limits and HTTP API.

const { t } = require("./types");
const { newRegistry, register, Registry } = require("./registry");
const { PermissionSet, resolve, validatePolicy, withPrincipal, principalFrom } = require("./rbac");
const { newSandbox, defaultConfig, isUnknownScript, ERR_UNKNOWN_SCRIPT, Sandbox } = require("./sandbox");
const { fixedClock, ENGINE_VERSION, ENGINE_SHA256 } = require("./engine");
const httpapi = require("./httpapi");

module.exports = {
  t,
  newRegistry, register, Registry,
  PermissionSet, resolve, validatePolicy, withPrincipal, principalFrom,
  newSandbox, defaultConfig, isUnknownScript, ERR_UNKNOWN_SCRIPT, Sandbox,
  fixedClock, ENGINE_VERSION, ENGINE_SHA256,
  httpapi,
};
