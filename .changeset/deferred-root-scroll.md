---
"goatly": patch
---

With a `wrapRootElement` that renders its children later (such as redux-persist's `PersistGate`), the first page now scrolls to its hash target, or back to its saved position after a reload, once it is rendered, like Gatsby. Before, the scroll ran before the page was there, so the page stayed at the top.
