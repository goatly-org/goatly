# Architecture: the build pipeline

What `gatsby build` and `gatsby develop` do, step by step, and what makes builds fast.

**In short:** bootstrap sources the data and creates the pages, as in Gatsby. A build then runs
three things at the same time: Rolldown builds the bundles, worker threads run the page queries, and
the same workers render the HTML of the pages they queried. A warm build skips the pages that didn't
change.

- [Lifecycle](#lifecycle)
- [Queries, bundles and HTML in one step](#queries-bundles-and-html-in-one-step)
- [Incremental builds](#incremental-builds)
- [Why it is faster](#why-it-is-faster)

## Lifecycle

```mermaid
flowchart TD
  subgraph boot [bootstrap]
    direction TB
    B1["gatsby-config<br/>(+ the adapter restores the cache)"] --> B2["plugins<br/>(themes, sub-plugins, Joi validation)"] --> B3["onPreInit"]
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
    C6 --> C7["onPostBuild"] --> C8["adapter<br/>(store the cache, adapt)"]
  end
  subgraph dev [develop]
    direction TB
    D1["Vite dev server (middleware mode)<br/>+ module runner for SSR"] --> D2["page-data on demand"]
    D3["data changes"] --> D4["schema / pages refresh,<br/>queries whose files or nodes changed"] --> D5["HMR event"] --> D6["page updates in place"]
  end
  B14 --> C1
  B14 --> D1
```

### Queries in the code

`graphql` tags and `graphql()` calls are compiled away:

- **Static queries** become imports of virtual modules that contain their result, so data changes
  hot-reload through Vite's module graph.
- **Page queries** are removed from the bundle. An exported query only runs in a page component.
  Gatsby warns about every other file that exports one. goatly only warns when the site imports such
  a file, e.g. a component that exports `query` where `useStaticQuery` was meant. Templates that no
  page uses, e.g. for a content type without entries in the CMS, are listed only with `--verbose`.

### One React tree

SSR (in build and develop) and hydration render the same `Root`/`AppRoot` React tree.

### Data updates in develop

Each data update has a version number. The document inlines the page data with its version, and the
page asks the dev server for the current version once it listens for updates. So a page whose data
changed while it was still loading loads it again. (Vite's client drops the events that arrive
before anything listens.)

## Queries, bundles and HTML in one step

With parallel query running, page queries and HTML rendering are one step. Rolldown builds the
bundles while the query workers run page queries. Each worker renders and writes the pages it
queried, so query results never travel back to the main thread:

```mermaid
sequenceDiagram
  participant M as Main thread
  participant R as Rolldown
  participant W as Query workers
  M->>R: build the client + SSR bundles
  M->>W: batches of dirty pages
  loop each batch
    W->>W: run page queries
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

**Queries.** Like Gatsby, every page query records the nodes it read and the node types it queried
as a whole. That covers links, `parent` and `children`, `nodeModel` calls, and the values resolved
for filters and sorts. The next build runs only the queries whose dependencies, query text, page
context, or schema changed. A node counts as changed by its `contentDigest`, its `createNodeField`
fields, and its parent and children.

**HTML.** A page is rendered again only if its query result, its template, or the bundles changed.
The build hash is derived from the client manifest, so bundles are deterministic.

**Files in `public/`.** Like Gatsby, the build trusts its own record of the files it wrote, and does
not check `public/` page by page. Files deleted from `public/` by hand are not restored until their
page changes. Delete `public/` to rebuild everything.

**Workers.** When few queries changed, they run in the main thread. Starting query workers costs
time and memory, so they only start when that pays off.

## Why it is faster

| Part                                         | What goatly does                                                                                |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Bundles                                      | Rolldown builds the client and SSR bundles in under a second, while page queries run.           |
| [Page queries](#the-query-engine)            | They run in worker threads that read nodes from the same files, with an in-memory query engine. |
| [Query execution](#compiled-query-execution) | A query is compiled once into a plan, instead of being interpreted for every page.              |
| [Plugin cache](#the-plugin-cache)            | SQLite files that all workers share, compressed with zstd.                                      |
| Incremental builds                           | See [above](#incremental-builds).                                                               |

### The query engine

- `eq` and `in` filters use indexes that are built when they are first needed.
- A cache keeps the results of list queries (pagination, tags).
- Resolver fields are materialized only when filters or sorts need them. Filters on their values,
  e.g. `author: { id: { eq: $id } }` on a `@link` field, or `elemMatch` on linked nodes, use an
  index of the materialized values instead of testing every node for each page.
- Sorts compare precomputed keys.
- Id lists, indexes, and results are invalidated per node type. The page node of a `createPage`
  between two queries of `createPages` keeps the caches of every other type.

### Compiled query execution

goatly doesn't use the `execute` of graphql-js for most queries. A query document is compiled once
into a plan:

- The fields of a selection set are collected once, not for every node of a list. The arguments of
  goatly's own resolvers are computed once per query. Fields without a resolver are read without a
  resolve info.
- `@link` by id, `@dateformat`, and `x(id: { eq })` answer without promises. The executor calls
  synchronous variants of them, and the schema keeps Gatsby's async resolvers for plugins.
- Page query results are plain objects. graphql-js' objects have no prototype, and Node's
  `JSON.stringify` writes those about 1.7× slower.
- `@dateformat` compiles English format strings once (dayjs' tokens, with those of its
  `localizedFormat` and `advancedFormat` plugins) and formats the date's UTC fields without dayjs.
  Other locales, `fromNow`, `difference`, and years outside 1000–9999 still use dayjs.

Results, resolver calls, and recorded dependencies are the same as with graphql-js. A query with an
error runs again on graphql-js, which reports it. So do documents that the plan doesn't cover:
introspection, and `@skip` and `@include` with variables.

### The plugin cache

Plugin caches live in SQLite files (one per build, merged in size tiers) that the main process and
all workers share, like Gatsby's LMDB cache, but built into the runtime. Values of 1 KB or more are
stored zstd-compressed (the runtime's own zstd, level 1) when that saves at least an eighth.

With gatsby-transformer-remark and 100k posts, the plugin cache takes half the space (1.2 GB → 0.6
GB; with long posts, a third). A cold build on Node takes about 7% longer for compressing every AST
on 4 cores; on Bun the difference is within noise. Sites whose plugins cache little, such as most
CMS source plugins, store and pay about nothing.
