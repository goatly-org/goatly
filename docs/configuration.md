# Configuration

goatly reads a site's `gatsby-config` as it is and adds options of its own. All of them are
optional.

- [Options](#options)
- [Vite](#vite)
- [CSS](#css)
- [Import paths](#import-paths)
- [Renderer](#renderer)

Which of Gatsby's options have an effect is in [Gatsby
compatibility](compatibility.md#options-in-gatsby-config).

## Options

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  siteMetadata: { title: "My site" },
  plugins: ["gatsby-transformer-remark"],

  // goatly's options:
  notFoundPages: ["/de", "/fr"],
  prefetch: "intent",
}

export default config
```

| Option                 | Default                       | What it does                                                                                                                                                                |
| ---------------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `datastore`            | `logFileDataStore()`          | Where nodes are stored. See [Choosing a node datastore](datastores.md).                                                                                                     |
| `reporter`             | `consoleTransport()`          | Where log output goes. See [Logging](logging.md).                                                                                                                           |
| `vite`                 |                               | An object that is merged into the [Vite](#vite) config, or a function that returns one.                                                                                     |
| `renderer`             | react-dom                     | Another [renderer](#renderer), e.g. `redact()` from `@goatly/redact` (experimental).                                                                                        |
| `prefetch`             | `"viewport"`                  | When `<Link>` prefetches pages: `"viewport"`, `"intent"`, or `false`. See [Links](links.md#prefetching).                                                                    |
| `notFoundPages`        |                               | 404 pages of site sections. See [Multiple 404 pages](not-found-pages.md).                                                                                                   |
| `viewTransitions`      | `false`                       | Animates client-side navigations in view transitions. See [View transitions](view-transitions.md).                                                                          |
| `gqlTada`              | on when the site uses it      | Types for `graphql()` and `QueryResult<"Name">`. See [Typed GraphQL](typed-graphql.md#the-generated-file).                                                                  |
| `reactCompiler`        | on if the Babel config has it | React Compiler without Babel (experimental). See [React Compiler](react-compiler.md).                                                                                       |
| `inlineCss`            | `false`                       | Puts the CSS into each page's HTML, as Gatsby does. By default, pages link it.                                                                                              |
| `inlinePageData`       | `false`                       | Puts the page data into each page's HTML.                                                                                                                                   |
| `generatorMeta`        | `true`                        | Adds `<meta name="generator" content="goatly ...">` to each page.                                                                                                           |
| `devSSR`               | `true`                        | Renders pages on the server in develop.                                                                                                                                     |
| `renderWorkers`        | CPUs − 1                      | The most worker threads for queries and HTML. See [Memory and the worker pool](architecture-memory.md#settings).                                                            |
| `parallelQueryRunning` | on for enough queries         | Runs page queries in worker threads. On when at least 500 queries have to run (2,000 on large sites), or fewer that would keep the main thread busy for 10 seconds or more. |

## Vite

The `vite` option is merged into goatly's Vite config:

```ts
// gatsby-config.ts
vite: {
  css: {
    preprocessorOptions: {
      scss: {
        additionalData: `@use "src/styles/vars";`
      }
    }
  }
}
```

Plugins can change the config with the `onCreateViteConfig({ stage, getConfig })` Node API, which
returns a partial config:

```ts
// gatsby-node.ts
import type { GatsbyNode } from "gatsby"

export const onCreateViteConfig: GatsbyNode["onCreateViteConfig"] = ({ stage }) => ({
  define: { __DEVELOP__: JSON.stringify(stage === "develop") },
})
```

Production builds bundle in a child process, which gives the memory of Vite and Rolldown back once
the bundles exist. For plugins this means:

- `onCreateViteConfig` runs in the child process, after the plugins' `onPluginInit`, as in Gatsby's
  workers. `onPreInit` doesn't run there, and there are no nodes.
- State that it needs should come from `onPluginInit` or the plugin options. The options arrive as
  bootstrap left them, already for `onPluginInit`.
- `onCreateWebpackConfig` and `onCreateBabelConfig` run in the main process.

## CSS

**Per page.** A page links the CSS that its own modules import, plus the site's global CSS (what
`gatsby-browser` imports). Gatsby gives every page the CSS of the whole site. If your pages rely on
rules from other pages' CSS files, build one stylesheet with all of the site's CSS, which every page
links (or inlines, with `inlineCss`):

```ts
vite: {
  build: {
    cssCodeSplit: false
  }
}
```

**CSS Modules** export their class names as in Gatsby, with dashes camelCased: `.copy-wrapper` is
`copyWrapper`, and `styles["copy-wrapper"]` is undefined. This is Vite's
`css.modules.localsConvention: "dashesOnly"`. To keep the names as they are, too:

```ts
vite: {
  css: {
    modules: {
      localsConvention: "dashes"
    }
  }
}
```

## Import paths

Imports resolve by the `paths` and `baseUrl` of the site's `tsconfig.json`, in develop and in the
build. Gatsby needs a plugin for this.

- As in TypeScript, they apply only to the files that the tsconfig includes, so to `.js` and `.jsx`
  files only with `allowJs`.
- A `jsconfig.json` works from Vite 8.4.4 on.
- `vite: { resolve: { tsconfigPaths: false } }` turns this off.

## Renderer

`renderer` is what turns the React elements into HTML and DOM, instead of react-dom. It takes the
value that a renderer package's function returns:

- `redact()` from [`@goatly/redact`](../packages/goatly-redact)
- `preact()` from [`@goatly/preact`](../packages/goatly-preact)

The renderer interface (`Renderer`, `RendererServer`, `RendererClient`, and others in `goatly/node`)
is experimental and may change between versions.
