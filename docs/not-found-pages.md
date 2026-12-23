# Multiple 404 pages

Gatsby shows every unknown URL the same 404 page, `src/pages/404` (built as `/404.html`). With
`notFoundPages`, sections of the site get their own, e.g. one per language:

```ts
// gatsby-config.ts – src/pages/404.tsx (English), src/pages/de/404.tsx, src/pages/fr/404.tsx
const config: GatsbyConfig = {
  notFoundPages: ["/de", "/fr"], // the 404 page of a section is <section>/404/
  // or: section → its 404 page (any page, also one made with createPage)
  // notFoundPages: { "/de": "/de/404/", "/de-at": "/de/404/", "/fr": "/fr/introuvable/" },
}
```

- **Which page.** An unknown URL gets the 404 page of the longest section containing it, by whole
  path segments: `/de/a/b` is in `/de`, `/deutsch/x` and `/de-at/x` are not. All other unknown URLs
  get `/404.html`. Pages and client-only routes (`matchPath`) win. Sections are paths without
  `pathPrefix`.
- **Everywhere.** `develop` and `serve` answer with status 404 and the section's 404 page. In the
  browser, navigating to a missing page renders the section's 404 page; `location` and the `path`
  prop are the requested URL.
- **Build output.** The 404 page of a section is also built as `<section>/404.html` (next to
  `public/de/404/index.html`), the file static hosts look for. `.cache/not-found-pages.json` lists
  them (`{ "version": 1, "pages": [{ "prefix", "path", "source", "file" }] }`, longest prefix
  first), for `serve` and hosting plugins.
- **i18n plugins.** gatsby-plugin-react-i18next, gatsby-plugin-intl and gatsby-theme-i18n create
  `/de/404/` (with a catch-all `matchPath` such as `/de/*`) and `/de/404.html`: with them,
  `notFoundPages: ["/de", "/fr"]` is all it takes. The catch-all `matchPath` of a section's 404 page
  (also of `/de/404/` when the section is set to `/de/404.html`) is no client-only route then, so
  unknown URLs get status 404 instead of 200; the build warns about a `matchPath` that also matches
  URLs outside the page's sections. (Without the option, the build lists the sections that have a
  404 page; `notFoundPages: []` turns that off.)
- **Static hosts** serve `/404.html` for unknown URLs. For the sections' pages:
  - Cloudflare Pages and Workers static assets (`not_found_handling: "404-page"`) serve the nearest
    `404.html` up the path: nothing to do.
  - Netlify: `_redirects` rules such as `/de/*  /de/404.html  404`, the most specific section first
    (or `createRedirect({ fromPath: "/de/*", toPath: "/de/404.html", statusCode: 404 })` with
    gatsby-plugin-netlify). A client-only route inside a section needs a rule before it
    (`/de/app/*  /de/app/  200`).
  - nginx: `location /de/ { error_page 404 /de/404.html; }`; Apache: `ErrorDocument 404
    /de/404.html` in `static/de/.htaccess`; Vercel: `{ "handle": "filesystem" }, { "src":
    "/de/(.*)", "status": 404, "dest": "/de/404.html" }` in `routes`.
  - Hosts that only serve `/404.html` (GitHub Pages, S3, Firebase): the browser switches to the
    section's 404 page after loading.

  With `pathPrefix`, the rules include it (`/prefix/de/*`). gatsby-plugin-sitemap excludes only
  `/404` and `/404.html`: add `excludes: ["/**/404", "/**/404.html"]`.
