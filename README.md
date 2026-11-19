# little-gatsby

A Gatsby-compatible static site generator built on **Vite 8 (Rolldown)**, **oxc** and **React 18 or 19**.

little-gatsby implements Gatsby 5's **Node, SSR and Browser APIs with the same method signatures** (the
lifecycle, actions, node helpers, GraphQL data layer, `gatsby` exports, page creator and File System
Route API, Head API, `<Script>`, `gatsby/graphql`, reporter …). Existing sites and unmodified npm
Gatsby plugins (`gatsby-source-filesystem`, `gatsby-transformer-remark`, `gatsby-plugin-sitemap`, …) run
on it.

It only produces static sites (SSG). In development the requested page is server-rendered
through Vite and hydrated.

```bash
# in an existing Gatsby site: install little-gatsby under the name "gatsby"
npm install gatsby@npm:little-gatsby react@19 react-dom@19   # or react@18 react-dom@18
npx gatsby develop        # or: gatsby build / gatsby serve / gatsby clean
```

## What is different from Gatsby

|                                 | Gatsby 5                                                                                                | little-gatsby                                                                                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundler                         | webpack (+ Babel)                                                                                       | Vite 8 / Rolldown, oxc transforms, **no Babel, no webpack**                                                                                                                                     |
| `gatsby-config` / `gatsby-node` | CommonJS; TS/ESM only via workarounds (`.mjs`, compiled TS)                                             | **TypeScript and ESM first-class** (`.ts`, `.mts`, `.tsx`, `.mjs`, `.js`, `.cjs`), incl. enums, extensionless imports, `__dirname`/`import.meta.dirname`                                        |
| Runtime                         | Node.js (Bun only by running Node)                                                                      | **Node.js ≥ 22.18 and Bun (tested with 1.4) natively** (`bun --bun gatsby build`)                                                                                                               |
| Node storage                    | LMDB (hard-coded)                                                                                       | **Pluggable `datastore`**, defaults to an in-memory store with disk persistence                                                                                                                 |
| Plugin cache                    | LMDB                                                                                                    | Built-in SQLite (`node:sqlite` / `bun:sqlite`), shared by all workers, with no native deps                                                                                                      |
| CSS                             | CSS Modules, PostCSS, … built in                                                                        | Whatever Vite does (CSS Modules via `*.module.css`, PostCSS, Sass if installed). Nothing is forced.                                                                                             |
| Dev server                      | webpack-dev-server; DEV_SSR renders a **different tree** than the client, so `React.useId()` mismatches | Vite with HMR and React Fast Refresh. Dev SSR and hydration render the **same component tree**, so `useId` matches and there are no hydration warnings                                          |
| Data changes in develop         | websocket refresh                                                                                       | Schema/pages/queries recomputed and pushed over Vite HMR; the page updates **without reload**                                                                                                   |
| React                           | 18; React 19 via workarounds (`createElement` patching for `Head`)                                      | **18 and 19**. React 19: `Head` renders in the React tree and React hoists it into `<head>`. React 18: rendered separately on the server and synced into `<head>` in the browser, like Gatsby 5 |
| Browsers                        | browserslist + polyfills                                                                                | Modern browsers only (Vite's `baseline-widely-available`), ES modules, `modulepreload`                                                                                                          |
| Rebuilds                        | incremental queries (page dependency tracking), HTML of changed pages                                   | The same: incremental query running and incremental HTML. With nothing to do, no worker threads are started                                                                                     |
| `<Script>`                      | `post-hydrate`, `idle`, `off-main-thread` (Partytown)                                                   | `post-hydrate` and `idle`. No Partytown: `off-main-thread` scripts run on the main thread like `idle`                                                                                           |

## Performance

Benchmark: 20,000 Markdown posts with `gatsby-source-filesystem` and `gatsby-transformer-remark`. That
makes 21,022 pages: posts, 1,001 paginated list pages, 20 tag pages and 404. Each page has a page
query, `Head` and a layout with `useStaticQuery`. The site is in [`examples/benchmark`](examples/benchmark).
All builds use identical site files and content, on the same 4-core / 15 GB Linux machine: Gatsby
5.16.1 (React 18) on Node 22.23, and little-gatsby (React 19) on Node 22.23 and on Bun 1.4.4
(`bun --bun gatsby build`):

| 21,022 pages                                       | Gatsby 5.16.1 |    little-gatsby on Node |     little-gatsby on Bun |
| -------------------------------------------------- | ------------: | -----------------------: | -----------------------: |
| **Cold build** (no `.cache`, `public`)             |   **125.2 s** | **50.4 s** (2.5× faster) | **40.4 s** (3.1× faster) |
| **Warm build**, nothing changed                    |    **23.6 s** |  **5.5 s** (4.3× faster) |  **4.4 s** (5.4× faster) |
| **Warm build**, one post edited                    |    **31.0 s** |  **8.6 s** (3.6× faster) |  **6.3 s** (4.9× faster) |
| **Warm build**, post template edited (code change) |    **34.1 s** |  **9.8 s** (3.5× faster) |  **7.2 s** (4.7× faster) |

Peak memory of the whole process tree (all processes and worker threads), in MB:

|                      | Gatsby PSS | Gatsby anon | Node PSS | Node anon | Bun PSS | Bun anon |
| -------------------- | ---------: | ----------: | -------: | --------: | ------: | -------: |
| Cold build           |      4,245 |       3,771 |    1,702 |     1,638 |   1,773 |    1,713 |
| Nothing changed      |      2,136 |       1,371 |      739 |       672 |     671 |      620 |
| One post edited      |      3,183 |       1,968 |      776 |       710 |     771 |      713 |
| Post template edited |      2,613 |       1,561 |      842 |       777 |     828 |      772 |

- **PSS** (proportional set size) splits shared pages between the processes that share them. It is the
  fairest total for Gatsby, which runs 4–5 processes and memory-maps its LMDB stores. Plain RSS
  double counts those pages: 6,382 MB for Gatsby's cold build vs 1,765 MB for little-gatsby on Node,
  which is a single process with worker threads.
- **anon** is anonymous memory (heap, stacks): RSS minus memory-mapped files.
- Incremental builds re-run the same queries as Gatsby: editing one post re-runs **1,021** queries in both
  (the post, plus the list and tag pages that depend on all `MarkdownRemark` nodes). Both write only that one
  page's HTML, because the other results did not change.
- The template edit makes little-gatsby re-render all pages from their existing page-data, with no queries.
  Gatsby re-renders only the 20,000 pages that use the template (it stitches script tags into existing
  HTML); little-gatsby is still faster.

Where the time goes (cold build):

| Phase                         |                     Gatsby |                      little-gatsby on Node | little-gatsby on Bun |
| ----------------------------- | -------------------------: | -----------------------------------------: | -------------------: |
| Source & transform nodes      |                     19.1 s |                                      6.0 s |                3.1 s |
| JS + HTML renderer bundles    |    16.3 s (webpack, Babel) | 0.8 s (Rolldown, in parallel with queries) |                1.2 s |
| Page queries + page-data/HTML | 60.9 s + 9.3 s (3 workers) |              41.6 s (3 workers, pipelined) |               34.0 s |

Notes:

- All runs use `gatsby-source-filesystem`'s `fastHash: true` (`FAST_HASH=1`).
  With the default config, Gatsby got stuck while sourcing the 20k files: `gatsby-core-utils` starts
  one hash-wasm instance per file, which exhausts the process's memory mappings (it was still
  sourcing after 15 minutes with 125 TB of reserved virtual memory). little-gatsby replaces that module
  with native `node:crypto` (identical digests) and builds the default config cold in about 65 s.
