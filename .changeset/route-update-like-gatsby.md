---
"goatly": minor
---

Run `onRouteUpdate` when Gatsby does: in the commit of the new page, after the page's layout effects and before its effects (`useEffect`), from inside `wrapRootElement`. It ran after the page's effects before. The scroll position is restored just before it, as before; `onInitialClientRender` still runs after the first page's effects. With a `wrapRootElement` that renders its children later (such as a `PersistGate`), the first page's `onRouteUpdate` now waits for them, as in Gatsby.
