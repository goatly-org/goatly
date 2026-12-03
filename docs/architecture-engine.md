# Architecture: the GraphQL engine in Rust

Every GraphQL query goatly runs – page queries, static queries, the `graphql` of `createPages` and
other APIs, develop's GraphiQL, `nodeModel.findAll/findOne` – executes in `goatly-engine.wasm`, a
Rust crate compiled to WebAssembly (package [`@goatly/wasm`](../packages/goatly-wasm)). It replaced
goatly's JS query executor (`query/execute.ts` with graphql-js' `execute` as its fallback), its JS
query engine (`schema/query-engine.ts`) and the WASM data side of the page queries that ran
alongside them. This page records the decisions behind it as architecture decision records: the
context, what was decided, and the alternatives that were considered.

## Contents

- [Context](#context)
- [Overview](#overview)
- [Decisions](#decisions)
  1. [One engine for every query; graphql-js parses and validates](#1-one-engine-for-every-query-graphql-js-parses-and-validates)
  2. [goatly's own resolvers in Rust, every other resolver a call into JS](#2-goatlys-own-resolvers-in-rust-every-other-resolver-a-call-into-js)
  3. [A resolver's promise suspends its field](#3-a-resolvers-promise-suspends-its-field)
  4. [graphql-js' errors: a query with errors runs again with every resolver in JS](#4-graphql-js-errors-a-query-with-errors-runs-again-with-every-resolver-in-js)
  5. [Nodes loaded from the datastore, decoded in Rust, slim, kept current by change ticks](#5-nodes-loaded-from-the-datastore-decoded-in-rust-slim-kept-current-by-change-ticks)
  6. [Filters and sorts on resolved fields: views of links in Rust, the others in JS](#6-filters-and-sorts-on-resolved-fields-views-of-links-in-rust-the-others-in-js)
  7. [An engine per thread, with memory of its own](#7-an-engine-per-thread-with-memory-of-its-own)
  8. [The semantics of the JS engine, exactly](#8-the-semantics-of-the-js-engine-exactly)
  9. [A required module, built in CI and at publish](#9-a-required-module-built-in-ci-and-at-publish)
- [How it is checked](#how-it-is-checked)
- [Measured effect](#measured-effect)
- [Known limits](#known-limits)
- [Where the code is](#where-the-code-is)

## Context

goatly had three ways to run a query: graphql-js' `execute`, a compiled JS executor that gave the
same results faster (falling back to graphql-js on errors and for documents it did not plan), and,
for page queries of builds whose shapes it supported, a Rust/WASM data side with a projected node
store shared by all threads (falling back to JS per query and per page). Three implementations of
the same semantics, each with its own list of what it did not cover, and a JS query engine under
the first two.

The engine replaces all of them with one implementation in Rust that runs everything. What only JS
can do – run resolvers written in JS (plugins, `createResolvers`, introspection), hold values that
are not plain data, serialize custom scalars – is a call into JS from inside the engine, per field,
instead of a reason to run the whole query elsewhere.

## Overview

```
goatly (JS)                                              goatly-engine.wasm (Rust), per thread
───────────                                              ─────────────────────────────────────
GraphQLSchema ── schema-ir.ts ──► types, fields, resolver kinds ──► Schema
document ── graphql-js parse + validate ── document.ts ──► selections ──► Doc
runGraphQL: variables coerced (graphql-js) ──────────────────────► Exec: collect fields,
                                                                    resolve, complete, errors
            ◄── host calls: JS resolvers, arguments, @skip/@include,
                abstract types, custom scalars, regex/glob, nodes ──┘
            ◄── result: JSON text (page queries) or data, errors, dependencies
nodeModel.findAll/findOne ──────────────────────────────────────► query engine (filters, sorts,
                                                                    indexes, result cache)
```

- `src/node/engine/` in goatly is the engine's host: the schema IR, the document compiler, the
  answers to the engine's calls, `executeDocument` (what `runGraphQL` runs) and `queryNodeIds`
  (what `nodeModel` and the JS variants of goatly's root resolvers run).
- `@goatly/wasm` holds the crate (`crate/`), its build script and the loader (`src/engine.ts`,
  `src/gv.ts`): instantiation, the value encoding between the two sides (GV), the calls into JS,
  and the loop that resumes suspended fields.

## Decisions

### 1. One engine for every query; graphql-js parses and validates

**Decision.** The engine executes every operation: field collection with fragments and type
conditions, `@skip`/`@include`, aliases, `__typename`, abstract types, completion of lists and
non-null types, errors and null propagation, the result (JSON text for page queries, which are only
serialized; prototype-less objects for API callers, like graphql-js') and the query's data
dependencies. graphql-js still parses and validates documents and coerces variables and arguments:
the schema lives in JS (graphql-compose, plugins' type builders, inference), and its validation and
coercion rules are graphql-js'.

**Alternatives.** _A GraphQL front end in Rust_ (parser, validation, coercion): a second schema to
keep in sync with what plugins build in JS, for work that is cached per document (validation) or
small per execution (coercion). _Keeping the JS executor next to the engine as a fallback_: two
paths with their own coverage gaps, which is what this replaces.

### 2. goatly's own resolvers in Rust, every other resolver a call into JS

**Decision.** The schema IR tags each field with its resolver's kind (`schema/resolver-kinds.ts`):
the root fields `x(...)` and `allX(...)`, `@link` by id, `@dateformat` of the field's own value,
`Node.parent`/`children`, `childX`/`childrenX` and the connection aggregates run in the engine on
values it holds. Any other resolver – a plugin's, one `createResolvers` wraps, introspection's – is
`Op::Resolve`: the engine hands JS the field group (for the resolve info), the source and the
response path; JS calls the resolver with graphql-js' arguments, context and info. A native
resolver also calls JS when it meets something it does not reproduce exactly (a value only JS
holds, `@dateformat` in another locale or with `fromNow`, an aggregate over a resolved field).

Sources reach JS as the objects resolvers would get from graphql-js: a node by id from the
datastore, a value inside a node by its path in that node (so `nodeModel.findRootNodeAncestor` finds
it), values only JS holds by handle.

**Alternatives.** _Lowering whole queries and running them in JS when one field is unsupported_
(the WASM data side's approach): most real queries have one plugin field somewhere, and then the
whole query ran in JS.

### 3. A resolver's promise suspends its field

**Decision.** A JS resolver that returns a promise leaves its result slot pending; the engine goes
on with the other fields, as graphql-js does. When the promise settles, the loader calls the
engine again (`goatly_exec_resume`), which completes that slot – maybe calling more resolvers, maybe
suspending again. The execution finishes when no slot is pending. Several executions can be
suspended at once (`nodeModel` calls from resolvers start their own).

The engine is never called from inside one of its calls into JS: everything the host does there is
synchronous and engine-free, and the APIs that call the engine (`nodeModel`, `graphql`) are async
and start after the current call returned.

**Alternatives.** _JS Promise Integration_ (suspending the WASM stack): not available in every
runtime goatly supports (Node 22, Bun). _Waiting for all promises of a round, then resuming them
together_: a resolver whose promise depends on a later round would never settle.

### 4. graphql-js' errors: a query with errors runs again with every resolver in JS

**Decision.** goatly's own resolvers return promises in the schema (Gatsby's do, plugins chain on
them), and graphql-js calls them; the engine runs them natively or calls their synchronous
variants. The values are the same, but with an error the order in which fields complete can change
which sibling fields still run and which errors are reported. A query whose execution reports
errors therefore runs once more in strict mode, where every field with a resolver calls it in JS
without the synchronous variants, and that result is returned. Errors are graphql-js' (`locatedError`
with the field nodes and the response path; the engine's own messages are graphql-js' messages).

**Alternatives.** _Making native resolvers asynchronous_ (a suspended slot per goatly resolver): a
cost on every query for what only queries with errors need.

### 5. Nodes loaded from the datastore, decoded in Rust, slim, kept current by change ticks

**Decision.** The engine loads the nodes it reads from goatly's datastore: all nodes of a type for
a query over the type (`Op::LoadType`), one node by id for links and lookups (`Op::LoadNode`). A
datastore that keeps nodes encoded – the logfile and SQLite stores, with msgpackr and `NODE_CODEC` – hands the
engine its records' bytes (`getRawNode`, `iterateRawNodesByType`) and its shared record structures
(`getNodeStructures`, sent again when they change), and the engine decodes them itself
(`msgpackr.rs`): nothing is decoded in JS. A record with a value only JS can hold (a Map, a Set, a
RegExp, a cycle, a value nested deeper than 1000 levels) is sent as a value by JS instead, as are
the nodes of other datastores.

Nodes are loaded slim: a top-level field that takes more than 1 KB (a body, rich text) is left out
– a long string is skipped without being read – and read from the whole node, loaded then and
kept in a bounded cache, when a query reads it. Nodes loaded by id are kept in a cache bounded by
size as well, so the engine's memory stays flat however many pages a thread queries.

What the engine loaded stays current through goatly's per-type change ticks (`getTypesTick`): every
entry into the engine passes the global tick, and while it is unchanged nothing is checked; after a
change, a type's tick is asked once per entry and what was loaded at an older one is loaded again.
A new datastore, a store reset or a `load()` drops everything.

Reads of SitePage nodes are reported per query (`Op::Reading`), before anything is loaded: goatly
creates SitePage nodes when they are first read, and query workers defer the pages whose queries
read nodes they do not have.

**Alternatives.** _Decoding nodes in JS and encoding them again for the engine_ (the first version):
every node decoded twice, and the JS garbage of it. _Reading the segment files in Rust_ (the WASM
data side's way): no copy through JS, but file descriptors to keep across compactions; handing the
records over costs a copy and keeps the store's file handling in one place. _Projected stores_
(only the fields known plans read): a query from a resolver can read any field.

### 6. Filters and sorts on resolved fields: views of links in Rust, the others in JS

**Decision.** A filter or sort that reads a field with a resolver needs the resolver's value for
every node ("views"). When every resolved field it reads is an `@link` by id – the tag, author and
category pages of a CMS site – the engine computes the views itself, as materialization does:
links resolved, nested fields read on the linked nodes, the ids read recorded as dependencies.
Otherwise the engine answers the query `Blocked` on a request; JS materializes the
views of all nodes of the types (`engine/materialize.ts`, the former JS engine's code, calling the
resolvers), and the query runs again with them. Views are kept with the global change tick they
were computed at and the nodes and types their resolvers read (the query's dependencies). Requests
of the same shape at the same time – the author pages of a site – are computed once and sent to
the engine once.

### 7. An engine per thread; the query workers share one memory and its node store

**Decision.** Each thread that runs queries (the main thread, every query worker) has an engine of
its own: its own instance, stack, TLS block and heap, its own caches and executions. The module
targets `wasm32-wasip1-threads` and imports its memory: the main thread's engine runs on a memory of
its own, the query workers' engines on one shared memory (`createEngineMemory`, at most eight live
workers per memory – one holds 4 GiB for all of them). On that memory, all nodes of a type are
loaded once, by the first worker whose query reads them, into the shared node store (`shared.rs`):
the datastore's records copied to pages no heap holds, with an index by id. The other workers read
the same table (`Node::Shared`) and decode a node's fields when a query reads them (the bounded
cache of decoded objects is each engine's own). A worker that reads a type another one is loading
waits for it (`Atomics.wait`); when the loading worker is gone, a waiting one takes the load over.

A table is freed when no engine holds it any more. An entry records which threads hold its table
(a bit per thread slot); a thread holds it while any of its values – the type's node list, a
cached query result – refers to one of its nodes (`shared::Held`, counted by `Rc`). An engine lets
go of a type no execution read during its last 1,000 (`Store::let_go_idle`: the type's node
lists and the cached query results with its nodes are dropped; a later query loads it again),
when it drops its caches (the memory governor's `clearEngineCaches` under memory pressure, a
reset), when it is released, or when a type it changed itself replaces the shared one; a worker
that exits lets go when another engine notices its slot is gone (`shared::sweep` on every entry
into an engine). A freed table's pages go to the memory's free spans (`threads::give_free`),
which the next tables and the engines' heaps take before they grow the memory.

Each thread's heap is its own (talc in thread-local storage, growing the memory with
`memory.grow`, which is atomic: no locks). The threads' slots (`threads.rs`, statics on the
memory) record what memory each owns; when a worker exits, the main thread marks its slot gone and
the next engine started adopts that memory into its heap. A trapped engine's slot is never adopted.

Change ticks are each thread's own, so tables are by epoch – the main thread's change tick when it
started the worker: workers of one epoch read the same persisted nodes. A worker uses the store
only for types it changed no node of since its engine started; a type it changed it loads for
itself, as the main thread always does.

**Alternatives.** _A memory per engine_ (this engine's first version): each query worker loaded the
nodes its queries read – with 400,000 nodes of one type, 200 MB per worker. _A sealed store built
before the workers start_ (the WASM data side's way): only the fields of queries known up front,
and a resolver's query can read any field; the shared store loads whole types when a query first
reads them.

**Consequences.** The memory governor counts a worker's heap and stack (`WorkerControl.ENGINE`)
and its share of the shared store's tables (`WorkerControl.SHARED`, divided among the workers on
the memory); `--verbose` logs both, and the free pages, when a worker finishes. A WebAssembly
memory never shrinks – freed pages are reused within it, not returned to the system: the main thread drops its engine (and with it its memory) before
the query workers start; a worker's engine memory goes to the next worker started. The allocator
grows a heap by an eighth (at least 1 MiB) at a time – growing it page by page made every large
allocation a `memory.grow` – and serves blocks up to 256 bytes from size classes of their own (talc
alone scanned for aligned blocks: 5 s of a build with 400,000 nodes). Thread-locals with
destructors are wrapped in `ManuallyDrop` (`NoDrop`): registering a TLS destructor deadlocks in
this target's libc.

### 8. The semantics of the JS engine, exactly

**Decision.** Results must be what the former JS path gave: incremental builds compare result
hashes and recorded dependencies across builds. The engine reproduces JS' semantics where queries
depend on them: `===` and SameValueZero, `ToNumber` and the relational operators for filters on
mixed types, `compareAscending` for sorts – sorted with a port of V8's TimSort (`timsort.rs`), so
that a comparator that is not transitive (mixed strings and numbers) gives V8's order –, `regex` and
`glob` by JS' `RegExp` and picomatch (calls into JS), JSON text as `JSON.stringify` writes it
(number formatting, escapes, lone surrogates: strings are WTF-8), graphql-js' scalar serialization
(the common cases natively, the rest by the type's `serialize` in JS).

### 9. A required module, built in CI and at publish

**Decision.** goatly has one query engine: `goatly-engine.wasm`, built from the crate by
`packages/goatly-wasm/scripts/build-wasm.mjs` as part of `pnpm build`, and shipped in
`@goatly/wasm`'s `dist`. There is no JS fallback. Without Rust (or the `wasm32-wasip1-threads`
target) a local build warns and skips the module; in CI (`CI=true`), at publish
(`GOATLY_WASM_REQUIRED=1`) and before packing (`--check`) a missing module fails instead.

**Alternatives.** _Keep the JS engine as a fallback_: two engines whose results must match, every
change made twice, and the slower one taken without notice where Rust is missing.

**Consequences.** Contributors need Rust to build goatly from source (see CONTRIBUTING.md); users
don't – the published package ships the module, which runs wherever Node 22 or Bun runs.

## How it is checked

- `test/execute.test.ts`: the engine against graphql-js' `execute` on the same schema – data with
  key order, errors with messages, locations and paths, recorded dependencies, and the resolver
  calls with their arguments, paths and order – for queries with links, dates, aggregates, groups,
  interfaces and unions, fragments, introspection, variable conditions and failing resolvers.
- `test/query-engine-fuzz.test.ts`: the engine's filters and sorts against the former JS engine's
  (`compileFilter`, `compareAscending`) on seeded random node values and filters.
- `test/query-parity.test.ts`: random sequences of node writes and queries with warm caches give
  what a fresh engine gives, with the logfile and SQLite stores.
- `test/engine.e2e.test.ts`: a site with edge cases built in query workers and in the main thread,
  incrementally after edits and with Bun, must give the same output and query state; with
  `GOATLY_REFERENCE_BIN` it is also compared with another goatly's build (byte-identical pages and
  query state with the goatly before the engine).

## Measured effect

On a 4-core VM (noisy: compare within a row), Node 22.23, the logfile store, the code before the
engine (the JS engine and the WASM data side) and the engine:

|                                                                |        before |        engine |
| -------------------------------------------------------------- | ------------: | ------------: |
| Page queries alone, 10,001 pages (`query-bench.mjs`)           |        1.73 s |        1.40 s |
| Page queries alone, 50,001 pages                               |         7.6 s |         7.5 s |
| … peak RSS of the 50,001 pages                                 |        424 MB |        550 MB |
| API site, large profile, 5,502 pages (`bench.mjs`): cold build | 8.4 s, 688 MB | 7.3 s, 860 MB |
| … warm build, nothing changed                                  | 3.0 s, 341 MB | 2.5 s, 386 MB |
| … one post edited                                              | 3.2 s, 383 MB | 2.8 s, 398 MB |
| … one author edited                                            | 3.8 s, 514 MB | 3.2 s, 545 MB |
| … post template edited                                         | 5.3 s, 500 MB | 4.6 s, 540 MB |

With the SQLite store (`--datastore sqlite`, two runs each), raw records against decoded nodes
(`GOATLY_ENGINE_RAW=0`): the cold build 9.7 s and 1,162 MB against 9.6 s and 1,493 MB, warm builds
5–8% faster (2.8 s against 3.0 s with nothing changed, 4.6 s against 5.0 s after a template edit).

A review measured the API benchmark site with 8,652 pages (3 workers on 4 cores, 16 GB, cold
builds, the runs alternating; the step "run page queries and build static HTML"):

|                                                          | before                   | engine                  |
| -------------------------------------------------------- | ------------------------ | ----------------------- |
| 8,237 nodes                                              | 7.3–8.4 s, 1.0 GB        | 6.6–8.0 s, 0.9–1.0 GB   |
| 408,237 nodes (400,000 more, sorted by every post query) | 16.7–17.1 s, 1.9 GB      | 16.8–17.7 s, 3.1–3.2 GB |
| … with 3 GB of memory to plan with                       | 16.0–20.3 s, 1–2 workers | 18.3–22.6 s, 1 worker   |

(Build memory is the peak PSS of the process tree, in the review's rows its peak RSS.) Results and
recorded dependencies are the same (the query benchmark compares a digest of them; the CI job
"Engine vs. the JS engine" builds a site with the goatly before the engine and compares the files
and the query state). These builds used more memory than before: each query worker held an engine
with the nodes it read, where the WASM data side shared one store between all threads – with
408,237 nodes 642 MB per worker next to a heap of 140 MB (instead of 300–340 MB).

Since then the engine keeps nodes as the datastore's records (decoded when a query reads them),
and the query workers share one memory and its node store. The same site with 408,237 nodes (8,439
pages, 3 workers, one run each on the noisy 4-core VM, the step "run page queries"; the last two
rows ran one after the other):

|                                        | engine memory, 3 workers               | peak RSS | page queries |
| -------------------------------------- | -------------------------------------- | -------: | -----------: |
| engine on a memory per worker          | 1,038 MB (900 MB in use)               |        – |        6.9 s |
| raw records                            | 657 MB (588 MB in use)                 |        – |        7.8 s |
| shared memory, a node store per worker | 720 MB (610 MB in use)                 | 1,731 MB |        8.1 s |
| shared memory and node store           | 371 MB (212 MB in use) + 103 MB shared | 1,505 MB |        6.2 s |

## Known limits

- Custom stores without `getRawNode` / `iterateRawNodesByType` / `getNodeStructures` send decoded
  nodes, which JS encodes again for the engine.
- The main thread's engine has its own copy of the nodes (it runs while nodes change); so has a
  query worker for a type it changed itself.
- A shared table is freed only when every worker on the memory let go of it: a type idle for 1,000
  executions in each of them, or their caches dropped. A type read again after that is loaded
  again. Freed pages are reused within the memory; the memory itself never shrinks while its
  workers run.
- Asynchronous `resolveType` and `isTypeOf` (a promise) are not supported: the field errors.
- A nullable field whose resolver fails after an error of a sibling nulled the object they are in
  is reported; graphql-js drops that error when it comes after the null. Which comes first depends
  on when promises settle, and goatly's own resolvers (links, lookups) resolve at once in the
  engine, where graphql-js waits for their promises.
- The engine's copy of a node follows node actions (change ticks): a plugin that changes a node
  object in place without an action is not seen until the type changes – as with goatly's logfile
  store, and Gatsby's LMDB, which store nodes serialized too.
- A memory is at most 4 GiB (wasm32): the main thread's engine, or up to eight query workers'
  engines and their shared node store. In practice far less: nodes are records, slim, and the
  caches of decoded and whole nodes are bounded.

## Where the code is

- `packages/goatly-wasm/crate/src`: `exec.rs` (the executor), `query.rs` (filters, sorts, indexes,
  views, result cache), `store.rs` (nodes and their freshness), `msgpackr.rs` (the datastore's
  records), `schema.rs`, `val.rs`, `gv.rs` (the value encoding), `host.rs` (the calls into JS),
  `abi.rs` (the exports), `shared.rs` (the query workers' node store), `threads.rs` (thread slots,
  the arena), `alloc.rs` (the per-thread allocator), `jsv.rs` (JS semantics), `timsort.rs`,
  `json.rs`, `date.rs`
  (`@dateformat`'s English programs), `lru.rs`, `fx.rs`.
- `packages/goatly-wasm/src`: `engine.ts` (the loader), `gv.ts`.
- `packages/goatly/src/node/engine`: `index.ts` (the host, `executeDocument`, `queryNodeIds`),
  `schema-ir.ts`, `document.ts`, `materialize.ts`.
- Debugging: `GOATLY_ENGINE_TRACE=1` prints the engine's calls into JS (count and bytes by kind)
  and its memory at exit; `GOATLY_ENGINE_FILE` loads another `goatly-engine.wasm`;
  `GOATLY_ENGINE_RAW=0` sends nodes decoded instead of as the datastore's records.
