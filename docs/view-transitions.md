# View transitions

With `viewTransitions: true`, the browser animates client-side navigations with the
[View Transition API](https://developer.mozilla.org/en-US/docs/Web/API/View_Transition_API). The
animations are CSS. [`examples/view-transitions`](../examples/view-transitions) is a small site that
uses all of this page.

- [Turn it on](#turn-it-on)
- [Styling](#styling)
- [Back and forward](#back-and-forward)
- [One link or navigation](#one-link-or-navigation)
- [Clicks during a transition](#clicks-during-a-transition)
- [Full page loads](#full-page-loads)
- [Good to know](#good-to-know)

## Turn it on

```ts
// gatsby-config.ts
export default {
  viewTransitions: true, // default: false
}
```

Every navigation to another page then runs in a view transition (`document.startViewTransition`):
`<Link>`, `navigate()`, back, and forward. The browser keeps the old page on screen until the new
one has rendered, then cross-fades from one to the other.

These navigations are not animated:

- A link to a fragment of the same page (`#section`), unless it has `viewTransition: true`.
- Back or forward that the browser already animated itself, such as a swipe gesture
  (`hasUAVisualTransition`).
- Navigations in browsers without the API, and in hidden tabs. The page is swapped as before.

## Styling

Elements with the same `view-transition-name` on the old and on the new page morph into each other,
for example a post's image in a list into the image on the post's page. Everything else
cross-fades.

```tsx
// in the list and on the post's page
<img src={post.image} style={{ viewTransitionName: `post-image-${post.slug}` }} />
```

A name must be unique on a page: the browser skips the transition when two elements share one. In
develop, goatly logs a warning when the browser skips a transition because of a mistake like
this, or because the new page took too long to render.

## Back and forward

Each transition has the type `forward` or `back`. `back` is a navigation to an earlier history
entry. CSS can tell them apart with `:active-view-transition-type()`, for example to slide the page
the other way on back:

```css
@keyframes slide-from-right {
  from {
    translate: 100% 0;
  }
}
@keyframes slide-to-left {
  to {
    translate: -100% 0;
  }
}
@keyframes slide-from-left {
  from {
    translate: -100% 0;
  }
}
@keyframes slide-to-right {
  to {
    translate: 100% 0;
  }
}

/* (the cross-fade stays for visitors who prefer reduced motion) */
@media (prefers-reduced-motion: no-preference) {
  html:active-view-transition-type(forward)::view-transition-old(root) {
    animation: 0.3s ease both slide-to-left;
  }
  html:active-view-transition-type(forward)::view-transition-new(root) {
    animation: 0.3s ease both slide-from-right;
  }
  html:active-view-transition-type(back)::view-transition-old(root) {
    animation: 0.3s ease both slide-to-right;
  }
  html:active-view-transition-type(back)::view-transition-new(root) {
    animation: 0.3s ease both slide-from-left;
  }
}
```

goatly does not turn the transitions off for `prefers-reduced-motion`. Put animations that move
things in `@media (prefers-reduced-motion: no-preference)`, as above.

## One link or navigation

`viewTransition` on a `<Link>`, in `useLink()`, and in the options of `navigate()` overrides the
site's option for that navigation. A [`<LinkProvider>`](links.md#every-link-linkprovider) sets it for
the links below it. The value is one of these:

| `viewTransition` | What it does                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------ |
| `true`           | A view transition, also when `viewTransitions` is off, and also for a fragment of the same page. |
| `false`          | No view transition.                                                                              |
| `{ types }`      | A view transition with these types next to the direction. `forward` or `back` replaces it.       |

```tsx
<Link to="/settings/" viewTransition={false}>Settings</Link>              {/* no animation */}
<Link to={next} viewTransition={{ types: ["slide"] }}>Next</Link>          {/* "slide" and "forward" */}
<Link to="/blog/" viewTransition={{ types: ["back"] }}>All posts</Link>    {/* animates like going back */}
```

```ts
navigate("/search/?q=goats", { viewTransition: true }) // also when viewTransitions is off
navigate(-1, { viewTransition: { types: ["close"] } }) // back, with "back" and "close"
```

## Clicks during a transition

While the animation runs, the browser draws the snapshots of the pages in its `::view-transition`
overlay, on top of the document. The overlay takes every click and tap, so a click on a link of the
new page does nothing until the animation ends. Keep the animations short (about 0.2 to 0.4
seconds), and users rarely notice.

`pointer-events: none` on the overlay alone does not change this (tested in Chrome 158). Clicks
reach the page only when the page itself is not part of the transition too:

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
without the cross-fade, and a click on the page reaches the new page right away. A click on the
snapshot of a named element is still taken until its animation ends.

## Full page loads

Navigations that load a new document are not client-side: plain `<a>` links, links with a `target`,
and the full page load that goatly falls back to, for example after a deploy. Browsers that support
cross-document view transitions animate those too when the site's CSS opts in:

```css
@view-transition {
  navigation: auto;
}
```

## Good to know

- The page and its code load before the transition starts, so the old page stays interactive while
  they load. `onPreRouteUpdate` and `onRouteUpdateDelayed` run then, as before.
- The browser captures the new page once it is rendered, scrolled (to the saved position, the hash
  target, or the top), and `onRouteUpdate` has run. In a transition, this scroll is instant, also
  with `scroll-behavior: smooth`: a smooth scroll would still be running when the browser captures
  the page.
- It works the same with react-dom 18 and 19, Preact, and Redact. goatly starts the transitions
  itself, without React's `<ViewTransition>` component.
- Browsers without the Navigation API (Safari before 26.2, Firefox before 147) tell back from
  forward by the history entries that goatly made. Going forward to an entry that another library
  pushed counts as `back` there.
