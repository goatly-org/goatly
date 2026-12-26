---
"goatly": minor
---

Client-only routes scale to large sites: the static pages that a `matchPath` such as `/docs/*` covers are no longer all listed in the app's JavaScript. A long list is split into small files in `public/page-data/match-paths/`, which the browser loads when it needs them. Adding a page no longer builds the HTML of every other page again on such sites. The API is unchanged. See [Client-only routes](https://github.com/goatly-org/goatly/blob/develop/docs/client-only-routes.md).
