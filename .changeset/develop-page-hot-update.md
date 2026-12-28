---
"goatly": patch
---

Show edits of page files in develop on sites whose components import from `gatsby` and share a React context with `gatsby-browser`. Before, a hot update of a page loaded a second copy of goatly's browser runtime and of the site's modules that import it: the page lost its state, or failed with an error such as "useToast must be used within a ToastProvider" and did not show the edit.
