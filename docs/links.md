# Links

`<Link>` works like Gatsby's. This page describes when it prefetches pages, and the ways to change
one link or every link of a site.

- [Prefetching](#prefetching)
- [Customizing `Link`](#customizing-link)
  - [One link: `as` and `prefetch`](#one-link-as-and-prefetch)
  - [Your own link component: `useLink()`](#your-own-link-component-uselink)
  - [Every link: `<LinkProvider>`](#every-link-linkprovider)

## Prefetching

The `prefetch` option sets when links load the pages they lead to:

| `prefetch`             | When a link is visible                                         | On intent (hover, focus, or press) |
| ---------------------- | -------------------------------------------------------------- | ---------------------------------- |
| `"viewport"` (default) | Prefetches the page data, and the JS and CSS of its component. | Loads the whole page.              |
| `"intent"`             | Nothing.                                                       | Loads the whole page.              |
| `false`                | Nothing.                                                       | Nothing.                           |

Set it for the whole site:

```ts
// gatsby-config.ts
prefetch: "intent",
```

or for one link, which overrides the site's option:

```tsx
<Link to="/archive/" prefetch={false}>Archive</Link>
<Link to="/blog/" prefetch="viewport">Blog</Link>
```

`"intent"` fits sites whose page data is large, e.g. list pages that link to many Markdown posts.

The details:

- **Visible links** are prefetched four pages at a time, every 3 seconds, when the browser is idle
  (`<link rel=prefetch>`, so nothing runs). When the last visible link to a page scrolls out of
  view, the page is no longer prefetched, also while its page data is downloading.
- **Hover** counts when the pointer stays on a link for 50 ms. (Gatsby loads every link that the
  mouse passes over.) Focus is for the keyboard, and press for touch screens, which have no hover.
- **Visitors with Save-Data or a 2G connection** don't prefetch anything.
- `prefetchPathname()` and the Browser APIs `onPrefetchPathname`, `onPostPrefetchPathname`, and
  `disableCorePrefetching` work as in Gatsby, with every option.

## Customizing `Link`

A wrapper component can't reach the links of plugins and themes. goatly adds three ways to change
links:

| To change              | Use                                          |
| ---------------------- | -------------------------------------------- |
| one link               | the `as` and `prefetch` props                |
| the links you write    | your own component with the `useLink()` hook |
| every link of the site | `<LinkProvider>`                             |

### One link: `as` and `prefetch`

`as` renders another element or component than `<a>`:

```tsx
import { Link } from "gatsby"
import { Button } from "@mui/material"

;<Link to="/pricing/" as={Button} variant="contained" prefetch="intent">
  Pricing
</Link>
```

The component gets `href`, `aria-current`, `className` and `style` with the active ones, the
handlers `onClick`, `onMouseEnter`, `onMouseLeave`, `onFocus`, and `onPointerDown`, and the other
props of the `<Link>`, which are typed by the component's props.

`prefetch` overrides the site's option for this link. For `"viewport"`, the component has to forward
its `ref` to the DOM element.

### Your own link component: `useLink()`

The hook has all of `<Link>`'s behaviour without its markup: path prefix, `trailingSlash`, relative
paths, active state, prefetching, and client-side navigation (for plain left clicks without a
`target`). Spread `linkProps` on anything that renders an `<a>`, and use the state for your design:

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

|             |                                                                                                                                                                                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Takes**   | `to`, `state`, `replace`, `partiallyActive`, `prefetch`, [`viewTransition`](view-transitions.md#one-link-or-navigation), `target`, and the handlers to chain: `onClick`, `onMouseEnter`, `onMouseLeave`, `onFocus`, `onPointerDown`. A `ref` to merge is the second argument. |
| **Returns** | `linkProps`, `href`, `isActive`, `isCurrent`, `isPartiallyCurrent`, `isExternal`, `location`                                                                                                                                                                                  |

### Every link: `<LinkProvider>`

The provider sets defaults for `prefetch`, `viewTransition`, `activeClassName`, `activeStyle`, and `partiallyActive`,
or a `component` that renders every `<Link>` below it. A `<Link>` that this component renders is the
built-in one, so the component can wrap it. For example, to add a locale prefix:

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

- **Precedence:** a link's own props, then the nearest provider, then outer providers, then
  gatsby-config's `prefetch`.
- **Nesting:** an inner provider overrides the values it sets, e.g. `prefetch={false}` around a long
  list of links.
- `useLinkConfig()` returns the merged configuration.
- `navigate()` is not affected by `LinkProvider`.
