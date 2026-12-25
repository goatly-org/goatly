# Gatsby compatibility

goatly implements the APIs of Gatsby 5 with the same signatures, so existing sites and npm plugins
run on it. This page lists every API with its status.

| Status        | Meaning                                                                |
| ------------- | ---------------------------------------------------------------------- |
| Supported     | Works as in Gatsby 5.                                                  |
| Partly        | Works, with the difference in the notes.                               |
| No effect     | Can be called or set, so nothing breaks, but does nothing.             |
| Not supported | Doesn't work. [Not supported](#not-supported) says what to do instead. |
| Added         | Not in Gatsby.                                                         |

More about it:

- [Differences from Gatsby](differences.md): what goatly does in another way, side by side, and the
  behaviour behind some of the rows below.
- [Compatibility shims](compatibility-shims.md): how goatly runs webpack, Babel, and plugin code
  that was written for Gatsby's internals. For plugin authors, too.
- [goatly-monitor](https://goatly-org.github.io/goatly-monitor/): the output of seven real sites
  compared with Gatsby's, release by release.

On this page:

- [Features](#features)
- [Node APIs](#node-apis), [helpers](#node-api-helpers) and [actions](#actions)
- [GraphQL](#graphql)
- [SSR and Browser APIs](#ssr-and-browser-apis)
- [Exports of `gatsby`](#exports-of-gatsby)
- [Pages and routing](#pages-and-routing)
- [Options in gatsby-config](#options-in-gatsby-config)
- [Commands](#commands)
- [Tested plugins](#tested-plugins)
- [Not supported](#not-supported)

## Features

| Feature                          | Status        | Notes                                                                           |
| -------------------------------- | ------------- | ------------------------------------------------------------------------------- |
| Static site generation (SSG)     | Supported     |                                                                                 |
| Incremental builds               | Supported     | Queries and HTML of changed pages only.                                         |
| Themes                           | Partly        | Plugins, `siteMetadata` and pages of a theme work. Component shadowing doesn't. |
| `Head` API                       | Supported     | With React 18 and 19.                                                           |
| `gatsby-plugin-image`            | Supported     | `GatsbyImage` and `StaticImage`.                                                |
| Deferred static generation (DSG) | Partly        | Pages with `defer: true` are built with all others.                             |
| Partytown (`off-main-thread`)    | Partly        | The script runs on the main thread when the browser is idle.                    |
| Image CDN (`RemoteFile`)         | Partly        | The build downloads and resizes the images itself.                              |
| Server-side rendering (SSR)      | Not supported | A page that exports `getServerData` fails the build.                            |
| Slices                           | Not supported | A page that renders `<Slice>` fails the build.                                  |
| Gatsby Functions                 | Not supported |                                                                                 |
| Adapters                         | Not supported | The build is a folder of static files for any host.                             |
| React 18                         | Supported     |                                                                                 |
| React 19                         | Supported     |                                                                                 |
| Node.js                          | Supported     | 22 (≥ 22.22.3), 24 (≥ 24.11.1), or newer.                                       |
| Bun                              | Added         | Tested with 1.4.                                                                |

## Node APIs

In `gatsby-node`. Callback-style APIs (three parameters) work, too.

| API                          | Status    | Notes                                                                                                                    |
| ---------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------ |
| `onPluginInit`               | Supported |                                                                                                                          |
| `onPreInit`                  | Supported |                                                                                                                          |
| `onPreBootstrap`             | Supported |                                                                                                                          |
| `sourceNodes`                | Supported |                                                                                                                          |
| `onCreateNode`               | Supported | With `shouldOnCreateNode`.                                                                                               |
| `createSchemaCustomization`  | Supported |                                                                                                                          |
| `setFieldsOnGraphQLNodeType` | Supported |                                                                                                                          |
| `createResolvers`            | Supported |                                                                                                                          |
| `createPages`                | Supported |                                                                                                                          |
| `createPagesStatefully`      | Supported |                                                                                                                          |
| `onCreatePage`               | Supported |                                                                                                                          |
| `onPreExtractQueries`        | Supported |                                                                                                                          |
| `onPostBootstrap`            | Supported |                                                                                                                          |
| `onPreBuild`                 | Supported |                                                                                                                          |
| `onPostBuild`                | Supported |                                                                                                                          |
| `onCreateDevServer`          | Supported | `app` is compatible with Express.                                                                                        |
| `resolvableExtensions`       | Supported |                                                                                                                          |
| `preprocessSource`           | Supported |                                                                                                                          |
| `pluginOptionsSchema`        | Supported | Joi, with `subPlugins()`.                                                                                                |
| `onCreateWebpackConfig`      | Partly    | `resolve.alias`, `DefinePlugin` and `ProvidePlugin` are translated to Vite. See [shims](compatibility-shims.md#webpack). |
| `onCreateBabelConfig`        | Partly    | Three Babel plugins have a replacement, others do nothing. See [shims](compatibility-shims.md#babel).                    |
| `onCreateViteConfig`         | Added     | Changes the Vite config. See [Configuration](configuration.md#vite).                                                     |

### Node API helpers

The first argument of a Node API.

| Helper                                            | Status    | Notes                                                                                    |
| ------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------- |
| `actions`                                         | Supported | See [Actions](#actions).                                                                 |
| `store`, `emitter`, `reporter`                    | Supported |                                                                                          |
| `cache`, `getCache`                               | Supported | Keeps more types of values than Gatsby. See [Plugin cache](differences.md#plugin-cache). |
| `getNode`, `getNodes`, `getNodesByType`           | Supported |                                                                                          |
| `getNodeAndSavePathDependency`, `loadNodeContent` | Supported |                                                                                          |
| `createNodeId`                                    | Supported | Gives the same UUIDs as Gatsby.                                                          |
| `createContentDigest`                             | Supported | Gives the same digests as Gatsby.                                                        |
| `graphql`                                         | Supported | In the APIs where Gatsby provides it.                                                    |
| `schema.build*Type`                               | Supported |                                                                                          |
| `pathPrefix`, `basePath`                          | Supported |                                                                                          |
| `tracing`, `parentSpan`, `traceId`                | Supported |                                                                                          |

### Actions

Actions follow Gatsby's semantics and restrictions: owner checks, type ownership, `TOUCH_NODE` for
unchanged digests, cascading `onCreateNode` and `onCreatePage`, the deletion of stale nodes by their
root ancestor, and the actions that only some APIs may call.

| Action                                                | Status        | Notes                                                                 |
| ----------------------------------------------------- | ------------- | --------------------------------------------------------------------- |
| `createNode`, `deleteNode`, `touchNode`               | Supported     |                                                                       |
| `createNodeField`, `createParentChildLink`            | Supported     |                                                                       |
| `createPage`, `deletePage`                            | Supported     |                                                                       |
| `createRedirect`                                      | Supported     | Redirects in the browser, as in Gatsby.                               |
| `createTypes`, `createFieldExtension`                 | Supported     |                                                                       |
| `addThirdPartySchema`, `printTypeDefinitions`         | Supported     |                                                                       |
| `createResolverContext`                               | Supported     |                                                                       |
| `createJobV2`                                         | Supported     | Runs `gatsby-worker` jobs. See [Jobs](differences.md#jobs).           |
| `setPluginStatus`                                     | Supported     | Kept between runs. See [Plugin status](differences.md#plugin-status). |
| `setRequestHeaders`                                   | Supported     |                                                                       |
| `enableStatefulSourceNodes`                           | Supported     |                                                                       |
| `setWebpackConfig`, `replaceWebpackConfig`            | Partly        | As for `onCreateWebpackConfig`.                                       |
| `setBabelOptions`, `setBabelPlugin`, `setBabelPreset` | Partly        | As for `onCreateBabelConfig`.                                         |
| `createSlice`                                         | Not supported | Logs a warning.                                                       |
| `createJob`, `setJob`, `endJob`                       | No effect     | The deprecated Jobs API v1.                                           |
| `unstable_createNodeManifest`                         | No effect     | Was for previews in Gatsby Cloud.                                     |
| `addRemoteFileAllowedUrl`, `addGatsbyImageSourceUrl`  | No effect     | Were for Image CDN.                                                   |

## GraphQL

goatly builds the schema of Gatsby 5.

| Feature                                                                          | Status    | Notes                                                                                                                 |
| -------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------- |
| Type inference                                                                   | Supported | Dates, `___NODE` links, unions, File links by relative path, `mapping`, conflict detection, `childX` and `childrenX`. |
| `@infer`, `@dontInfer`, `@childOf`, `@mimeTypes`, `@nodeInterface`               | Supported |                                                                                                                       |
| `@link`, `@dateformat`, `@fileByRelativePath`, `@proxy`, custom field extensions | Supported |                                                                                                                       |
| `x(...)`, `allX(filter, sort, skip, limit)`                                      | Supported | With the nested `sort` of Gatsby 5.                                                                                   |
| Filter operators                                                                 | Supported | `eq`, `ne`, `in`, `nin`, `regex`, `glob`, `gt`, `gte`, `lt`, `lte`, `elemMatch`.                                      |
| `distinct`, `group`, `min`, `max`, `sum`, `pageInfo`                             | Supported |                                                                                                                       |
| Node interfaces, third-party schemas, fragments                                  | Supported |                                                                                                                       |
| `context.nodeModel`                                                              | Supported | `findAll`, `findOne`, `getNodeById`, `getNodesByIds`, and others.                                                     |
| `info.originalResolver`                                                          | Supported |                                                                                                                       |
| `SitePage` nodes                                                                 | Supported | Created once something reads them. See [SitePage nodes](differences.md#sitepage-nodes).                               |
| `graphql()` as a function                                                        | Added     | TypeScript infers the results. See [Typed GraphQL](typed-graphql.md).                                                 |

## SSR and Browser APIs

| API in `gatsby-ssr`                  | Status    | Notes |
| ------------------------------------ | --------- | ----- |
| `onRenderBody`, `onPreRenderHTML`    | Supported |       |
| `replaceRenderer`                    | Supported |       |
| `wrapRootElement`, `wrapPageElement` | Supported |       |
| Custom `src/html.js`                 | Supported |       |

| API in `gatsby-browser`                                     | Status    | Notes                                                                              |
| ----------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------- |
| `onClientEntry`, `onInitialClientRender`                    | Supported |                                                                                    |
| `onPreRouteUpdate`, `onRouteUpdate`, `onRouteUpdateDelayed` | Supported |                                                                                    |
| `shouldUpdateScroll`                                        | Supported |                                                                                    |
| `wrapRootElement`, `wrapPageElement`                        | Supported |                                                                                    |
| `replaceHydrateFunction`                                    | Supported |                                                                                    |
| `onPrefetchPathname`, `onPostPrefetchPathname`              | Supported |                                                                                    |
| `disableCorePrefetching`                                    | Supported |                                                                                    |
| `registerServiceWorker`, `onServiceWorker*`                 | Supported |                                                                                    |
| `onCaughtError`, `onUncaughtError`                          | Supported | React 19 only, as in Gatsby 5.16. See [React errors](differences.md#react-errors). |

## Exports of `gatsby`

| Export                                                                                                | Status        | Notes                                                          |
| ----------------------------------------------------------------------------------------------------- | ------------- | -------------------------------------------------------------- |
| `Link`, `navigate`                                                                                    | Supported     | `Link` has more props. See [Links](links.md).                  |
| `withPrefix`, `withAssetPrefix`, `parsePath`                                                          | Supported     |                                                                |
| `graphql`, `useStaticQuery`, `StaticQuery`, `StaticQueryContext`                                      | Supported     |                                                                |
| `Script`                                                                                              | Partly        | `post-hydrate` and `idle`. `off-main-thread` runs like `idle`. |
| `Slice`                                                                                               | Not supported | `<Slice allowEmpty>` renders nothing.                          |
| `PageRenderer`, `prefetchPathname`, `useScrollRestoration`                                            | Supported     |                                                                |
| `useLink`, `LinkProvider`, `useLinkConfig`                                                            | Added         | See [Customizing `Link`](links.md#customizing-link).           |
| Types: `GatsbyConfig`, `GatsbyNode`, `GatsbySSR`, `GatsbyBrowser`, `PageProps`, `HeadFC`, `HeadProps` | Supported     |                                                                |
| Types: `ResultOf`, `VariablesOf`, `QueryResult`, and others                                           | Added         | See [Typed GraphQL](typed-graphql.md).                         |

`gatsby/graphql`, `gatsby/reporter`, and `@reach/router` can be imported, too.

## Pages and routing

| Feature                                         | Status    | Notes                                                                                              |
| ----------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------- |
| `src/pages`                                     | Supported |                                                                                                    |
| Client-only routes: `[param]`, `[...]`          | Supported |                                                                                                    |
| Collection routes: `{Type.field}`, `gatsbyPath` | Partly    | A few URLs differ. See [Collection route URLs](differences.md#collection-route-urls).              |
| `matchPath`                                     | Supported | Scales to large sites. See [Client-only routes](client-only-routes.md#many-pages-under-one-route). |
| `/404.html`                                     | Supported |                                                                                                    |
| 404 pages of site sections                      | Added     | See [Multiple 404 pages](not-found-pages.md).                                                      |
| Pages of themes                                 | Supported | The `src/pages` of a theme are built.                                                              |

## Options in gatsby-config

| Option                                                       | Status    | Notes                                                                 |
| ------------------------------------------------------------ | --------- | --------------------------------------------------------------------- |
| `siteMetadata`, `plugins`, `mapping`                         | Supported | With a theme, the site's own `siteMetadata` values win.               |
| `pathPrefix`, `assetPrefix`                                  | Supported | With `--prefix-paths`.                                                |
| `trailingSlash`                                              | Supported |                                                                       |
| `jsxRuntime`, `jsxImportSource`                              | Supported |                                                                       |
| `proxy`, `developMiddleware`                                 | Supported | In develop. `proxy` goes through Vite's `server.proxy`.               |
| `flags`, `polyfill`                                          | No effect |                                                                       |
| `partytownProxiedURLs`                                       | No effect |                                                                       |
| `headers`, `adapter`                                         | No effect | Logs a warning. Set headers in the host's configuration.              |
| `graphqlTypegen`                                             | No effect | Logs a warning. goatly has [typed queries](typed-graphql.md) instead. |
| `vite`, `datastore`, `prefetch`, `notFoundPages`, and others | Added     | See [Configuration](configuration.md).                                |

## Commands

| Command                                                           | Status        | Notes                       |
| ----------------------------------------------------------------- | ------------- | --------------------------- |
| `gatsby develop`, `build`, `serve`, `clean`, `info`               | Supported     | See [Command line](cli.md). |
| `gatsby new`, `repl`, `plugin`, `options`, `telemetry`, `recipes` | Not supported | goatly sends no telemetry.  |

## Tested plugins

goatly's tests build sites with these npm plugins, unchanged. Other plugins usually work, too,
unless they depend on webpack or Babel internals. If one doesn't, [open an
issue](https://github.com/goatly-org/goatly/issues/new/choose).

| Plugin                                                                   | Notes                                                                                                                              |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `gatsby-source-filesystem`                                               | [`@goatly/source-filesystem`](../packages/goatly-source-filesystem) is an alternative.                                             |
| `gatsby-source-contentful` 8                                             | With a mock of Contentful's APIs: rich text, `gatsbyImageData`, `resize`, and cached builds with its sync token.                   |
| `gatsby-transformer-remark`                                              | With `gatsby-remark-images`, `-prismjs`, `-autolink-headers`, `-copy-linked-files`, `-responsive-iframe`, and `-smartypants`.      |
| `gatsby-transformer-json`, `gatsby-transformer-yaml`                     |                                                                                                                                    |
| `gatsby-plugin-image`, `gatsby-plugin-sharp`, `gatsby-transformer-sharp` | [`@goatly/image`](../packages/goatly-image) is an alternative.                                                                     |
| `gatsby-plugin-canonical-urls`                                           |                                                                                                                                    |
| `gatsby-plugin-catch-links`                                              |                                                                                                                                    |
| `gatsby-plugin-feed`                                                     |                                                                                                                                    |
| `gatsby-plugin-google-gtag`                                              | Page views on route changes.                                                                                                       |
| `gatsby-plugin-google-tagmanager`                                        | Its script, its iframe, and `gatsby-route-change` events.                                                                          |
| `gatsby-plugin-layout`                                                   | Set `component` to an absolute path, as in Gatsby. See [below](#gatsby-plugin-layout).                                             |
| `gatsby-plugin-manifest`                                                 |                                                                                                                                    |
| `gatsby-plugin-nprogress`                                                |                                                                                                                                    |
| `gatsby-plugin-offline` 6                                                | See [below](#gatsby-plugin-offline).                                                                                               |
| `gatsby-plugin-react-helmet-async`                                       | With `react-helmet-async` 1.x. Works with React 19, too, although both ask for React ≤ 18 (pnpm prints a peer dependency warning). |
| `gatsby-plugin-remove-serviceworker`                                     |                                                                                                                                    |
| `gatsby-plugin-robots-txt`                                               |                                                                                                                                    |
| `gatsby-plugin-sitemap`                                                  |                                                                                                                                    |

The tests: [`remark-blog.e2e.test.ts`](../packages/goatly/test/remark-blog.e2e.test.ts) (the plugins
of gatsby-starter-blog),
[`utility-plugins.e2e.test.ts`](../packages/goatly/test/utility-plugins.e2e.test.ts) (with the
browser behaviour checked in Playwright),
[`offline.e2e.test.ts`](../packages/goatly/test/offline.e2e.test.ts), and
[`contentful.e2e.test.ts`](../packages/goatly/test/contentful.e2e.test.ts).

### gatsby-plugin-layout

The layout wraps every page and stays mounted on client-side navigation. Pass the `component` as an
absolute path: `require.resolve("./src/layouts/index.js")`, or `fileURLToPath(new
URL("./src/layouts/index.js", import.meta.url))` in an ES module. A relative path is resolved from
the plugin's directory, as in Gatsby.

### gatsby-plugin-offline

The service worker precaches the app, the app shell and the web app manifest, and serves visited and
prefetched pages offline.

- With pnpm, add `core-js: false` to `allowBuilds`. The plugin's `workbox-build` 4 installs
  `core-js` 2, whose install script only prints a message.
- While the plugin is in gatsby-config, the client entry is `app-[hash].js` at the root of `public/`
  instead of a file in `assets/`, because the plugin looks for that file.
- While `onPostBuild` runs, `public/webpack.stats.json` exists with the `assetsByChunkName` that the
  plugin reads (made from Vite's manifest). gatsby-plugin-netlify reads it there, too.
- `getResourceURLsForPathname` lists a page's JS and CSS with its page data, like Gatsby's.

## Not supported

| Feature                                 | What goatly does                                                                                                             | What to do instead                                                                                   |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `getServerData` (SSR)                   | The build fails, with steps to migrate the page.                                                                             | Move the data into the page query, or load it in the browser.                                        |
| `defer: true` (DSG)                     | The page is built with all others.                                                                                           | Nothing.                                                                                             |
| Gatsby Functions (`src/api`)            | Nothing.                                                                                                                     | Use the functions of your host.                                                                      |
| `adapter`, `headers`                    | Logs a warning.                                                                                                              | Set headers and redirects in your host's configuration.                                              |
| Image CDN                               | `RemoteFile` fields are [processed by the build](compatibility-shims.md#remotefile).                                         | Nothing.                                                                                             |
| Component shadowing of themes           | The build stops, with steps to migrate.                                                                                      | [Turn the theme into a local plugin](#replace-component-shadowing).                                  |
| Slices                                  | `createSlice` logs a warning. A page with `<Slice>` fails the build.                                                         | [Render the component directly](#replace-slices).                                                    |
| Partytown                               | `off-main-thread` scripts run on the main thread when the browser is idle. `forward` and `partytownProxiedURLs` are ignored. | Nothing, or load the script from a worker of your own.                                               |
| `graphqlTypegen`                        | Logs a warning. The `Queries.*` types are not generated.                                                                     | Use [typed queries](typed-graphql.md), or GraphQL Code Generator.                                    |
| Plugins with webpack or Babel internals | Loaders, rules, and most Babel plugins are ignored.                                                                          | Use [`onCreateViteConfig`](configuration.md#vite). What works is in [shims](compatibility-shims.md). |

Two smaller things to know: a render error inside a `<Suspense>` boundary fails the page, as in
Gatsby (React alone would ship the fallback), and GraphiQL loads its UI from a CDN.

### Replace component shadowing

Files in `src/<theme name>/` of the site, or of another theme, stop the build. To keep your changes,
make the theme a local plugin:

1. Copy the theme to `plugins/<name>/`.
2. Move its `plugins` and `siteMetadata` into your gatsby-config.
3. Add `gatsby-plugin-page-creator` for its `src/pages`.
4. Point imports of the theme package to the copy, e.g. with `vite.resolve.alias`.
5. Apply the shadowed files to the copy.

### Replace Slices

Render the slice component where the `<Slice>` was. Pass its `sliceContext` as props, and turn its
`export const query` into a `useStaticQuery` or a part of the page query. (`page-data.json` keeps an
empty `slicesMap`, which is Gatsby's format.)
