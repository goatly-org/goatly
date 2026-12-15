---
"goatly": patch
---

Fix source maps in develop for modules that more than one of goatly's transforms changes (e.g. a `.js` component with a static query): they pointed one line or more below the source line.
