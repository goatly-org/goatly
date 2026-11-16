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

Without the alias, install `little-gatsby` and `@tanstack/redact` and run the `little-gatsby` CLI.

### Moving a React site to Redact

1. `npm install @tanstack/redact`
2. `npm uninstall react react-dom` (optional: little-gatsby resolves `react` to Redact even when React
   is installed, for example because another package depends on it)
3. Keep `@types/react`/`@types/react-dom` for TypeScript.

No code changes: `import React, { useState } from "react"`, `import { createPortal } from "react-dom"`
and the automatic JSX runtime keep working.

### Notes

- Install `@tanstack/redact` as a **direct dependency of the site** (not only through little-gatsby's
  peer dependency). little-gatsby resolves Redact from the site first, and `gatsby develop` relies on
  that to load one Redact instance for the site and the dependencies Vite leaves to Node.
- pnpm works with its default strict `node_modules`; npm Gatsby plugins that `import "react"` get
  Redact too.
- Bun: `bun --bun gatsby build` / `bun --bun gatsby develop`.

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
a portal). A disabled feature degrades instead of failing: for example without `classComponents`,
class components still render but lifecycle methods and error boundaries are ignored, and without
`memo`, `React.memo` components re-render with their parent. Check that a feature is unused (also by
your dependencies) before turning it off.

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
  little-gatsby renders a page that suspended again once the lazy components and cached promises it
  waited for have resolved (up to 10 times). The HTML then contains the resolved content, like React's
  `onAllReady` output. As with React, a component must cache what it suspends on (`React.lazy`, or
  `use()` with a promise that is not created during render).
- An error inside a `<Suspense>` boundary fails the page, as in Gatsby.

## Differences to React

<!-- COMPAT -->

## Compatibility

<!-- CHECKED -->

## Benchmarks

<!-- BENCHMARKS -->
