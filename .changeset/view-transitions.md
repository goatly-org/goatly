---
"goatly": minor
---

Animate client-side navigations with the View Transition API: with `viewTransitions: true` in gatsby-config, navigations to another page (`<Link>`, `navigate()`, back and forward) run in `document.startViewTransition`. The browser cross-fades the pages by default, and CSS (`view-transition-name`, `::view-transition-*`) changes the animation. Each transition has the type `forward` or `back`. A link to a fragment of the same page is not animated (unless its `viewTransition` is `true`), nor is back or forward that the browser animated itself (a swipe). `viewTransition` on a `<Link>`, `useLink()`, a `LinkProvider` or in the options of `navigate()` (also `navigate(-1)`) turns it on or off for that navigation and adds types (`{ types: ["slide"] }`). The new `onViewTransition` Browser API gets each transition before the browser captures the old page. The option is off by default; browsers without the API swap the page as before.
