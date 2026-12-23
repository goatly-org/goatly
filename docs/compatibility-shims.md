# Compatibility shims

Many Gatsby plugins change webpack or Babel, or import files from inside the `gatsby` package.
goatly has neither webpack nor Babel, so it translates what it can. This page lists the
translations, and what a plugin's `package.json` can tell goatly. The status of every API is in
[Gatsby compatibility](compatibility.md).

- [webpack](#webpack)
- [Babel](#babel)
- [CommonJS and JSX](#commonjs-and-jsx)
- [Images](#images)
- [Gatsby's internal modules](#gatsbys-internal-modules)
- [Develop](#develop)
- [For plugin authors](#for-plugin-authors): [`goatly.replaces`](#goatlyreplaces),
  [`goatly.runsAs`](#goatlyrunsas)

## webpack

`onCreateWebpackConfig` runs with helpers like webpack's. These parts of the config have an effect:

| webpack config  | In goatly                                                                                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolve.alias` | Becomes a Vite alias.                                                                                                                                                                              |
| `DefinePlugin`  | Becomes Vite's `define`. A `require(NAME)` of a defined name that is a string becomes an import of that string, as in webpack. (gatsby-plugin-layout has `require(GATSBY_LAYOUT_COMPONENT_PATH)`.) |
| `ProvidePlugin` | Becomes Rolldown's `inject`: a module that uses the name as a global imports it. In SSR, Node's own `process` and `Buffer` stay Node's.                                                            |
| Loaders, rules  | Ignored. Vite handles CSS, assets, Sass, and PostCSS.                                                                                                                                              |

For anything else, use [`onCreateViteConfig` or the `vite` option](configuration.md#vite).

## Babel

`onCreateBabelConfig` and the `setBabel*` actions can be called. Three Babel plugins have a
replacement:

| Babel plugin                                                                             | In goatly                                                                                                                                                   |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `babel-plugin-styled-components`, e.g. from `gatsby-plugin-styled-components`            | Oxc's styled-components transform, with the plugin's options. Stable component ids are always on, so dev SSR and the browser generate the same class names. |
| `babel-plugin-react-compiler`, in `.babelrc`, `babel.config.*`, or from `setBabelPlugin` | [React Compiler](react-compiler.md) without Babel, with the plugin's options.                                                                               |
| `babel-plugin-parse-static-images`, from `gatsby-plugin-image`                           | A Vite transform for `<StaticImage>`. See [Images](#images).                                                                                                |

All others have no effect.

## CommonJS and JSX

- **CommonJS `gatsby-browser` and `gatsby-ssr` files**, and CommonJS plugins from npm, are converted
  for Vite's dev server. `require("./global.css")` works.
- **JSX in `.js` files** works, in the site and in the packages of its plugins. Plugin packages get
  the site's transforms, as Gatsby compiles the packages that use gatsby.
- **CommonJS dependencies of plugins in develop.** Vite doesn't pre-bundle plugin packages, so that
  the site and their gatsby-browser files share one copy, and it doesn't look for the imports of
  files in node_modules. goatly finds the CommonJS packages that a plugin's browser entry imports,
  and adds them as nested `optimizeDeps.include` entries, e.g. `"gatsby-plugin-image > prop-types"`.
  The browser entry is the `browser` field, the `exports` browser condition, or the `module` field,
  with its relative imports. `main` doesn't count, because in source and transformer plugins it is
  Node code.
- **ES modules that import a plugin's CommonJS files** get what webpack gives them: the properties
  of `module.exports` for `import * as ns` and for named imports the converter can't see, and
  `exports.default` for the default import of a module compiled from ESM (`__esModule`).

## Images

### StaticImage

A Vite transform gives each `<StaticImage>` the image data that `preprocessSource` of
gatsby-plugin-image generated, with the plugin's own parser and hashing, or the error that the
component shows. It works in `.js`, `.jsx`, and `.tsx` files, also outside `src/` (gatsby-browser
and gatsby-ssr files of plugins, themes). In develop, a changed `StaticImage` or a changed source
image gets its new images on the next hot update.

### GatsbyImageData

`GatsbyImageData` is a built-in scalar with JSON values, as in Gatsby 5. Plugins such as
gatsby-plugin-image, gatsby-transformer-sharp, and CMS source plugins declare fields with it
(`gatsbyImageData: GatsbyImageData!`).

### RemoteFile

`RemoteFile` is the interface with `resize`, `gatsbyImage`, and `publicUrl` on the asset types of
source plugins, e.g. `ContentfulAsset`. goatly has no Image CDN and doesn't report Gatsby's
`image-cdn` feature. So gatsby-plugin-utils defines the interface and resolves its fields itself, as
on Gatsby without Image CDN:

- **Builds** download and transform the images with jobs. `createJobV2` runs the `gatsby-worker` of
  the `resolve` directory that a plugin passes with the job, like Gatsby.
- **Develop** serves the images from the `/_gatsby/image/` routes that the source plugin adds in
  `onCreateDevServer`.

This is tested with gatsby-source-contentful 8, the plugin of the Contentful starters.

## Gatsby's internal modules

| Module                                 | In goatly                                                                                                                                                                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gatsby/dist/datastore`                | `getDataStore()` with `getTypes`, `getNode`, `countNodes`, `getNodes`, `getNodesByType`, `iterateNodes`, and `iterateNodesByType`. The last two return a `GatsbyIterable` that can be read again and has `slice`, `map`, `filter`, `concat`, and `forEach`. |
| `gatsby/dist/utils/get-cache`          | `getCache`                                                                                                                                                                                                                                                  |
| `gatsby-core-utils`: `md5File`         | A native implementation with the same digests (see [the notes of the Markdown benchmark](benchmarks.md#notes-on-the-markdown-site)).                                                                                                                        |
| `gatsby-core-utils`: `fetchRemoteFile` | Its database and mutexes are in the built-in SQLite (`.cache/data/gatsby-core-utils.sqlite`) instead of the `lmdb` 2.5.3 it pins, which doesn't load on Bun. `createRemoteFileNode` uses it.                                                                |

Resolvers get the query's variables in their context, like Gatsby. For page queries these are the
page (`componentPath`, `path`) and its context.

## Develop

- **The error overlay** is Vite's. Besides Vite's own errors it shows uncaught errors in the browser
  (mapped to the source file), pages that failed to render on the server (which `gatsby build` fails
  on), and errors in the site's queries. Each has a code frame and a link that opens the file in the
  editor. Further errors are listed below the first. A page that crashed starts again once the error
  is fixed. A page whose query has an error keeps its last good query meanwhile, as in Gatsby.
- **Hydration mismatches** are printed in the terminal, too, with the page path, the message, and
  the component stack. This includes the attribute warnings of React 18 (`className did not match`),
  which React does not repair: the DOM keeps the server value.
- **`/static/` URLs**, i.e. files that plugins write to `public/static`, such as processed images,
  are served before Vite, without its warning about its `publicDir` (the site's `static/`).
- **Server-rendered pages** go through Vite's `transformIndexHtml` for its client and the plugins'
  tags, but without the page's markup, which is put back afterwards. Vite would reformat its
  `srcset`s (gatsby-remark-images), turn its inline module scripts into requests
  (gatsby-plugin-image), and transform its inline styles, and React doesn't repair such differences
  when it hydrates.

## For plugin authors

A plugin can tell goatly two things in its `package.json`. Gatsby ignores them.

### `goatly.replaces`

A plugin that replaces another package lists the modules that other plugins get instead:

```json
{
  "goatly": {
    "replaces": {
      "gatsby-plugin-sharp": {
        ".": "./sharp",
        "./plugin-options": "./sharp/plugin-options"
      }
    }
  }
}
```

The keys are the modules of the replaced package. The values are subpaths of the plugin's `exports`.
While the plugin is in gatsby-config:

- A `require`, `import`, or `require.resolve` of the replaced package in Node, from any plugin or
  dependency, gets the plugin's module. (On Bun, `require.resolve` gives the package's name.)
- A module that the plugin has no equivalent of fails with an error that names it.
- The replaced package is listed in `flattenedPlugins`, without APIs, for plugins that check that it
  is configured.
- The replaced package's `package.json`, and its own requires when it is installed, are left alone.
- goatly warns when a module loads the replaced package's own code anyway, e.g. by its path. That
  code then runs next to the plugin.

[`@goatly/image`](../packages/goatly-image) uses this for gatsby-plugin-sharp and
gatsby-plugin-image.

### `goatly.runsAs`

A plugin can run as a Gatsby plugin, under its name:

```json
{
  "goatly": { "runsAs": "gatsby-source-filesystem" }
}
```

- Its nodes get the `internal.owner` and the ids (`createNodeId`) of the Gatsby plugin.
- Node types that other plugins create under that name are shared with it, e.g. the File nodes of
  `createRemoteFileNode`.
- It uses the Gatsby plugin's cache.

A build that lists the Gatsby plugin, too, or two plugins that run as it, stops and says what to
remove. [`@goatly/source-filesystem`](../packages/goatly-source-filesystem) runs as
gatsby-source-filesystem, and also replaces it with `goatly.replaces`.
