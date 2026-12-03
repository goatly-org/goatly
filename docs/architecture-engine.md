# Architecture: the GraphQL engine in Rust

Every GraphQL query goatly runs – page queries, static queries, the `graphql` of `createPages` and
other APIs, develop's GraphiQL, `nodeModel.findAll/findOne` – executes in `goatly-engine.wasm`, a
Rust crate compiled to WebAssembly (package [`@goatly/wasm`](../packages/goatly-wasm)), from the
document's text to its result: the engine parses, validates and executes it and coerces its
variables and arguments. It replaced
goatly's JS query executor (`query/execute.ts` with graphql-js' `execute` as its fallback), its JS
query engine (`schema/query-engine.ts`) and the WASM data side of the page queries that ran
alongside them, and graphql-js' parser, validation and coercion. This page records the decisions behind it as architecture decision records: the
context, what was decided, and the alternatives that were considered.

## Contents

- [Context](#context)
- [Overview](#overview)
- [Decisions](#decisions)
  1. [One engine for every query, with its own GraphQL front end](#1-one-engine-for-every-query-with-its-own-graphql-front-end)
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
document text ───────────────────────────────────────────────► parse, validate ──► Doc
runGraphQL: raw variables ───────────────────────────────────────► coerce variables, Exec:
                                                                    collect fields, arguments,
                                                                    resolve, complete, errors
            ◄── host calls: JS resolvers, abstract types, custom scalars
                (serialize, parseValue, parseLiteral), regex/glob, nodes ──┘
            ◄── result: JSON text (page queries) or data, errors, dependencies
nodeModel.findAll/findOne ──────────────────────────────────────► query engine (filters, sorts,
                                                                    indexes, result cache)
```

- `src/node/engine/` in goatly is the engine's host: the schema IR, the JS form of documents
  (`info.fieldNodes`, `info.operation`, … built from the AST the engine sends), the answers to the engine's calls, `executeDocument` (what `runGraphQL` runs) and `queryNodeIds`
  (what `nodeModel` and the JS variants of goatly's root resolvers run).
- `@goatly/wasm` holds the crate (`crate/`), its build script and the loader (`src/engine.ts`,
  `src/gv.ts`): instantiation, the value encoding between the two sides (GV), the calls into JS,
  and the loop that resumes suspended fields.

## Decisions

### 1. One engine for every query, with its own GraphQL front end

**Decision.** The engine executes every operation: field collection with fragments and type
conditions, `@skip`/`@include`, aliases, `__typename`, abstract types, completion of lists and
non-null types, errors and null propagation, the result (JSON text for page queries, which are only
serialized; prototype-less objects for API callers, like graphql-js') and the query's data
dependencies. It also is the GraphQL front end (`crate/src/gql/`): a port of graphql-js 16.15's
lexer and parser, its 26 validation rules (`specifiedRules`, goatly leaving out
`NoUnusedFragmentsRule`), the coercion of variables and arguments (`getVariableValues`,
`getArgumentValues`, `valueFromAST`, `coerceInputValue`), introspection, `printSchema` and `print`.
graphql-js is left as the type system only: the schema is built in JS (graphql-compose, plugins'
type builders, inference) as graphql-js objects, and `schema-ir.ts` describes all of it to the
engine – types, fields, arguments, input types, enum values, directives, default values,
descriptions and deprecations. Values only JS holds (a default value or an enum value that is not
plain data) stay in JS and are referred to by index; custom scalars' `parseValue` and
`parseLiteral` are calls into JS.

Messages, locations and their order are graphql-js': the port is checked against graphql-js on
fixtures (the parser's on 30,000 documents, validation on 2,287 documents over five schemas with
16,000 errors, coercion on hand-written and random values). Resolvers get graphql-js' `info`: the
engine sends the document's AST once, and JS builds the nodes from it (with `loc` and `toJSON`)
when a resolver first asks for them.

**Alternatives.** _graphql-js parsing and validating, the engine executing_ (the first version):
each document parsed twice (by graphql-js, then compiled into the engine's selections from its AST),
variables and arguments coerced in JS with a call into JS per field with arguments, and a JS
dependency in every query worker for that. Parsing and validating in the engine is about three times
faster (80 µs a document against 240 µs for a typical page query), arguments are coerced natively,
and documents are cached as the engine's own. _Keeping the JS executor next to the engine as a
fallback_: two paths with their own coverage gaps, which is what this replaces.

**Consequences.** The schema IR is the type system's full description, and the engine is a second
implementation of graphql-js' rules that has to follow graphql-js' versions; the fixtures are
generated from graphql-js (`packages/goatly-wasm/scripts/gql-fixtures/`) and show where it
changes.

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

### 7. An engine per thread, with memory of its own

**Decision.** Each thread that runs queries (the main thread, every query worker) instantiates the
engine on its own memory and loads the nodes its queries read. No shared memory, no threads in
WASM, no locks: the module targets `wasm32-unknown-unknown` and imports two functions.

**Alternatives.** _One store in shared memory for all threads_ (the WASM data side's way): the nodes
once instead of per worker, but a sealed store built before the workers start, which can only hold
the fields of queries known up front – and a resolver's query can read any field.

**Consequences.** Query workers each hold the nodes their queries read (slim) and their caches; the
memory governor counts a worker's engine memory with its heap (`WorkerControl.ENGINE`), and
`--verbose` logs it when a worker finishes. A WebAssembly memory never shrinks: the main thread
drops its engine (and with it its memory) before the query workers start. The allocator is talc,
growing the memory by a sixteenth (at least 1 MiB) at a time: growing it page by page, as dlmalloc
did, made every large allocation a `memory.grow`, which cost a fifth of the engine's time.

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
`@goatly/wasm`'s `dist`. There is no JS fallback. Without Rust (or the `wasm32-unknown-unknown`
target) a local build warns and skips the module; in CI (`CI=true`), at publish
(`GOATLY_WASM_REQUIRED=1`) and before packing (`--check`) a missing module fails instead.

**Alternatives.** _Keep the JS engine as a fallback_: two engines whose results must match, every
change made twice, and the slower one taken without notice where Rust is missing.

**Consequences.** Contributors need Rust to build goatly from source (see CONTRIBUTING.md); users
don't – the published package ships the module, which runs wherever Node 22 or Bun runs.

## How it is checked

- The crate's tests (`pnpm --filter @goatly/wasm test:crate`): the front end against fixtures
  generated from graphql-js – the parser's ASTs and syntax errors, the printer, validation errors
  (messages, node locations, order) for every rule, variable and argument coercion.
- `test/front-end.test.ts`: the engine against graphql-js on one schema – the JS form of the AST,
  syntax and validation errors, variables and arguments with custom scalars, introspection and the
  printed schema.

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
and the query state). Builds use more memory than before: each query worker holds an engine with
the nodes it read, where the WASM data side shared one store between all threads – with 408,237
nodes 642 MB per worker next to a heap of 140 MB (instead of 300–340 MB), 1.2 GB more for three
workers. Where memory is short, the adaptive pool then fits fewer workers.

## Known limits

- Custom stores without `getRawNode` / `iterateRawNodesByType` / `getNodeStructures` send decoded
  nodes, which JS encodes again for the engine.
- Each query worker has an engine of its own: the nodes of a type a worker's queries read are
  loaded in every worker that reads them.
- Asynchronous `resolveType` and `isTypeOf` (a promise) are not supported: the field errors.
- A nullable field whose resolver fails after an error of a sibling nulled the object they are in
  is reported; graphql-js drops that error when it comes after the null. Which comes first depends
  on when promises settle, and goatly's own resolvers (links, lookups) resolve at once in the
  engine, where graphql-js waits for their promises.
- The engine's copy of a node follows node actions (change ticks): a plugin that changes a node
  object in place without an action is not seen until the type changes – as with goatly's logfile
  store, and Gatsby's LMDB, which store nodes serialized too.
- Front end: a lone surrogate in a message is U+FFFD (strings are WTF-8); a document nested more
  than 1,000 levels deep is "Document is nested too deeply" (the parser and validation recurse, as
  graphql-js does); a custom scalar's `parseLiteral` that throws a GraphQLError is reported at the
  value node, not at the error's own nodes; input objects that only JS holds read as having no
  fields; graphql-js' `hideSuggestions` is not implemented.
- The memory is at most 4 GiB per thread (wasm32), in practice far less: nodes are slim and the
  caches of whole nodes are bounded.

## Where the code is

- `packages/goatly-wasm/crate/src`: `exec.rs` (the executor), `query.rs` (filters, sorts, indexes,
  views, result cache), `store.rs` (nodes and their freshness), `msgpackr.rs` (the datastore's
  records), `schema.rs`, `val.rs`, `gv.rs` (the value encoding), `host.rs` (the calls into JS),
  `abi.rs` (the exports), `gql/` (the front end: `lexer.rs`, `parser.rs`, `ast.rs`, `validate/`,
  `values.rs` and `scalars.rs` (coercion), `introspect.rs`, `printer.rs`, `print_schema.rs`,
  `emit.rs` (the AST for JS), `front.rs` (what goatly asks of it)), `jsv.rs` (JS semantics), `timsort.rs`, `json.rs`, `date.rs`
  (`@dateformat`'s English programs), `lru.rs`, `fx.rs`.
- `packages/goatly-wasm/src`: `engine.ts` (the loader), `gv.ts`.
- `packages/goatly/src/node/engine`: `index.ts` (the host, `executeDocument`, `queryNodeIds`),
  `schema-ir.ts`, `inspect.ts` (graphql-js' `inspect`, for messages), `materialize.ts`.
- Debugging: `GOATLY_ENGINE_TRACE=1` prints the engine's calls into JS (count and bytes by kind)
  and its memory at exit; `GOATLY_ENGINE_FILE` loads another `goatly-engine.wasm`;
  `GOATLY_ENGINE_RAW=0` sends nodes decoded instead of as the datastore's records.