- Page query time is mostly `gatsby-transformer-remark` parsing Markdown (micromark), about 60% of CPU.
  little-gatsby's query engine plus graphql-js account for about 3%.
- Reproduce: `cd examples/benchmark && node generate.mjs 20000 && FAST_HASH=1 pnpm build`.
  `node measure.mjs [--json out.json] -- <command>` reports wall time and peak RSS/PSS/anonymous memory of a
  command and all of its child processes. It samples `/proc` every 100 ms and works on Linux only.
  The numbers above come from
  `node measure.mjs -- node ../../packages/little-gatsby/bin/little-gatsby.js build`,
  `node measure.mjs -- bun --bun ../../packages/little-gatsby/bin/little-gatsby.js build` and
  `node measure.mjs -- node node_modules/gatsby/cli.js build`, run one after the other on a quiet machine.

### Large sites (100k+ pages)

The same benchmark site with 100,000 and 200,000 posts: 105,022 / 210,022 pages, 200k / 400k nodes.
Each row is a cold build followed by a warm build with nothing changed, on the 4-core / 15 GB
machine, with 3 query workers. The exception is the memory store at 200k: there was only room for 2
workers (about 3.3 GB each), and the build said so.

| Posts | Datastore        | Runtime | Cold build | Peak PSS | Warm build | Peak PSS |
| ----: | ---------------- | ------- | ---------: | -------: | ---------: | -------: |
|  100k | memory (default) | Node    |      270 s |   5.3 GB |     29.9 s |   2.1 GB |
|  100k | SQLite           | Node    |      268 s |   2.4 GB |     28.9 s |   1.6 GB |
|  100k | memory (default) | Bun     |      218 s |   5.4 GB |     19.3 s |   2.2 GB |
|  100k | SQLite           | Bun     |      226 s |   3.3 GB |     20.0 s |   1.7 GB |
|  200k | memory (default) | Node    |      680 s |   7.4 GB |     61.9 s |   3.5 GB |
|  200k | SQLite           | Node    |      537 s |   3.5 GB |     62.0 s |   2.5 GB |

