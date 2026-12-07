# tsbox-node

A Node.js port of [tsbox](https://github.com/bbaga/tsbox): run untrusted
TypeScript inside a hardened, per-request sandbox in your Node service,
against an API you define. It uses the same engine (`tsbox-engine.wasm`),
the same script environment, the same limits and the same HTTP API as the
Go version, so clients and scripts work unchanged against either.

It follows tsbox at the commit in [`TSBOX_COMMIT`](TSBOX_COMMIT): the
engine is built from that commit, and the parity tests run that commit's
Go example service next to the Node one.

```sh
npm install github:bbaga/tsbox-node   # one dependency: esbuild, pinned to the version tsbox-go uses
```

## Usage

```js
const tsbox = require("@bbaga/tsbox");
const { t } = tsbox;

// Types play the role of Go structs: they become the TypeScript declarations
// the model sees, and they check the input of every call.
const Recipe = t.struct("Recipe", {
  id: t.string(),
  name: t.string(),
  servings: t.int(),
});
const IDInput = t.struct("IDInput", { id: t.string() });

const reg = tsbox.newRegistry();
tsbox.register(reg, { name: "getRecipe", requires: "recipes:read", doc: "Get a recipe by id.", input: IDInput, output: Recipe },
  async (ctx, input) => store.get(input.id)); // ctx: { signal, principal, caller }

const sb = await tsbox.newSandbox(reg, { viewer: ["recipes:read"], admin: ["*"] });

const principal = { id: "vera", roles: ["viewer"] };
sb.declarations(principal);                       // TypeScript for this caller
await sb.execute(principal, "return (await api.getRecipe({ id: input.id })).name", '{"id":"r1"}');
// -> { scriptId, result: "Tomato soup", hostCalls: 1, durationMs }

// HTTP: the same routes as tsbox-go's httpapi.
const code = tsbox.httpapi.newHandler(sb, { authenticate: (req) => principalFromYourAuth(req) });
const routes = code.mount("/v1/code");
http.createServer((req, res) => { if (!routes(req, res)) yourOwnRouting(req, res); });
```

## The engine

The engine is found and verified exactly like in tsbox-go: `config.engine`,
`config.enginePath` or `TSBOX_ENGINE_PATH`, checked against
`config.engineSHA256` or `TSBOX_ENGINE_SHA256`. Get it from the
[tsbox release](https://github.com/bbaga/tsbox/releases) matching
`TSBOX_COMMIT`, or build it:

```sh
make engine         # clones tsbox at TSBOX_COMMIT into .cache/ and runs its engine/build.sh
make engine-hash    # the sha256 to put in TSBOX_ENGINE_SHA256
```

See [Installing the engine](https://github.com/bbaga/tsbox#installing-the-engine).

[`examples/recipes`](examples/recipes/main.js) is the Node twin of the Go
example service.

## Go to Node

| tsbox-go | Node |
|---|---|
| `tsbox.Register[In, Out](reg, Spec{Name, Doc, Requires}, fn)` | `register(reg, { name, doc, requires, input, output }, fn)` |
| Go structs, `json` and `doc` tags | `t.struct(name, fields)`, `t.object(fields)` (anonymous), field `{ type, optional, doc }` |
| `string`, `bool`, `int`, `float64`, `time.Time`, `[]byte`, `any` | `t.string()`, `t.bool()`, `t.int()`, `t.number()`, `t.time()`, `t.bytes()`, `t.any()` |
| `[]T`, `map[string]T`, `*T` | `t.array(T)`, `t.map(T)`, `t.nullable(T)` |
| `,omitempty` | `optional: true` |
| `context.Context` | `ctx.signal` (aborts at the deadline or on cancellation), `ctx.caller` |
| `PrincipalFrom(ctx)` | `principalFrom(ctx)` |
| `tsbox.New(reg, policy, cfg)` | `await newSandbox(reg, policy, cfg)` (missing config fields take their defaults) |
| `Config.Timeout` (Duration) | `config.timeoutMs` |
| other `Config` fields | the same names in camelCase |
| `sb.Execute(ctx, p, code, input)` | `await sb.execute(p, code, input, { signal, context })` |
| `sb.Run(ctx, p, id, input)` | `await sb.run(p, id, input, { signal, context })` |
| `errors.Is(res.Err(), ErrUnknownScript)` | `isUnknownScript(res)` |
| `sb.Prepare(code)` returns an error | `sb.prepare(code)` throws |
| `httpapi.New(sb, Options{...})` | `httpapi.newHandler(sb, { authenticate, maxBodyBytes, disableScripts, onResult })` |
| `h.Mount(mux, prefix)` | `h.mount(prefix)` returns `(req, res) => handled` |

Inputs to `execute`/`run` are JSON text (a string or Buffer), like Go's
`json.RawMessage`. `result` in the returned object is the parsed value.

## How it runs

Scripts run in worker threads. Each thread runs one script at a time and
keeps one fresh engine instance ready; a run uses that instance once, then
the instance is dropped and the thread creates the next one (about 0.4 ms).
Instances are never reused, as in tsbox-go; only the threads are. Up to
`poolSize` idle threads are kept warm; more start when concurrent runs need
them, and the extra ones stop when they go idle.

Host calls block the script like in tsbox-go: the thread waits on a shared
flag (`Atomics.wait`) while your async handler runs on the main thread. At
the deadline the script is stopped through QuickJS's interrupt handler; a
run stuck in a handler that ignores `ctx.signal` is abandoned after the same
50 ms grace period and counted in `stats()`, and its thread returns to the
pool when the handler finally returns. A script stuck inside the engine past
the grace period has its thread terminated. The wasm memory cap is written
into the module's memory section after the hash check, since V8 has no
equivalent of wazero's `WithMemoryLimitPages`.

Performance on an M-series Mac: about 4,000 runs per second one after
another, 0.17 ms median per run including one host call. Each warm thread is
its own V8 isolate, so 8 threads (the default `poolSize`) hold roughly
400 MiB resident; lower `poolSize` to trade memory for start-up latency
under bursts.

## Differences from tsbox-go

- Errors produced by Go's `encoding/json` have their own wording here: the
  details after `invalid JSON body:` and `json: cannot unmarshal ...` in
  invalid host function input. Everything else, including script errors and
  their stack traces, is the same.
- `config.now` must be `null` or come from `fixedClock(date)`; arbitrary
  clock functions aren't supported.
- Engine traps (bugs in the engine itself, not script errors) have V8's
  wording after `engine failure:`.
- Starting a worker thread costs about 10 ms. It only happens when more
  runs are in flight at once than there are idle threads.

## Tests

```sh
make test                       # everything; clones tsbox and builds the engine if needed
make test TSBOX_DIR=../tsbox    # use an existing tsbox checkout instead
make test-unit                  # pure logic: no engine, no Go
```

`test/parity.test.js` starts the Go and Node recipe services and sends both
the same 74 requests, comparing status, content type and body. It also
checks that esbuild is the version tsbox-go uses, so scripts transpile to
the same code.

To follow a new tsbox version: update `TSBOX_COMMIT` (and esbuild in
`package.json` if tsbox's `go.mod` changed it), then `make test`.
