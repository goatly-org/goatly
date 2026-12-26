# @goatly/preact

Renders a [goatly](../goatly) site with **[Preact](https://preactjs.com)** (through `preact/compat`)
instead of react-dom. Preact implements React's API (hooks, context, Suspense, `React.lazy`,
portals, class components, error boundaries, the JSX runtime, …) in a much smaller runtime, so the
browser bundle of every page is smaller.

It is opt-in: goatly renders with react-dom 18 or 19 unless gatsby-config names this renderer.
Sites keep their React code. With the renderer on, every `react`, `react-dom`, `react-dom/client`,
`react-dom/server`, `react/jsx-runtime` and `scheduler` import in the site, its Gatsby plugins and
their npm dependencies resolves to `preact/compat`: in the browser bundle, in the server-side
rendering of `gatsby build`, and in `gatsby develop`. React is not loaded.

```ts
// gatsby-config.ts
import { preact } from "@goatly/preact"

export default {
  renderer: preact(),
}
```

Remove the `renderer` option to render with react-dom again (`react` and `react-dom` must then be
installed).

- [Installation](#installation)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Differences to React](#differences-to-react)
- [Benchmarks](#benchmarks)

## Installation

Requirements: goatly of the same release (goatly and the `@goatly/*` packages are released
together, at one version), Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun 1.4, `preact` 11
and `preact-render-to-string` 6.7 or newer (6.8.4 or newer recommended: it fixes the ids of `useId`
in a subtree that is rendered again after it suspended).

```bash
npm install gatsby@npm:goatly @goatly/preact preact preact-render-to-string
npm install --save-dev @types/react @types/react-dom   # TypeScript only
```

```json
{
  "dependencies": {
    "gatsby": "npm:goatly@^0.6.0",
    "@goatly/preact": "^0.6.0",
    "preact": "^11.3.0",
    "preact-render-to-string": "^6.8.4"
  },
  "overrides": {
    "gatsby": "$gatsby"
  }
}
```

`overrides` is for npm, as in [goatly's setup](../../docs/installation.md#install-goatly-as-gatsby) (official Gatsby
plugins declare a peer dependency on `gatsby@^5`; pnpm 11 and later also need `allowBuilds`, see
there). npm also installs `react` and `react-dom`, goatly's peer dependencies: they stay unused,
every `react` import resolves to Preact. `--legacy-peer-deps` instead of `overrides` leaves them out.

Install `preact` and `preact-render-to-string` as direct dependencies of the site: the renderer
resolves them from the site, for the browser bundle, the SSR bundle and `gatsby develop`, so all of
them use one copy of Preact (one set of hooks and contexts). Without them, the build stops and says
what to install. Keep `@types/react`/`@types/react-dom` for TypeScript: the site still imports
`react`.

Then add `renderer: preact()` to gatsby-config (see above) and use the Gatsby CLI as usual:

```bash
npx gatsby develop   # dev server with SSR, HMR and Fast Refresh (Prefresh)
npx gatsby build     # static site in public/
npx gatsby serve
```

Bun: `bun --bun gatsby build` and `bun --bun gatsby develop` work like on Node.

### Moving a React site to Preact

1. `npm install @goatly/preact preact preact-render-to-string`
2. Add `renderer: preact()` to gatsby-config.
3. `npm uninstall react react-dom` (optional: with the renderer on, `react` resolves to Preact even
   when React is installed).
4. Keep `@types/react`/`@types/react-dom` for TypeScript.

No code changes: `import React, { useState } from "react"`, `import { createPortal } from "react-dom"`
and the automatic JSX runtime keep working. Check [Differences to React](#differences-to-react) for
the React 19 APIs Preact does not have.

## Configuration

```ts
// gatsby-config.ts
import { preact } from "@goatly/preact"

export default {
  renderer: preact({
    // gatsby develop only: Preact's development warnings (invalid hook calls, keys, nesting) and
    // the DevTools hook. Default: false.
    debug: true,
    // gatsby develop only: connects the page to the Preact DevTools browser extension (included in
    // debug). Default: true.
    devtools: true,
  }),
}
```

The production build loads neither. An unknown option or a value that is not `true`/`false` fails
the build with a list of the valid ones.

## How it works

| Where                               | What happens                                                                                                                                                                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser bundle (`build`, `develop`) | React specifiers are aliased to `preact/compat` (and its `client`, `server`, `jsx-runtime`, `scheduler` entries). Pages hydrate with Preact's `hydrate`.                                                                                                          |
| SSR bundle (`gatsby build`)         | The same aliases; Preact is bundled into `.cache/page-ssr/render-page.mjs`. Pages render with `preact-render-to-string`'s `renderToStringAsync`, which waits for everything that suspends.                                                                        |
| Dev SSR (`gatsby develop`)          | React imports in the modules Vite runs are rewritten to `preact/compat`, which Vite leaves to Node. Dependencies that Node loads itself get Preact through the renderer's Node hooks. So the server-rendered page and its dependencies share one Preact instance. |
| Fast Refresh (`gatsby develop`)     | goatly's React Refresh transform stays; the renderer serves its runtime (`/@react-refresh`) from [Prefresh](https://github.com/preactjs/prefresh), so an edited component keeps its state (and is remounted when its hooks change).                               |
| Node (`gatsby-node`, plugins)       | `require("react")`/`import "react"` resolve to `preact/compat` through the same module hooks (`Bun.plugin` on Bun).                                                                                                                                               |

- **`Head` works like in Gatsby 5.** Preact has no React 19 document metadata (hoisting of
  `<title>`, `<meta>` and `<link>`), so goatly uses its portal head mode: on the server the `Head`
  export is rendered on its own, with the same wrappers and contexts as the page, into `<head>` with
  `data-gatsby-head="true"` markers; in the browser it renders into a detached element inside the app
  tree (through a portal) and is synced into `document.head` before `onRouteUpdate`.
- **Suspense in static HTML.** `renderToStringAsync` writes the resolved content of a boundary in
  place, between Preact's `<!--$s-->` markers, and the browser hydrates it in place. A component
  that suspended is rendered again with the state of its ancestors, so a cache or query client
  created above it is kept.
- **Script and style text.** `preact-render-to-string` HTML-escapes the text children of `<script>`
  and `<style>` (`{JSON.stringify(data)}` in a JSON-LD script would come out as `{&quot;…`). The
  renderer writes them as source text, as React does.

## Differences to React

- **No concurrent rendering.** `startTransition`, `useTransition` and `useDeferredValue` exist, but
  Preact renders synchronously.
- **React 19 APIs that `preact/compat` does not have:** `useActionState`, `useOptimistic`,
  `useFormStatus`, form actions, `<Activity>`, `cache`, `preload()`/`preinit()` and the other
  resource hints, and the hoisting of `<title>`/`<meta>`/`<link>` that components render outside the
  `Head` export (render them in `Head`). `use`, `useId`, `useSyncExternalStore`,
  `useInsertionEffect`, `useEffectEvent` and `flushSync` work.
- **Hydration mismatches are not reported or fixed.** Preact keeps the server's attributes when they
  differ from the browser's first render, replaces differing text without a warning, and logs
  nothing. Render browser-only values (dates, `window`) in an effect, as with React.
- **Errors.** Error boundaries (`getDerivedStateFromError`, `componentDidCatch`) work. An error that
  no boundary catches while the page hydrates or first renders goes to `onUncaughtError` when a
  plugin implements it; there is no `onCaughtError` or `onRecoverableError`. An error inside a
  `<Suspense>` boundary fails the page in `gatsby build`, as in Gatsby.
- **A component that suspends on a promise it creates itself is rendered forever** (`use()` of a
  promise made during render): React replays such a component with the resolved value, Preact
  renders it again, which creates a new promise. The render is aborted after 30 s
  (`GOATLY_RENDER_TIMEOUT=<seconds>`, `0` turns it off) and the page fails with an explanation.
  Create the promise at module level or in a component above the boundary.
- **Effects run after the next frame.** Preact runs `useEffect` callbacks once the browser has
  painted the next frame (up to a frame later than React), and goatly's `onInitialClientRender` with
  them. A navigation that starts before the previous one's effects ran replaces its history entry,
  as a redirect from a page's effect does.
- **Context updates render in a later pass.** Preact re-renders the consumers of a context that
  changed after the component that provides it, not in the same pass. goatly restores the scroll
  position and calls `onRouteUpdate` from the component that renders the page (inside
  `wrapRootElement`, as Gatsby does), once the new page is in the document, and moves the focus to
  the new page after its effects, so navigations behave as with react-dom; code of the site that
  relies on React's order of effects across a context change may see a different order.
- **`React.version`** is the React version `preact/compat` implements (`19.0.0` with Preact 11).

## Benchmarks

goatly (commit `8649fc1`) with React 19 (react-dom 19.3.1), with TanStack Redact 0.3.1 through
[`@goatly/redact`](../goatly-redact) and with Preact 11.3.0 (preact-render-to-string 6.8.3) through
this package, with the same site files and content, on one 4-core / 15 GB Linux VM: Node 22.23,
Bun 1.4.4 and Chromium (Playwright). The site is [`examples/benchmark`](../../examples/benchmark):
Markdown posts (`gatsby-source-filesystem`, `gatsby-transformer-remark`) with a page query, `Head`
and a layout with `useStaticQuery` on every page; 1,000 posts for the JavaScript, browser and server
rendering numbers, 20,000 for the builds. The [Redact README](../goatly-redact/README.md#benchmarks)
has numbers from another run: compare the columns of one table, not numbers across the two READMEs.

**In short:** Preact ships 74% less JavaScript than React (Redact: 52% less), and pages hydrate about
a fifth faster with less than a third of React's script time, about as fast as with Redact. On
Node, the server renders a page about a fifth faster than with React. Whole builds take about as
long with all three renderers: they are dominated by the Markdown queries and file I/O.

### JavaScript

What a page loads on its first visit (its module script and modulepreloads), and all JavaScript of
the site:

|                                        | React 19 |  Redact |  Preact | Preact vs React |
| -------------------------------------- | -------: | ------: | ------: | --------------: |
| First load of `/` (list page), raw     | 248.1 kB | 98.2 kB | 50.2 kB |            −80% |
| First load of `/`, gzip                |  78.1 kB | 36.0 kB | 19.2 kB |            −75% |
| First load of `/`, brotli              |  67.7 kB | 32.6 kB | 17.5 kB |        **−74%** |
| First load of `/posts/post-1/`, brotli |  67.7 kB | 32.5 kB | 17.5 kB |        **−74%** |
| All JavaScript of the site, brotli     |  68.5 kB | 33.3 kB | 18.2 kB |        **−73%** |

Most of it is the framework: the site's own code and goatly's runtime are the same with all three.

### Browser

First load with an empty cache from `gatsby serve` on the same machine, Chromium with the CPU
throttled 4× (Lighthouse's mobile setting), median of 15 loads per page, median of three runs per
renderer that alternated. "Hydrated" is the time from the start of the navigation to
`onInitialClientRender`. Script and task times are Chromium's main-thread totals (`ScriptDuration`,
`TaskDuration`), read once the page is hydrated.

|                                                | React 19 |   Redact |   Preact | Preact vs React |
| ---------------------------------------------- | -------: | -------: | -------: | --------------: |
| `/`: hydrated                                  | 177.2 ms | 147.9 ms | 145.0 ms |        **−18%** |
| `/`: main-thread script time                   |  56.9 ms |  15.0 ms |  17.8 ms |        **−69%** |
| `/`: main-thread tasks                         | 172.7 ms | 150.7 ms | 143.2 ms |            −17% |
| `/posts/post-1/`: hydrated                     | 165.1 ms | 125.0 ms | 133.6 ms |        **−19%** |
| `/posts/post-1/`: main-thread script time      |  53.2 ms |  14.8 ms |  16.9 ms |        **−68%** |
| `/posts/post-1/`: main-thread tasks            | 160.2 ms | 138.6 ms | 131.0 ms |            −18% |
| Client-side navigation `/` → post (prefetched) |  68.2 ms |  67.9 ms |  66.2 ms |             −3% |

The navigation is timed from the click to `onRouteUpdate`, which goatly runs in the commit of the
new page (measured at commit `35c4dd7`, which moved it there from the page's effects; the other rows
at `8649fc1`).

### Server rendering

goatly's `renderPage` (page body, `Head` export and `html.js` document) from the built SSR bundle,
in one thread, without queries or file writes, with `NODE_ENV=production` like a build: 300 pages
(270 posts, 15 list and 15 tag pages), median of 25 rounds, median of five alternating runs per
renderer.

|                        | React 19 | Redact | Preact | Preact vs React |
| ---------------------- | -------: | -----: | -----: | --------------: |
| Node: ms per page      |    0.124 |  0.094 |  0.097 |            −22% |
| Node: pages per second |    8,065 | 10,638 | 10,309 |           1.28× |
| Bun: ms per page       |    0.101 |  0.102 | 0.129¹ |            +28% |
| Bun: pages per second  |    9,901 |  9,804 | 7,752¹ |           0.78× |

¹ Preact's runs on Bun fell into two groups, 0.091–0.097 and 0.129–0.143 ms per page, and the
median of five into the slower one; React's took 0.090–0.110 ms and Redact's 0.079–0.106 ms. Within
the noise of this machine, Bun renders these pages about as fast with all three.

The renderers alone (`renderer-bench.mjs`: a table of N elements, rendered with react-dom's and
Redact's `renderToPipeableStream` and with preact-render-to-string's `renderToStringAsync`, as
goatly renders pages; median of three runs, ms):

| elements | Node: React 19 | Node: Redact | Node: Preact | Bun: React 19 | Bun: Redact | Bun: Preact |
| -------: | -------------: | -----------: | -----------: | ------------: | ----------: | ----------: |
|       44 |          0.055 |        0.038 |        0.020 |         0.161 |       0.023 |       0.019 |
|      404 |          0.537 |        0.373 |        0.220 |         1.502 |       0.289 |       0.193 |
|    4,004 |           6.08 |         5.44 |         4.84 |          16.3 |        2.60 |        2.60 |
|   12,004 |           22.5 |         19.0 |         21.0 |          45.9 |        9.58 |        7.09 |
|   40,004 |           76.8 |         67.3 |         68.1 |             – |           – |           – |

On Node, Preact renders small pages two to three times faster than React, and large ones within
about 20% of React and Redact. On Bun, where React's server renderer is two to three times slower
than on Node, Preact and Redact are five to eight times faster than React. (The 40,004-element table
is left out on Bun, which ran out of memory on this VM.)

### Builds (21,022 pages)

20,000 posts (21,022 pages with the list and tag pages). Median wall time of three runs (cold
builds: one run) and peak memory (PSS) of the whole process tree; each step alternated between the
renderers. "Post template edited" changes the template's output (an attribute value), so every post
is rendered again from its existing page-data.

On Node:

|                                    | React 19 | Redact | Preact | Preact vs React | React PSS | Redact PSS | Preact PSS |
| ---------------------------------- | -------: | -----: | -----: | --------------: | --------: | ---------: | ---------: |
| Cold build (no `.cache`, `public`) |   37.1 s | 35.9 s | 35.3 s |             −5% |  1,537 MB |   1,549 MB |   1,611 MB |
| Warm build, nothing changed        |    3.5 s |  3.7 s |  3.5 s |             +1% |    551 MB |     617 MB |     556 MB |
| Warm build, one post edited        |    6.9 s |  6.9 s |  6.5 s |             −5% |    912 MB |     952 MB |     857 MB |
| Warm build, post template edited   |    5.5 s |  5.1 s |  5.2 s |             −5% |    787 MB |     776 MB |     780 MB |

On Bun (`bun --bun gatsby build`):

|                                    | React 19 | Redact | Preact | Preact vs React | React PSS | Redact PSS | Preact PSS |
| ---------------------------------- | -------: | -----: | -----: | --------------: | --------: | ---------: | ---------: |
| Cold build (no `.cache`, `public`) |   36.4 s | 35.6 s | 33.8 s |             −7% |  1,418 MB |   1,427 MB |   1,432 MB |
| Warm build, post template edited   |   5.6 s² |  4.8 s | 4.4 s² |            −21% |    541 MB |     638 MB |     550 MB |

² Noisy: Preact's runs took 4.36, 4.38 and 5.84 s, React's 5.13, 5.55 and 6.65 s.

The differences are mostly within the noise: a build spends its time running the page queries
(mostly `gatsby-transformer-remark` parsing Markdown) and reading and writing files, and rendering
is a small part of it. Peak memory is within −6% and +5% of React's.

### Reproduce

The scripts are in [`examples/benchmark`](../../examples/benchmark). Its gatsby-config renders
with react-dom, with this package when `RENDERER=preact` is set, and with `@goatly/redact` for
`RENDERER=redact`. In `examples/benchmark`, once per renderer (each build writes `public/`, so
restart `gatsby serve` in between):

```bash
node generate.mjs 1000 && FAST_HASH=1 RENDERER=preact npx gatsby build
node bundle-size.mjs public / /posts/post-1/            # JavaScript per page, raw/gzip/brotli
node ssr-bench.mjs --rounds 25 --pages 300 .             # renderPage of the SSR bundle (also: bun ssr-bench.mjs …)
npx gatsby serve -p 9401 &                               # browser timings: needs playwright and
node browser-bench.mjs --runs 15 --cpu 4 http://localhost:9401 / /posts/post-1/   # its Chromium

node generate.mjs 20000                                  # builds, with peak memory (Linux)
FAST_HASH=1 RENDERER=preact node measure.mjs -- node ../../packages/goatly/bin/goatly.js build
```

The renderer table: `NODE_ENV=production node renderer-bench.mjs` renders the same elements with
all three renderers, resolved from the site (with Bun: `ROWS=10,100,1000,3000 bun
renderer-bench.mjs`). For Playwright, see the Redact README's
[Reproduce](../goatly-redact/README.md#reproduce) section.
