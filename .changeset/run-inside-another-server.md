---
"goatly": minor
---

Run inside another server (experimental): with `develop({ embedded })` the dev server answers a host's requests instead of listening itself, `build({ hosted: true })` builds the pages the host has none for, and `host` on `goatly/node` gives the host the site's data layer and its compile steps. It is what `@goatly/astro` (not published yet) builds on to migrate a site to Astro page by page.