The **memory store** (default) keeps every node in memory, and so does each query worker, which
rebuilds the data layer from a node snapshot. It handles these sizes:

- The CLI raises the main thread's V8 heap limit (about 2 GB by default) to 75% of the machine's memory.
  `LITTLE_GATSBY_HEAP_LIMIT=<MB>` sets it, `off` keeps Node's default.
- The number of query workers depends on the free memory: each one needs about 1.25 × the main
  thread's heap. If the configured number doesn't fit, the build uses fewer workers and says so.
- The node snapshot for workers and the next build is written in chunks of 2,000 nodes, so it never
  needs one buffer for all nodes.
- Worker heap limits apply to the workers themselves (`LITTLE_GATSBY_WORKER_HEAP_MB` overrides them),
  and builds limit V8's heap growth (`LITTLE_GATSBY_HEAP_GROWING_PERCENT`, default 50, `0` for V8's
  default). Without that, V8 lets each heap grow to about 4× its live size before collecting. This
  took the 200k peak from 11.2 GB to 7.4 GB.

The **SQLite store** ([`little-gatsby-datastore-sqlite`](packages/little-gatsby-datastore-sqlite))
keeps nodes on disk and only recently used ones in memory. Query workers read the same database
instead of copying all nodes, and plugins get node lists that load nodes only when read. At 200k
posts the build needs less than half the memory and is faster too: all 3 workers fit, and they start
without rebuilding the data layer. The trade-off is CPU when queries read every node of a type, which makes
`createPages` slower when it lists every post. Use it when the memory store's peak gets close to the
machine's memory, or to keep all workers on a smaller machine.

```ts
// gatsby-config.ts
import { sqliteDataStore } from "little-gatsby-datastore-sqlite"
export default { datastore: sqliteDataStore() }
```

Other limits that large sites hit, and what little-gatsby does about them:

- **inotify watches** (`ENOSPC`): `gatsby-source-filesystem` starts a chokidar watcher even in
  `gatsby build`. During builds plugins get a chokidar that only lists files
  (`LITTLE_GATSBY_BUILD_FILE_WATCHERS=true` restores real watchers).
- **Open files** (`EMFILE`): `loadNodeContent` reads at most 256 files at a time, instead of
  `gatsby-transformer-remark` opening all of them at once.
- **Warm builds** don't read every node. Node changes recorded by actions are applied to the previous
  build's node digests, inference results of unchanged node types are reused, unchanged nodes and
  pages are only touched (the SQLite store answers from its digest index), and stale nodes are found
  through the store's indexes.
