# Gatsby compatibility

goatly implements the APIs of Gatsby 5 with the same signatures, so existing sites and npm plugins run
on it. This page lists what is different, what is supported, and what is not.

- [What is different from Gatsby](#what-is-different-from-gatsby)
- [API compatibility](#api-compatibility)
- [Compatibility shims](#compatibility-shims)
- [Tested plugins](#tested-plugins)
- [Collection route URLs](#collection-route-urls)
- [Not supported](#not-supported)

How the output of seven real sites compares with Gatsby's, release by release:
[goatly-monitor](https://goatly-org.github.io/goatly-monitor/).

## What is different from Gatsby

|                                 | Gatsby 5                                                                                                                                                                     | goatly                                                                                                                                                                                                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundler                         | webpack (+ Babel)                                                                                                                                                            | Vite 8 / Rolldown, oxc transforms, **no Babel, no webpack**                                                                                                                                                                                                 |
| `gatsby-config` / `gatsby-node` | CommonJS; TS/ESM only via workarounds (`.mjs`, compiled TS)                                                                                                                  | **TypeScript and ESM first-class** (`.ts`, `.mts`, `.tsx`, `.mjs`, `.js`, `.cjs`), incl. enums, extensionless imports, `__dirname`/`import.meta.dirname`                                                                                                    |
| Plugins written in TypeScript   | Plugin's `gatsby-*` files must be published as compiled JS: plugin loader only looks for `.js`/`.mjs`/`.cjs`                                                                 | **Loaded from TypeScript sources**, also from npm (`node_modules`): `gatsby-config.ts`, `gatsby-node.ts`, `gatsby-ssr.tsx`, `gatsby-browser.ts`, `gatsby-worker.ts`, `.tsx` templates and JSX in `.js` files, in `build` and `develop`                      |
| Runtime                         | Node.js (Bun only by running Node)                                                                                                                                           | **Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer and Bun (tested with 1.4) natively** (`bun --bun gatsby build`)                                                                                                                                           |
| Node storage                    | LMDB (hard-coded)                                                                                                                                                            | **Pluggable `datastore`**: by default append-only segment files read through the OS page cache; memory and SQLite stores                                                                                                                                    |
| Plugin cache                    | LMDB                                                                                                                                                                         | Built-in SQLite (`node:sqlite` / `bun:sqlite`), shared by all workers, with no native deps                                                                                                                                                                  |
| CSS                             | CSS Modules, PostCSS, … built in                                                                                                                                             | Whatever Vite does (CSS Modules via `*.module.css`, PostCSS, Sass if installed). CSS Modules export class names camelCased, like Gatsby (`.copy-wrapper` as `copyWrapper`)                                                                                  |
| Dev server                      | webpack-dev-server; DEV_SSR renders a **different tree** than the client, so `React.useId()` mismatches                                                                      | Vite with HMR and React Fast Refresh. Dev SSR and hydration render the **same component tree**, so `useId` matches and there are no hydration warnings                                                                                                      |
| Data changes in develop         | websocket refresh                                                                                                                                                            | Schema and pages recomputed, queries only where their files or nodes changed, pushed over Vite HMR; the page updates **without reload**                                                                                                                     |
| React                           | 18; React 19 via workarounds (`createElement` patching for `Head`)                                                                                                           | **18 and 19**. React 19: `Head` renders in the React tree and React hoists it into `<head>`. React 18: rendered separately on the server and synced into `<head>` in the browser, like Gatsby 5                                                             |
| Browsers                        | browserslist + polyfills                                                                                                                                                     | Modern browsers only (Vite's `baseline-widely-available`), ES modules, `modulepreload`                                                                                                                                                                      |
| Rebuilds                        | incremental queries (page dependency tracking), HTML of changed pages                                                                                                        | The same: incremental query running and incremental HTML. With nothing to do, no worker threads are started                                                                                                                                                 |
| `<Script>`                      | `post-hydrate`, `idle`, `off-main-thread` (Partytown)                                                                                                                        | `post-hydrate` and `idle`. No Partytown: `off-main-thread` scripts run on the main thread like `idle`                                                                                                                                                       |
| `<Link>` prefetching            | Visible links (page-data, JS/CSS) and the whole page on `mouseenter`, right away; nothing on keyboard focus or touch; turned off only by a plugin (`disableCorePrefetching`) | The same by default, plus focus and press (touch screens), and hover after 50 ms. **`prefetch: "viewport" \| "intent" \| false`** in gatsby-config and as a `<Link>` prop; the page-data request of a page whose last link scrolls out of view is cancelled |
| `<Link>` customization          | Only by wrapping it; `getProps` replaces `activeClassName`; links of plugins and themes can't be changed                                                                     | **`as` prop**, headless **`useLink()`** hook, **`<LinkProvider>`** for site-wide defaults or a replacement of every `<Link>` (see [Customizing `Link`](links.md#customizing-link))                                                                          |
| GraphQL types                   | `graphqlTypegen` (opt-in): GraphQL Code Generator writes `Queries.*` types, which have to be used by name                                                                    | **gql.tada built in**: TypeScript infers the result of `graphql(\`...\`)`queries from the site's schema, and tags get`QueryResult<"Name">`                                                                                                                  |
| 404 pages                       | One: `src/pages/404` (`/404.html`) for every unknown URL                                                                                                                     | **One per site section** (e.g. per language) with `notFoundPages`, in `develop`, `serve`, the build output and client-side navigation; without it, Gatsby's single 404 page                                                                                 |
| Collection route URLs           | `{Post.title}` slugified with `@sindresorhus/slugify` 1.x                                                                                                                    | **slugify 4.x**: a few URLs differ (`dont-panic`, not `don-t-panic`), and the build lists them (see [Collection route URLs](#collection-route-urls))                                                                                                        |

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
Plugin cache keys are strings or numbers (`1` and `"1"` are the same key); other keys make
`cache.get`/`set`/`del` reject with a `TypeError`. Plugin cache values are stored like node values
("Every store gives a node the same values" under [Node datastore](datastores.md#node-values)): `cache.set`
encodes the value right away, so changing the object afterwards changes nothing, and a value that
can't be encoded makes `cache.set` reject. Don't change an object that `cache.get` returns either:
the reads of a thread share it, like nodes from `getNode()`. (Gatsby's cache stores JSON, so a
`Date` comes back as a string there and a `Map` as `{}`.) What a run writes with
`cache.set`/`del`/`reset` becomes permanent together with its nodes: the next start reverts what a
run wrote after it last persisted its nodes (files in `cache.directory` are not reverted; see
[Node datastore](datastores.md#configuration)).

**Actions**: `createNode`, `deleteNode`, `touchNode`, `createNodeField`, `createParentChildLink`,
`createPage`, `deletePage`, `createRedirect`, `createTypes`, `createFieldExtension`,
`addThirdPartySchema`, `printTypeDefinitions`, `createResolverContext`, `createJobV2` (runs
`gatsby-worker` jobs), `setPluginStatus`, `setRequestHeaders`, `enableStatefulSourceNodes`,
`setWebpackConfig`/`replaceWebpackConfig`, `setBabel*`. These follow Gatsby's semantics and
restrictions: owner checks, type ownership, `TOUCH_NODE` for unchanged digests, cascading
`onCreateNode`/`onCreatePage`, stale-node deletion by root ancestor, and restricted actions per API.
The deprecated Jobs API v1 (`createJob`/`setJob`/`endJob`), `unstable_createNodeManifest` (Gatsby
Cloud previews) and `addRemoteFileAllowedUrl` (Image CDN) can be called and do nothing.
What plugins set with `setPluginStatus` (`store.getState().status.plugins`) is kept between runs,
like Gatsby's restored redux state: it is stored with the plugin caches, so it becomes permanent with
the run's nodes, is deleted with the caches and comes back only with the nodes (not for a datastore
without `load()`). Source plugins keep their sync state there, e.g.
gatsby-source-contentful's sync token, with which a cached build fetches only what changed, deleted
entries included.
Completed `createJobV2` jobs are kept between builds, like Gatsby's: a job with the same name, args,
output directory and input file contents resolves with its earlier result without running again
(e.g. gatsby-plugin-sharp's images when only a template's query changed), as long as its output
directory still exists. Inputs are compared by content, so a file that was only touched is not
processed again (a job with an input that is not a readable file, e.g. a directory, is not kept).
The records live in the plugin cache, in both cache layouts: they are deleted with it (changed
plugins, config or gatsby-node, `gatsby clean`), and at the next start, those whose inputs or output
directory are gone are dropped, as are those superseded by the same job with other args (e.g.
another image size) in a later build.

**GraphQL**: Gatsby 5 schema. That covers inference (dates, `___NODE` links, unions, File links by relative path,
`mapping`, conflict detection, `childX`/`childrenX`), `@dontInfer`/`@infer`/`@childOf`/`@mimeTypes`/
`@nodeInterface`, `@link`/`@dateformat`/`@fileByRelativePath`/`@proxy` and custom field extensions,
`x(...)` / `allX(filter, sort, skip, limit)` with all operators (`eq ne in nin regex glob gt gte lt lte
elemMatch`), Gatsby 5 nested `sort`, `distinct`/`group`/`min`/`max`/`sum`, `pageInfo`, Node interfaces,
third-party schemas, `context.nodeModel` (`findAll`, `findOne`, `getNodeById`, `getNodesByIds`, …),
`info.originalResolver` and fragments.

**SitePage nodes** (`allSitePage`, `sitePage`) are created once something reads them: a page or static
query that selects them, a query or `nodeModel` read of them in a plugin (e.g. gatsby-plugin-sitemap in
`onPostBuild`), `getNode("SitePage …")`, `getNodesByType("SitePage")`, `getNodes()` or a node action on
one of them. Until then `createPage` creates none: sites that never read them save a content digest and
a datastore write per page (a touch on warm builds). The first read creates the nodes of all pages
created so far, in page order, before it is answered, and a build after one that read them creates them
from the start. Query workers can't create them: pages whose queries read them there (e.g. through a
resolver calling `nodeModel.findAll({ type: "SitePage" })`) are built again once the main thread created
them, in query workers when there are many. As before, `onCreateNode` is not called for SitePage nodes.
For a plugin that reads them in a way goatly doesn't notice (e.g. `emitter` events of SitePage
nodes), `GOATLY_LAZY_SITE_PAGE_NODES=false` creates them with every page, as before.

**SSR APIs** (`gatsby-ssr`): `onRenderBody`, `onPreRenderHTML`, `replaceRenderer`, `wrapRootElement`,
`wrapPageElement`, and custom `src/html.js`.

**Browser APIs** (`gatsby-browser`): `onClientEntry`, `onInitialClientRender`, `onPreRouteUpdate`,
`onRouteUpdate`, `onRouteUpdateDelayed`, `shouldUpdateScroll`, `wrapRootElement`, `wrapPageElement`,
`replaceHydrateFunction`, `onPrefetchPathname`, `onPostPrefetchPathname`, `disableCorePrefetching`,
`registerServiceWorker` + `onServiceWorker*`, `onCaughtError` + `onUncaughtError` (Gatsby 5.16, React 19).

**`gatsby` exports**: `Link`, `navigate`, `withPrefix`, `withAssetPrefix`, `parsePath`, `graphql`,
`useStaticQuery`, `StaticQuery`, `StaticQueryContext`, `Script` (`post-hydrate`, `idle`),
`PageRenderer`, `prefetchPathname`, `useScrollRestoration`, and goatly's `useLink`,
`LinkProvider` and `useLinkConfig` (see [Customizing `Link`](links.md#customizing-link)). Types: `GatsbyConfig`, `GatsbyNode`,
`GatsbySSR`, `GatsbyBrowser`, `PageProps`, `HeadFC`, `HeadProps`, `ResultOf`, `VariablesOf`, … (`gatsby/graphql`,
`gatsby/reporter` and `@reach/router` are available too.)

**Pages**: `src/pages`, `[param]`/`[...]` client-only routes, `{Type.field}` collection
routes with `gatsbyPath`, `/404.html` and 404 pages of site sections (`notFoundPages`), `trailingSlash`,
`pathPrefix`/`assetPrefix` with `--prefix-paths`, `matchPath`, browser redirects, and themes: a theme's
gatsby-config adds its `plugins` (resolved from the theme) and `siteMetadata` (the site's values win,
other options log a warning), and its `src/pages` are built.

**gatsby-config**: `siteMetadata`, `plugins`, `pathPrefix`, `assetPrefix`, `trailingSlash`, `mapping`,
`jsxRuntime`/`jsxImportSource`, and in develop `proxy` (through Vite's `server.proxy`) and
`developMiddleware`. `flags` and `polyfill` have no effect. `headers`, `adapter` and `graphqlTypegen`
are ignored with a warning.

## Compatibility shims

- **`onCreateWebpackConfig`** runs with webpack-like helpers. `resolve.alias` and `DefinePlugin`
  definitions are translated to Vite; loaders and rules are ignored (Vite handles CSS, assets, Sass and PostCSS
  natively). Use `onCreateViteConfig` or `vite` in gatsby-config for anything else. A
  `require(NAME)` of a defined name that is a string becomes an import of that string in develop
  too, as webpack resolves it after the substitution (gatsby-plugin-layout's
  `require(GATSBY_LAYOUT_COMPONENT_PATH)`). `ProvidePlugin` definitions become Rolldown's `inject`:
  a module that uses the name as a global imports it (in SSR, Node's own `process` and `Buffer`
  stay Node's).
- **Babel APIs** are accepted and have no effect, except for two plugins that Oxc has a port of:
  - `babel-plugin-styled-components` (e.g. from `gatsby-plugin-styled-components`): its options drive
    Oxc's styled-components transform, with stable component ids always on so dev SSR and the browser
    generate the same class names.
  - `babel-plugin-react-compiler`, in the site's `.babelrc`/`babel.config.*` or from `setBabelPlugin`:
    turns on React Compiler with its options (see [React Compiler](react-compiler.md)).
  - `babel-plugin-parse-static-images` (from `gatsby-plugin-image`): a Vite transform gives each
    `<StaticImage>` the image data that the plugin's `preprocessSource` generated (with the plugin's
    own parser and hashing), or the error the component shows. It works in `.js`, `.jsx` and `.tsx`
    files, also outside `src/` (gatsby-browser/gatsby-ssr files of plugins, themes). In develop a
    changed `StaticImage` or a changed source image gets its new images on the next hot update.
- **Plugins that replace other packages** list them in their package.json, with the modules that
  other plugins get instead:
  `"goatly": { "replaces": { "gatsby-plugin-sharp": { ".": "./sharp", "./plugin-options": "./sharp/plugin-options" } } }`
  (the keys are the replaced package's modules, the values subpaths of the plugin's `exports`).
  While the plugin is in gatsby-config, a `require`, `import` or `require.resolve` of the replaced
  package in Node, from any plugin or dependency, gets the plugin's module, a module of it that the
  plugin has no equivalent of fails with an error that names it, and the replaced package is listed
  in `flattenedPlugins` (without APIs) for the plugins that check that it is configured. The
  replaced package's own requires, when it is installed, and its `package.json` are left alone. On
  Bun, `require.resolve` gives the package's name. goatly warns when a module loads the replaced
  package's own code anyway (by its path, say), which then runs next to the plugin.
  [`@goatly/image`](../packages/goatly-image) uses it for gatsby-plugin-sharp and gatsby-plugin-image.
- **A plugin can run as a Gatsby plugin**, under its name:
  `"goatly": { "runsAs": "gatsby-source-filesystem" }` in its package.json. Its nodes get the Gatsby
  plugin's `internal.owner` and ids (`createNodeId`), node types that other plugins create under that
  name are shared with it (File nodes from gatsby-source-filesystem's `createRemoteFileNode`), and it
  uses that plugin's cache. A build that lists the Gatsby plugin too, or two plugins that run as it,
  stops with what to remove. [`@goatly/source-filesystem`](../packages/goatly-source-filesystem) runs
  as gatsby-source-filesystem and also replaces it (`goatly.replaces`, above).
- **CommonJS `gatsby-browser`/`gatsby-ssr` files** and CJS npm plugins are converted for Vite's dev
  server. `require("./global.css")` works.
- **JSX in `.js` files** works as in Gatsby, in the site and in the packages of its plugins (which get the
  site's transforms, like Gatsby compiles the packages that use gatsby).
- **The error overlay** in develop is Vite's. Besides Vite's own errors it shows uncaught errors in
  the browser (mapped to the source file), pages that failed to render on the server (which
  `gatsby build` fails on) and errors in the site's queries, each with a code frame and a link that
  opens the file in the editor. Further errors are listed below the first, each with its place. A
  page that crashed starts again once the error is fixed, and a
  page component whose query has an error keeps its last good query meanwhile, as in Gatsby.
- **Hydration mismatches** in develop are printed in the terminal (page path, message, component stack),
  not only in the browser console – including React 18's attribute warnings (e.g. `className did not
  match`), which React does not repair: the DOM keeps the server value.
- **`onCaughtError`/`onUncaughtError`** become React 19's root options of the same name only when a plugin
  or the site implements them, and then behave as in Gatsby: an uncaught error is logged with
  `console.error` before the API runs, a caught one only goes to the API. Gatsby always sets both, so on
  Gatsby with React 19, errors an error boundary caught are never logged and uncaught ones never reach
  `window.onerror`, on every site. Here, sites that don't use the APIs keep React's own error reporting.
  React 18 has no such options and never calls them.
- **`<html>`/`<body>` inside `Head`** compile to `HtmlAttributes`/`BodyAttributes`, because React 19 treats them
  as document singletons (and React 18 can't render them inside a `Head` either).
- **`Head` on React 18** works like Gatsby 5: on the server the `Head` export is rendered on its own
  (with the same wrappers and contexts as the page) into `<head>`, with `data-gatsby-head` markers; in
  the browser it renders into a detached element and is synced into `<head>` in the same commit as the
  page. Unlike React 19, scripts and styles of a `Head` export end up in `<head>` too.
- **`GatsbyImageData`** is a built-in scalar (JSON values), as in Gatsby 5: plugins declare
  `gatsbyImageData: GatsbyImageData!` (gatsby-plugin-image, gatsby-transformer-sharp, CMS source
  plugins).
- **`/static/` URLs in develop** (files plugins write to `public/static`, e.g. processed images) are
  served before Vite, without its warning about its `publicDir` (the site's `static/`).
- **Server-rendered pages in develop** go through Vite's `transformIndexHtml` (its client, the
  plugins' tags) without the page's markup, which is put back afterwards: Vite would reformat its
  `srcset`s (gatsby-remark-images), turn its inline module scripts into requests (gatsby-plugin-image)
  and transform its inline styles, and React doesn't repair such differences when it hydrates.
- **CommonJS dependencies of plugin packages** in develop: Vite doesn't pre-bundle plugin packages (so
  the site and their gatsby-browser files share one copy) and doesn't discover what files in
  node_modules import. So the CommonJS packages that a plugin's browser entry imports (its
  `browser` field, `exports` browser condition or `module` field, following relative imports; not
  `main`, which is Node code in source and transformer plugins) are pre-bundled as nested `optimizeDeps.include` entries (`"gatsby-plugin-image > prop-types"`), with
  Vite's interop. The plugins' own CommonJS files are converted to ESM by goatly, and the ES
  modules that import them get what webpack gives: `module.exports`' properties for `import * as ns`
  and for named imports the converter can't see, and `exports.default` for the default import of a
  module compiled from ESM (`__esModule`, e.g. gatsby-plugin-manifest's gatsby-browser importing its
  Babel-compiled helpers).
- **The cache key** includes the plugin options as gatsby-config sets them, before `onPreInit`: what a
  plugin adds there (gatsby-plugin-manifest's digest of its icon file) doesn't delete the cache.
- **Jobs** (`createJobV2`, e.g. gatsby-plugin-sharp's image processing) that page queries create are
  finished before `onPostBuild`, like Gatsby. Query workers send theirs to the main thread, like
  Gatsby's worker messaging: it runs them, deduplicated across workers and with one concurrency limit,
  and replies with the result. Like in Gatsby's main process, a `gatsby-worker` function shares the
  main thread's event loop: one that computes synchronously (rather than in native code, like sharp)
  runs one at a time. `process.env.gatsby_executing_command` is set as gatsby-cli sets it, so
  gatsby-plugin-sharp processes images on their first request in develop. Completed jobs are kept
  between builds (see API compatibility).
- **Resolvers** get the query's variables in their context, like Gatsby: for page queries the page
  (`componentPath`, `path`) and its context.
- **Gatsby internals that source plugins import**: `gatsby/dist/datastore` (`getDataStore()`
  with `getTypes`, `getNode`, `countNodes` and `iterateNodes`/`iterateNodesByType`, which return a
  re-iterable `GatsbyIterable` with `slice`, `map`, `filter`, `concat` and `forEach`, plus
  `getNodes`/`getNodesByType`) and `gatsby/dist/utils/get-cache` (`getCache`).
- **The `RemoteFile` interface** (`resize`, `gatsbyImage`, `publicUrl` on the asset types of source
  plugins, e.g. `ContentfulAsset`): goatly has no Image CDN, so it doesn't report Gatsby's
  `image-cdn` feature, and gatsby-plugin-utils defines the interface and resolves its fields itself,
  as on Gatsby without Image CDN: the builds download and transform the images with jobs
  (`createJobV2` runs the `gatsby-worker` of the `resolve` directory a plugin passes with the job,
  like Gatsby), and develop serves them from the `/_gatsby/image/` routes the source plugin adds in
  `onCreateDevServer`. gatsby-source-contentful 8 (the Contentful starters) is tested with a mock
  of Contentful's APIs (`test/contentful.e2e.test.ts`): rich text, `gatsbyImageData` with Images
  API urls and placeholders, `resize`, and cached builds with its sync token.
- **`gatsby-core-utils` md5File** is replaced by a native implementation (see the notes of
  [The Markdown site](benchmarks.md#the-markdown-site)).
- **`gatsby-core-utils`' remote file database** (`fetchRemoteFile`, used by `createRemoteFileNode`,
  and its mutexes) is kept in the built-in SQLite (`.cache/data/gatsby-core-utils.sqlite`) instead
  of the `lmdb` 2.5.3 it pins, which doesn't load on Bun.

## Tested plugins

The tests build the plugin set of gatsby-starter-blog from npm: gatsby-transformer-remark with
gatsby-remark-images, -prismjs, -autolink-headers, -copy-linked-files, -responsive-iframe and
-smartypants, gatsby-plugin-feed and gatsby-plugin-catch-links.

Besides these and the plugins in the examples, these npm plugins are built unchanged in a test site
([`test/utility-plugins.e2e.test.ts`](../packages/goatly/test/utility-plugins.e2e.test.ts), with the browser behaviour of
their gatsby-browser files checked in Playwright) and work as in Gatsby:

- `gatsby-plugin-layout`: the layout wraps every page and stays mounted on client-side
  navigation. Pass the `component` as an absolute path (`require.resolve("./src/layouts/index.js")`
  or `fileURLToPath(new URL(…, import.meta.url))`), as in Gatsby, where a relative path is resolved
  from the plugin's directory.
- `gatsby-plugin-nprogress`, `gatsby-plugin-google-gtag` (page views on route changes),
  `gatsby-plugin-google-tagmanager` (its `<head>` script, the `<noscript>` iframe and
  `gatsby-route-change` events), `gatsby-plugin-canonical-urls`, `gatsby-plugin-robots-txt`,
  `gatsby-plugin-remove-serviceworker`, `gatsby-transformer-yaml` and `gatsby-transformer-json`.
- `gatsby-plugin-offline` (6.x), with `gatsby-plugin-manifest`
  ([`test/offline.e2e.test.ts`](../packages/goatly/test/offline.e2e.test.ts)): its service worker
  precaches the app, the app shell and the web app manifest, and serves visited and prefetched pages
  offline. While `onPostBuild` runs, the build writes the `public/webpack.stats.json` that the
  plugin reads (`assetsByChunkName`, from Vite's manifest: goatly doesn't use webpack) and deletes it
  afterwards; gatsby-plugin-netlify reads it there too. The build names the client entry `app-[hash].js` at the root of `public/` (not in `assets/`) while the plugin is in
  gatsby-config, because the plugin looks for that file. `getResourceURLsForPathname` lists a page's
  JS and CSS with its page data, like Gatsby's. Under pnpm, add `core-js: false` to `allowBuilds`:
  the plugin's `workbox-build` 4 installs `core-js` 2, whose install script only prints a message.
- `gatsby-plugin-react-helmet-async` with `react-helmet-async` 1.x: both declare React ≤ 18 as their
  peer, but render the `<Helmet>` tags of each page into `<head>` with React 19 too (pnpm prints a
  peer dependency warning).

## Collection route URLs

goatly slugifies the values in collection route file names (`src/pages/{Post.title}.tsx`) with
`@sindresorhus/slugify` 4.x. Gatsby uses 1.x, so some pages get another URL than in Gatsby:

| Value         | Gatsby (1.x)    | goatly (4.x)   |
| ------------- | --------------- | -------------- |
| `Don't Panic` | `/don-t-panic/` | `/dont-panic/` |
| `the 90's`    | `/the-90-s/`    | `/the-90s/`    |
| `REST APIs`   | `/rest-ap-is/`  | `/rest-apis/`  |
| `Щука`        | `/shhuka/`      | `/schuka/`     |
| `€100 deals`  | `/100-deals/`   | `/e100-deals/` |

The changes are contractions, acronyms with a plural "s", some Cyrillic letters (`й`, `х`, `ц`,
`щ`, `ъ`, `ь`, and Serbian and Macedonian letters such as `ђ` and `ј`) and currency signs (`€`,
`£`, `¥`, `₹`, and others). Most values are not affected. Values from slug fields
(`{Post.fields__slug}`) change only where they contain these characters, and pages created with
`createPage` keep their paths.

Links from `gatsbyPath` have the new URLs. Links written by hand, bookmarks and links from other
sites to the old URLs get a 404. The build (and `develop`) shows a warning that lists each page whose
URL changed, with its old and new URL:

```
1 collection route page has another URL than in Gatsby:
  src/pages/blog/{Post.title}.tsx: /blog/don-t-panic/ → /blog/dont-panic/
```

goatly doesn't run slugify 1.x for this: it works out the old URL of contractions and plural
acronyms itself. The old URL of a value with one of the changed letters or signs can't be worked out
that way, so a second warning lists those pages (at most 5) with their new URL, as pages that _may_
have another URL than in Gatsby.

To keep the old URLs working, create a redirect from each of them (`createRedirect` in
`gatsby-node`), or give the nodes a slug field and use it in the file name. The first warning leaves
out old URLs that have a page or a redirect. The page creator's `slugify` option still goes to
slugify, as in Gatsby (4.x has the options of 1.x, plus `transliterate`, `locale` and others).

## Not supported

- Rendering modes other than SSG. A page that exports `getServerData` (SSR) fails the build, with steps to
  move its data into the page query or the browser. Deferred pages (`defer: true`, DSG) are built statically.
- Gatsby Functions, adapters (`adapter` and `headers` in gatsby-config are ignored with a warning), Image CDN
  (`RemoteFile` fields are processed locally, see [Compatibility shims](#compatibility-shims)).
- Component shadowing of themes: files in `src/<theme name>/` of the site or of another theme stop the build.
  The error lists the steps to make the theme a local plugin: copy it to `plugins/<name>/`, move its `plugins`
  and `siteMetadata` into your gatsby-config, add `gatsby-plugin-page-creator` for its `src/pages`, point
  imports of the theme package to the copy (e.g. with `vite.resolve.alias`), and apply the shadowed files to
  the copy.
- Partytown: `<Script strategy="off-main-thread">` runs the script on the main thread when the
  browser is idle (like `idle`), `forward` and `partytownProxiedURLs` are ignored.
- Slices: `createSlice` logs a warning and is ignored, a page rendering `<Slice>` fails to build, and
  `<Slice allowEmpty>` renders nothing. Render the slice component directly: pass its `sliceContext`
  as props, and turn its `export const query` into `useStaticQuery` or part of the page query.
  `page-data.json` keeps an empty `slicesMap` (Gatsby's format).
- A render error inside a `<Suspense>` boundary fails the page, as in Gatsby (React would ship the
  fallback instead).
- Plugins that depend on webpack/Babel internals other than the ones under
  [Compatibility shims](#compatibility-shims).
- `graphqlTypegen`: Gatsby's `Queries.*` types are not generated (a warning points to typed `graphql()`
  queries, see [Typed GraphQL](typed-graphql.md), and to GraphQL Code Generator). GraphiQL loads its
  UI from a CDN.
