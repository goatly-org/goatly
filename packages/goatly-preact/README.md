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
    "gatsby": "npm:goatly@^0.3.2",
    "@goatly/preact": "^0.3.2",
    "preact": "^11.3.0",
    "preact-render-to-string": "^6.8.4"
  },
  "overrides": {
    "gatsby": "$gatsby"
  }
}
```

`overrides` is for npm, as in [goatly's setup](../../README.md#drop-in-recommended) (official Gatsby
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
  `wrapRootElement`, as Gatsby does), once the new page is in the document, so navigations behave
  as with react-dom; code of the site that relies on React's order of effects across a context
  change may see a different order.
- **`React.version`** is the React version `preact/compat` implements (`19.0.0` with Preact 11).
