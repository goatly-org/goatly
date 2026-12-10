---
"goatly": patch
---

On a client-side navigation, restore the scroll position, scroll to the hash target and run `onRouteUpdate` once the new page has rendered, also with a renderer that renders it in a later pass than the root (such as Preact).