- Reproduce: in `examples/benchmark`, `node generate.mjs 100000`, then
  `FAST_HASH=1 DATASTORE=sqlite node measure.mjs -- node ../../packages/little-gatsby/bin/little-gatsby.js build`
  (without `DATASTORE` for the memory store).

### Data from an API

The same 20,000 posts, sourced from a JSON REST API instead of Markdown files:
[`examples/benchmark-api`](examples/benchmark-api). A local mock API (`api-server.mjs`) serves the
posts like a headless CMS: 100 per request, with the body as HTML and an `excerpt` and `readingTime`.
`sourceNodes` fetches them (8 requests at a time) and creates `Post` nodes with an explicit schema
(`@dontInfer`). Templates, layout and pages are the same as in the Markdown site, and every page
renders the same HTML. The site sources in one of two ways:

- **full sync** (`API_SYNC=full`, the default): every build fetches all posts, like the `sourceNodes` in
  Gatsby's "sourcing from an API" docs. Nodes with an unchanged `contentDigest` are only touched.
- **delta sync** (`API_SYNC=delta`): warm builds fetch only the posts changed since the last sync,
  plus the list of ids to delete removed posts, like the delta syncs of CMS source plugins. The other
  nodes are kept with `enableStatefulSourceNodes`.

Both sites measured one after the other, median of 3 runs, on a 4-core / 15 GB Linux VM (not the
machine of the tables above, so compare only within this table):

| 21,022 pages                         | Markdown, Node | API full, Node | API delta, Node | Markdown, Bun | API full, Bun | API delta, Bun |
| ------------------------------------ | -------------: | -------------: | --------------: | ------------: | ------------: | -------------: |
| **Cold build**                       |     **42.7 s** |      **9.1 s** |       **9.4 s** |    **37.2 s** |     **6.6 s** |      **7.2 s** |
| **Warm build**, nothing changed      |          5.8 s |          3.9 s |           2.7 s |         3.9 s |         2.7 s |          2.1 s |
| **Warm build**, one post edited      |          8.4 s |          3.9 s |           3.3 s |         6.1 s |         3.1 s |          2.5 s |
| **Warm build**, post template edited |         10.2 s |          7.7 s |           6.7 s |         7.2 s |         6.3 s |          5.1 s |
| Peak PSS, cold build                 |       1,613 MB |       1,017 MB |          990 MB |      1,869 MB |      1,477 MB |       1,512 MB |
| Peak PSS, nothing changed            |         706 MB |         539 MB |          561 MB |        662 MB |        697 MB |         715 MB |

| Cold build, Node / Bun        |        Markdown | API, full sync |
| ----------------------------- | --------------: | -------------: |
| Source & transform nodes      |   5.8 s / 2.7 s |  0.9 s / 0.6 s |
| Page queries + page-data/HTML | 34.7 s / 31.8 s |  6.4 s / 4.5 s |

- **Cold builds are 4.7× (Node) to 5.6× (Bun) faster with the API.** The Markdown site spends its
  page-query time in `gatsby-transformer-remark`, which parses the Markdown and computes `html`,
  `excerpt` and `timeToRead` while the queries run. The API delivers all three. Sourcing is faster
  too: 200 requests of 100 posts and 20,000 nodes, instead of reading 20,000 files into 40,000 nodes
  (`File` and `MarkdownRemark`) with inferred frontmatter types.
- **Warm builds**: sourcing takes 1.9 s in the Markdown site (it lists and stats all 20,000 files and
  touches their nodes), 0.9 s with a full sync (it downloads and hashes every post, 42 MB of JSON) and
  0.05 s with a delta sync (two requests). With 50 ms of latency per request (`API_LATENCY_MS=50`), a
  full sync takes 1.5 s and a delta sync 0.13 s.
- Editing one post re-runs the same **1,021** queries in all three (the post, the list and the tag
  pages). Editing the template re-renders all pages from their page-data, with no queries.
- Peak memory of cold builds is 37% lower on Node and 21% lower on Bun: half the nodes, and no
  Markdown processing in the query workers.
- Measurement setup: the API server runs in its own process, outside the measured process tree, on
  localhost. `.cache` and `public` of both sites were on a tmpfs: on this VM's disk, creating the
  same 42,000 files got slower with every round (2.6 s → 14.8 s over 7 rounds), which hit the API site
  hardest because writing files is most of its build.
