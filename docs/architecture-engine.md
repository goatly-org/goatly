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
  5. [Nodes loaded from the datastore through JS, slim, kept current by change ticks](#5-nodes-loaded-from-the-datastore-through-js-slim-kept-current-by-change-ticks)
  6. [Filters and sorts on resolved fields: views materialized in JS](#6-filters-and-sorts-on-resolved-fields-views-materialized-in-js)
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

### 5. Nodes loaded from the datastore through JS, slim, kept current by change ticks

**Decision.** The engine loads the nodes it reads from goatly's datastore, whatever store it is:
all nodes of a type for a query over the type (`Op::LoadType`), one node by id for links and lookups
(`Op::LoadNode`). Both are slim: a top-level field that takes more than 1 KB (a body, rich text) is
left out, and read from the whole node – loaded then, kept in a bounded cache – when a query reads
it. Nodes loaded by id are kept in a cache bounded by size as well, so the engine's memory stays
flat however many pages a thread queries.

What the engine loaded stays current through goatly's per-type change ticks (`getTypesTick`): every
entry into the engine passes the global tick, and while it is unchanged nothing is checked; after a
change, a type's tick is asked once per entry and what was loaded at an older one is loaded again.
A new datastore, a store reset or a `load()` drops everything.

Reads of SitePage nodes are reported per query (`Op::Reading`), before anything is loaded: goatly
creates SitePage nodes when they are first read, and query workers defer the pages whose queries
read nodes they do not have.

**Alternatives.** _Reading the logfile store's records from its segment files in Rust_ (the WASM
data side's way): no decoding in JS, but only for one datastore, with descriptor lifetimes across
compactions to manage. Left for later as a fast path (see [Known limits](#known-limits)).
_Projected stores_ (only the fields known plans read): a query from a resolver can read any field.

### 6. Filters and sorts on resolved fields: views materialized in JS

**Decision.** A filter or sort that reads a field with a resolver needs the resolver's value for
every node ("views"). The engine answers such a query `Blocked` on a request; JS materializes the
views of all nodes of the types (`engine/materialize.ts`, the former JS engine's code, calling the
resolvers), and the query runs again with them. Views are kept with the global change tick they
were computed at and the nodes and types their resolvers read (the query's dependencies). Requests
of the same shape at the same time – the author pages of a site – are computed once and sent to
the engine once.

### 7. An engine per thread, with memory of its own

**Decision.** Each thread that runs queries (the main thread, every query worker) instantiates the
engine on its own memory and loads the nodes its queries read. No shared memory, no threads in
WASM, no locks: the module targets `wasm32-unknown-unknown` and imports two functions.

**Alternatives.** _One store in shared memory for all threads_ (the WASM data side's way): the nodes
once instead of per worker, but a sealed store built before the workers start, which can only hold
the fields of queries known up front – and a resolver's query can read any field.

**Consequences.** Query workers each hold the nodes their queries read (slim) and their caches; the
memory governor counts a worker's engine memory with its heap (`WorkerControl.ENGINE`).

### 8. The semantics of the JS engine, exactly

**Decision.** Results must be what the former JS path gave: incremental builds compare result
hashes and recorded dependencies across builds. The engine reproduces JS' semantics where queries
depend on them: `===` and SameValueZero, `ToNumber` and the relational operators for filters on
mixed types, `compareAscending` for sorts – sorted with a port of V8's TimSort (`timsort.rs`), so
that a comparator that is not transitive (mixed strings and numbers) gives V8's order –, `regex` and
`glob` by JS' `RegExp` and picomatch (calls into JS), JSON text as `JSON.stringify` writes it
(number formatting, escapes, lone surrogates: strings are WTF-8), graphql-js' scalar serialization
(the common cases natively, the rest by the type's `serialize` in JS).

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

On a 4-core VM (noisy: compare within a row), Node 22.23, the logfile store:

|                                                      | before (JS engine and WASM data side) |     engine |
| ---------------------------------------------------- | ------------------------------------: | ---------: |
| Page queries alone, 10,001 pages (`query-bench.mjs`) |                                1.73 s |     2.33 s |
| Page queries alone, 50,001 pages                     |                                 7.6 s |     12.3 s |
| API site, large profile, 5,502 pages: cold build     |                             8.2–8.6 s | 9.4–12.0 s |
| … query workers' time on page queries (3 workers)    |                                 1.1 s |      6.1 s |
| … peak PSS of the cold build                         |                                688 MB |   1,367 MB |

The engine is slower than the code it replaced on these benchmarks: every node it reads is decoded
by the datastore in JS and encoded again for the engine, where the WASM data side read the logfile
store's records from its files in Rust, and the former JS engine read the decoded nodes directly.
Results and recorded dependencies are the same (the benchmark compares a digest of them).

## Known limits

- **Nodes cross from JS to Rust.** A logfile fast path – the engine reading the store's msgpackr
  records itself – would remove the JS decode and the second encoding.
- Asynchronous `resolveType` and `isTypeOf` (a promise) are not supported: the field errors.
- The engine's copy of a node follows node actions (change ticks): a plugin that changes a node
  object in place without an action is not seen until the type changes – as with goatly's logfile
  store, and Gatsby's LMDB, which store nodes serialized too.
- The memory is at most 4 GiB per thread (wasm32), in practice far less: nodes are slim and the
  caches of whole nodes are bounded.

## Where the code is

- `packages/goatly-wasm/crate/src`: `exec.rs` (the executor), `query.rs` (filters, sorts, indexes,
  views, result cache), `store.rs` (nodes and their freshness), `schema.rs`, `val.rs`, `gv.rs` (the
  value encoding), `host.rs` (the calls into JS), `abi.rs` (the exports), `jsv.rs` (JS semantics),
  `timsort.rs`, `json.rs`, `date.rs` (`@dateformat`'s English programs).
- `packages/goatly-wasm/src`: `engine.ts` (the loader), `gv.ts`.
- `packages/goatly/src/node/engine`: `index.ts` (the host, `executeDocument`, `queryNodeIds`),
  `schema-ir.ts`, `document.ts`, `materialize.ts`.
- Debugging: `GOATLY_ENGINE_TRACE=1` prints the engine's calls into JS (count and bytes by kind)
  and its memory at exit; `GOATLY_ENGINE_FILE` loads another `goatly-engine.wasm`.
