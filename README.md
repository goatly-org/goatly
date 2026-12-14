<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/logo/goatly-wordmark-dark.svg" />
    <img src="assets/brand/logo/goatly-wordmark-light.svg" alt="goatly" height="64" />
  </picture>
</h1>

A Gatsby-compatible static site generator built on **Vite 8 (Rolldown)**, **oxc** and **React 18 or 19**.

goatly implements Gatsby 5's **Node, SSR and Browser APIs with the same method signatures** (the
lifecycle, actions, node helpers, GraphQL data layer, `gatsby` exports, page creator and File System
Route API, Head API, `<Script>`, `gatsby/graphql`, reporter …). Existing sites and unmodified npm
Gatsby plugins (`gatsby-source-filesystem`, `gatsby-transformer-remark`, `gatsby-plugin-sitemap`, …) run
on it. The tests build, for example, gatsby-starter-blog's plugin set from npm: gatsby-transformer-remark
with gatsby-remark-images, -prismjs, -autolink-headers, -copy-linked-files, -responsive-iframe and
-smartypants, gatsby-plugin-feed and gatsby-plugin-catch-links. For MDX, use
[`@goatly/mdx`](packages/goatly-mdx) (MDX 3) in place of `gatsby-plugin-mdx`.

It only produces static sites (SSG). In development the requested page is server-rendered
through Vite and hydrated.

