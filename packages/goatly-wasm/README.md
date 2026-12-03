# @goatly/wasm

[goatly](../goatly)'s GraphQL engine: `goatly-engine.wasm`, a Rust crate compiled to WebAssembly
that parses, validates and executes every query – a port of graphql-js' parser, validation and
coercion, field collection, goatly's own resolvers, the node query engine
(filters, sorts, indexes, caches), completion with graphql-js' errors, the result JSON and the
query's dependencies – and the JavaScript loader that knows its ABI.

goatly depends on this package and runs every query with it; you don't call it yourself. Why, how
it calls JS resolvers and loads nodes, and what it costs:
[docs/architecture-engine.md](../../docs/architecture-engine.md).

## Contents

| Path                     | What                                                                                                                        |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `crate/`                 | The Rust crate `goatly-engine`: the executor, the query engine, the node store, the value encoding (GV) and JS semantics    |
| `src/engine.ts`          | The loader: instantiation, the calls into JS (answered by an `EngineHost`), executions and the resuming of suspended fields |
| `src/gv.ts`              | GV, the value encoding between JS and the engine (`crate/src/gv.rs` has its table)                                          |
| `scripts/build-wasm.mjs` | Compiles the crate for `wasm32-unknown-unknown` to `dist/goatly-engine.wasm`                                                |
| `types/index.d.ts`       | The types of the package                                                                                                    |

It does not depend on goatly. goatly describes its schema and documents to the engine and answers
its calls (`src/node/engine/` there).

## API

```ts
import { Engine, type EngineHost } from "@goatly/wasm"

const engine = new Engine(host) // host: EngineHost – resolvers, custom scalars, nodes, …
engine.setSchema(schemaIR) // the type system and resolver kinds (goatly's engine/schema-ir.ts)
const prepared = engine.prepare(source, { validate: true, register: true })
// prepared.kind: "syntax" (an error with its position), "invalid" (errors), "valid" (doc: EngineDoc)
const doc = prepared.doc
const exec = engine.reserveExec() // the host prepares its state for this id
const { data, errors, nodes, connections } = await engine.execute(doc, {
  json: true,
  exec,
  variables,
})
const { ids } = await engine.query({ type, types, filter, sort, firstOnly: false })
```

The engine calls the host while it runs (`EngineHost`: a resolver, `source[field]` of a JS value,
a custom scalar's `serialize`, the nodes of a type, …); the host must not call the engine from
there – the API that does (`execute`, `query`) is asynchronous and starts afterwards. A resolver's
promise suspends its field: `execute` resolves once no field is pending. A query blocked on views
(filter or sort values of resolved fields) asks the host to `materialize` them and runs again.

One `Engine` per thread, each on its own memory. A call that traps (a bug in the engine) fails
its execution, and the next call creates a new instance.

## Build

```bash
pnpm --filter @goatly/wasm build   # tsdown (the loader), then cargo (dist/goatly-engine.wasm)
pnpm --filter @goatly/wasm test:crate
```

The module is built in CI and when the package is published, and is not committed. Building it
needs Rust and its `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`).
Without them `pnpm build` warns and skips it (in CI, with `CI=true` or `GOATLY_WASM_REQUIRED=1`,
it fails); goatly can't run queries until it is built. `prepack` refuses to pack the package
without the module.

It is published together with goatly, at the matching version: see
[Publishing](../../CONTRIBUTING.md#publishing).