- Reproduce: `cd examples/benchmark-api && node bench.mjs --posts 20000 --runs 3` (add `--runtime bun`
  for Bun). It generates the posts for both sites, starts the API, runs the four builds per site
  through `measure.mjs`, undoes its edits, and prints these tables.

### Why it is faster

- Rolldown builds the client and SSR bundles in under a second, **while** page queries run.
- **Parallel query running** in worker threads, which rebuild the data layer from a node snapshot. The same
  workers then render the HTML of their pages, so query results never have to be transferred back.
- An in-memory query engine with lazily built `eq` indexes, a result cache for list queries
  (pagination, tags) and materialization of resolver fields only when filters or sorts need them.
- Plugin caches live in one SQLite database shared by the main process and all workers (like Gatsby's
  LMDB cache, but built into the runtime).
- **Incremental query running**, like Gatsby's page dependency tracking. Every page query records the nodes
  it read and the node types it queried as a whole. That covers links, `parent`/`children`, `nodeModel`
  calls and the values resolved for filters and sorts. The next build re-runs only queries whose
  dependencies, query text, page context or the schema changed. A node change is detected by its
  `contentDigest`, its `createNodeField` fields and its parent/children.
- Incremental HTML: a page is re-rendered only if its query result, template or the bundles changed.
  Pages with an unchanged query are rendered from their existing `page-data.json`. The build hash is
  derived from the client manifest, so bundles are deterministic.
- No work, no workers: when few queries are dirty they run in the main thread. Query workers each rebuild
  the data layer, which costs seconds and memory, so they only start when that pays off.

## Setup

### Drop-in (recommended)

Install little-gatsby **as `gatsby`** so that `import { Link } from "gatsby"`, `gatsby/graphql`, types
and the `gatsby` CLI resolve to it:

```json
{
  "dependencies": {
    "gatsby": "npm:little-gatsby@^0.1.0",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  }
}
```

React 18 works too (`"react": "^18.0.0"`, `"react-dom": "^18.0.0"`).

(pnpm workspaces: `"gatsby": "workspace:little-gatsby@*"`, see [`examples/blog`](examples/blog).)

Without the alias it also works: install `little-gatsby` and run the `little-gatsby` CLI. Inside the
bundles `gatsby`, `gatsby-link`, `gatsby-script`, `@reach/router` and `@gatsbyjs/reach-router` are
aliased automatically. For Node plugins, `require("gatsby/…")` is redirected by a module resolution hook
(`module.registerHooks` on Node, `Module._resolveFilename` on Bun).

### Requirements

- Node.js ≥ 22.18 or Bun (tested with 1.4)
- React 18 or 19 (`react`, `react-dom`)

### CLI

```
gatsby develop  [-H host] [-p port]     # dev server with SSR + HMR, GraphiQL at /___graphql
gatsby build    [--prefix-paths]        # static build into public/
gatsby serve    [-p port]               # serve public/ (client-only routes + 404 handling)
gatsby clean                            # delete .cache and public
```

With Bun: `bun --bun gatsby build` (gatsby-config/gatsby-node are then loaded by Bun itself).

## API compatibility

**Node APIs** (`gatsby-node`): `onPluginInit`, `onPreInit`, `onPreBootstrap`, `sourceNodes`,
`onCreateNode` (+ `shouldOnCreateNode`), `createSchemaCustomization`, `setFieldsOnGraphQLNodeType`,
`createResolvers`, `createPages`, `createPagesStatefully`, `onCreatePage`, `onPreExtractQueries`,
`onPostBootstrap`, `onPreBuild`, `onPostBuild`, `onCreateDevServer` (Express compatible `app`),
`resolvableExtensions`, `preprocessSource`, `pluginOptionsSchema` (Joi, incl. `subPlugins()`),
`onCreateWebpackConfig`, `onCreateBabelConfig` (compatibility shims, see below), plus the new
`onCreateViteConfig`. Callback-style APIs (three parameters) are supported.

