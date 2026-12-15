---
"goatly": patch
---

`/404.html` (and `/500.html`) now follow `/404/` (and `/500/`) as in Gatsby. When a site's `onCreatePage` replaces the page, `/404.html` is copied again: before, it kept the first version of the page, for example without the MDX content that the site adds. When the page is deleted, `goatly build` now deletes its copy too, as `goatly develop` did. The same goes for the copies of the sections' 404 pages (`notFoundPages`).
