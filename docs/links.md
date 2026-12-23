# Links

## Prefetching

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

## Customizing `Link`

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

`prefetch` overrides the site's option for this link (see [Link prefetching](#prefetching)).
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
