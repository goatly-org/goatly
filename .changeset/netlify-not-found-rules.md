---
"goatly": minor
---

On Netlify, `gatsby-adapter-netlify` serves the 404 pages of `notFoundPages` without rules of your own. The catch-all `matchPath` that i18n plugins give these pages no longer answers unknown URLs with status 200.
