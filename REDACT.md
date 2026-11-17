# little-gatsby with TanStack Redact

This branch of little-gatsby renders with **[TanStack Redact](https://github.com/TanStack/redact)**
instead of React. Redact is an alternative runtime for React apps: it implements React's API
(`react`, `react-dom`, `react-dom/client`, `react-dom/server`, the JSX runtime, hooks, context,
Suspense, portals, class components, …) with a smaller, synchronous renderer. There is no time
slicing or interruptible rendering.

Sites keep their React code. Every `react`, `react-dom`, `react/jsx-runtime`, `scheduler` and
`use-sync-external-store` import in the site, its Gatsby plugins and their npm dependencies resolves to
Redact: in the browser bundle, in the server-side rendering of `gatsby build`, and in `gatsby develop`.
React itself is not installed and never loaded.

- [Installation](#installation)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Differences to React](#differences-to-react)
- [Compatibility](#compatibility)
- [Benchmarks](#benchmarks)

## Installation

Requirements: Node.js ≥ 22.18 or Bun 1.4, and `@tanstack/redact` 0.3 (tested with 0.3.1).

### New site, or a Gatsby site

Install little-gatsby **as `gatsby`** together with Redact, instead of `react` and `react-dom`:

```bash
npm install gatsby@npm:little-gatsby @tanstack/redact
npm install --save-dev @types/react @types/react-dom   # TypeScript only: Redact implements React's API
```

Official Gatsby plugins declare a peer dependency on `gatsby@^5`, which little-gatsby's version
(0.1.0) does not satisfy, so with plugins in the site npm stops with `ERESOLVE`. Install with
`--legacy-peer-deps` (or put `legacy-peer-deps=true` into the site's `.npmrc`): npm then installs no
peers, so no `react` either. `--force` works too, but adds `react`/`react-dom` as peers of the
plugins (unused: every `react` import is Redact). pnpm only warns about the unmet peer.

```json
{
  "dependencies": {
    "gatsby": "npm:little-gatsby@^0.1.0",
    "@tanstack/redact": "^0.3.1"
  }
}
```

Then use the Gatsby CLI as usual:

```bash
npx gatsby develop   # dev server with SSR, HMR and Fast Refresh
npx gatsby build     # static site in public/
npx gatsby serve
```

Without the alias, install `little-gatsby` and `@tanstack/redact` and run the `little-gatsby` CLI
(npm then installs the real `gatsby` package for the plugins' peer dependency; it is not used).

### Moving a React site to Redact

1. `npm install @tanstack/redact`
2. `npm uninstall react react-dom` (optional: little-gatsby resolves `react` to Redact even when React
   is installed, for example because another package depends on it)
3. Keep `@types/react`/`@types/react-dom` for TypeScript.

No code changes: `import React, { useState } from "react"`, `import { createPortal } from "react-dom"`
and the automatic JSX runtime keep working.

### Notes

- Install `@tanstack/redact` as a direct dependency of the site. little-gatsby resolves Redact from
  the site first (falling back to its own peer dependency), for the browser bundle, the SSR bundle
  and `gatsby develop`, so all of them use the version the site chose.
- pnpm works with its default strict `node_modules`; npm Gatsby plugins that `import "react"` get
  Redact too.
- Bun: `bun --bun gatsby build` works like on Node. `bun --bun gatsby develop` works too, except for
  pages that use **ESM** packages that import `react` (react-redux, zustand, swr, jotai, …): Bun has
  no way for little-gatsby to redirect those imports, so such a page is not server-rendered in
  develop (it falls back to client rendering, with the error in the terminal). Run `gatsby develop`
  with Node for those sites; Bun builds are not affected.

## Configuration

Redact can leave out features a site does not use, which makes the browser bundle smaller. The
`redact` option in `gatsby-config` is passed to Redact's Vite plugin (browser bundle only):

```ts
// gatsby-config.ts
import type { GatsbyConfig } from "gatsby"

const config: GatsbyConfig = {
  redact: {
    // "full" (default): every stable React feature. "nano": everything off, opt in with `features`.
    preset: "full",
    // e.g. a site without class components, React.lazy and <Activity>:
    features: { classComponents: false, lazy: false, activity: false },
  },
}
export default config
```

Features: `activity`, `fragmentRefs`, `viewTransitions` (off in `full`), `suspense`, `memo`,
`forwardRef`, `lazy`, `classComponents`, plus `hydration`, `context` and `portal`, which little-gatsby
always turns on (it hydrates every page, and its router, static queries and `Head` sync use context and
a portal). An unknown preset or feature fails the build with a list of the valid ones.

A disabled feature degrades instead of failing: without `classComponents`, class components still
render but their lifecycle methods, `getDerivedStateFromProps`, `contextType` and error boundaries are
ignored; without `memo`, `React.memo` components re-render with their parent. **The server always
renders with every feature**, so only turn off features that no page uses, including your
dependencies. If a page uses a disabled feature, its server HTML and the browser's first render differ
and Redact re-renders the page in the browser. With `lazy: false` (or `"nano"` without `lazy`) a
`React.lazy` component that is not loaded yet throws while hydrating, and with `suspense: false` a
`<Suspense>` boundary leaves its server markers behind. `memo`, `forwardRef`, `fragmentRefs` and
`viewTransitions` do not change the markup.

## How it works

| Where                               | What happens                                                                                                                                                                                                                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser bundle (`build`, `develop`) | Redact's own Vite plugin (`@tanstack/redact/vite`): React specifiers are aliased to Redact, real React is kept out of dependency pre-bundling, and the `redact` feature selection applies.                                                                                                              |
| SSR bundle (`gatsby build`)         | React specifiers resolve to Redact's files, which are bundled into `.cache/page-ssr/render-page.mjs`. Pages are rendered with Redact's `renderToPipeableStream`.                                                                                                                                        |
| Dev SSR (`gatsby develop`)          | React imports in the modules Vite runs are rewritten to `@tanstack/redact`, which Vite leaves to Node. Dependencies that Node loads itself get Redact through little-gatsby's module hooks. So the server-rendered page and its dependencies share one Redact instance (one set of hooks and contexts). |
| Node (`gatsby-node`, plugins)       | `require("react")`/`import "react"` resolve to Redact through the same module hooks.                                                                                                                                                                                                                    |

Details that differ from the React version of little-gatsby:

- **`Head` works like in Gatsby 5.** Redact only moves `<title>`/`<meta>`/`<link>` into `<head>` when it
  renders the whole document, and little-gatsby renders into `<div id="___gatsby">`. So on the server
  the `Head` export is rendered on its own, with the same wrappers and contexts as the page, into
  `<head>` with `data-gatsby-head="true"` markers. In the browser it renders into a detached element
  inside the app tree and is synced into `document.head` in the same commit as the page (before
  `onRouteUpdate`). Scripts and styles of a `Head` export end up in `<head>` too.
- **Resources that Redact hoists** (stylesheets and styles with a `precedence`, `async` scripts,
  `preload()`/`preinit()` hints) are moved into `<head>`, where Redact's browser runtime adopts them.
- **Suspense in static HTML.** Redact streams a Suspense boundary that suspended out of order (fallback
  first, then the content in a hidden element with a script that moves it into place), even when
  everything resolved before the output is read. A static page should have its content in place, so
  little-gatsby does on the server what that script does in the browser: the HTML contains the resolved
  content with Redact's boundary markers, like React's `onAllReady` output, and hydrates in place.
  Redact retries only the boundary that suspended, with the state and contexts of its ancestors, so a
  cache or query client created in a component above the boundary (for example
  `useState(() => new QueryClient())`) is kept, as with React.
- An error inside a `<Suspense>` boundary fails the page, as in Gatsby.

## Differences to React

What behaves differently from the React 19 version of little-gatsby, and what to do about it:

- **No concurrent rendering.** Redact renders synchronously: `startTransition`, `useTransition` and
  `useDeferredValue` work, but there is no time slicing or interruptible rendering.
- **`<title>`, `<meta>` and `<link>` rendered by components stay where they are.** React 19 hoists
  them into `<head>` from anywhere in the tree; Redact only does that when it renders the whole
  document, which little-gatsby does not. They end up in `<body>`: `document.title` still works, but
  crawlers ignore a description or canonical link there. Use the `Head` export (Gatsby's API, which
  works as described above). react-helmet-async 3 is affected (it renders native tags when it sees
  React 19, and Redact reports React's version, 19.2.3); react-helmet-async 2 with a context per page
  works.
- **Suspending outside of a `<Suspense>` boundary starts the render over.** Without a boundary, Redact
  renders the whole page again after the promise resolves (up to 50 times), so state created during
  that render is new each time: a `useSuspenseQuery` whose `QueryClient` lives in component state
  never finishes, and the page fails with "renderToReadableStream exceeded 50 root suspension retries".
  Put a `<Suspense>` boundary between the component that owns the cache and the one that suspends, or
  create the client at module level. (React retries just the component that suspended.)
- **A component that suspends on a promise it creates itself is rendered forever.** React replays
  such a component with the resolved value; Redact renders it again, which creates a new promise. The
  render is aborted after 30 s (`LITTLE_GATSBY_RENDER_TIMEOUT=<seconds>`) and the page fails with an
  explanation. Create the promise at module level or in a component above the boundary.
- **`redact.features` only change the browser bundle** (see [Configuration](#configuration)): a page
  that uses a disabled feature is re-rendered in the browser.
- **HTML comments in the document shell are dropped.** Redact's `renderToStaticMarkup` removes every
  comment from its output. little-gatsby inserts the page markup afterwards, so the comments Redact's
  hydration needs survive, but comments in `html.js` and in components from `onRenderBody`/
  `onPreRenderHTML` (for example `<!-- Google Tag Manager -->` around a snippet) do not; the snippets
  themselves stay. In `<script>` text, Redact writes `<!--` as `<\!--` (the same string in JavaScript).
- **`useId` looks different** (`:R0` instead of React 19's `_R_0_`). Server and browser ids match, as
  before.
- **Bun develop with ESM React libraries** is limited, see [Notes](#notes).

## Compatibility

Tested with little-gatsby on Redact 0.3.1: production build, `gatsby serve` in Chromium (server HTML,
hydration without re-rendering, no console errors, interaction) and `gatsby develop` (dev SSR,
hydration, Fast Refresh).

**React libraries**

| Package                                                 | Result                                                                                                                                       |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| react-icons 5.7                                         | ✅                                                                                                                                           |
| @emotion/react 11.14, @emotion/styled 11.14             | ✅ styled, `css` prop (`@jsxImportSource` and `@jsx jsx` pragmas), `Global`, `ClassNames`; styles in the SSR HTML                            |
| styled-components 6.6 + gatsby-plugin-styled-components | ✅ in builds (styles in `<head>`). develop server-renders it with a CommonJS interop error and falls back to client rendering, as with React |
| @mui/material 9.5                                       | ✅ Button ripple, TextField, Switch, Select, Tooltip, Dialog with transitions                                                                |
| @radix-ui/react-dialog 1.3, react-tabs 1.2              | ✅ portals, ids stable across hydration                                                                                                      |
| @headlessui/react 2.2                                   | ✅ Dialog with transitions, Menu, Listbox, Combobox                                                                                          |
| motion / framer-motion 14.14                            | ✅ initial/animate, gestures, `AnimatePresence`, layout animations                                                                           |
| react-hook-form 7.92                                    | ✅ `register`, `Controller`, validation, submit                                                                                              |
| zustand 5.1                                             | ✅                                                                                                                                           |
| react-redux 9.3 + redux 5                               | ✅ (`Provider` in `wrapRootElement`)                                                                                                         |
| @tanstack/react-query 5.107                             | ✅ `useQuery` (with `initialData` on the server), `useSuspenseQuery` with a `<Suspense>` boundary                                            |
| @mdx-js/react 3.1, @mdx-js/rollup 3.1                   | ✅ `MDXProvider`; `.mdx` pages through the Vite plugin, with Fast Refresh                                                                    |
| react-intersection-observer 11                          | ✅                                                                                                                                           |
| react-helmet-async 3.1                                  | ⚠️ works, but its tags render in `<body>` (see [Differences](#differences-to-react)); use the `Head` export                                  |
| react-helmet-async 2.0                                  | ✅ with a context per page (keyed by pathname) in `gatsby-ssr`                                                                               |

The ✅ packages also build and hydrate with `redact: { preset: "nano" }` (little-gatsby keeps
`hydration`, `context` and `portal` on).

**Gatsby plugins**: gatsby-source-filesystem 5.16, gatsby-transformer-remark 6.16,
gatsby-plugin-sitemap 6.16, gatsby-plugin-google-gtag 5.16 (its CommonJS `gatsby-ssr` gets Redact too),
gatsby-plugin-styled-components 6.16, local plugins with `gatsby-ssr`/`gatsby-browser` files.

**Installs**: npm (alias and `little-gatsby`), pnpm 10 with strict `node_modules` (also when
`@tanstack/redact` is only little-gatsby's auto-installed peer), bun install, existing CommonJS Gatsby
sites, sites that also have `react` 18 or 19 installed (never loaded). Without `@tanstack/redact`,
`build` and `develop` stop with "little-gatsby renders with TanStack Redact instead of React. Install it
in the site: npm install @tanstack/redact".

**develop**: Fast Refresh keeps state for function components, `memo`, `forwardRef`, `React.lazy`,
portals, custom hooks and context providers; syntax and render errors recover after the fix without a
reload; markdown edits update pages and their `Head` in place; useId matches between dev SSR and
hydration; dependencies such as react-redux and emotion share the one Redact instance in dev SSR.

## Benchmarks

<!-- BENCHMARKS -->
