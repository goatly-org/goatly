# Configuration

goatly takes a site's `gatsby-config` as it is and adds options of its own. All of them are optional:

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  // ... all Gatsby options ...
  datastore: sqliteDataStore(), // node storage (docs/datastores.md), default: logFileDataStore()
  reporter: loggerTransport(logger), // where log output goes (docs/logging.md)
  vite: { css: { preprocessorOptions: { scss: {} } } }, // merged into the Vite config
  renderWorkers: 3, // worker threads for queries + HTML (default: cores - 1)
  parallelQueryRunning: true, // default: on when 500+ queries (2,000+ on large sites) have to run, or fewer that would keep the main thread busy for 10+ s
  inlineCss: false, // Gatsby inlines CSS; goatly links it by default
  inlinePageData: false, // inline page-data into the HTML
  generatorMeta: true, // <meta name="generator" content="goatly ..."> in each page's <head>; false leaves it out
  devSSR: true, // server-render in develop
  renderer: undefined, // react-dom 18/19 (default); e.g. redact() from @goatly/redact (experimental)
  gqlTada: undefined, // types for graphql() and QueryResult<"Name">: by default for TypeScript sites using them (docs/typed-graphql.md)
  notFoundPages: ["/de", "/fr"], // 404 pages of site sections (docs/not-found-pages.md)
  prefetch: "viewport", // when <Link> prefetches pages: "viewport" (default, like Gatsby), "intent" or false (docs/links.md)
  reactCompiler: true, // React Compiler without Babel (Oxc's port, experimental; docs/react-compiler.md)
}
export default config
```

The options with a page of their own:

- `datastore`: [Choosing a node datastore](datastores.md)
- `gqlTada`: [Typed GraphQL](typed-graphql.md)
- `notFoundPages`: [Multiple 404 pages](not-found-pages.md)
- `prefetch`: [Links](links.md#prefetching)
- `reactCompiler`: [React Compiler](react-compiler.md)
- `reporter`: [Logging](logging.md)

## Vite

Plugins can extend the Vite config with the `onCreateViteConfig({ stage, getConfig })` Node API. It
returns a partial config that gets merged. Production builds bundle in a child process, which gives
Vite's and Rolldown's memory back once the bundles exist. There, `onCreateViteConfig` runs after the
plugins' `onPluginInit`, like in Gatsby's workers, but without `onPreInit` and without the nodes.
State it needs should come from `onPluginInit` or the plugin options. The plugin options arrive as
bootstrap left them, already for `onPluginInit`. `onCreateWebpackConfig` and `onCreateBabelConfig`
run in the main process.

## CSS

A page links the CSS that its own modules import, plus the site's global CSS (what `gatsby-browser`
imports), where Gatsby gives every page the CSS of the whole site. For a site whose pages rely on
rules from other pages' CSS files, `vite: { build: { cssCodeSplit: false } }` builds one stylesheet
with all of the site's CSS, which every page links (or inlines, with `inlineCss`).

CSS Modules export their class names as in Gatsby, with dashes camelCased: `.copy-wrapper` is
`copyWrapper`, and `styles["copy-wrapper"]` is undefined (Vite's `css.modules.localsConvention:
"dashesOnly"`). `vite: { css: { modules: { localsConvention: "dashes" } } }` keeps the names as they
are too.

## Import paths

Imports resolve by the `paths` and `baseUrl` of the site's `tsconfig.json`, in develop as in the build
(Vite's `resolve.tsconfigPaths`), where Gatsby needs a plugin for this. As in TypeScript, they apply
only to the files that the tsconfig includes (`.js` and `.jsx` files only with `allowJs`). A
`jsconfig.json` works from Vite 8.4.4 on. `vite: { resolve: { tsconfigPaths: false } }` turns this off.

## Renderer

`renderer` names what turns the React elements into HTML and DOM, instead of react-dom: the value a
renderer package's function returns, such as `redact()` from
[`@goatly/redact`](../packages/goatly-redact) or `preact()` from
[`@goatly/preact`](../packages/goatly-preact). The renderer interface (`Renderer`, `RendererServer`,
`RendererClient`, … in `goatly/node`) is experimental and may change between versions.
