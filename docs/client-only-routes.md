# Client-only routes

A page with a `matchPath` answers every URL that the pattern matches, e.g. `/app/*` or
`/docs/:version/*`. It works as in Gatsby, with the same API. On a large site it doesn't slow down
the first load.

- [Create one](#create-one)
- [Which page a URL gets](#which-page-a-url-gets)
- [Many pages under one route](#many-pages-under-one-route)
  - [What the browser loads](#what-the-browser-loads)
  - [When a list can't be loaded](#when-a-list-cant-be-loaded)
  - [Limits](#limits)
- [Set up your host](#set-up-your-host)

## Create one

Name the file in `src/pages` with brackets, or pass `matchPath` to `createPage`:

| File                            | `matchPath`    |
| ------------------------------- | -------------- |
| `src/pages/app/[...].tsx`       | `/app/*`       |
| `src/pages/users/[id].tsx`      | `/users/:id`   |
| `src/pages/files/[...path].tsx` | `/files/*path` |

```ts
// gatsby-node.ts
actions.createPage({
  path: "/docs/",
  matchPath: "/docs/*",
  component: path.resolve("src/templates/docs-fallback.tsx"),
})
```

## Which page a URL gets

A page of its own wins over a route. Among routes, the more specific one wins:

| URL                 | With the pages `/docs/`, `/docs/install/`, and the route `/docs/*` |
| ------------------- | ------------------------------------------------------------------ |
| `/docs/install/`    | the page `/docs/install/`                                          |
| `/docs/install/mac` | the route `/docs/*`                                                |
| `/docs/unknown`     | the route `/docs/*`                                                |

## Many pages under one route

For a link to `/docs/install/`, the browser has to know that this is a page, and not a URL that only
the route `/docs/*` answers. Gatsby puts the path of every page that a route covers into the app's
JavaScript, which every visitor downloads first. A catch-all route such as `/docs/*` or `/:lang/*`
on a large site makes that file grow by megabytes.

goatly puts only the routes there. The list of covered pages is in small files next to the page
data, and the browser loads the one it needs.

A site with 50,000 pages under `/docs/*`:

|                                                   | List in the JavaScript (as Gatsby) | goatly                 |
| ------------------------------------------------- | ---------------------------------- | ---------------------- |
| The app's JavaScript                              | 5.9 MB (387 kB gzipped)            | 254 kB (79 kB gzipped) |
| Finding the page of a new URL, in the main thread | 40 ms                              | 0.2 ms                 |
| HTML files built again after adding a page        | 50,006                             | 1                      |
| That build                                        | 4.7 s                              | 1.9 s                  |

Measured with goatly 0.5.0, which still had the list in the JavaScript, and the version after it, with React 19 and paths of about 45 characters,
on Node 22 in a 4-core Linux container. The app's JavaScript no longer changes when a page is added,
so the HTML of the other pages stays as it is, and browsers keep the file in their cache.

### What the browser loads

- **A short list** (up to 10 kB, about 200 to 400 pages) stays in the app's JavaScript, at about 1 kB
  gzipped. Nothing else is loaded.
- **A longer list** is written to `public/page-data/match-paths/`: `index.json`, and the sorted list
  in files of 256 to 2,048 pages, usually 2 to 6 kB gzipped. The first link to a URL under the route
  loads the index and one file. Links to pages next to it need nothing more, as their paths are in
  the same file.

The files are loaded together with the page data when a link is prefetched, so they are usually there
before a click. A click without a prefetch waits for them. They are not loaded:

- for the page that the visitor opens first: the server has already chosen it
- for URLs that no route matches
- for routes that cover no pages, such as an `/app/*` without other pages below `/app/`

There is nothing to set up. Deploy `public/` as a whole, as always.

### When a list can't be loaded

This happens offline, or when a new version of the site was deployed while the page was open. The
browser then asks for the page data of the URL. If there is some, the URL has a page, and navigation
goes on as usual. If not, the browser loads the URL from the server, which knows its page.

### Limits

- The routes themselves are part of the app's JavaScript. A site that gives thousands of pages a
  `matchPath` of their own still has all of these there. Use one route with a parameter instead, e.g.
  `/users/:id`.
- `.cache/match-paths.json`, which hosting plugins read, has every covered page, as in Gatsby.

## Set up your host

`gatsby develop` and `gatsby serve` answer the URLs of a route with its page. A static host needs a
rule for that. An [adapter](adapters.md) adds it. Without one, e.g. on Netlify:

```
/docs/*  /docs/  200
```

Files win over such a rule on Netlify, so the pages below `/docs/` are still served. On hosts without
rules, the visitor gets `/404.html`, and the browser switches to the route after loading.

To give a section of the site its own 404 page, use [`notFoundPages`](not-found-pages.md) instead of
a catch-all route: unknown URLs then get status 404.
