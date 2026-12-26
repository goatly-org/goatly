# @goatly/redact

Renders a [goatly](../goatly) site with **[TanStack Redact](https://github.com/TanStack/redact)**
instead of react-dom. Redact is an alternative runtime for React apps: it implements React's API
(`react`, `react-dom`, `react-dom/client`, `react-dom/server`, the JSX runtime, hooks, context,
Suspense, portals, class components, …) with a smaller, synchronous renderer. There is no time
slicing or interruptible rendering.

It is opt-in and experimental: goatly renders with react-dom 18 or 19 unless gatsby-config
names this renderer. Sites keep their React code. With the renderer on, every `react`, `react-dom`,
`react/jsx-runtime`, `scheduler` and `use-sync-external-store` import in the site, its Gatsby plugins
and their npm dependencies resolves to Redact: in the browser bundle, in the server-side rendering of
`gatsby build`, and in `gatsby develop`. React is not loaded.

```ts
// gatsby-config.ts
import { redact } from "@goatly/redact"

export default {
  renderer: redact(),
}
```

Remove the `renderer` option to render with react-dom again (`react` and `react-dom` must then be
installed).

- [Installation](#installation)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Differences to React](#differences-to-react)
- [Compatibility](#compatibility)
- [Benchmarks](#benchmarks)

## Installation

Requirements: goatly with the `renderer` option, Node.js 22 (≥ 22.22.3), 24 (≥ 24.11.1) or newer, or Bun 1.4, and
`@tanstack/redact` **0.5.1** exactly. This package patches Redact's published files (see
[Fixed by @goatly/redact](#fixed-by-goatlyredact)), and the patches are exact edits of
that version: with another version, a patch that no longer applies is skipped with a warning.

```bash
npm install --legacy-peer-deps gatsby@npm:goatly @goatly/redact @tanstack/redact@0.5.1
npm install --legacy-peer-deps --save-dev @types/react @types/react-dom   # TypeScript only
```

`--legacy-peer-deps`: official Gatsby plugins declare a peer dependency on `gatsby@^5`, which
goatly's version (0.5.0) does not satisfy, so with plugins in the site npm stops with
`ERESOLVE` (with react-dom too). goatly and many plugins also declare `react` and `react-dom`
as peers; with the flag npm installs no peers, so no `react` either. Put `legacy-peer-deps=true` into
the site's `.npmrc` to make it the default. `--force` works too, but adds `react`/`react-dom`
(unused: every `react` import is Redact). So does `"overrides": { "gatsby": "$gatsby" }` in
`package.json` instead of the flag, which keeps npm's peer dependency checks. pnpm only warns about
unmet peers; pnpm 11 and later also need `allowBuilds` for `msgpackr-extract` and `lmdb` (see
[goatly's setup](../../docs/installation.md#install-goatly-as-gatsby)).

```json
{
  "dependencies": {
    "gatsby": "npm:goatly@^0.5.0",
    "@goatly/redact": "^0.5.0",
    "@tanstack/redact": "0.5.1"
  }
}
```

Then add `renderer: redact()` to gatsby-config (see above) and use the Gatsby CLI as usual:

```bash
npx gatsby develop   # dev server with SSR, HMR and Fast Refresh
npx gatsby build     # static site in public/
npx gatsby serve
```

### Moving a React site to Redact

1. `npm install --legacy-peer-deps @goatly/redact @tanstack/redact@0.5.1`
2. Add `renderer: redact()` to gatsby-config.
3. `npm uninstall --legacy-peer-deps react react-dom` (optional: with the renderer on, `react`
   resolves to Redact even when React is installed, for example because another package depends on
   it).
4. Keep `@types/react`/`@types/react-dom` for TypeScript.

No code changes: `import React, { useState } from "react"`, `import { createPortal } from "react-dom"`
and the automatic JSX runtime keep working.

### Notes

- Install `@tanstack/redact` as a direct dependency of the site. The renderer resolves Redact from
  the site first (falling back to its own peer dependency), for the browser bundle, the SSR bundle
  and `gatsby develop`, so all of them use the version the site chose.
- pnpm works with its default strict `node_modules`; npm Gatsby plugins that `import "react"` get
  Redact too.
- Bun: `bun --bun gatsby build` and `bun --bun gatsby develop` work like on Node. ESM files Bun loads
  itself (dependencies Vite leaves to the runtime in develop, `gatsby-node` files) get Redact for
  `import "react"` through Bun's virtual modules (`Bun.plugin` with `build.module()`), also when
  real React is installed.

## Configuration

Redact can leave out features a site does not use, which makes the browser bundle smaller. The
options of `redact()` are passed to Redact's Vite plugin (browser bundle only):

```ts
// gatsby-config.ts
import { redact } from "@goatly/redact"

export default {
  renderer: redact({
    // "full" (default): every stable React feature. "nano": everything off, opt in with `features`.
    preset: "full",
    // e.g. a site without class components, React.lazy and <Activity>:
    features: { classComponents: false, lazy: false, activity: false },
  }),
}
```

Features: `activity`, `fragmentRefs`, `viewTransitions` (off in `full`), `suspense`, `memo`,
`forwardRef`, `lazy`, `classComponents`, plus `hydration`, `context` and `portal`, which are always
on (goatly hydrates every page, and its router, static queries and `Head` sync use context
and a portal). An unknown preset or feature fails the build with a list of the valid ones.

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

| Where                               | What happens                                                                                                                                                                                                                                                                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser bundle (`build`, `develop`) | Redact's own Vite plugin (`@tanstack/redact/vite`): React specifiers are aliased to Redact, real React is kept out of dependency pre-bundling, and the `redact` feature selection applies.                                                                                                           |
| SSR bundle (`gatsby build`)         | React specifiers resolve to Redact's files, which are bundled into `.cache/page-ssr/render-page.mjs`. Pages are rendered with Redact's `renderToPipeableStream`.                                                                                                                                     |
| Dev SSR (`gatsby develop`)          | React imports in the modules Vite runs are rewritten to `@tanstack/redact`, which Vite leaves to Node. Dependencies that Node loads itself get Redact through the renderer's Node hooks. So the server-rendered page and its dependencies share one Redact instance (one set of hooks and contexts). |
| Node (`gatsby-node`, plugins)       | `require("react")`/`import "react"` resolve to Redact through the same module hooks.                                                                                                                                                                                                                 |

Details that differ from rendering with react-dom:

- **`Head` works like in Gatsby 5.** On the server the `Head` export is rendered on its own, with
  the same wrappers and contexts as the page, into `<head>` with `data-gatsby-head="true"` markers.
  In the browser it renders into a detached element inside the app tree (through a portal) and is
  synced into `document.head` in the same commit as the page (before `onRouteUpdate`). Scripts and
  styles of a `Head` export end up in `<head>` too. `<title>`, `<meta>` and `<link>` that components
  render anywhere else go into `<head>` as with React 19 (see [Fixed by @goatly/redact](#fixed-by-goatlyredact)).
- **Resources that Redact hoists** (stylesheets and styles with a `precedence`, `async` scripts,
  `preload()`/`preinit()` hints) are moved into `<head>`, where Redact's browser runtime adopts them.
- **Suspense in static HTML.** Redact streams a Suspense boundary that suspended out of order
  (fallback first, then the content in a hidden element with a script that moves it into place),
  even when everything resolved before the output is read. A static page should have its content in
  place, so the renderer does on the server what that script does in the browser: the HTML contains
  the resolved content with Redact's boundary markers, like React's `onAllReady` output, and
  hydrates in place. Redact retries only the boundary that suspended, with the state and contexts of
  its ancestors, so a cache or query client created in a component above the boundary (for example
  `useState(() => new QueryClient())`) is kept, as with React.
- An error inside a `<Suspense>` boundary fails the page, as in Gatsby.

## Differences to React

### How rendering differs

What behaves differently from rendering with react-dom 19, and what to do about it:

- **No concurrent rendering.** Redact renders synchronously: `startTransition`, `useTransition` and
  `useDeferredValue` work, but there is no time slicing or interruptible rendering.
- **Suspending outside of a `<Suspense>` boundary starts the render over.** Without a boundary,
  Redact renders the whole page again after the promise resolves (up to 50 times), so state created
  during that render is new each time: a `useSuspenseQuery` whose `QueryClient` lives in component
  state never finishes, and the page fails with "renderToReadableStream exceeded 50 root suspension
  retries". Put a `<Suspense>` boundary between the component that owns the cache and the one that
  suspends, or create the client at module level. (React retries just the component that suspended.)
- **A component that suspends on a promise it creates itself is rendered forever.** React replays
  such a component with the resolved value; Redact renders it again, which creates a new promise.
  The render is aborted after 30 s (`GOATLY_RENDER_TIMEOUT=<seconds>`, `0` turns it off) and
  the page fails with an explanation. Create the promise at module level or in a component above the
  boundary.
- **`redact.features` only change the browser bundle** (see [Configuration](#configuration)): a page
  that uses a disabled feature is re-rendered in the browser.
- **A render–effect loop freezes the page.** An effect that sets state on every render (for example
  `useEffect(() => { if (error) onError(error) }, [error, onError])` where `onError` is a new
  function each time and sets state in the parent) keeps React busy in the background, but the page
  stays responsive. With Redact the tab hangs: `load` never fires and the page does not respond.
  Fix the loop (stable callbacks, or compare before setting state); the React version of the site
  has the same bug, it is only less visible.
- **Hydration mismatches** behave like React 19 with @goatly/redact's patch (see below), with two
  exceptions. A value that contains a `useId` id re-creates the DOM: an id that differs means the
  tree differs, and keeping the server's id would leave the client's pointing to nothing. And an
  element whose only child is text is not matched by its text content: server content made of
  elements inside it (`<b>x</b>`) re-creates the DOM, with or without `suppressHydrationWarning`.
  Re-created DOM loses text typed before hydration and undoes third-party changes such as embeds, so
  render browser-only values (dates, `window`) in an effect, as with React.
- **`<title>` with several children** (`<title>{page} | {site}</title>`) works: the static HTML
  has the joined text and hydration keeps it. React 19 writes an empty title and logs an error, so
  use a template string (``<title>{`${page} | ${site}`}</title>``) if the site may go back to React.

The renderer works around these differences of Redact's server renderer, so they do not affect
sites: it writes the page markup and the comments of `html.js`/`onRenderBody` content without
Redact's `renderToStaticMarkup` (which drops every HTML comment; only comments that look exactly
like Redact's own markers, such as `<!-- -->`, are dropped from that content), and renders the
Suspense boundaries a `replaceRenderer` plugin leaves pending (Redact's `renderToString`) in the
browser.

### Fixed by @goatly/redact

@goatly/redact patches Redact where Redact differs from React in ways sites would hit. The patches
are exact edits of Redact's published files, applied wherever Redact is loaded – by Vite (browser
bundle, SSR bundle, develop), by Node's module hooks (develop's server rendering, Node code) and by
Bun's loader – like Redact's own Vite plugin rewrites its runtime for React 18. Each patch checks
that the code it changes is exactly what it expects; with a Redact version where that code has
changed, it is skipped and the build warns which fix is missing (`TanStack Redact <version>:
@goatly/redact could not apply its fix "…"`). Fixes whose server and browser halves only work
together (class components' `componentWillMount`, document metadata, `useId`) are applied all or
none, so a new Redact version never gets static HTML that its browser half cannot hydrate. A linked or
workspace checkout of Redact (`link:`) is patched too, and in `develop` the source maps of patched
files point to the right lines of Redact's sources. They are in
[`src/redact-patches.ts`](src/redact-patches.ts) and
[`src/redact-patches/`](src/redact-patches), and each was tested
against the same pages built with the React 19 version (static HTML, hydration, client navigation,
`develop`). Together they add 3.9 kB (brotli) to the browser bundle, most of it for events in
portals (see [JavaScript](#javascript)).

| Area                   | Redact 0.5.1 alone                                                                                                                                                                                                                                                                                                                                                       | With @goatly/redact's patch (like React)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `javascript:` URLs     | Written as they are in `href`, `src`, `action`, `formAction`, `xlinkHref`, `<object data>`.                                                                                                                                                                                                                                                                              | Replaced with a URL that throws, on the server, in the browser and in hydration.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| SVG attributes         | Only `fill*`/`stroke*`/`clip*` props hyphenated; `stopColor`, `fontSize`, `textAnchor`, `xlinkHref`, … written in camelCase, which browsers ignore.                                                                                                                                                                                                                      | React's names (`stop-color`, `font-size`, `text-anchor`, `xlink:href` with its namespace; `clipPathUnits` stays camelCase).                                                                                                                                                                                                                                                                                                                                                                                        |
| Empty style values     | Empty values are written as `prop:;` on the server.                                                                                                                                                                                                                                                                                                                      | Empty and boolean values left out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `<!--` in `<script>`   | Written as `<\!--`, which breaks inline scripts and JSON-LD, and makes page scripts re-create the page when they hydrate.                                                                                                                                                                                                                                                | Written as it is (escaped only in text that also contains `<script`, where the HTML parser needs it).                                                                                                                                                                                                                                                                                                                                                                                                              |
| Inline `<script>`      | A `<script>` element Redact creates in the browser (client navigation, re-created DOM) runs.                                                                                                                                                                                                                                                                             | It does not run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Controlled form fields | When `onChange` rejects a change (an input mask, a maximum length, a locked field), the field keeps what the user typed until the component renders again.                                                                                                                                                                                                               | Put back to its `value`/`checked` after the event, for inputs, textareas, selects (also `multiple`) and whole radio groups, also in portals and iframes. Accepted typing keeps its caret.                                                                                                                                                                                                                                                                                                                          |
| Class components       | `componentWillMount`, `componentWillReceiveProps` and `componentWillUpdate` (also `UNSAFE_`) are never called, so react-helmet 6 renders nothing. `shouldComponentUpdate` gets the next state as `this.state`, so a typical check never lets an update through. `PureComponent` re-renders with equal props and state, and `forceUpdate()` asks `shouldComponentUpdate`. | The legacy lifecycles run on the server and in the browser, and `setState` in them goes into the next render (a function passed to it gets the instance as `this`). `this.props`/`this.state` are the current ones. `PureComponent` skips equal props and state, and `forceUpdate()` skips the check.                                                                                                                                                                                                              |
| Hydration mismatches   | Any difference in an attribute, `style`, `dangerouslySetInnerHTML` or text re-creates the page's DOM. `suppressHydrationWarning` only covers attributes, and is written as an attribute on elements created in the browser.                                                                                                                                              | Attribute, `className`, `style` and `dangerouslySetInnerHTML` differences keep the server's DOM and values (reported in development). `suppressHydrationWarning` also keeps the server's text, and text that differs only in line endings matches. Other text and structural differences re-create the DOM.                                                                                                                                                                                                        |
| Events in portals      | Events inside `createPortal` content follow the DOM. A parent's `onClick` never sees clicks inside the portal, so a click in a Radix popover inside a Radix dialog closes the dialog.                                                                                                                                                                                    | They go through the React tree in React's order: capture and bubbling, nested portals, focus, keyboard and pointer events, enter/leave. `stopPropagation` works across the portal.                                                                                                                                                                                                                                                                                                                                 |
| Effect order           | `useEffect` and `useInsertionEffect` run parent before child. Components updated in the same event run their effects in the order they re-rendered.                                                                                                                                                                                                                      | Child before parent. Siblings, and components updated together, run in tree order.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Document metadata      | `<title>`, `<meta>` and `<link>` rendered by components (also react-helmet-async 3's) stay in `<body>`, where crawlers ignore a description or canonical link.                                                                                                                                                                                                           | Moved into `<head>`: in the static HTML (also from Suspense boundaries and `replaceRenderer`; not from a fallback), adopted on hydration, added and removed on navigation and with Fast Refresh. Hydration adopts only the component's own element, matched like React (a `<meta>` by name and content), never `html.js`'s or a plugin's that shares its name; on navigation they are added next to the page's own. Left in place like React with `itemProp`, inside `<svg>` or `<noscript>`, and for stylesheets. |
| `useId`                | Counted in render order (`:R0`, `:R1`, …). One call the browser makes and the server does not (motion's `layout` and `drag`, a hook behind an `isBrowser` check) or Suspense content that arrives in another order shifts every later id, and the first shifted id in an attribute re-creates the page.                                                                  | Ids follow the tree, as React 19's do, in React's form (`_R_1_`, `_R_5bH1_`). Calls only in the browser, and Suspense content in any order, no longer move the ids of other components.                                                                                                                                                                                                                                                                                                                            |

### Gaps in Redact 0.5.1

These remain. They were found by testing goatly sites against react-dom:

| Area                        | What happens with Redact 0.5.1                                                                                                                                                                                                                          | What to do                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `onChange` on a form        | An `onChange` on an element that is not a field (a `<form>`, a `<fieldset>`) is called on the native `change` event, which text fields fire when they lose focus. React calls it on every keystroke.                                                    | Put `onChange` on the fields.                                            |
| `<noscript>` with elements  | Makes Redact re-create the page when it hydrates: the browser parses its content as text, and React does not hydrate it.                                                                                                                                | Use `dangerouslySetInnerHTML`, or render it in `html.js`/`onRenderBody`. |
| `setState` in a constructor | Throws. React warns and ignores it.                                                                                                                                                                                                                     | Assign `this.state`.                                                     |
| Metadata in portals         | `<title>`, `<meta>` and `<link>` inside `createPortal` content stay in the portal; React 19 hoists them. goatly's `Head` sync relies on this.                                                                                                           | Render them outside the portal, or in `Head`.                            |
| Non-bubbling events         | `onLoad`, `onError`, `onToggle` and media events of an ancestor are not called for its descendants' events (React calls them, its tree bubbles them); only capture handlers are, also across portals. Custom event names follow the DOM across portals. | Put the handler on the element.                                          |
| Cleanup order               | When one update removes components and changes the effect dependencies of others, the removed ones clean up first. React cleans up in tree order.                                                                                                       | Rarely matters.                                                          |

## Compatibility

Tested with goatly on Redact 0.3.1: production build, `gatsby serve` in Chromium (server HTML,
hydration without re-rendering, no console errors, interaction) and `gatsby develop` (dev SSR,
hydration, Fast Refresh).

With Redact 0.5.1, this package's tests pass (they cover the same on its own test site), and Radix,
Headless UI, MUI, Emotion, styled-components, motion, react-hook-form, zustand, react-redux and React
Query were checked again, rendered in the browser and compared with React. The other packages below
were not.

**React libraries**

| Package                                                 | Result                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| react-icons 5.7                                         | ✅                                                                                                                       |
| @emotion/react 11.14, @emotion/styled 11.14             | ✅ styled, `css` prop (`@jsxImportSource` and `@jsx jsx` pragmas), `Global`, `ClassNames`; styles in the SSR HTML        |
| styled-components 6.6 + gatsby-plugin-styled-components | ✅ styles in `<head>`, in builds and in develop's server rendering                                                       |
| @mui/material 9.5                                       | ✅ Button ripple, TextField, Switch, Select, Tooltip, Dialog with transitions                                            |
| @radix-ui/react-dialog 1.3, react-tabs 1.2              | ✅ portals, ids stable across hydration; a `@radix-ui/react-popover` inside a dialog keeps it open                       |
| @headlessui/react 2.2                                   | ✅ Dialog with transitions, Menu, Listbox, Combobox, Switch                                                              |
| motion / framer-motion 14.14                            | ✅ initial/animate, gestures, `AnimatePresence`, layout animations                                                       |
| react-hook-form 7.92                                    | ✅ `register`, `Controller`, validation, submit                                                                          |
| zustand 5.1                                             | ✅                                                                                                                       |
| react-redux 9.3 + redux 5                               | ✅ (`Provider` in `wrapRootElement`)                                                                                     |
| @tanstack/react-query 5.107                             | ✅ `useQuery` (with `initialData` on the server), `useSuspenseQuery` with a `<Suspense>` boundary                        |
| @mdx-js/react 3.1, @mdx-js/rollup 3.1                   | ✅ `MDXProvider`; `.mdx` pages through the Vite plugin, with Fast Refresh                                                |
| react-intersection-observer 11                          | ✅                                                                                                                       |
| react-helmet-async 3.1                                  | ✅ its tags go into `<head>` (static HTML, hydration, client navigation), like with React 19                             |
| react-helmet-async 2.0                                  | ✅ with a context per page (keyed by pathname) in `gatsby-ssr`                                                           |
| react-helmet 6.1 + gatsby-plugin-react-helmet 6.16      | ✅ each page's title and meta tags in `<head>` (a 40-page build checked), `document.title` on client navigation, dev SSR |
| react-number-format 5.4                                 | ✅ `NumericFormat`, `PatternFormat`                                                                                      |

The ✅ packages also build and hydrate with `redact({ preset: "nano" })` (the renderer keeps
`hydration`, `context` and `portal` on).

**Gatsby APIs** (same behaviour as the React version): `Link` (active class/style, `getProps`,
state, ref), `navigate`, prefetching on hover and in the viewport, scroll restoration and hash links
(`shouldUpdateScroll`, `useScrollRestoration`), the order of the browser APIs, `wrapRootElement`/
`wrapPageElement` (state kept across navigation), `replaceHydrateFunction` with `createRoot` or
`hydrateRoot`, `onCaughtError`/`onUncaughtError`, `replaceRenderer` with `renderToString`,
`onRenderBody`/`onPreRenderHTML`,
`StaticQuery`/`useStaticQuery`, client-only routes with `@reach/router` (`Router`, `Redirect`,
hooks), 404 pages, `<Script>` (all strategies, `onLoad`/`onError`, once per session), `pathPrefix`,
`trailingSlash`, collection pages and browser redirects. React features: error boundaries, class
components (`contextType`, `getDerivedStateFromError`, `getSnapshotBeforeUpdate`, legacy
`componentWill*` lifecycles, `PureComponent`, `forceUpdate`), StrictMode, portals (events through the
React tree), controlled and uncontrolled form fields, the order of effects and layout effects,
`memo`/`forwardRef`/ `useImperativeHandle`, context (incl. `<Context value>` and `use(Context)`),
transitions, `useSyncExternalStore` during hydration, `React.lazy` with or without a boundary,
`use()` with cached promises, errors and rejected promises (the page fails, as with React), escaping
of text and attributes, boolean/`data-`/`aria-` attributes, style objects, adjacent text nodes, and
`dangerouslySetInnerHTML` with comments (byte-identical to React).

**Gatsby plugins**: gatsby-source-filesystem 5.16, gatsby-transformer-remark 6.16,
gatsby-plugin-sitemap 6.16, gatsby-plugin-google-gtag 5.16 (its CommonJS `gatsby-ssr` gets Redact
too), gatsby-plugin-styled-components 6.16, local plugins with `gatsby-ssr`/`gatsby-browser` files.

**Installs**: npm (alias and `goatly`), pnpm 10 with strict `node_modules` (also when
`@tanstack/redact` is only the renderer's auto-installed peer), bun install, existing CommonJS
Gatsby sites, sites that also have `react` 18 or 19 installed (never loaded). Without
`@tanstack/redact`, `build` and `develop` stop with "The renderer @goatly/redact renders with
TanStack Redact: install it in the site (npm install @tanstack/redact@0.5.1)".

**develop**: Fast Refresh keeps state for function components, `memo`, `forwardRef`, `React.lazy`,
portals, custom hooks and context providers; syntax and render errors recover after the fix without a
reload; markdown edits update pages and their `Head` in place; useId matches between dev SSR and
hydration; dependencies such as react-redux and emotion share the one Redact instance in dev SSR.

## Benchmarks

goatly with React 19 (commit `398dab6`, react/react-dom 19.3.1) and with TanStack Redact 0.3.1,
with the same site files and content, on the same 4-core / 15 GB Linux VM with nothing else running:
Node 22.23, Bun 1.4.4 and Chromium (Playwright). The site is
[`examples/benchmark`](../../examples/benchmark): Markdown posts (`gatsby-source-filesystem`,
`gatsby-transformer-remark`) with a page query, `Head` and a layout with `useStaticQuery` on every
page.

Where the numbers come from: they were measured with the patches and their review fixes, before
Redact became this package, on the branch that rendered with Redact inside goatly (commit
`960d016`). The rendering code and the patches are the same in this package; the
[Reproduce](#reproduce) steps measure both renderers with one checkout.

Redact 0.5.0 (0.5.1 changes neither client-side updates nor the size) was compared with 0.3.1 on
this site with 1,000 posts, in three alternating runs: the JavaScript has the same size (32.6 kB
brotli for the first load of `/` with either), and server rendering and hydration are the same
within the noise. What changed is client-side updates: a component whose parent re-renders with the
same JSX (`children` passed through) is skipped, as in React. Ten updates of a wrapper around 2,000
such components take 4.4 ms instead of 17.8 ms, ten changes of a context that one component among
2,000 reads take 4.4 ms instead of 18.1 ms. Updating every tenth row of a 2,000-row table takes 2.5
ms instead of 1.8 ms.

**In short:** Redact ships 54% less JavaScript (@goatly/redact's patches included), and pages hydrate
about a quarter faster with a quarter of the script time. On the server, Redact renders a page 19%
faster on Node and 2.5× faster on Bun. Whole builds change little (−5% to +4% on Node), because they
are dominated by Markdown queries and file I/O; re-rendering all pages after a template change is 19%
faster on Bun. Both versions render a worker's pages one at a time (see
[render-worker.ts](../goatly/src/node/build/render-worker.ts)).

### JavaScript

What a page loads on its first visit (its module script and modulepreloads), and all JavaScript of
the site:

|                                | React 19 raw |    gzip |  brotli | Redact raw |    gzip |  brotli | brotli change |
| ------------------------------ | -----------: | ------: | ------: | ---------: | ------: | ------: | ------------: |
| First load of `/` (list page)  |     239.2 kB | 75.6 kB | 65.3 kB |    89.5 kB | 33.5 kB | 30.2 kB |      **−54%** |
| First load of `/posts/post-1/` |     239.2 kB | 75.6 kB | 65.2 kB |    89.5 kB | 33.5 kB | 30.2 kB |      **−54%** |
| All JavaScript of the site     |     240.7 kB | 76.5 kB | 66.0 kB |    90.8 kB | 34.4 kB | 30.9 kB |      **−53%** |

Most of it is the framework: the site's own code and goatly's runtime are the same in both.
3.9 kB (brotli) of Redact's share are @goatly/redact's [patches](#fixed-by-goatlyredact) (without
them: 76.3 kB raw, 29.0 kB gzip, 26.3 kB brotli, −60%). The largest ones, measured per file
(minified, brotli): events in portals 1.8 kB, `reconcile.js` (controlled fields, effect order,
metadata) 0.9 kB, hydration 0.7 kB, attribute names and `javascript:` URLs 0.7 kB, class components
0.5 kB. `redact({ preset: "nano", features: { forwardRef: true } })` (Gatsby's `Link` forwards refs)
makes it smaller: the first load of `/` is then 72.3 kB raw, 27.8 kB gzip, 25.1 kB brotli (−62%
against React), and the pages hydrate and navigate without errors.

### Browser

First load with an empty cache from `gatsby serve` on the same machine, Chromium with the CPU
throttled 4× (Lighthouse's mobile setting), median of 15 loads per page, median of three runs per
version that alternated. "Hydrated" is the time from the start of the navigation to
`onInitialClientRender`. Script and task times are Chromium's main-thread totals (`ScriptDuration`,
`TaskDuration`), read once the page is loaded and hydrated, so they include a little work after
hydration.

|                                                | React 19 |   Redact |   change |
| ---------------------------------------------- | -------: | -------: | -------: |
| `/`: hydrated                                  | 209.4 ms | 161.2 ms | **−23%** |
| `/`: main-thread script time                   | 100.6 ms |  28.4 ms | **−72%** |
| `/`: main-thread tasks                         | 204.8 ms | 173.6 ms |     −15% |
| `/posts/post-1/`: hydrated                     | 217.8 ms | 158.4 ms | **−27%** |
| `/posts/post-1/`: main-thread script time      | 102.9 ms |  25.9 ms | **−75%** |
| `/posts/post-1/`: main-thread tasks            | 216.9 ms | 158.3 ms |     −27% |
| Client-side navigation `/` → post (prefetched) |  56.9 ms |  52.5 ms |      −8% |

The patches cost little of this: in the same alternating runs, Redact without them hydrated `/` in
154.5 ms (script 25.0 ms) and `/posts/post-1/` in 153.8 ms (script 24.0 ms), about 4% faster.

### Server rendering

goatly's `renderPage` (page body, `Head` export and `html.js` document) from the built SSR
bundle, in one thread, without queries or file writes, with `NODE_ENV=production` like a build: 300
pages (270 posts, 15 list and 15 tag pages), median of 7 rounds, median of three alternating runs per
version.

|                        | React 19 | Redact |   change |
| ---------------------- | -------: | -----: | -------: |
| Node: ms per page      |    0.146 |  0.118 |     −19% |
| Node: pages per second |    6,849 |  8,475 |    1.24× |
| Bun: ms per page       |    0.190 |  0.077 | **−59%** |
| Bun: pages per second  |    5,263 | 12,987 | **2.5×** |

The renderers alone (`renderer-bench.mjs`: a table of N elements rendered with each renderer's
`renderToPipeableStream`, median; Redact's published files, without @goatly/redact's patches, which
the page numbers above include):

| elements | Node: React 19 | Node: Redact |  Node | Bun: React 19 | Bun: Redact |   Bun |
| -------: | -------------: | -----------: | ----: | ------------: | ----------: | ----: |
|       44 |       0.061 ms |     0.041 ms | 1.48× |      0.159 ms |    0.024 ms | 6.70× |
|      404 |       0.593 ms |     0.401 ms | 1.48× |      1.715 ms |    0.307 ms | 5.58× |
|    4,004 |        7.21 ms |      6.38 ms | 1.13× |       17.1 ms |      8.3 ms | 2.07× |
|   12,004 |        22.4 ms |      20.0 ms | 1.12× |       50.3 ms |     10.3 ms | 4.89× |
|   40,004 |        78.2 ms |      79.7 ms | 0.98× |      238.9 ms |     31.2 ms | 7.66× |

(× = how many times faster Redact is.) On Node, Redact's lead shrinks with the size of the page and is
gone for very large pages. On Bun, React's server renderer is two to three times slower than on Node,
and Redact is several times faster than React at every size.

### Builds (21,022 pages)

20,000 posts (21,022 pages with the list and tag pages), as in goatly's
[main benchmark](../../docs/benchmarks.md#the-markdown-site). Median wall time with the range of the runs, and peak memory
(PSS) of the whole process tree. Each version's first cold build and its warm builds ran back to back;
the second cold builds and the 4th and 5th one-post builds on Bun alternated between the versions.

On Node:

|                                    |           React 19 |             Redact | change | React PSS | Redact PSS |
| ---------------------------------- | -----------------: | -----------------: | -----: | --------: | ---------: |
| Cold build (no `.cache`, `public`) | 37.1 s (36.8–37.4) | 35.1 s (34.8–35.4) |    −5% |  1,727 MB |   1,704 MB |
| Warm build, nothing changed        |    4.8 s (4.7–4.9) |    4.3 s (4.3–4.5) |   −10% |    750 MB |     780 MB |
| Warm build, one post edited        |    7.2 s (6.9–7.7) |    7.5 s (6.9–7.8) |   +4%¹ |    798 MB |     833 MB |
| Warm build, post template edited   |    8.9 s (8.8–9.0) |    9.2 s (9.2–9.3) |   +3%² |    896 MB |     950 MB |

On Bun (`bun --bun gatsby build`):

|                                    |           React 19 |             Redact |   change | React PSS | Redact PSS |
| ---------------------------------- | -----------------: | -----------------: | -------: | --------: | ---------: |
| Cold build (no `.cache`, `public`) | 34.2 s (33.8–34.7) | 32.1 s (30.9–33.2) |      −6% |  1,808 MB |   1,812 MB |
| Warm build, nothing changed        |    3.5 s (3.4–3.6) |    3.5 s (3.4–3.5) |      ±0% |    697 MB |     734 MB |
| Warm build, one post edited        |    5.2 s (4.8–6.1) |    5.4 s (4.7–5.8) |     +5%³ |    756 MB |     871 MB |
| Warm build, post template edited   |    6.3 s (6.1–6.4) |    5.1 s (4.8–5.2) | **−19%** |    819 MB |     841 MB |

¹ Within the noise: the runs of both versions span 6.9 to 7.8 s.
² The Redact runs followed the React runs. Three more runs that alternated between React, Redact and
Redact without @goatly/redact's patches (after another cold build of each) gave medians of 9.5, 9.1
and 9.1 s: within the noise, and the patches do not slow builds.
³ Within the noise: the first three runs of each version favoured React, the two later alternating
runs favoured Redact (4.71 and 5.80 s against 6.11 and 5.97 s).

Where the time goes: a cold build spends about 27–30 s running the 21,022 page queries, mostly
`gatsby-transformer-remark` parsing Markdown, and the HTML of each page is rendered by the same
workers in between (9–10 s of worker time with Redact); reading page-data and writing 21,022 HTML
files is a large part of the rest. Rendering is 19% faster on Node, a few percent of a build at most.
The template edit re-renders every page from its existing page-data without queries: on Bun, where
Redact renders 2.5× faster, that build is 19% faster. Peak memory is within −1% and +6% of React's,
except one-post builds on Bun (+15%).

### Reproduce

The scripts are in [`examples/benchmark`](../../examples/benchmark). Its gatsby-config renders with
react-dom, and with this package when `RENDERER=redact` is set (`REDACT_PRESET=nano` for the nano
preset). In `examples/benchmark`, once with and once without `RENDERER=redact` (both write `public/`,
so restart `gatsby serve` in between):

```bash
node generate.mjs 1000 && FAST_HASH=1 RENDERER=redact npx gatsby build
node bundle-size.mjs public / /posts/post-1/            # JavaScript per page, raw/gzip/brotli
node ssr-bench.mjs --rounds 7 --pages 300 .              # renderPage of the SSR bundle (also: bun ssr-bench.mjs …)
npx gatsby serve -p 9401 &                               # browser timings: needs playwright and
node browser-bench.mjs --runs 15 --cpu 4 http://localhost:9401 / /posts/post-1/   # its Chromium

node generate.mjs 20000                                  # builds, with peak memory (Linux)
FAST_HASH=1 node measure.mjs -- node ../../packages/goatly/bin/goatly.js build
```

`browser-bench.mjs` loads Playwright with `require("playwright")`: install it where Node finds it
(`npm install -g playwright` with `NODE_PATH` set to the global modules, or into the site) and run
`npx playwright install chromium`. It reads the `performance.mark`s that this site's
`gatsby-browser.js` sets in `onInitialClientRender` and `onRouteUpdate`. The renderer table:
`NODE_ENV=production node renderer-bench.mjs` (and with `bun`): it renders the same elements with
react-dom/server and with Redact's server renderer, both resolved from the site.