**API helpers** (first argument): `actions`, `store`, `emitter`, `reporter`, `cache`, `getCache`,
`getNode`, `getNodes`, `getNodesByType`, `getNodeAndSavePathDependency`, `loadNodeContent`,
`createNodeId` (same UUIDs as Gatsby), `createContentDigest` (same digests), `pathPrefix`, `basePath`,
`schema.build*Type`, `tracing`, `parentSpan`, `traceId`, `graphql` (where Gatsby provides it).

**Actions**: `createNode`, `deleteNode`, `touchNode`, `createNodeField`, `createParentChildLink`,
`createPage`, `deletePage`, `createRedirect`, `createTypes`, `createFieldExtension`,
`addThirdPartySchema`, `printTypeDefinitions`, `createResolverContext`, `createJobV2` (runs
`gatsby-worker` jobs), `setPluginStatus`, `setRequestHeaders`, `enableStatefulSourceNodes`,
`setWebpackConfig`/`replaceWebpackConfig`, `setBabel*`. These follow Gatsby's semantics and
restrictions: owner checks, type ownership, `TOUCH_NODE` for unchanged digests, cascading
`onCreateNode`/`onCreatePage`, stale-node deletion by root ancestor, and restricted actions per API.
The deprecated Jobs API v1 (`createJob`/`setJob`/`endJob`), `unstable_createNodeManifest` (Gatsby
Cloud previews) and `addRemoteFileAllowedUrl` (Image CDN) can be called and do nothing.

**GraphQL**: Gatsby 5 schema. That covers inference (dates, `___NODE` links, unions, File links by relative path,
`mapping`, conflict detection, `childX`/`childrenX`), `@dontInfer`/`@infer`/`@childOf`/`@mimeTypes`/
`@nodeInterface`, `@link`/`@dateformat`/`@fileByRelativePath`/`@proxy` and custom field extensions,
`x(...)` / `allX(filter, sort, skip, limit)` with all operators (`eq ne in nin regex glob gt gte lt lte
elemMatch`), Gatsby 5 nested `sort`, `distinct`/`group`/`min`/`max`/`sum`, `pageInfo`, Node interfaces,
third-party schemas, `context.nodeModel` (`findAll`, `findOne`, `getNodeById`, `getNodesByIds`, …),
`info.originalResolver` and fragments.

**SSR APIs** (`gatsby-ssr`): `onRenderBody`, `onPreRenderHTML`, `replaceRenderer`, `wrapRootElement`,
`wrapPageElement`, and custom `src/html.js`.

**Browser APIs** (`gatsby-browser`): `onClientEntry`, `onInitialClientRender`, `onPreRouteUpdate`,
`onRouteUpdate`, `onRouteUpdateDelayed`, `shouldUpdateScroll`, `wrapRootElement`, `wrapPageElement`,
`replaceHydrateFunction`, `onPrefetchPathname`, `onPostPrefetchPathname`, `disableCorePrefetching`,
`registerServiceWorker` + `onServiceWorker*`.

**`gatsby` exports**: `Link`, `navigate`, `withPrefix`, `withAssetPrefix`, `parsePath`, `graphql`,
`useStaticQuery`, `StaticQuery`, `StaticQueryContext`, `Script` (`post-hydrate`, `idle`),
`PageRenderer`, `prefetchPathname`, `useScrollRestoration`. Types: `GatsbyConfig`, `GatsbyNode`,
`GatsbySSR`, `GatsbyBrowser`, `PageProps`, `HeadFC`, `HeadProps`, … (`gatsby/graphql`,
`gatsby/reporter` and `@reach/router` are available too.)

