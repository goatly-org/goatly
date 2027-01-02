# Differences from Gatsby

goatly has the APIs of Gatsby 5, but builds sites in another way: with Vite instead of webpack,
without Babel, and with worker threads that share one node store. This page compares the two and
describes the behaviour that a site or a plugin may notice. The status of every API is in [Gatsby
compatibility](compatibility.md).

- [Side by side](#side-by-side): [build and runtime](#build-and-runtime), [develop](#develop),
  [data](#data), [browser](#browser)
- [Collection route URLs](#collection-route-urls)
- [Plugin cache](#plugin-cache)
- [Plugin status](#plugin-status)
- [Jobs](#jobs)
- [SitePage nodes](#sitepage-nodes)
- [`Head`](#head)
- [React errors](#react-errors)

## Side by side

### Build and runtime

|                       | Gatsby 5                                       | goatly                                                                                                                                                          |
| --------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundler               | webpack and Babel                              | Vite 8 with Rolldown and Oxc. No webpack, no Babel.                                                                                                             |
| Runtime               | Node.js                                        | Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1), or newer, and Bun (`bun --bun gatsby build`)                                                                            |
| Config files          | CommonJS. TypeScript and ESM with workarounds. | TypeScript and ESM (`.ts`, `.mts`, `.tsx`, `.mjs`) or CommonJS, with enums, extensionless imports, `__dirname`, and `import.meta.dirname`                       |
| Plugins in TypeScript | Have to be published as compiled JS.           | Loaded from their sources, also from npm: `gatsby-node.ts`, `gatsby-ssr.tsx`, `.tsx` templates, and JSX in `.js` files                                          |
| CSS                   | CSS Modules, PostCSS, and others built in      | What Vite does: CSS Modules (`*.module.css`), PostCSS, and Sass if it is installed. Class names are camelCased as in Gatsby (`.copy-wrapper` is `copyWrapper`). |
| Browsers              | browserslist and polyfills                     | Modern browsers (Vite's `baseline-widely-available`), ES modules, `modulepreload`                                                                               |
| Incremental builds    | Changed queries and the HTML of changed pages  | The same. With nothing to do, no worker threads are started.                                                                                                    |
| React                 | 18. React 19 with workarounds.                 | 18 and 19                                                                                                                                                       |

### Develop

|                      | Gatsby 5                                                                                   | goatly                                                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Dev server           | webpack-dev-server                                                                         | Vite, with HMR and React Fast Refresh                                                                                     |
| Server rendering     | `DEV_SSR` renders another tree than the client, so the ids of `React.useId()` don't match. | The server and the client render the same tree, so ids match and there are no false hydration warnings.                   |
| Data changes         | Refreshed over a websocket                                                                 | The schema and pages are computed again, and the queries whose files or nodes changed. The page updates without a reload. |
| Hydration mismatches | In the browser console                                                                     | In the terminal, too, with the page, the message, and the component stack                                                 |

### Data

|               | Gatsby 5                                                           | goatly                                                                                                                     |
| ------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| Node storage  | LMDB                                                               | The [`datastore`](datastores.md) option. Default: append-only files, read through the OS page cache.                       |
| Plugin cache  | LMDB                                                               | The runtime's built-in SQLite, shared by all workers. No native dependency.                                                |
| GraphQL types | `graphqlTypegen` generates `Queries.*` types that you use by name. | TypeScript infers the result of `graphql()` calls. Tags have `QueryResult<"Name">`. See [Typed GraphQL](typed-graphql.md). |

### Browser

|                        | Gatsby 5                                                                                                                                  | goatly                                                                                                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<Link>` prefetching   | Visible links, and the whole page as soon as the mouse is over a link. Nothing on keyboard focus or touch. Only a plugin can turn it off. | Visible links, and the whole page on hover (after 50 ms), focus, and press. The [`prefetch`](links.md#prefetching) option and prop change it. Requests for links that scroll out of view are cancelled. |
| `<Link>` customization | A wrapper component. Links of plugins and themes can't be changed.                                                                        | The `as` prop, the `useLink()` hook, and `<LinkProvider>` for every link. See [Customizing `Link`](links.md#customizing-link).                                                                          |
| Client-only routes     | The app's JavaScript lists every page that a route such as `/docs/*` covers.                                                              | A long list is in small files that are loaded when needed. See [Client-only routes](client-only-routes.md#many-pages-under-one-route).                                                                  |
| Page transitions       | Only with plugins that animate the pages themselves, e.g. gatsby-plugin-transition-link.                                                  | The browser's view transitions, styled with CSS, with `forward` and `back` types. See [View transitions](view-transitions.md).                                                                          |
| 404 pages              | One for the whole site                                                                                                                    | One, or one per section, e.g. per language. See [Multiple 404 pages](not-found-pages.md).                                                                                                               |
| `<Script>`             | `post-hydrate`, `idle`, `off-main-thread` (Partytown)                                                                                     | `post-hydrate`, `idle`. `off-main-thread` runs like `idle`, on the main thread.                                                                                                                         |
| Collection route URLs  | `{Post.title}` with `@sindresorhus/slugify` 1.x                                                                                           | With slugify 4.x, so a few URLs differ. See [below](#collection-route-urls).                                                                                                                            |

## Collection route URLs

goatly slugifies the values in collection route file names (`src/pages/{Post.title}.tsx`) with
`@sindresorhus/slugify` 4.x. Gatsby uses 1.x, so a few pages get another URL:

| Value         | Gatsby (1.x)    | goatly (4.x)   |
| ------------- | --------------- | -------------- |
| `Don't Panic` | `/don-t-panic/` | `/dont-panic/` |
| `the 90's`    | `/the-90-s/`    | `/the-90s/`    |
| `REST APIs`   | `/rest-ap-is/`  | `/rest-apis/`  |
| `Щука`        | `/shhuka/`      | `/schuka/`     |
| `€100 deals`  | `/100-deals/`   | `/e100-deals/` |

**What changes:** contractions, acronyms with a plural "s", currency signs (`€`, `£`, `¥`, `₹`, and
others), and some Cyrillic letters (`й`, `х`, `ц`, `щ`, `ъ`, `ь`, and Serbian and Macedonian letters
such as `ђ` and `ј`).

**What stays the same:** most values, the values of slug fields (`{Post.fields__slug}`) without
these characters, and the paths of pages created with `createPage`.

### Find the changed URLs

`gatsby build` and `gatsby develop` list each page whose URL changed:

```
1 collection route page has another URL than in Gatsby:
  src/pages/blog/{Post.title}.tsx: /blog/don-t-panic/ → /blog/dont-panic/
```

goatly doesn't run slugify 1.x for this. It works out the old URL of contractions and plural
acronyms itself. For values with one of the changed letters or signs it can't, so a second warning
lists those pages (at most 5) with their new URL, as pages that _may_ have another URL than in
Gatsby.

### Keep the old URLs

Links from `gatsbyPath` have the new URLs. Links written by hand, bookmarks, and links from other
sites get a 404. There are two ways to keep them working:

- Create a redirect from each old URL, with `createRedirect` in `gatsby-node`.
- Give the nodes a slug field and use it in the file name.

The first warning leaves out old URLs that have a page or a redirect. The page creator's `slugify`
option goes to slugify, as in Gatsby. (Version 4.x has the options of 1.x, plus `transliterate`,
`locale`, and others.)

## Plugin cache

`cache.get`, `cache.set` and `cache.del` work as in Gatsby, with these differences:

- **Values keep their type.** Gatsby's cache stores JSON, so a `Date` comes back as a string and a
  `Map` as `{}`. goatly stores [the same values as in nodes](datastores.md#node-values).
- **`cache.set` encodes the value right away.** Changing the object afterwards changes nothing. A
  value that can't be encoded makes `cache.set` reject.
- **Don't change an object that `cache.get` returns.** The reads of a thread share it, like nodes
  from `getNode()`.
- **Keys are strings or numbers.** `1` and `"1"` are the same key. Other keys reject with a
  `TypeError`.
- **Cache and nodes stay in step.** What a run writes to the cache becomes permanent together with
  its nodes. The next start reverts what a run wrote after it last persisted its nodes. Files in
  `cache.directory` are not reverted. See [When data becomes
  permanent](datastores.md#when-data-becomes-permanent).

The cache key includes the plugin options as gatsby-config sets them, before `onPreInit`. What a
plugin adds there (gatsby-plugin-manifest's digest of its icon file) doesn't delete the cache.

## Plugin status

What plugins set with `setPluginStatus` (`store.getState().status.plugins`) is kept between runs,
like Gatsby's restored redux state. Source plugins keep their sync state there. An example is the
sync token of gatsby-source-contentful, with which a cached build fetches only what changed, deleted
entries included.

The status is stored with the plugin caches. It becomes permanent with the run's nodes, is deleted
with the caches, and comes back only together with the nodes. With a datastore without `load()` it
doesn't come back.

## Jobs

`createJobV2` runs `gatsby-worker` jobs, e.g. the image processing of gatsby-plugin-sharp.

- **When they run.** Jobs that page queries create are finished before `onPostBuild`, as in Gatsby.
  `process.env.gatsby_executing_command` is set as gatsby-cli sets it, so gatsby-plugin-sharp
  processes images on their first request in develop.
- **Where they run.** Query workers send their jobs to the main thread, which runs them,
  deduplicated and with one concurrency limit. A `gatsby-worker` function shares the main thread's
  event loop, as in Gatsby's main process: one that computes synchronously, and not in native code
  like sharp, runs one at a time.
- **Completed jobs are kept between builds.** A job with the same name, args, output directory, and
  contents of its input files gives its earlier result without running again, as long as its output
  directory exists. Inputs are compared by content, so a file that was only touched is not processed
  again. A job whose input is not a readable file, e.g. a directory, is not kept.
- **When the records go away.** They live in the plugin cache and are deleted with it (after changes
  to plugins, the config, or gatsby-node, and with `gatsby clean`). The next start drops those whose
  inputs or output directory are gone, and those that a later build replaced with the same job and
  other args, e.g. another image size.

## SitePage nodes

goatly creates the nodes behind `allSitePage` and `sitePage` only once something reads them. A site
that never reads them saves a content digest and a write to the datastore for every page.

These reads create them:

- a page or static query that selects them
- a query or a `nodeModel` read of a plugin, e.g. gatsby-plugin-sitemap in `onPostBuild`
- `getNode("SitePage …")`, `getNodesByType("SitePage")`, and `getNodes()`
- a node action on one of them

The first read creates the nodes of all pages so far, in page order, before it is answered. A build
after one that read them creates them from the start.

Query workers can't create them. Pages whose queries read them there, e.g. through a resolver that
calls `nodeModel.findAll({ type: "SitePage" })`, are built again once the main thread has created
the nodes.

`onCreateNode` is not called for SitePage nodes. If a plugin reads them in a way goatly doesn't
notice, e.g. through events of the `emitter`, set `GOATLY_LAZY_SITE_PAGE_NODES=false` to create a
node with every page.

## Head

- **React 19** renders `Head` in the React tree and hoists its elements into `<head>`.
- **React 18** works like Gatsby 5. On the server, the `Head` export is rendered on its own into
  `<head>`, with the same wrappers and contexts as the page and with `data-gatsby-head` markers. In
  the browser it renders into a detached element, and is synced into `<head>` in the same commit as
  the page. Unlike with React 19, scripts and styles of a `Head` export end up in `<head>`, too.
- **`<html>` and `<body>` inside `Head`** compile to `HtmlAttributes` and `BodyAttributes`. React 19
  treats them as document singletons, and React 18 can't render them there either.

## React errors

`onCaughtError` and `onUncaughtError` become React 19's root options of the same name only when the
site or a plugin implements them. Then they behave as in Gatsby: an uncaught error is logged with
`console.error` before the API runs, and a caught one only goes to the API.

Gatsby always sets both options. So on Gatsby with React 19, errors that an error boundary caught
are never logged, and uncaught ones never reach `window.onerror`, on every site. On goatly, sites
that don't use the APIs keep React's own error reporting. React 18 has no such options and never
calls them.
