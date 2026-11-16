# little-gatsby

A Gatsby-compatible static site generator built on **Vite 8 (Rolldown)**, **oxc** and **React 19**.

little-gatsby implements Gatsby 5's **Node, SSR and Browser APIs with the same method signatures** (the
lifecycle, actions, node helpers, GraphQL data layer, `gatsby` exports, page creator and File System
Route API, Head API, Slices, `<Script>`, `gatsby/graphql`, reporter …). Existing sites and unmodified npm
Gatsby plugins (`gatsby-source-filesystem`, `gatsby-transformer-remark`, `gatsby-plugin-sitemap`, …) run
on it.

It only produces static sites (SSG). In development the requested page is server-rendered
through Vite and hydrated.

```bash
# in an existing Gatsby site: install little-gatsby under the name "gatsby"
npm install gatsby@npm:little-gatsby react@19 react-dom@19
npx gatsby develop        # or: gatsby build / gatsby serve / gatsby clean
```

## What is different from Gatsby

|                                 | Gatsby 5                                                                                                | little-gatsby                                                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundler                         | webpack (+ Babel)                                                                                       | Vite 8 / Rolldown, oxc transforms, **no Babel, no webpack**                                                                                                         |
| `gatsby-config` / `gatsby-node` | CommonJS; TS/ESM only via workarounds (`.mjs`, compiled TS)                                             | **TypeScript and ESM first-class** (`.ts`, `.mts`, `.tsx`, `.mjs`, `.js`, `.cjs`), incl. enums, extensionless imports, `__dirname`/`import.meta.dirname`            |
| Runtime                         | Node.js (Bun only by running Node)                                                                      | **Node.js ≥ 22.18 and Bun (tested with 1.4) natively** (`bun --bun gatsby build`)                                                                                   |
| Node storage                    | LMDB (hard-coded)                                                                                       | **Pluggable `datastore`**, defaults to an in-memory store with disk persistence                                                                                     |
| Plugin cache                    | LMDB                                                                                                    | Built-in SQLite (`node:sqlite` / `bun:sqlite`), shared by all workers, with no native deps                                                                          |
| CSS                             | CSS Modules, PostCSS, … built in                                                                        | Whatever Vite does (CSS Modules via `*.module.css`, PostCSS, Sass if installed). Nothing is forced.                                                                 |
| Dev server                      | webpack-dev-server; DEV_SSR renders a **different tree** than the client, so `React.useId()` mismatches | Vite with HMR and React Fast Refresh. Dev SSR and hydration render the **same component tree**, so `useId` matches and there are no hydration warnings              |
| Data changes in develop         | websocket refresh                                                                                       | Schema/pages/queries recomputed and pushed over Vite HMR; the page updates **without reload**                                                                       |
| React 19                        | supported via workarounds (`createElement` patching for `Head`)                                         | **Native**: `Head` exports render in the React tree. React 19 hoists `<title>/<meta>/<link>`, SSR moves the hoisted preamble into `<head>`, and hydration adopts it |
| Browsers                        | browserslist + polyfills                                                                                | Modern browsers only (Vite's `baseline-widely-available`), ES modules, `modulepreload`                                                                              |
| Rebuilds                        | incremental queries (page dependency tracking), HTML of changed pages                                   | The same: incremental query running and incremental HTML. With nothing to do, no worker threads are started                                                         |
| Partytown                       | `@builder.io/partytown` 0.7                                                                             | `@qwik.dev/partytown` (the maintained successor). Also runs off-main-thread scripts after client-side navigation                                                    |

## Performance

Benchmark: 20,000 Markdown posts with `gatsby-source-filesystem` and `gatsby-transformer-remark`. That
makes 21,022 pages: posts, 1,001 paginated list pages, 20 tag pages and 404. Each page has a page
query, `Head` and a layout with `useStaticQuery`. The site is in [`examples/benchmark`](examples/benchmark).
Both builds use identical site files and content, on the same 4-core / 15 GB Linux machine, with Gatsby 5.16.1 (React 18) vs little-gatsby (React 19), Node 22.23:

| 21,022 pages                                       | Gatsby 5.16.1 | little-gatsby |             |
| -------------------------------------------------- | ------------: | ------------: | ----------: |
| **Cold build** (no `.cache`, `public`)             |   **125.2 s** |    **57.8 s** | 2.2× faster |
| **Warm build**, nothing changed                    |    **23.6 s** |     **8.6 s** | 2.7× faster |
| **Warm build**, one post edited                    |    **31.0 s** |    **11.7 s** | 2.6× faster |
| **Warm build**, post template edited (code change) |    **34.1 s** |    **12.6 s** | 2.7× faster |

Peak memory of the whole process tree (all processes and worker threads), in MB:

|                      | Gatsby PSS | Gatsby anon | little-gatsby PSS | little-gatsby anon |
| -------------------- | ---------: | ----------: | ----------------: | -----------------: |
| Cold build           |      4,245 |       3,771 |             3,231 |              3,173 |
| Nothing changed      |      2,136 |       1,371 |             1,185 |              1,125 |
| One post edited      |      3,183 |       1,968 |             1,174 |              1,113 |
| Post template edited |      2,613 |       1,561 |             1,224 |              1,165 |

- **PSS** (proportional set size) splits shared pages between the processes that share them. It is the
  fairest total for Gatsby, which runs 4–5 processes and memory-maps its LMDB stores. Plain RSS
  double counts those pages: 6,382 MB for Gatsby's cold build vs 3,262 MB for little-gatsby, which
  is a single process with worker threads.
- **anon** is anonymous memory (heap, stacks): RSS minus memory-mapped files.
- Incremental builds re-run the same queries as Gatsby: editing one post re-runs **1,021** queries in both
  (the post, plus the list and tag pages that depend on all `MarkdownRemark` nodes). Both write only that one
  page's HTML, because the other results did not change.
- The template edit makes little-gatsby re-render all pages from their existing page-data, with no queries.
  Gatsby re-renders only the 20,000 pages that use the template (it stitches script tags into existing
  HTML); little-gatsby is still faster.

Where the time goes (cold build):

| Phase                         |                     Gatsby |                                   little-gatsby |
| ----------------------------- | -------------------------: | ----------------------------------------------: |
| Source & transform nodes      |                     19.1 s |                                           7.4 s |
| JS + HTML renderer bundles    |    16.3 s (webpack, Babel) | 1.2 s (Rolldown, runs in parallel with queries) |
| Page queries + page-data/HTML | 60.9 s + 9.3 s (3 workers) |                   47.6 s (3 workers, pipelined) |

Notes:

- On **Bun 1.4.4** (`bun --bun gatsby build`) little-gatsby takes 49.4 s cold (2.1 GB peak PSS) and 6.6 s
  warm with nothing changed (1.0 GB).
- Both runs use `gatsby-source-filesystem`'s `fastHash: true` (`FAST_HASH=1`).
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
  `node measure.mjs -- node ../../packages/little-gatsby/bin/little-gatsby.js build` and
  `node measure.mjs -- node node_modules/gatsby/cli.js build`, run one after the other on a quiet machine.

Why it is faster:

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

(pnpm workspaces: `"gatsby": "workspace:little-gatsby@*"`, see [`examples/blog`](examples/blog).)

Without the alias it also works: install `little-gatsby` and run the `little-gatsby` CLI. Inside the
bundles `gatsby`, `gatsby-link`, `gatsby-script`, `@reach/router` and `@gatsbyjs/reach-router` are
aliased automatically. For Node plugins, `require("gatsby/…")` is redirected by a module resolution hook
(`module.registerHooks` on Node, `Module._resolveFilename` on Bun).

### Requirements

- Node.js ≥ 22.18 or Bun (tested with 1.4)
- React 19 (`react`, `react-dom`)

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
`createPage`, `deletePage`, `createSlice`, `createRedirect`, `createTypes`, `createFieldExtension`,
`addThirdPartySchema`, `printTypeDefinitions`, `createResolverContext`, `createJobV2` (runs
`gatsby-worker` jobs), `createJob`/`setJob`/`endJob`, `setPluginStatus`, `setRequestHeaders`,
`enableStatefulSourceNodes`, `unstable_createNodeManifest`, `addRemoteFileAllowedUrl`,
`setWebpackConfig`/`replaceWebpackConfig`, `setBabel*`. These follow Gatsby's semantics and
restrictions: owner checks, type ownership, `TOUCH_NODE` for unchanged digests, cascading
`onCreateNode`/`onCreatePage`, stale-node deletion by root ancestor, and restricted actions per API.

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
`useStaticQuery`, `StaticQuery`, `StaticQueryContext`, `Slice`, `Script` (`post-hydrate`, `idle`,
`off-main-thread`; see [Partytown](#partytown-off-main-thread-scripts)), `PartytownContext`,
`PageRenderer`, `prefetchPathname`, `useScrollRestoration`. Types: `GatsbyConfig`, `GatsbyNode`,
`GatsbySSR`, `GatsbyBrowser`, `PageProps`, `HeadFC`, `HeadProps`, … (`gatsby/graphql`,
`gatsby/reporter` and `@reach/router` are available too.)

**Pages**: `src/pages` (including themes), `[param]`/`[...]` client-only routes, `{Type.field}` collection
routes with `gatsbyPath`, `/404.html`, `trailingSlash`, `pathPrefix`/`assetPrefix` with
`--prefix-paths`, `matchPath`, browser redirects, and themes (gatsby-config in plugins).

### Compatibility shims

- **`onCreateWebpackConfig`** runs with webpack-like helpers. `resolve.alias` and `DefinePlugin`
  definitions are translated to Vite; loaders and rules are ignored (Vite handles CSS, assets, Sass and PostCSS
  natively). Use `onCreateViteConfig` or `vite` in gatsby-config for anything else.
- **Babel APIs** are accepted and have no effect.
- **CommonJS `gatsby-browser`/`gatsby-ssr` files** and CJS npm plugins are converted for Vite's dev
  server. `require("./global.css")` works.
- **JSX in `.js` files** works as in Gatsby.
- **`<html>`/`<body>` inside `Head`** compile to `HtmlAttributes`/`BodyAttributes`, because React 19 treats them
  as document singletons.
- **`gatsby-core-utils` md5File** is replaced by a native implementation (see Performance).

### Partytown (off-main-thread scripts)

`<Script strategy="off-main-thread">` works as in Gatsby:

```tsx
import { Script } from "gatsby"

;<Script
  src="https://www.googletagmanager.com/gtag/js?id=G-XXXX"
  strategy="off-main-thread"
  forward={["gtag"]}
/>
```

```ts
// gatsby-config.ts – third-party scripts have to be proxied (Partytown fetches them from a web worker)
partytownProxiedURLs: ["https://www.googletagmanager.com/gtag/js?id=G-XXXX"],
```

- Pages with off-main-thread scripts get the Partytown snippet in `<head>` (with the collected
  `forward`s). Like Gatsby, every build copies the library to `public/~partytown/`; it is served from `<pathPrefix>/~partytown/`.
- Scripts with an absolute `src` load through `<pathPrefix>/__third-party-proxy?url=…`. `develop` and
  `serve` proxy exactly the URLs listed in `partytownProxiedURLs`; they forward no cookies and
  follow redirects only to other listed URLs. For hosting providers, status 200 redirects are created
  for these URLs, as Gatsby does. Scripts that third-party scripts load themselves are proxied too
  when they are listed (Partytown `resolveUrl`).
- Differences from Gatsby: off-main-thread scripts also run after client-side navigation (Partytown is
  loaded on demand and picks up new scripts itself), and like the other strategies each script runs
  once per session. Partytown
  can't add `forward` entries after it has started, so a page's `forward`s only take effect when that page loads Partytown.
- Partytown needs a secure context (https or localhost) for its service worker. Otherwise it falls
  back to running all off-main-thread scripts (inline and with `src`) on the main thread, and the
  `forward` stubs are removed.

### Not supported (yet)

- Rendering modes other than SSG: `getServerData` (SSR), `defer: true` (DSG). Deferred pages are built statically.
- Gatsby Functions, adapters (accepted in config, ignored), Image CDN.
- Plugins that depend on webpack/Babel internals, e.g. `gatsby-plugin-image`'s `StaticImage` Babel
  transform. `GatsbyImage` with `gatsby-transformer-sharp` data is untested.
- `graphqlTypegen` (accepted, no output). GraphiQL loads its UI from a CDN.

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
  runtime), [`examples/blog`](examples/blog) (TypeScript/ESM site with npm Gatsby plugins), and
  [`examples/benchmark`](examples/benchmark).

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
