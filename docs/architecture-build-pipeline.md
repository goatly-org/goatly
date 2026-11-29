# Architecture: the build pipeline

How `gatsby build` and `gatsby develop` run a site: the lifecycle of the Node APIs, how page
queries, bundles and HTML overlap in a build, and what makes builds fast. How page queries run in
WebAssembly is in [Architecture: page queries in WebAssembly](architecture-wasm-data.md).

## Contents

- [Lifecycle](#lifecycle)
- [Queries, bundles and HTML in one step](#queries-bundles-and-html-in-one-step)
- [Incremental builds](#incremental-builds)
- [Why it is faster](#why-it-is-faster)

## Lifecycle

```mermaid
flowchart TD
  subgraph boot [bootstrap]
    direction TB
    B1["gatsby-config"] --> B2["plugins<br/>(themes, sub-plugins, Joi validation)"] --> B3["onPreInit"]
    B3 --> B4["cache / datastore"] --> B5["onPluginInit"] --> B6["onPreBootstrap"]
    B6 --> B7["createSchemaCustomization"] --> B8["sourceNodes<br/>(+ cascading onCreateNode)"]
    B8 --> B9["stale node GC"] --> B10["schema<br/>(inference, extensions,<br/>setFieldsOnGraphQLNodeType, createResolvers)"]
    B10 --> B11["createPages"] --> B12["createPagesStatefully<br/>(+ onCreatePage)"]
    B12 --> B13["query extraction (oxc)"] --> B14["onPostBootstrap"]
  end
  subgraph bld [build]
    direction TB
    C1["onPreBuild"] --> C2["static queries"] --> C3["dirty page queries<br/>(node dependencies of the last build)"]
    C3 --> C4["Vite client + SSR builds<br/>(Rolldown)"]
    C3 --> C5["page queries<br/>(main thread, or worker threads<br/>with their own data layer)"]
    C4 --> C6["HTML + page-data of changed pages<br/>(rendered by the same workers)"]
    C5 --> C6
    C6 --> C7["onPostBuild"]
  end
  subgraph dev [develop]
    direction TB
    D1["Vite dev server (middleware mode)<br/>+ module runner for SSR"] --> D2["page-data on demand"]
    D3["data changes"] --> D4["schema / pages / queries refresh"] --> D5["HMR event"] --> D6["page updates in place"]
  end
  B14 --> C1
  B14 --> D1
```

- `graphql` tags and `graphql()` calls are compiled away. Static queries become imports of virtual modules containing
  their result, so data changes hot-reload through Vite's module graph. Page queries are removed from
  the bundle. An exported query only runs in a page component. Gatsby warns about every other file
  that exports one; little-gatsby only warns when the site imports such a file (e.g. a component
  that exports `query` where `useStaticQuery` was meant). Templates that no page uses (e.g. for a
  content type without entries in the CMS) are listed only with `--verbose`.
- The same `Root`/`AppRoot` React tree is used for SSR (build and develop) and hydration.

## Queries, bundles and HTML in one step

With parallel query running, page queries and HTML rendering are one pipelined step. Rolldown
builds the bundles while the query workers run page queries, and each worker renders and writes
the pages it queried, so query results never travel back to the main thread:

```mermaid
sequenceDiagram
  participant M as Main thread
  participant R as Rolldown
  participant W as Query workers
  M->>R: build the client + SSR bundles
  M->>W: batches of dirty pages
  loop each batch
    W->>W: run page queries (WASM, or JS as the fallback)
  end
  R-->>M: bundles built (under a second)
  M-->>W: the renderer can be loaded
  loop each page
    W->>W: render HTML, write page-data.json and index.html
  end
  W-->>M: done (dependencies, no results)
```

## Incremental builds

What a warm build does with each page:

```mermaid
flowchart TD
  P["page"] --> Q{"query text, page context,<br/>schema or a recorded<br/>dependency changed?"}
  Q -- yes --> RQ["run the page query again"]
  Q -- no --> KEEP["keep its page-data.json"]
  RQ --> C{"result, template<br/>or bundles changed?"}
  KEEP --> C2{"template or<br/>bundles changed?"}
  C -- yes --> H["render the HTML"]
  C -- no --> SKIP["nothing to write"]
  C2 -- yes --> H2["render from the existing page-data.json<br/>(read by the worker that renders it)"]
  C2 -- no --> SKIP
```

## Why it is faster

- Rolldown builds the client and SSR bundles in under a second, **while** page queries run.
- **Parallel query running** in worker threads, which read nodes from the same datastore file. The same workers then render
  the HTML of their pages, so query results never have to be transferred back.
- An in-memory query engine with lazily built `eq` indexes, a result cache for list queries
  (pagination, tags) and materialization of resolver fields only when filters or sorts need them.
  `in` filters use a value index of the nodes' filter values. Id lists, indexes and results are
  invalidated per node type: the page node of a `createPage` between two queries of `createPages`
  keeps the caches of every other type.
- **Compiled query execution** instead of graphql-js' `execute`: a query document is compiled once
  into a plan. The fields of a selection set are collected once, not for every node of a list, the
  arguments of little-gatsby's own resolvers are computed once per query, fields without a resolver
  are read without a resolve info, and `@link` by id, `@dateformat` and `x(id: { eq })` answer
  without promises (the executor calls synchronous variants of them; the schema keeps Gatsby's
  async resolvers for plugins). Page query results are plain objects: graphql-js' prototype-less
  ones are dictionaries that Node's `JSON.stringify` writes about 1.7× slower. Results, resolver
  calls and recorded dependencies are graphql-js'. A query with an error runs again on graphql-js,
  which reports it, and so do documents the plan doesn't cover (introspection, `@skip`/`@include`
  with variables).
- **Page queries in WebAssembly**: the page queries of a build run in `lg-data.wasm` (Rust, in
  [`little-gatsby-wasm`](../packages/little-gatsby-wasm)), in the query workers and in the main thread. The main
  thread builds a sealed store of the fields the queries read, from the logfile datastore's data
  file (its segment files in the `"partitioned"` cache layout), in one shared WebAssembly memory; each thread hands it a batch of 64 pages per call and gets
  back each page's result JSON and dependencies, byte for byte what the JS path writes. Queries it
  can't run (custom resolvers, `SitePage`, filters and sorts on nested fields, …) and other
  datastores run in JS. With 400k posts a cold build peaked at 1.81–1.83 GB instead of 2.7–3.1 GB
  and took 161–163 s instead of 184–189 s. `LITTLE_GATSBY_WASM_DATA=0` runs every page query in JS,
  `=verify` runs both and compares them (debugging aids, see
  [the architecture notes](architecture-wasm-data.md)).
- `@dateformat` compiles English format strings once (dayjs' tokens, including its
  `localizedFormat` and `advancedFormat` ones) and formats the date's UTC fields without dayjs.
  Other locales, `fromNow`, `difference` and years outside 1000–9999 still use dayjs.
- Filters on the values of resolvers (e.g. `author: { id: { eq: $id } }` on a `@link` field, or
  `elemMatch` on linked nodes) use a value index of the materialized values, instead of testing
  every node for each page. Sorts compare precomputed keys.
- Plugin caches live in one SQLite database shared by the main process and all workers (like Gatsby's
  LMDB cache, but built into the runtime). Values of 1 KB or more are stored zstd-compressed (the
  runtime's own zstd, level 1) when that saves at least an eighth. With gatsby-transformer-remark
  and 100k posts the plugin cache takes half the space (1.2 GB → 0.6 GB; long posts: a third),
  and a cold build on Node about 7% longer (compressing every AST, 4 cores), within noise on Bun.
  Sites whose plugins cache little (most CMS source plugins) store and pay about nothing.
- **Incremental query running**, like Gatsby's page dependency tracking. Every page query records the nodes
  it read and the node types it queried as a whole. That covers links, `parent`/`children`, `nodeModel`
  calls and the values resolved for filters and sorts. The next build re-runs only queries whose
  dependencies, query text, page context or the schema changed. A node change is detected by its
  `contentDigest`, its `createNodeField` fields and its parent/children.
- Incremental HTML: a page is re-rendered only if its query result, template or the bundles changed.
  Pages with an unchanged query are rendered from their existing `page-data.json`, which the
  worker that renders the page reads. The build hash is derived from the client manifest, so
  bundles are deterministic. Like Gatsby, the build trusts its own record of the files it wrote
  and does not check `public/` page by page: files deleted from `public/` by hand are not restored
  until their page changes. Delete `public/` to rebuild everything.
- No work, no workers: when few queries are dirty they run in the main thread. Starting query workers
  costs time and memory, so they only start when that pays off.