Pages render with react-dom 18 or 19. [TanStack Redact](https://github.com/TanStack/redact) can render
them instead, opt-in and experimental, with
[`@goatly/redact`](packages/goatly-redact): smaller browser bundles and faster hydration.
[Preact](https://preactjs.com) can render them too, opt-in, with
[`@goatly/preact`](packages/goatly-preact): smaller browser bundles.

```bash
# in an existing Gatsby site: install goatly under the name "gatsby"
npm pkg set 'overrides.gatsby=$gatsby'   # for the Gatsby plugins' peer dependency (see Setup)
npm install gatsby@npm:goatly react@19 react-dom@19   # or react@18 react-dom@18
npx gatsby develop        # or: gatsby build / gatsby serve / gatsby clean
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/install-size/install-size-dark.svg" />
  <img src="docs/images/install-size/install-size-light.svg" width="760" alt="A fresh npm install with React 18: Gatsby 5.16.1 installs 1,342 packages, 443 MB, with 69 npm audit vulnerabilities; goatly 0.4.0 installs 47 packages, 54 MB, with 0 vulnerabilities." />
</picture>

How it was measured: [Benchmarks: install size](docs/benchmarks.md#install-size).

## What is different from Gatsby

|                                 | Gatsby 5                                                                                                                                                                     | goatly                                                                                                                                                                                                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bundler                         | webpack (+ Babel)                                                                                                                                                            | Vite 8 / Rolldown, oxc transforms, **no Babel, no webpack**                                                                                                                                                                                                 |
| `gatsby-config` / `gatsby-node` | CommonJS; TS/ESM only via workarounds (`.mjs`, compiled TS)                                                                                                                  | **TypeScript and ESM first-class** (`.ts`, `.mts`, `.tsx`, `.mjs`, `.js`, `.cjs`), incl. enums, extensionless imports, `__dirname`/`import.meta.dirname`                                                                                                    |
| Plugins written in TypeScript   | Plugin's `gatsby-*` files must be published as compiled JS: plugin loader only looks for `.js`/`.mjs`/`.cjs`                                                                 | **Loaded from TypeScript sources**, also from npm (`node_modules`): `gatsby-config.ts`, `gatsby-node.ts`, `gatsby-ssr.tsx`, `gatsby-browser.ts`, `gatsby-worker.ts`, `.tsx` templates and JSX in `.js` files, in `build` and `develop`                      |
| Runtime                         | Node.js (Bun only by running Node)                                                                                                                                           | **Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer and Bun (tested with 1.4) natively** (`bun --bun gatsby build`)                                                                                                                                           |
| Node storage                    | LMDB (hard-coded)                                                                                                                                                            | **Pluggable `datastore`**: by default append-only segment files read through the OS page cache; memory and SQLite stores                                                                                                                                    |
| Plugin cache                    | LMDB                                                                                                                                                                         | Built-in SQLite (`node:sqlite` / `bun:sqlite`), shared by all workers, with no native deps                                                                                                                                                                  |
| CSS                             | CSS Modules, PostCSS, … built in                                                                                                                                             | Whatever Vite does (CSS Modules via `*.module.css`, PostCSS, Sass if installed). Nothing is forced.                                                                                                                                                         |
| Dev server                      | webpack-dev-server; DEV_SSR renders a **different tree** than the client, so `React.useId()` mismatches                                                                      | Vite with HMR and React Fast Refresh. Dev SSR and hydration render the **same component tree**, so `useId` matches and there are no hydration warnings                                                                                                      |
| Data changes in develop         | websocket refresh                                                                                                                                                            | Schema/pages/queries recomputed and pushed over Vite HMR; the page updates **without reload**                                                                                                                                                               |
| React                           | 18; React 19 via workarounds (`createElement` patching for `Head`)                                                                                                           | **18 and 19**. React 19: `Head` renders in the React tree and React hoists it into `<head>`. React 18: rendered separately on the server and synced into `<head>` in the browser, like Gatsby 5                                                             |
| Browsers                        | browserslist + polyfills                                                                                                                                                     | Modern browsers only (Vite's `baseline-widely-available`), ES modules, `modulepreload`                                                                                                                                                                      |
| Rebuilds                        | incremental queries (page dependency tracking), HTML of changed pages                                                                                                        | The same: incremental query running and incremental HTML. With nothing to do, no worker threads are started                                                                                                                                                 |
| `<Script>`                      | `post-hydrate`, `idle`, `off-main-thread` (Partytown)                                                                                                                        | `post-hydrate` and `idle`. No Partytown: `off-main-thread` scripts run on the main thread like `idle`                                                                                                                                                       |
| `<Link>` prefetching            | Visible links (page-data, JS/CSS) and the whole page on `mouseenter`, right away; nothing on keyboard focus or touch; turned off only by a plugin (`disableCorePrefetching`) | The same by default, plus focus and press (touch screens), and hover after 50 ms. **`prefetch: "viewport" \| "intent" \| false`** in gatsby-config and as a `<Link>` prop; the page-data request of a page whose last link scrolls out of view is cancelled |
| `<Link>` customization          | Only by wrapping it; `getProps` replaces `activeClassName`; links of plugins and themes can't be changed                                                                     | **`as` prop**, headless **`useLink()`** hook, **`<LinkProvider>`** for site-wide defaults or a replacement of every `<Link>` (see [Customizing `Link`](#customizing-link))                                                                                  |
| GraphQL types                   | `graphqlTypegen` (opt-in): GraphQL Code Generator writes `Queries.*` types, which have to be used by name                                                                    | **gql.tada built in**: TypeScript infers the result of `graphql(\`...\`)`queries from the site's schema, and tags get`QueryResult<"Name">`                                                                                                                  |
| Page transitions                | Only with plugins that animate the pages themselves (e.g. gatsby-plugin-transition-link)                                                                                     | **View transitions** built in (`viewTransitions: true`): the browser animates client-side navigations, styled with CSS, with `forward`/`back` types and a `viewTransition` option per link (see [View transitions](#view-transitions))                      |
| 404 pages                       | One: `src/pages/404` (`/404.html`) for every unknown URL                                                                                                                     | **One per site section** (e.g. per language) with `notFoundPages`, in `develop`, `serve`, the build output and client-side navigation; without it, Gatsby's single 404 page                                                                                 |
| Collection route URLs           | `{Post.title}` slugified with `@sindresorhus/slugify` 1.x                                                                                                                    | **slugify 4.x**: a few URLs differ (`dont-panic`, not `don-t-panic`), and the build lists them (see [Collection route URLs](#collection-route-urls))                                                                                                        |

## Performance

A site of 20,000 Markdown posts (21,022 pages, `gatsby-source-filesystem` and
`gatsby-transformer-remark`, [`examples/benchmark`](examples/benchmark)) on a 4-core / 15 GB Linux
machine, Gatsby 5.16.1 against goatly with its defaults:

| 21,022 pages                                       | Gatsby 5.16.1 |           goatly on Node |            goatly on Bun |
| -------------------------------------------------- | ------------: | -----------------------: | -----------------------: |
| **Cold build** (no `.cache`, `public`)             |   **125.2 s** | **44.2 s** (2.8× faster) | **35.7 s** (3.5× faster) |
| **Warm build**, nothing changed                    |    **23.6 s** |  **4.3 s** (5.4× faster) |  **3.1 s** (7.7× faster) |
| **Warm build**, one post edited                    |    **31.0 s** |  **7.7 s** (4.0× faster) |  **6.0 s** (5.1× faster) |
| **Warm build**, post template edited (code change) |    **34.1 s** |  **6.3 s** (5.4× faster) |  **5.2 s** (6.6× faster) |

Peak memory (PSS) of a cold build: 4,245 MB with Gatsby, 1,579 MB with goatly on Node and
1,592 MB on Bun. More in [Benchmarks](docs/benchmarks.md):

- [100k+ pages](docs/benchmarks.md#large-sites-100k-pages): a cold build of 105,022 pages takes 274 s
  on Node (198 s on Bun) and 1.8 GB, a warm build 21 s.
- [Data from an API](docs/benchmarks.md#data-from-an-api): the same posts from a REST API build cold
  in 11.7 s, and in 28 s with 33 KB pages that reference each other
  ([large profile](docs/benchmarks.md#bigger-pages-the-large-profile)).
- [Data from a GraphQL API](docs/benchmarks.md#data-from-a-graphql-api): 98,862 pages of nine node types,
  sourced the way gatsby-graphql-source-toolkit does, build cold in 54 s on Node with 2.0 GB.
- [Page queries](docs/benchmarks.md#page-queries) alone, with the compiled query execution.

On large sites, query workers follow the memory that is free now (an adaptive pool;
`GOATLY_WORKERS=<n>` starts a fixed number). The heap limits, budgets and the
`GOATLY_*` settings that change them:
[Architecture: memory and the worker pool](docs/architecture-memory.md).

### Why it is faster

Rolldown builds the bundles **while** page queries run, parallel query workers render the pages
they queried, a compiled query engine replaces graphql-js' `execute`, and incremental query
running and incremental HTML skip what didn't change. How each of them works:
[Architecture: the build pipeline](docs/architecture-build-pipeline.md#why-it-is-faster).

## Setup

### Drop-in (recommended)

Install goatly **as `gatsby`** so that `import { Link } from "gatsby"`, `gatsby/graphql`, types
and the `gatsby` CLI resolve to it:

```json
{
  "dependencies": {
    "gatsby": "npm:goatly@^0.4.0",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "overrides": {
    "gatsby": "$gatsby"
  }
}
```

React 18 works too (`"react": "^18.0.0"`, `"react-dom": "^18.0.0"`).

`overrides` is for npm. Official Gatsby plugins declare a peer dependency on `gatsby@^5`, which
goatly's version (0.4.0) does not satisfy; `"$gatsby"` resolves those peer dependencies to
the `gatsby` of `dependencies`. Without it `npm install` stops with `ERESOLVE`, or, in a site that
has a `package-lock.json`, only warns and writes a lockfile that the next `npm install` and `npm ci`
reject. (`--legacy-peer-deps` works too, but it has to be given on every install or set in
`.npmrc`, and it turns off npm's peer dependency handling for the whole tree.)

pnpm 11 and later fail the install (`ERR_PNPM_IGNORED_BUILDS`) while dependencies with install
scripts are neither allowed nor denied: `msgpackr-extract` (msgpackr's optional native decoder) and
`lmdb` (a dependency of `gatsby-core-utils`, which Gatsby plugins use).
Both install prebuilt binaries as optional dependencies, so their scripts need not run. In
`pnpm-workspace.yaml`:

```yaml
allowBuilds:
  lmdb: false
  msgpackr-extract: false
overrides:
  "gatsby:peer": "*" # the Gatsby plugins' peer dependency (otherwise pnpm warns)
```

(pnpm before 12.17 has no `:peer` overrides: use `peerDependencyRules: { allowAny: [gatsby] }`,
which pnpm 12.28 and later report as deprecated.)

(pnpm 10 only warns; it reads `allowBuilds` from 10.26 on.) Yarn and Bun need neither: Yarn warns
about the peer dependency, Bun skips the install scripts (except sharp's, which it trusts by default).

Sites with gatsby-plugin-sharp or gatsby-plugin-manifest also need `sharp: true` in `allowBuilds`
(pnpm 10 before 10.26: `onlyBuiltDependencies: [sharp]`): the sharp 0.32 they pin downloads its
libvips in its install script. When the script doesn't run, the build fails with `Something went
wrong installing the "sharp" module`. Yarn 4 needs the version in the alias:
`yarn add gatsby@npm:goatly@^0.4.0`.

(pnpm workspaces: `"gatsby": "workspace:goatly@*"`, see [`examples/blog`](examples/blog).)

Without the alias it also works: install `goatly` and run the `goatly` CLI. Inside the
bundles `gatsby`, `gatsby-link`, `gatsby-script`, `@reach/router` and `@gatsbyjs/reach-router` are
aliased automatically. For Node plugins, `require("gatsby/…")` is redirected by a module resolution hook
(`module.registerHooks` on Node, `Module._resolveFilename` on Bun).

### Requirements

- Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun (tested with 1.4)
- React 18 or 19 (`react`, `react-dom`)

### CLI

```
gatsby develop  [-H host] [-p port]     # dev server with SSR + HMR, GraphiQL at /___graphql
gatsby build    [--prefix-paths]        # static build into public/
gatsby serve    [-p port]               # serve public/ (client-only routes + 404 pages)
gatsby clean                            # delete .cache and public
gatsby info     [--json]                # environment report for bug reports
gatsby --version
```

`gatsby info` prints the goatly, runtime and OS versions, memory and the heap limit (and where
it comes from), the site's gatsby-* files, the size of `.cache` and `public`,
the installed versions of React, Vite, TypeScript and the site's gatsby plugins next to the ranges in
`package.json`, and the `GOATLY_*`, `NODE_ENV`, `CI`, `NODE_OPTIONS`, `BUN_OPTIONS` and `BUN_JSC_*`
settings, as well as the [Gatsby options goatly reads](#environment-variables) under either name. It
doesn't load gatsby-config, prints the home directory as `~` and leaves out the other `GATSBY_*`
variables (they often hold API keys), so the report can be
pasted into an issue. Unknown commands get a "did you mean" hint and unknown options a warning.

With Bun: `bun --bun gatsby build` (gatsby-config/gatsby-node are then loaded by Bun itself).

### Environment variables

goatly's own options are `GOATLY_*` variables (`GOATLY_WORKERS`, `GOATLY_HEAP_LIMIT`, …, described
where they apply). The environment variables of Gatsby that goatly supports have a `GOATLY_` name as
well, and their Gatsby name keeps working, so a site moved from Gatsby needs no changes:

| goatly                               | Gatsby                               | Effect                                                   |
| ------------------------------------ | ------------------------------------ | -------------------------------------------------------- |
| `GOATLY_ACTIVE_ENV`                  | `GATSBY_ACTIVE_ENV`                  | which `.env.<mode>` file is loaded (default: `NODE_ENV`) |
| `GOATLY_VERBOSE`                     | `GATSBY_VERBOSE`                     | verbose output, like `--verbose`                         |
| `GOATLY_CPU_COUNT`                   | `GATSBY_CPU_COUNT`                   | the CPUs a build counts its workers by (see below)       |
| `ENABLE_GOATLY_REFRESH_ENDPOINT`     | `ENABLE_GATSBY_REFRESH_ENDPOINT`     | `POST /__refresh` in develop re-sources the data         |
| `GOATLY_EXPERIMENTAL_ENABLE_REFRESH` | `GATSBY_EXPERIMENTAL_ENABLE_REFRESH` | the same                                                 |

`GOATLY_CPU_COUNT` is a number, `logical_cores` or `physical_cores`, as in Gatsby: a build
starts one worker thread less (at most 16). Without it the CPUs are those the process may run on,
within the CPU quota of its container.

When both names are set, the `GOATLY_` one wins. The mapping goes one way: goatly's own options are
not read under a `GATSBY_` name (`GATSBY_WORKERS` does nothing). As in Gatsby, `GATSBY_*` variables
are what browser code can read (`process.env.GATSBY_API_URL`).

## goatly specific configuration

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  // ... all Gatsby options ...
  datastore: sqliteDataStore(), // node storage (see "Node datastore"), default: logFileDataStore()
  reporter: loggerTransport(logger), // where log output goes (see "Logging")
  vite: { css: { preprocessorOptions: { scss: {} } } }, // merged into the Vite config
  renderWorkers: 3, // worker threads for queries + HTML (default: cores - 1)
  parallelQueryRunning: true, // default: on when 500+ queries (2,000+ on large sites) have to run
  inlineCss: false, // Gatsby inlines CSS; goatly links it by default
  inlinePageData: false, // inline page-data into the HTML
  generatorMeta: true, // <meta name="generator" content="goatly ..."> in each page's <head>; false leaves it out
  devSSR: true, // server-render in develop
  renderer: undefined, // react-dom 18/19 (default); e.g. redact() from @goatly/redact (experimental)
  gqlTada: undefined, // types for graphql() and QueryResult<"Name">: by default for TypeScript sites using them (see below)
  notFoundPages: ["/de", "/fr"], // 404 pages of site sections (see "Multiple 404 pages")
  prefetch: "viewport", // when <Link> prefetches pages: "viewport" (default, like Gatsby), "intent" or false
  viewTransitions: true, // client-side navigations run in a view transition (default: false; see "View transitions")
  reactCompiler: true, // React Compiler without Babel (Oxc's port, experimental; see "React Compiler")
}
export default config
```

Plugins can extend the Vite config with the `onCreateViteConfig({ stage, getConfig })` Node API. It
returns a partial config that gets merged. Production builds bundle in a child process, which gives
Vite's and Rolldown's memory back once the bundles exist. There, `onCreateViteConfig` runs after the
plugins' `onPluginInit`, like in Gatsby's workers, but without `onPreInit` and without the nodes.
State it needs should come from `onPluginInit` or the plugin options. The plugin options arrive as
bootstrap left them, already for `onPluginInit`. `onCreateWebpackConfig` and `onCreateBabelConfig`
run in the main process.

A page links the CSS that its own modules import, plus the site's global CSS (what `gatsby-browser`
imports), where Gatsby gives every page the CSS of the whole site. For a site whose pages rely on
rules from other pages' CSS files, `vite: { build: { cssCodeSplit: false } }` builds one stylesheet
with all of the site's CSS, which every page links (or inlines, with `inlineCss`).

`renderer` names what turns the React elements into HTML and DOM, instead of react-dom: the value a
renderer package's function returns, such as `redact()` from
[`@goatly/redact`](packages/goatly-redact) or `preact()` from
[`@goatly/preact`](packages/goatly-preact). The renderer interface (`Renderer`, `RendererServer`,
`RendererClient`, … in `goatly/node`) is experimental and may change between versions.

### Link prefetching

Like Gatsby, `<Link>` prefetches the pages it links to once the link is visible: their page-data and
the JS/CSS of their component (`<link rel=prefetch>`, nothing runs), four pages at a time every 3 s
when the browser is idle. A page is no longer prefetched when its last visible link scrolls out of
view, also while its page-data is downloading. On intent the whole page is loaded, ready to render:
when the pointer stays on a link for 50 ms (Gatsby: right away, on every link the mouse passes over),
when the link gets focus (keyboard) and when it is pressed (touch screens have no hover). Nothing is
prefetched for visitors with Save-Data or a 2G connection.

Sites whose page-data is large (e.g. list pages linking to many Markdown posts) can prefetch on
intent only, for the whole site or for single links:

```ts
// gatsby-config.ts
prefetch: "intent", // "viewport" (default), "intent" or false
```

```tsx
<Link to="/archive/" prefetch={false}>Archive</Link>  {/* never prefetched */}
<Link to="/blog/" prefetch="viewport">Blog</Link>     {/* overrides the site's option */}
```

`prefetchPathname()` and the `onPrefetchPathname`, `onPostPrefetchPathname` and
`disableCorePrefetching` Browser APIs work as in Gatsby with every option.

### Customizing `Link`

`<Link>` works like Gatsby's. On top of that it can be adjusted at three levels, from a single link
to every link of the site (also the links of plugins and themes, which a wrapper component can't
reach):

**A single link: `as` and `prefetch`.** `as` renders another element or component than `<a>`. It
gets `href`, `onClick`, `onMouseEnter`, `onMouseLeave`, `onFocus`, `onPointerDown`, `aria-current` and `className`/`style` with the
active ones, and the other props of the `<Link>` (typed by the component's props):

```tsx
import { Link } from "gatsby"
import { Button } from "@mui/material"

;<Link to="/pricing/" as={Button} variant="contained" prefetch="intent">
  Pricing
</Link>
```

`prefetch` overrides the site's option for this link (see [Link prefetching](#link-prefetching)).
For `"viewport"` the component has to forward its `ref` to the DOM element.

**Your own link component: `useLink()`.** The hook has all of `<Link>`'s behavior without its
markup: path prefix, `trailingSlash`, relative paths, active state, prefetching and client-side
navigation (plain left clicks without a `target`). Spread `linkProps` on anything that renders an
`<a>`, and use the state for whatever the design needs (no `getProps` that overrides
`activeClassName`):

```tsx
import { useLink } from "gatsby"

function NavItem({ to, children }: { to: string; children: React.ReactNode }) {
  const { linkProps, isActive } = useLink({ to, partiallyActive: true })
  return (
    <a {...linkProps} className={isActive ? "nav-item nav-item--active" : "nav-item"}>
      {isActive && <Indicator />}
      {children}
    </a>
  )
}
```

It takes `to`, `state`, `replace`, `partiallyActive`, `prefetch`, `target` and the handlers to chain
(`onClick`, `onMouseEnter`, `onMouseLeave`, `onFocus`, `onPointerDown`), and a `ref` to merge as the second argument. It returns
`href`, `isCurrent`, `isPartiallyCurrent`, `isActive`, `isExternal`, `location` and `linkProps`.

**Every link: `<LinkProvider>`.** Defaults for `prefetch`, `activeClassName`, `activeStyle` and
`partiallyActive`, or a `component` that renders every `<Link>` below it. A `<Link>` that this
component renders is the built-in one, so it can wrap it, e.g. to add a locale prefix:

```tsx
// gatsby-browser.tsx and gatsby-ssr.tsx
import { forwardRef } from "react"
import { Link, LinkProvider, type GatsbyLinkProps, type GatsbyBrowser } from "gatsby"

const LocalizedLink = forwardRef<HTMLAnchorElement, GatsbyLinkProps>((props, ref) => {
  const locale = useLocale()
  const to = props.to.startsWith("/") ? `/${locale}${props.to}` : props.to
  return <Link {...props} to={to} ref={ref} />
})

export const wrapRootElement: GatsbyBrowser["wrapRootElement"] = ({ element }) => (
  <LinkProvider component={LocalizedLink} activeClassName="active" prefetch="intent">
    {element}
  </LinkProvider>
)
```

A provider's `prefetch` overrides gatsby-config's `prefetch` for the links below it. Providers can be nested (the inner one overrides the values it sets), e.g. `prefetch={false}` for a
long list of links. A link's own props win over the provider's defaults. `useLinkConfig()` returns
the merged configuration. `navigate()` is not affected by `LinkProvider`.

### View transitions

With `viewTransitions: true`, client-side navigations run in a
[view transition](https://developer.mozilla.org/en-US/docs/Web/API/View_Transition_API)
(`document.startViewTransition`): the browser keeps the old page on screen until the new one has
rendered, then animates from one to the other, by default with a cross-fade. This holds for every
navigation to another page: `<Link>`, `navigate()`, back and forward. Two kinds of navigation are
not animated. A link to a fragment of the same page (`#section`) gets none, unless it has
`viewTransition: true` (see below). Neither does back or
forward that the browser has already animated itself, such as a swipe gesture
(`hasUAVisualTransition`). Browsers without the API, and hidden tabs, swap the page as before.

```ts
// gatsby-config.ts
viewTransitions: true, // default: false
```

[`examples/view-transitions`](examples/view-transitions) is a small site that uses all of what this
section describes.

The page and its code are loaded before the transition starts, so the old page stays interactive
while they load (`onPreRouteUpdate` and `onRouteUpdateDelayed` run then, as before). The browser
captures the new page once it is rendered, scrolled (saved position, hash target or top) and
`onRouteUpdate` has run. In a transition that scroll is instant, also with `scroll-behavior: smooth`:
a smooth scroll would still be under way when the browser captures the page. It works the same with react-dom 18 and 19, Preact and Redact: goatly
starts the transitions itself, without React's `<ViewTransition>` component.

**Styling.** The animations are CSS. Elements with the same `view-transition-name` on the old and on
the new page morph into each other, for example a post's image in a list into the image on the
post's page. Everything else cross-fades. A name must be unique on a page: the browser skips the
transition when two elements share one. In `develop`, goatly logs a warning when the browser skips
a transition for a reason like this, or because the update took too long.

**Clicks during a transition.** While the animation runs, the browser draws the pages' snapshots in
its `::view-transition` overlay, on top of the document, and the overlay takes every click and tap:
a click on a link of the new page does nothing until the animation ends. Keep the animations short
(about 0.2 to 0.4 seconds), and users rarely notice. `pointer-events: none` on the overlay alone
does not change this (tested in Chrome 158). The clicks reach the page only when the page
itself is not part of the transition as well:

```css
/* clicks go through to the page while the transition runs */
::view-transition {
  pointer-events: none;
}
:root {
  view-transition-name: none;
}
```

Then only elements with a `view-transition-name` animate. The rest of the page changes at once,
without the cross-fade, and a click on the page reaches the new page right away. Clicks on a named
element's snapshot are still taken until its animation ends.

**Per link and per navigation.** `viewTransition` on a `<Link>`, in `useLink()` and in the options of
`navigate()` overrides gatsby-config's option for that navigation. A `LinkProvider` sets it for the
links below it. It is `true`, `false` or `{ types }`: the types are added next to the direction,
and a `forward` or `back` among them replaces it. A link to a fragment of the same page runs in a
transition only with `true`, not with `{ types }` (for example from a `LinkProvider`).

```tsx
<Link to="/settings/" viewTransition={false}>Settings</Link>              {/* swapped without animation */}
<Link to={next} viewTransition={{ types: ["slide"] }}>Next</Link>          {/* "slide" and "forward" */}
<Link to="/blog/" viewTransition={{ types: ["back"] }}>All posts</Link>    {/* animates like going back */}
```

```ts
navigate("/search/?q=goats", { viewTransition: true }) // also when viewTransitions is off
navigate(-1, { viewTransition: { types: ["close"] } }) // back, with "back" and "close"
```

**`onViewTransition`** (goatly's Browser API) runs when a navigation starts a transition. It runs
before the browser captures the old page, which is still in the document. The plugin can add types,
name elements of the old page (for example the image of the link that was clicked), or animate the
pseudo-elements with the Web Animations API once `viewTransition.ready` resolves. It can also skip the
animation with `viewTransition.skipTransition()`, and the new page is then shown without one:

```ts
// gatsby-browser.ts
import type { GatsbyBrowser } from "gatsby"

export const onViewTransition: GatsbyBrowser["onViewTransition"] = ({
  viewTransition, // the browser's ViewTransition
  location, // the page that is rendered
  prevLocation, // the page on screen
  direction, // "forward" or "back"
}) => {
  if (location.pathname.startsWith("/docs/") && prevLocation?.pathname.startsWith("/docs/"))
    viewTransition.types.add("docs")
}
```

**Full page loads.** Navigations that load a new document are not client-side: plain `<a>` links,
links with a `target`, and the full page load goatly falls back to, for example after a deploy.
Browsers that support cross-document view transitions animate those too when the site's CSS opts in:

```css
@view-transition {
  navigation: auto;
}
```

### React Compiler

[React Compiler](https://react.dev/learn/react-compiler) runs without Babel, with Oxc's Rust port of it
(experimental). Install [`oxc-transform-react`](https://www.npmjs.com/package/oxc-transform-react), and
on React 18 also `react-compiler-runtime`, then turn it on in gatsby-config:

```bash
npm install -D oxc-transform-react
```

```ts
// gatsby-config.ts
const config: GatsbyConfig = {
  reactCompiler: true, // or an object with React Compiler's options:
  // reactCompiler: { compilationMode: "annotation", panicThreshold: "critical_errors" },
}
```

A site that already uses `babel-plugin-react-compiler` in its `.babelrc` or `babel.config.*` (or a
plugin that registers it with `setBabelPlugin`) needs no option: its options are used, and options
the port has no equivalent for (`logger`, function-valued `environment` settings) are ignored with a
warning. `reactCompiler: false` turns it off in any case.

- **What is compiled**: the site's sources (also JSX in `.js` files) and linked workspace packages,
  but nothing in `node_modules` (React Compiler's default, as with the Babel plugin), so gatsby
  themes and npm plugins only with `sources`: substrings of the path (replacing the default), or a
  function, e.g. `sources: (file) => !file.includes("/node_modules/") || file.includes("/gatsby-theme-")`.
- **Target**: the installed React (`target: "18"` imports `react-compiler-runtime`); 19 with another
  `renderer` such as Redact, which provides `react/compiler-runtime`.
- **`outputMode`**: `"client"` (default) uses the compiled output in the browser and the SSR bundle.
  `"ssr"` gives the SSR bundle React Compiler's server output (no memoization, no event handlers or
  effects) and the browser the compiled one. `"lint"` leaves the code unchanged and only prints React
  Compiler's diagnostics: a way to find the components it would skip before turning it on.
- **Diagnostics** (rule violations, components React Compiler skipped) are printed with
  `reportDiagnostics: true` (on by default in lint mode), once per file and change, with a code
  frame. With `panicThreshold: "critical_errors"` or `"all_errors"`, they fail the build.
- **Fast Refresh** works with compiled components in `develop`: edits show and state is kept.
- Compiled files get their TypeScript removed by Oxc's port, not by Vite with the tsconfig's
  settings. Files React Compiler does not change are left to Vite.

### Typed GraphQL (gql.tada)

TypeScript can't type Gatsby's `graphql` tagged templates. In goatly, `graphql` is also a
function, in [gql.tada](https://gql-tada.0no.co)'s form, and TypeScript infers the result of a
query from the query and the site's schema:

```tsx
import { graphql, useStaticQuery, type PageProps, type ResultOf } from "gatsby"

export default function BlogPost({ data }: PageProps<ResultOf<typeof query>>) {
  return <h1>{data.markdownRemark?.frontmatter?.title}</h1> // string (`title: String!`)
}

export const query = graphql(`
  query BlogPost($id: String!) {
    markdownRemark(id: { eq: $id }) {
      frontmatter {
        title
      }
      ...PostLink
    }
  }
`)

function Seo() {
  const { site } = useStaticQuery(
    graphql(`
      {
        site {
          siteMetadata {
            title
          }
        }
      }
    `),
  )
  // site: { siteMetadata: { title: string | null } | null } | null
}
```

- `graphql()` calls are extracted and compiled away like the tags: page queries, static queries
  (`useStaticQuery`, `<StaticQuery>`) and fragments, with the same hashes. Only `graphql` imported
  from `"gatsby"` is compiled – not gql.tada's own `graphql`, e.g. for a client of another API. The
  query must be a string literal (no `${...}`); anything else is a build error.
- Fragments are global, as in Gatsby: every fragment of the site, its plugins and `.cache/fragments`
  can be spread by name. Fragment documents can also be passed as the second argument, as in gql.tada
  (`graphql(query, [PostLink])`), for the types: the build finds fragments by their names, which are
  global and unique, in the files it scans (`src/` of the site and its plugins). Fragments are not
  masked: results contain their fields, like the data.
- `ResultOf<typeof query>` and `VariablesOf<typeof query>` (exported by `"gatsby"`) give the types of
  a query's data and variables: `PageProps<ResultOf<typeof query>>`,
  `HeadProps<ResultOf<typeof query>>`. `useStaticQuery` and `<StaticQuery>` infer their data, and
  documents are `StaticQueryDocument`s. Explicit types (`useStaticQuery<Data>(…)`, `PageProps<Data>`)
  still win, and tagged templates keep their untyped results.
- Gatsby's tags get types by the names of their queries and fragments: `QueryResult<"Name">`,
  `QueryVariables<"Name">` and `FragmentResult<"Name">` (exported by `"gatsby"`), e.g.
  `PageProps<QueryResult<"BlogPostBySlug">>` for `graphql\`query BlogPostBySlug { ... }\``. The tags stay
  as they are, so the code still runs with Gatsby (whose types don't have these names). A name used by
  different queries is left out, with a warning.
- In Node APIs, the `graphql` helper (`createPages`, …) infers `data` from a query string literal once
  the types exist (without the site's fragments, which aren't available there). As in Gatsby,
  `graphql<Data>(…)` or the type the result is assigned to set the type instead, and strings that aren't
  literals give `data: unknown`. Since the helper has two signatures, a typed stand-in for it
  (`const fake: CreatePagesArgs["graphql"] = async (query: string, variables?: object) => …`) needs
  types for its parameters.
- The types come from `src/gatsby-graphql-env.d.ts`, which goatly writes after extracting the
  queries in `build` and `develop` (and again in develop when the schema, the fragments or the queries
  change). It is generated for sites with a `tsconfig.json` once they use `graphql()` calls or the types
  above (sites with only tags get no new file), and never over a file goatly did not write.
  Commit it, so that type checks work before the first build: until it exists, documents are typed
  `any` (and the Node API helper's `data` is `unknown`). `gqlTada: false` in gatsby-config turns it
  off, `gqlTada: { typesOutputPath: "types/gatsby-graphql-env.d.ts" }` moves it (your tsconfig must
  include it), and `gqlTada: true` generates it in any case. Its header turns off ESLint, oxlint,
  Biome, Prettier and oxfmt for it. A TypeScript program can only include the file of one site.
- Custom scalars: `Date` is a `string`, `JSON` is `any`, `GatsbyImageData` is gatsby-plugin-image's
  `IGatsbyImageData` when the plugin is installed (or [`@goatly/image`](packages/goatly-image)'s), and others are `any` (as in Gatsby's typegen). Declare or override types
  in the global `GatsbyGraphQLScalars` interface:

  ```ts
  // src/graphql-scalars.d.ts
  declare global {
    interface GatsbyGraphQLScalars {
      JSON: Record<string, unknown>
    }
  }
  export {}
  ```

- gql.tada types fields that don't exist as `unknown` (the build reports the invalid query); a
  document it can't parse is a type error at the `graphql()` call.
- The types need TypeScript ≥ 5.0. gql.tada is not a dependency: its type definitions are included
  (MIT, `types/vendor/`).
- Gatsby's `graphqlTypegen` (`Queries.*` types) is not generated.

### Multiple 404 pages

Gatsby shows every unknown URL the same 404 page, `src/pages/404` (built as `/404.html`). With
`notFoundPages`, sections of the site get their own, e.g. one per language:

```ts
// gatsby-config.ts – src/pages/404.tsx (English), src/pages/de/404.tsx, src/pages/fr/404.tsx
const config: GatsbyConfig = {
  notFoundPages: ["/de", "/fr"], // the 404 page of a section is <section>/404/
  // or: section → its 404 page (any page, also one made with createPage)
  // notFoundPages: { "/de": "/de/404/", "/de-at": "/de/404/", "/fr": "/fr/introuvable/" },
}
```

- **Which page.** An unknown URL gets the 404 page of the longest section containing it, by whole
  path segments: `/de/a/b` is in `/de`, `/deutsch/x` and `/de-at/x` are not. All other unknown URLs
  get `/404.html`. Pages and client-only routes (`matchPath`) win. Sections are paths without
  `pathPrefix`.
- **Everywhere.** `develop` and `serve` answer with status 404 and the section's 404 page. In the
  browser, navigating to a missing page renders the section's 404 page; `location` and the `path`
  prop are the requested URL.
- **Build output.** The 404 page of a section is also built as `<section>/404.html` (next to
  `public/de/404/index.html`), the file static hosts look for. `.cache/not-found-pages.json` lists
  them (`{ "version": 1, "pages": [{ "prefix", "path", "source", "file" }] }`, longest prefix
  first), for `serve` and hosting plugins.
- **i18n plugins.** gatsby-plugin-react-i18next, gatsby-plugin-intl and gatsby-theme-i18n create
  `/de/404/` (with a catch-all `matchPath` such as `/de/*`) and `/de/404.html`: with them,
  `notFoundPages: ["/de", "/fr"]` is all it takes. The catch-all `matchPath` of a section's 404 page
  (also of `/de/404/` when the section is set to `/de/404.html`) is no client-only route then, so
  unknown URLs get status 404 instead of 200; the build warns about a `matchPath` that also matches
  URLs outside the page's sections. (Without the option, the build lists the sections that have a
  404 page; `notFoundPages: []` turns that off.)
- **Static hosts** serve `/404.html` for unknown URLs. For the sections' pages:
  - Cloudflare Pages and Workers static assets (`not_found_handling: "404-page"`) serve the nearest
    `404.html` up the path: nothing to do.
  - Netlify: `_redirects` rules such as `/de/*  /de/404.html  404`, the most specific section first
    (or `createRedirect({ fromPath: "/de/*", toPath: "/de/404.html", statusCode: 404 })` with
    gatsby-plugin-netlify). A client-only route inside a section needs a rule before it
    (`/de/app/*  /de/app/  200`).
  - nginx: `location /de/ { error_page 404 /de/404.html; }`; Apache: `ErrorDocument 404
    /de/404.html` in `static/de/.htaccess`; Vercel: `{ "handle": "filesystem" }, { "src":
    "/de/(.*)", "status": 404, "dest": "/de/404.html" }` in `routes`.
  - Hosts that only serve `/404.html` (GitHub Pages, S3, Firebase): the browser switches to the
    section's 404 page after loading.

  With `pathPrefix`, the rules include it (`/prefix/de/*`). gatsby-plugin-sitemap excludes only
  `/404` and `/404.html`: add `excludes: ["/**/404", "/**/404.html"]`.

### Node datastore

Nodes live in a pluggable datastore. The default, the **logfile store**, appends them to a file in
`.cache/data/logfile` and reads them back on demand, so they sit in the operating system's page
cache instead of the build's memory. No required native dependency (msgpackr uses its optional
prebuilt decoder when it is installed), Node.js and Bun.

```ts
// gatsby-config.ts
import { logFileDataStore } from "gatsby/node"
import { sqliteDataStore } from "@goatly/datastore-sqlite"

export default {
  datastore: logFileDataStore({ cacheSize: 20_000 }), // the default, with options
  // datastore: sqliteDataStore(), // the runtime's built-in SQLite
}
```

The [SQLite store](packages/goatly-datastore-sqlite) or a custom store can be set instead.
Which one fits a site, compared by build times, memory and Docker builds:
[Choosing a node datastore](docs/datastores.md). How the logfile store works:
[Architecture: the logfile datastore](docs/architecture-logfile-datastore.md).

Options: `dir` (directory of the segment and index files, default `<cacheDir>/data/logfile`),
`cacheSize` (decoded nodes per thread).

`new LogFileDataStore({ dir, readonly: true })` opens a store without changing its files, and writes
throw (experimental); [`@goatly/devtools`](packages/goatly-devtools) uses it.

**Every store gives a node the same values.** The logfile and SQLite stores take a
node's values when it is set (`createNode`, `createNodeField`, …), with the same msgpackr codec
(structured clone), whether the node is read in the main thread or a query worker, before or after
it was written:

- **Nodes are immutable.** Changing a node object after it was set is not kept, in any store. Don't
  change an object that `getNode()` returns either: depending on the store and its cache, the change
  is kept, kept for a while or lost. Gatsby documents nodes as immutable too.
- **Values**: plain data, `Date`, `Map`, `Set`, `RegExp`, `Error`, `BigInt`, typed arrays and
  `Buffer`s (decoded as copies) are kept. Class instances lose their prototype, and `-0` and holes
  in sparse arrays come back as `0` and `undefined`. A class instance with a `toJSON()` method is
  stored as what that method returns, e.g. a `URL` as its `href` (a plain object keeps its fields);
  Gatsby's LMDB store encodes nodes with msgpackr too. Functions, symbols and cyclic references
  don't reach the store: `createNode` and `createNodeField` drop them, like Gatsby. A value that
  contains one is rebuilt as plain data first: objects other than arrays, `Date`, `RegExp` and
  `Buffer` become plain objects of their own fields (a `Map`, `Set` or `URL` becomes `{}`, a typed
  array an object of its elements), and repeated references are dropped.

Things to know about the logfile store. All but the last apply to the SQLite store too
(it starts empty after a run that did not persist):

- **`getNode()` returns a new object** once the node has left the cache. Do not compare nodes by
  identity.
- **CPU for memory.** A query that touches every node of a type decodes those nodes, so queries that
  read every node (e.g. `createPages` listing every post) take longer than queries that read a few
  nodes each.
- In query workers, plugins that call `getNodes()` / `getNodesByType()` get arrays that load nodes
  when an element is read, in chunks and without filling the cache: plugins can keep such a list
  without reading most of it (gatsby-transformer-remark keeps every File node). The main thread,
  where nodes are created and deleted, gets plain arrays.
- The files are a cache. Only `persist()` changes the persisted state: a run that did not persist (a
  crash, Ctrl+C while sourcing) leaves the nodes of the last one that did. The cache is rebuilt when
  goatly's cache is invalidated and when the format version changes.

When a store restores no nodes (before its first `persist()`, and with the SQLite store
after a run that did not persist), the plugin caches (`cache`, `getCache`) are deleted as well: they
may describe nodes that are gone, e.g. a source plugin's sync token. Plugins then transform their
nodes again too. A run's plugin cache writes become permanent when the nodes are next persisted
(also with a store without `persist()`, at the same points); what a run wrote after it last
persisted its nodes (a failed build, a crash, develop stopped during a refresh) is reverted at the
next start, so the plugin caches match the nodes that are restored. A datastore without `load()`
(e.g. a custom in-memory store) starts empty on every run while the plugin caches are kept, so
source plugins that keep a sync token in their cache can miss content. goatly warns when such
a run finds the plugin caches of an earlier run. Use a store that restores its nodes or run
`gatsby clean` before each run.

### Incremental builds in Docker (buildx)

goatly lays out `.cache` for caches that travel between builds as container image layers or
are synced file by file: an incremental build writes what changed into new files. Keep both
`.cache` and `public` between builds, e.g. with BuildKit cache mounts (`RUN
--mount=type=cache,target=/app/.cache --mount=type=cache,target=/app/public …`, copying `public` out
of the mount in the same `RUN`). Like Gatsby, goatly discards a `.cache` without `public`, and
it treats an empty `public` like a missing one. What each way of carrying `.cache` to the next build
transfers, with measurements: [Incremental builds in Docker](docs/docker.md).

### Logging (pluggable reporter)

All output of goatly and its plugins goes through Gatsby's `reporter` API. Its output is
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
  `GOATLY_REPORTER=./my-reporter.mjs` (a module whose default export is the transport(s)), or
  with `reporter.setTransports()`. These take precedence over gatsby-config, which only takes effect
  after the config is loaded.
- Query and render worker threads forward their output to the main thread's transports.
- Steps that run for more than 5 seconds log a progress line, at first every 5 seconds, then less
  often (at least once a minute):
  `info run page queries and build static HTML - running for 10s - 5300/8422 62% - 3 workers, 5300/8422 queries`
- With parallel query running, page queries and HTML rendering are one pipelined step. Below its line
  the build prints its parts as a timeline: worker start-up, page queries, waiting for the bundles
  (if the queries finished first) and HTML. HTML rendering starts as soon as the bundles exist,
  usually while queries still run, so its bar overlaps the queries' bar:

  ```
  success run page queries and build static HTML - 602.000s - 8422/8422 14/s - 3 workers, 8422 queries
          ├─ █------------------- persist data for the query workers - 0.400s (0%)
          ├─ -█------------------ start query workers - 1.600s (0%) - 3 workers
          ├─ --██████████████████ run page queries - 598.000s (99%) - 8422 queries, 14/s, workers busy 1650.000s in total
          └─ -------█████████████ build static HTML for pages - 402.000s (67%) - 8422 pages, 21/s, 400.000s alongside the queries, 2.000s after them, workers busy 310.000s in total
  ```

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
("Every store gives a node the same values" under [Node datastore](#node-datastore)): `cache.set`
encodes the value right away, so changing the object afterwards changes nothing, and a value that
can't be encoded makes `cache.set` reject. Don't change an object that `cache.get` returns either:
the reads of a thread share it, like nodes from `getNode()`. (Gatsby's cache stores JSON, so a
`Date` comes back as a string there and a `Map` as `{}`.) What a run writes with
`cache.set`/`del`/`reset` becomes permanent together with its nodes: the next start reverts what a
run wrote after it last persisted its nodes (files in `cache.directory` are not reverted; see
[Node datastore](#node-datastore)).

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
`LinkProvider` and `useLinkConfig` (see [Customizing `Link`](#customizing-link)). Types: `GatsbyConfig`, `GatsbyNode`,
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

### Compatibility shims

- **`onCreateWebpackConfig`** runs with webpack-like helpers. `resolve.alias` and `DefinePlugin`
  definitions are translated to Vite; loaders and rules are ignored (Vite handles CSS, assets, Sass and PostCSS
  natively). Use `onCreateViteConfig` or `vite` in gatsby-config for anything else. A
  `require(NAME)` of a defined name that is a string becomes an import of that string in develop
  too, as webpack resolves it after the substitution (gatsby-plugin-layout's
  `require(GATSBY_LAYOUT_COMPONENT_PATH)`).
- **Babel APIs** are accepted and have no effect, except for two plugins that Oxc has a port of:
  - `babel-plugin-styled-components` (e.g. from `gatsby-plugin-styled-components`): its options drive
    Oxc's styled-components transform, with stable component ids always on so dev SSR and the browser
    generate the same class names.
  - `babel-plugin-react-compiler`, in the site's `.babelrc`/`babel.config.*` or from `setBabelPlugin`:
    turns on React Compiler with its options (see [React Compiler](#react-compiler)).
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
  [`@goatly/image`](packages/goatly-image) uses it for gatsby-plugin-sharp and gatsby-plugin-image.
- **A plugin can run as a Gatsby plugin**, under its name:
  `"goatly": { "runsAs": "gatsby-source-filesystem" }` in its package.json. Its nodes get the Gatsby
  plugin's `internal.owner` and ids (`createNodeId`), node types that other plugins create under that
  name are shared with it (File nodes from gatsby-source-filesystem's `createRemoteFileNode`), and it
  uses that plugin's cache. A build that lists the Gatsby plugin too, or two plugins that run as it,
  stops with what to remove. [`@goatly/source-filesystem`](packages/goatly-source-filesystem) runs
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
- **`gatsby-core-utils` md5File** is replaced by a native implementation (see Performance).
- **`gatsby-core-utils`' remote file database** (`fetchRemoteFile`, used by `createRemoteFileNode`,
  and its mutexes) is kept in the built-in SQLite (`.cache/data/gatsby-core-utils.sqlite`) instead
  of the `lmdb` 2.5.3 it pins, which doesn't load on Bun.

### Tested plugins

Besides the plugins in the examples, these npm plugins are built unchanged in a test site
([`test/utility-plugins.e2e.test.ts`](packages/goatly/test/utility-plugins.e2e.test.ts), with the browser behaviour of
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
  ([`test/offline.e2e.test.ts`](packages/goatly/test/offline.e2e.test.ts)): its service worker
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

### Collection route URLs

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

### Not supported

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
  queries, see [Typed GraphQL](#typed-graphql-gqltada), and to GraphQL Code Generator). GraphiQL loads its
  UI from a CDN.

## How it works

```
bootstrap: config → plugins (themes, sub-plugins, Joi validation) → onPreInit → cache/datastore → onPluginInit
         → onPreBootstrap → createSchemaCustomization → sourceNodes (+ cascading onCreateNode) → stale node GC
         → schema (inference, extensions, setFieldsOnGraphQLNodeType, createResolvers)
         → createPages → createPagesStatefully (+ onCreatePage) → query extraction (oxc) → onPostBootstrap
build:     onPreBuild → static queries → dirty page queries (node dependencies of the last build)
         → ┬ Vite client + SSR builds (Rolldown)
           └ page queries (main thread, or worker threads with their own data layer)
         → HTML + page-data of changed pages (rendered by the same workers) → onPostBuild
develop:   Vite dev server (middleware mode) + module runner for SSR, page-data on demand,
           data changes → schema/pages/queries refresh → HMR event → page updates in place
```

[Architecture: the build pipeline](docs/architecture-build-pipeline.md) draws this as diagrams and
explains how page queries, bundles and HTML overlap in one step and what an incremental build runs
again. More in [`docs/`](docs/README.md).

- `graphql` tags and `graphql()` calls are compiled away. Static queries become imports of virtual modules containing
  their result, so data changes hot-reload through Vite's module graph. Page queries are removed from
  the bundle. An exported query only runs in a page component. Gatsby warns about every other file
  that exports one; goatly only warns when the site imports such a file (e.g. a component
  that exports `query` where `useStaticQuery` was meant). Templates that no page uses (e.g. for a
  content type without entries in the CMS) are listed only with `--verbose`.
- The same `Root`/`AppRoot` React tree is used for SSR (build and develop) and hydration.
- Packages: [`packages/goatly`](packages/goatly) (CLI, Node core, Vite integration, React
  runtime, the logfile datastore), the datastore
  [`@goatly/datastore-sqlite`](packages/goatly-datastore-sqlite),
  [`@goatly/redact`](packages/goatly-redact) (TanStack Redact as the renderer),
  [`@goatly/preact`](packages/goatly-preact) (Preact as the renderer),
  [`@goatly/image`](packages/goatly-image) (gatsby-plugin-image, gatsby-plugin-sharp and
  gatsby-transformer-sharp without sharp: libvips through a Rust addon),
  [`@goatly/source-filesystem`](packages/goatly-source-filesystem) (gatsby-source-filesystem
  without chokidar 3, xstate, fs-extra, got and gatsby-core-utils; not published yet),
  [`@goatly/mdx`](packages/goatly-mdx) (MDX 3 with gatsby-plugin-mdx's nodes, options and
  templates; not published yet),
  [`@goatly/devtools`](packages/goatly-devtools) (a Vite DevTools panel that shows
  the live datastore in develop, and a CLI for stores saved on disk; see the
  [DevTools guide](docs/devtools.md)),
  [`examples/blog`](examples/blog) (TypeScript/ESM site with npm Gatsby plugins),
  [`examples/gallery`](examples/gallery) (`gatsby-plugin-image` with `GatsbyImage` and
  `StaticImage`, `gatsby-plugin-sharp`, `gatsby-transformer-sharp`),
  [`examples/gallery-libvips`](examples/gallery-libvips) (the gallery with `@goatly/image`),
  [`examples/view-transitions`](examples/view-transitions) (view transitions between pages),
  [`examples/benchmark`](examples/benchmark), [`examples/benchmark-api`](examples/benchmark-api)
  and [`examples/benchmark-graphql`](examples/benchmark-graphql).

## Development

```bash
pnpm install
pnpm build          # build the packages (tsdown)
pnpm test           # vitest: unit and end-to-end tests (pnpm test:unit, pnpm test:e2e)
pnpm typecheck      # tsrs (TypeScript 7 in Rust)
pnpm lint           # oxlint
pnpm fmt            # oxfmt
cd examples/blog && pnpm develop
```

## License

MIT. Parts of the type definitions and API behaviour follow Gatsby (MIT, © gatsbyjs).
