---
"goatly": patch
---

Copy `/404/` to `/404.html` (and `/500/` to `/500.html`) again when a site's `onCreatePage` replaces the page, as Gatsby does. Before, `/404.html` kept the first version of the page, for example without the MDX content that the site adds.
