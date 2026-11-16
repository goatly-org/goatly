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
| Rebuilds                        | re-runs queries, re-renders HTML                                                                        | Re-renders only pages whose data/template changed (incremental HTML)                                                                                                |

## Performance

Benchmark: 20,000 Markdown posts with `gatsby-source-filesystem` and `gatsby-transformer-remark`. That
makes 21,022 pages: posts, 1,001 paginated list pages, 20 tag pages and 404. Each page has a page
query, `Head` and a layout with `useStaticQuery`. The site is in [`examples/benchmark`](examples/benchmark).
Both builds use identical site files and content, on the same 4-core / 15 GB Linux machine, with Gatsby 5.16.1 (React 18) vs little-gatsby (React 19), Node 22.23:

| 21,022 pages                            | Gatsby 5.16.1 | little-gatsby |             |
| --------------------------------------- | ------------: | ------------: | ----------: |
| **Cold build** (no `.cache`, `public`)  |   **109.0 s** |    **46.3 s** | 2.4× faster |
| **Warm build** (second run, no changes) |    **89.3 s** |    **14.5 s** | 6.1× faster |

Where the time goes (cold build):

| Phase                                |           Gatsby |                                   little-gatsby |
| ------------------------------------ | ---------------: | ----------------------------------------------: |
| Source & transform nodes             |           17.2 s |                                           7.0 s |
| JS + HTML renderer bundles           | 14.5 s (webpack) | 0.8 s (Rolldown, runs in parallel with queries) |
| Page queries (3 workers)             |           52.8 s |                                          33.1 s |
| page-data + HTML (+ slice stitching) |           16.8 s |                                           4.2 s |

Notes:

- Both runs use `gatsby-source-filesystem`'s `fastHash: true` (`FAST_HASH=1`).
  With the default config, Gatsby got stuck while sourcing the 20k files: `gatsby-core-utils` starts
  one hash-wasm instance per file, which exhausts the process's memory mappings (it was still
  sourcing after 15 minutes with 125 TB of reserved virtual memory). little-gatsby replaces that module
  with native `node:crypto` (identical digests) and builds the default config cold in about 65 s.
- Page query time is mostly `gatsby-transformer-remark` parsing Markdown (micromark), about 60% of CPU.
  little-gatsby's query engine plus graphql-js account for about 3%.
- Reproduce: `cd examples/benchmark && node generate.mjs 20000 && FAST_HASH=1 pnpm build`.

Why it is faster:

- Rolldown builds the client and SSR bundles in under a second, **while** page queries run.
- **Parallel query running** in worker threads, which rebuild the data layer from a node snapshot. The same
  workers then render the HTML of their pages, so query results never have to be transferred back.
- An in-memory query engine with lazily built `eq` indexes, a result cache for list queries
  (pagination, tags) and materialization of resolver fields only when filters or sorts need them.
- Plugin caches live in one SQLite database shared by the main process and all workers (like Gatsby's
  LMDB cache, but built into the runtime).
- Incremental HTML: a page is re-rendered only if its query result, template or the bundles changed.
  The build hash is derived from the client manifest, so bundles are deterministic.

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
`useStaticQuery`, `StaticQuery`, `StaticQueryContext`, `Slice`, `Script` (`post-hydrate`, `idle`),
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

### Not supported (yet)

- Rendering modes other than SSG: `getServerData` (SSR), `defer: true` (DSG). Deferred pages are built statically.
- Gatsby Functions, adapters (accepted in config, ignored), Image CDN.
- `off-main-thread` scripts (Partytown) fall back to `idle`.
- Plugins that depend on webpack/Babel internals, e.g. `gatsby-plugin-image`'s `StaticImage` Babel
  transform. `GatsbyImage` with `gatsby-transformer-sharp` data is untested.
- Query re-running is not incremental yet. Queries always re-run, HTML rendering is incremental.
- `graphqlTypegen` (accepted, no output). GraphiQL loads its UI from a CDN.

## little-gatsby specific configuration

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  // ... all Gatsby options ...
  datastore: sharedMemoryDataStore(), // node storage, default: in memory. Large sites: the packages
  // little-gatsby-datastore-shared-memory, -lmdb and -sqlite, or your own (DataStore interface)
  vite: { css: { preprocessorOptions: { scss: {} } } }, // merged into the Vite config
  renderWorkers: 3, // worker threads for queries + HTML (default: cores - 1)
  parallelQueryRunning: true, // default: on for 500+ pages
  inlineCss: false, // Gatsby inlines CSS; little-gatsby links it by default
  inlinePageData: false, // inline page-data into the HTML
  devSSR: true, // server-render in develop
}
export default config
```

Plugins can extend the Vite config with the `onCreateViteConfig({ stage, getConfig })` Node API. It
returns a partial config that gets merged.

## How it works

```
bootstrap: config → plugins (themes, sub-plugins, Joi validation) → onPluginInit/onPreInit → cache/datastore
         → onPreBootstrap → sourceNodes (+ cascading onCreateNode) → stale node GC
         → createSchemaCustomization → schema (inference, extensions, setFieldsOnGraphQLNodeType, createResolvers)
         → createPages → createPagesStatefully (+ onCreatePage) → query extraction (oxc) → onPostBootstrap
build:     onPreBuild → static queries → ┬ Vite client + SSR builds (Rolldown)
                                        └ page queries (worker threads with their own data layer)
         → HTML + page-data rendered by the same workers (incremental) → onPostBuild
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
