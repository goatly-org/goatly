# @goatly/astro

Runs a [goatly](../goatly) (Gatsby-compatible) site inside [Astro](https://astro.build), to migrate
a Gatsby site to Astro **page by page**. Astro is the host: it answers the URLs it has pages for,
and goatly serves and builds every other page of the Gatsby site, unchanged. A page that moves to
Astro keeps its data (the site's GraphQL data layer) and its React components (`import … from
"gatsby"`), so each page can ship when it is done.

Experimental, and not published to npm yet. The guide:
**[Migrating to Astro, page by page](../../docs/astro.md)**.

```js
// astro.config.mjs
import { defineConfig } from "astro/config"
import react from "@astrojs/react"
import goatly from "@goatly/astro"

export default defineConfig({
  srcDir: "./astro", // Astro's own source directory: src/ stays the Gatsby site's
  integrations: [react(), goatly()],
})
```

```astro
---
// astro/pages/about.astro: replaces src/pages/about.tsx
import { graphql } from "@goatly/astro/data"
import Header from "../../src/components/header" // a component of the Gatsby site

const { site } = await graphql(`{ site { siteMetadata { title description } } }`)
---

<Header client:load />
<h1>{site.siteMetadata.title}</h1>
<p>{site.siteMetadata.description}</p>
```

- [Requirements](#requirements)
- [What it does](#what-it-does)
- [API](#api)
- [Development](#development)

## Requirements

- A site that runs on goatly, installed as `gatsby` (the drop-in alias) or as `goatly`
- Astro 7 and `@astrojs/react` 7 (Astro 7 runs on Vite 8, like goatly)
- Node.js 22 (≥ 22.23.4, Astro's minimum), 24 (≥ 24.11.1) or newer

## What it does

| In            | goatly                                                                                 | Astro                                                                                            |
| ------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `astro dev`   | Its dev server runs embedded in Astro's, and answers the pages Astro has no route for. | Answers its routes. goatly's Vite dev server is under `/__goatly/`, GraphiQL at `/___graphql`.   |
| `astro build` | Builds its pages into `public/` (incrementally, as `gatsby build`).                    | Builds its pages into `dist/`. goatly's output is merged into it; Astro's files win.             |
| Data          | The data layer: source plugins, transformers, the schema.                              | `graphql()` in pages and endpoints, `goatlyLoader()` for content collections.                    |
| Components    | Render in its pages as before.                                                         | Render in Astro pages: `gatsby` and `@reach/router` resolve to goatly's runtime without its app. |
| Links         | Client-side navigation between its pages; the document of an Astro page.               | Documents (or Astro's client router).                                                            |

Which of the two answers a URL, what a Gatsby component gets in an Astro page, and the limits:
see the [guide](../../docs/astro.md).

## API

**`@goatly/astro`**: the integration.

```ts
goatly({
  devBase: "/__goatly/", // the path of goatly's own Vite dev server in `astro dev`
  verbose: false, // goatly's verbose output
})
```

It also sets Astro's `publicDir` to `./static` (the Gatsby site's; `./public` is goatly's output
directory), and stops with an error when Astro's pages directory is the Gatsby site's `src/pages`.

**`@goatly/astro/data`**: the site's GraphQL data layer, where Astro renders (pages, endpoints,
`getStaticPaths()`).

| Export                             |                                                                                               |
| ---------------------------------- | --------------------------------------------------------------------------------------------- |
| `graphql(query, variables?)`       | Resolves to the query's `data`. Rejects with a `GraphQLQueryError` when the query has errors. |
| `graphqlResult(query, variables?)` | Resolves to `{ data, errors }`, like the `graphql` helper of `createPages`.                   |
| `GraphQLQueryError`                | `errors` (message, locations, path) and `query`.                                              |

**`@goatly/astro/loader`**: `goatlyLoader({ query, variables?, entries?, id?, html? })`, a loader
for `defineCollection()` that fills a content collection with the result of a query.

## Development

```bash
pnpm --filter @goatly/astro build
pnpm vitest run packages/goatly-astro
```

`test/fixtures/site` is a Gatsby site with Astro pages; `bridge.e2e.test.ts` builds it with
`astro build` and runs it with `astro dev`, and follows links between the two kinds of pages in a
browser (with Playwright installed).

The package is `private` for now: it is not part of the Publish workflow. Publishing it needs a
goatly release with the `host` API of `goatly/node` it is written against, and the first-version
setup in [CONTRIBUTING](../../CONTRIBUTING.md#setting-up-a-new-package).
