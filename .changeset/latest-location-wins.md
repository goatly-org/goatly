---
"goatly": patch
---

Render the page of the current URL after fast back/forward navigations: when the page of an earlier location loaded after the current one's (back to a page that was not loaded yet, then forward again), it replaced the current page, and `onRouteUpdate` and `shouldUpdateScroll` got the wrong previous location.