**Pages**: `src/pages`, `[param]`/`[...]` client-only routes, `{Type.field}` collection
routes with `gatsbyPath`, `/404.html`, `trailingSlash`, `pathPrefix`/`assetPrefix` with
`--prefix-paths`, `matchPath`, browser redirects, and themes: a theme's gatsby-config adds its `plugins`
(resolved from the theme) and `siteMetadata` (the site's values win, other options log a warning), and its
`src/pages` are built.

**gatsby-config**: `siteMetadata`, `plugins`, `pathPrefix`, `assetPrefix`, `trailingSlash`, `mapping`,
`jsxRuntime`/`jsxImportSource`, and in develop `proxy` (through Vite's `server.proxy`) and
`developMiddleware`. `flags` and `polyfill` have no effect. `headers`, `adapter` and `graphqlTypegen`
are ignored with a warning.

### Compatibility shims

- **`onCreateWebpackConfig`** runs with webpack-like helpers. `resolve.alias` and `DefinePlugin`
  definitions are translated to Vite; loaders and rules are ignored (Vite handles CSS, assets, Sass and PostCSS
  natively). Use `onCreateViteConfig` or `vite` in gatsby-config for anything else.
- **Babel APIs** are accepted and have no effect.
- **CommonJS `gatsby-browser`/`gatsby-ssr` files** and CJS npm plugins are converted for Vite's dev
  server. `require("./global.css")` works.
- **JSX in `.js` files** works as in Gatsby, in the site and in the packages of its plugins (which get the
  site's transforms, like Gatsby compiles the packages that use gatsby).
- **`<html>`/`<body>` inside `Head`** compile to `HtmlAttributes`/`BodyAttributes`, because React 19 treats them
  as document singletons (and React 18 can't render them inside a `Head` either).
- **`Head` on React 18** works like Gatsby 5: on the server the `Head` export is rendered on its own
  (with the same wrappers and contexts as the page) into `<head>`, with `data-gatsby-head` markers; in
  the browser it renders into a detached element and is synced into `<head>` in the same commit as the
  page. Unlike React 19, scripts and styles of a `Head` export end up in `<head>` too.
- **`gatsby-core-utils` md5File** is replaced by a native implementation (see Performance).

### Not supported (yet)

- Rendering modes other than SSG. A page that exports `getServerData` (SSR) fails the build, with steps to
  move its data into the page query or the browser. Deferred pages (`defer: true`, DSG) are built statically.
- Gatsby Functions, adapters (`adapter` and `headers` in gatsby-config are ignored with a warning), Image CDN.
- Component shadowing of themes: files in `src/<theme name>/` of the site or of another theme stop the build.
  The error lists the steps to make the theme a local plugin: copy it to `plugins/<name>/`, move its `plugins`
  and `siteMetadata` into your gatsby-config, add `gatsby-plugin-page-creator` for its `src/pages`, point
  imports of the theme package to the copy (e.g. with `vite.resolve.alias`), and apply the shadowed files to
  the copy.
- `gatsby-plugin-offline`: it needs webpack's `webpack.stats.json`, so the build stops and explains how to
  remove its service worker (`gatsby-plugin-remove-serviceworker`) or keep offline support with your own
  `sw.js` and `registerServiceWorker`.
- Partytown: `<Script strategy="off-main-thread">` runs the script on the main thread when the
  browser is idle (like `idle`), `forward` and `partytownProxiedURLs` are ignored.
- Slices: `createSlice` logs a warning and is ignored, a page rendering `<Slice>` fails to build, and
  `<Slice allowEmpty>` renders nothing. Render the slice component directly: pass its `sliceContext`
  as props, and turn its `export const query` into `useStaticQuery` or part of the page query.
  `page-data.json` keeps an empty `slicesMap` (Gatsby's format).
- A render error inside a `<Suspense>` boundary fails the page, as in Gatsby (React would ship the
  fallback instead).
- Plugins that depend on webpack/Babel internals, e.g. `gatsby-plugin-image`'s `StaticImage` Babel
  transform. `GatsbyImage` with `gatsby-transformer-sharp` data is untested.
- `graphqlTypegen`: no types are generated (a warning points to GraphQL Code Generator). GraphiQL loads
  its UI from a CDN.

## little-gatsby specific configuration

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  // ... all Gatsby options ...
  datastore: sqliteDataStore(), // pluggable node storage (see "Large sites"), default: in memory
  reporter: loggerTransport(logger), // where log output goes (see "Logging")
  vite: { css: { preprocessorOptions: { scss: {} } } }, // merged into the Vite config
  renderWorkers: 3, // worker threads for queries + HTML (default: cores - 1)
  parallelQueryRunning: true, // default: on when 500+ queries (2,000+ on large sites) have to run
  inlineCss: false, // Gatsby inlines CSS; little-gatsby links it by default
  inlinePageData: false, // inline page-data into the HTML
  devSSR: true, // server-render in develop
}
export default config
```

Plugins can extend the Vite config with the `onCreateViteConfig({ stage, getConfig })` Node API. It
returns a partial config that gets merged.

### Logging (pluggable reporter)

All output of little-gatsby and its plugins goes through Gatsby's `reporter` API. Its output is
pluggable: every call becomes a log entry (`level`, `text`, structured `error` details) or an
activity event (start/update/end with status, progress and elapsed time) for one or more transports.

```ts
// gatsby-config.ts
import winston from "winston"
import { loggerTransport, jsonTransport, consoleTransport } from "gatsby/reporter"

const logger = winston.createLogger({
  transports: [new winston.transports.File({ filename: "build.log" })],
})

export default {
  reporter: [consoleTransport(), loggerTransport(logger)], // console output + a log file
}
```

- `consoleTransport()` prints Gatsby-style output and is the default. `jsonTransport()` writes one JSON
  object per line, for CI and log shippers.
- `loggerTransport(logger)` works with winston, pino, bunyan, consola, `console` or anything with
  `error`/`warn`/`info`/`debug` methods. It detects whether the logger takes the message first
  (winston, consola) or a metadata object first (pino, bunyan), or you set `style`.
- A transport is an object with `log(entry)` and optionally `activityStart/activityUpdate/activityEnd`
  and `flush()`, which runs before the process exits.
- You can also set transports with `build({ reporter })` / `develop({ reporter })`, with
  `LITTLE_GATSBY_REPORTER=./my-reporter.mjs` (a module whose default export is the transport(s)), or
  with `reporter.setTransports()`. These take precedence over gatsby-config, which only takes effect
  after the config is loaded.
- Query and render worker threads forward their output to the main thread's transports.
- With parallel query running, page queries and HTML rendering are one pipelined step. Below its line
  the build prints a breakdown: worker start-up, page queries and HTML. Each part shows its
  wall-clock time and the busy time summed over all workers (`worker time`), how long rendering
  overlapped the queries, or how long it waited for the bundles. Transports receive these parts as
  activity end events with `parentId` set to the step's activity.

## How it works

```
bootstrap: config → plugins (themes, sub-plugins, Joi validation) → onPluginInit/onPreInit → cache/datastore
         → onPreBootstrap → sourceNodes (+ cascading onCreateNode) → stale node GC
         → createSchemaCustomization → schema (inference, extensions, setFieldsOnGraphQLNodeType, createResolvers)
         → createPages → createPagesStatefully (+ onCreatePage) → query extraction (oxc) → onPostBootstrap
build:     onPreBuild → static queries → dirty page queries (node dependencies of the last build)
         → ┬ Vite client + SSR builds (Rolldown)
           └ page queries (main thread, or worker threads with their own data layer)
         → HTML + page-data of changed pages (rendered by the same workers) → onPostBuild
develop:   Vite dev server (middleware mode) + module runner for SSR, page-data on demand,
           data changes → schema/pages/queries refresh → HMR event → page updates in place
```

- `graphql` tags are compiled away. Static queries become imports of virtual modules containing
  their result, so data changes hot-reload through Vite's module graph. Page queries are removed from
  the bundle.
- The same `Root`/`AppRoot` React tree is used for SSR (build and develop) and hydration.
- Packages: [`packages/little-gatsby`](packages/little-gatsby) (CLI, Node core, Vite integration, React
  runtime), [`examples/blog`](examples/blog) (TypeScript/ESM site with npm Gatsby plugins),
  [`examples/benchmark`](examples/benchmark) and [`examples/benchmark-api`](examples/benchmark-api).

## Development

```bash
pnpm install
pnpm build          # build packages/little-gatsby (tsdown)
pnpm test           # vitest (unit + e2e build of examples/blog)
pnpm typecheck      # TypeScript 7
pnpm lint           # oxlint
pnpm fmt            # oxfmt
cd examples/blog && pnpm develop
```

## License

MIT. Parts of the type definitions and API behaviour follow Gatsby (MIT, © gatsbyjs).
