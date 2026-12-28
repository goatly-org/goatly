# Multiple 404 pages

Gatsby shows every unknown URL the same 404 page, `src/pages/404` (built as `/404.html`). With the
`notFoundPages` option, sections of the site get their own, e.g. one per language.

- [Set it up](#set-it-up)
- [Which page a URL gets](#which-page-a-url-gets)
- [Build output](#build-output)
- [With i18n plugins](#with-i18n-plugins)
- [Set up your host](#set-up-your-host)

## Set it up

Create a 404 page in each section, e.g. `src/pages/404.tsx` (English), `src/pages/de/404.tsx`, and
`src/pages/fr/404.tsx`, and list the sections:

```ts
// gatsby-config.ts
const config: GatsbyConfig = {
  notFoundPages: ["/de", "/fr"], // the 404 page of a section is <section>/404/
}
```

An object names the 404 page of each section. It can be any page, also one made with `createPage`:

```ts
notFoundPages: { "/de": "/de/404/", "/de-at": "/de/404/", "/fr": "/fr/introuvable/" },
```

Sections are paths without `pathPrefix`.

## Which page a URL gets

An unknown URL gets the 404 page of the longest section that contains it. All others get
`/404.html`. Sections match whole path segments:

| URL          | With `["/de", "/fr"]` |
| ------------ | --------------------- |
| `/de/a/b`    | the 404 page of `/de` |
| `/deutsch/x` | `/404.html`           |
| `/de-at/x`   | `/404.html`           |

Pages and client-only routes (`matchPath`) win over the 404 pages.

`develop` and `serve` answer with status 404 and the section's 404 page. In the browser, navigating
to a missing page renders the section's 404 page. `location` and the `path` prop are the requested
URL.

## Build output

The 404 page of a section is also built as `<section>/404.html`, next to `public/de/404/index.html`.
Static hosts look for that file.

`.cache/not-found-pages.json` lists the pages for `serve` and for hosting plugins, with the longest
prefix first: `{ "version": 1, "pages": [{ "prefix", "path", "source", "file" }] }`.

## With i18n plugins

gatsby-plugin-react-i18next, gatsby-plugin-intl, and gatsby-theme-i18n create `/de/404/` (with a
catch-all `matchPath` such as `/de/*`) and `/de/404.html`. With them, `notFoundPages: ["/de",
"/fr"]` is all it takes:

- The catch-all `matchPath` of a section's 404 page no longer counts as a client-only route, so
  unknown URLs get status 404 instead of 200. This is also the case for `/de/404/` when the section
  is set to `/de/404.html`.
- The build warns about a `matchPath` that also matches URLs outside the page's sections.
- Without the option, the build lists the sections that have a 404 page. `notFoundPages: []` turns
  that off.

gatsby-plugin-sitemap excludes only `/404` and `/404.html`. Add `excludes: ["/**/404",
"/**/404.html"]`.

## Set up your host

Static hosts serve `/404.html` for unknown URLs. For the pages of the sections:

| Host                                    | What to do                                                                                                                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare Pages, Workers static assets | Nothing. They serve the nearest `404.html` up the path (Workers: `not_found_handling: "404-page"`).                                                                                            |
| Netlify                                 | Nothing with [`gatsby-adapter-netlify`](adapters.md). Without it: `_redirects` rules (see below).                                                                                              |
| nginx                                   | `location /de/ { error_page 404 /de/404.html; }`                                                                                                                                               |
| Apache                                  | `ErrorDocument 404 /de/404.html` in `static/de/.htaccess`                                                                                                                                      |
| Vercel                                  | Nothing with [`@goatly/adapter-vercel`](../packages/goatly-adapter-vercel). Without it: `{ "handle": "filesystem" }, { "src": "/de/(.*)", "status": 404, "dest": "/de/404.html" }` in `routes` |
| GitHub Pages, S3, Firebase              | They only serve `/404.html`. The browser switches to the section's 404 page after loading.                                                                                                     |

On Netlify, `gatsby-adapter-netlify` gets a rule for each section from goatly. Without the adapter,
write them in `static/_redirects`, with the most specific section first. A client-only route inside a
section needs a rule before it:

```
/de/app/*  /de/app/      200
/de/*      /de/404.html  404
```

With gatsby-plugin-netlify, you can use
`createRedirect({ fromPath: "/de/*", toPath: "/de/404.html", statusCode: 404 })` instead.

With `pathPrefix`, the rules include it (`/prefix/de/*`).
