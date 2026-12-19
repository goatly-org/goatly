# Migrating to Astro, page by page

[`@goatly/astro`](../packages/goatly-astro) runs a goatly site inside [Astro](https://astro.build),
so that a Gatsby site can move to Astro one page at a time instead of in one rewrite. Astro becomes
the host: `astro dev` and `astro build` are the site's commands. Astro answers the URLs it has
pages for, and goatly serves and builds every other page of the Gatsby site, unchanged, with its
own Vite pipeline, its plugins and its browser runtime. Each page that moves to Astro is shipped
when it is done; the Gatsby part shrinks until nothing is left of it.

It is experimental and not published to npm yet. It needs Astro 7 (which runs on Vite 8, like
goatly) and Node.js ≥ 22.23.4, Astro's minimum.

```mermaid
flowchart LR
  subgraph astro [Astro: the host]
    AP["astro/pages/*.astro<br/>(migrated pages)"]
    AC["content collections"]
  end
  subgraph goatly [goatly: the Gatsby site]
    GP["src/pages, createPages<br/>(pages not migrated yet)"]
    GD["data layer<br/>(source plugins, GraphQL)"]
    GC["src/components<br/>(React, import … from &quot;gatsby&quot;)"]
  end
  GD -- "graphql()" --> AP
  GD -- "goatlyLoader()" --> AC
  GC -- "islands" --> AP
  AP --> OUT["one dev server<br/>one output directory"]
  GP --> OUT
```

## Contents

- [The three bridges](#the-three-bridges)
- [Setup](#setup)
- [The migration, step by step](#the-migration-step-by-step)
- [Who answers a URL](#who-answers-a-url)
- [Data: GraphQL in Astro pages](#data-graphql-in-astro-pages)
- [Data: content collections](#data-content-collections)
- [Components: Gatsby components in Astro pages](#components-gatsby-components-in-astro-pages)
- [What plugins add to pages](#what-plugins-add-to-pages)
- [How it works](#how-it-works)
- [Limits](#limits)

## The three bridges

A page cannot move while the things it needs stay behind. The integration bridges the three that
tie a page to Gatsby:

| Bridge         | What it does                                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pages**      | One dev server and one output directory for both. Links cross between goatly's pages and Astro's: `<Link>` to an Astro page loads its document, goatly's own pages keep their client-side navigation. |
| **Data**       | The site's GraphQL data layer (source and transformer plugins, `gatsby-node`'s schema customization) in Astro pages, endpoints, `getStaticPaths()` and content collections.                           |
| **Components** | React components written for Gatsby work in Astro pages: `Link`, `navigate`, `useStaticQuery(graphql\`…\`)`, `Script`, `withPrefix`, `useLocation`of`@reach/router`, JSX in `.js` files.              |

So a page can move with its data source and its components as they are. They can be replaced
afterwards, one at a time, each step on its own.

## Setup

The site runs on goatly (see [Setup](../README.md#setup) in the README: install goatly under the
name `gatsby`). Then add Astro, its React integration and this package:

```bash
npm install astro @astrojs/react @goatly/astro
```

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

```json
{
  "scripts": {
    "dev": "astro dev",
    "build": "astro build",
    "preview": "astro preview"
  }
}
```

Nothing of the Gatsby site changes: `gatsby develop` and `gatsby build` still work, without the
Astro pages.

**Directories.** Both frameworks have conventions for the same names, so the integration assigns
them:

| Directory            | Whose                                                                                                                                                                                                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/`               | The Gatsby site: `src/pages`, templates, components.                                                                                                                                                                                                                  |
| `astro/`             | Astro's `srcDir`: `astro/pages`, layouts, `astro/content.config.ts`. Any name works, but not `src`: Astro would serve the `.js`/`.ts` files of `src/pages` as endpoints, and goatly would build Astro's endpoints as pages. The integration stops with an error then. |
| `static/`            | Shared: files copied to the root of the output. It is Gatsby's convention, and the integration makes it Astro's `publicDir`.                                                                                                                                          |
| `public/`            | goatly's output directory, and where Gatsby plugins write their files (processed images, a web manifest). Not Astro's `publicDir`, which it is by default.                                                                                                            |
| `dist/`              | The site: Astro's output, with goatly's merged into it. Deploy this directory.                                                                                                                                                                                        |
| `.cache/`, `.astro/` | The caches of goatly and of Astro. Keep `.cache` and `public` between builds for goatly's incremental builds.                                                                                                                                                         |

Add `dist/` and `.astro/` to `.gitignore` (next to `.cache/` and `public/`).

Options: `goatly({ devBase: "/__goatly/", verbose: false })`. `devBase` is the path of goatly's
own Vite dev server in `astro dev` (see [How it works](#how-it-works)), `verbose` goatly's verbose
output.

## The migration, step by step

1. **Gatsby to goatly.** The drop-in step (see the [README](../README.md#setup)). The site builds
   with Vite, and nothing else changes.
2. **Add Astro**, as above. The site is the same, page for page: `astro build` writes it to
   `dist/`. Deploy that instead of `public/`.
3. **Move a page.** Write `astro/pages/about.astro`, and delete `src/pages/about.tsx` (or its
   `createPage` call). The page keeps its data, with [`graphql()`](#data-graphql-in-astro-pages) in
   the frontmatter instead of a page query, and its React components, as
   [islands](#components-gatsby-components-in-astro-pages) or as static HTML. A page that exists in
   both is Astro's, and the build says so.
4. **Move a template.** `createPages` with a template becomes a dynamic route with
   `getStaticPaths()`, which queries the same nodes:

   ```astro
   ---
   // astro/pages/blog/[slug].astro
   import { graphql } from "@goatly/astro/data"

   export async function getStaticPaths() {
     const { allMarkdownRemark } = await graphql(`
       { allMarkdownRemark { nodes { html frontmatter { title } fields { slug } } } }
     `)
     return allMarkdownRemark.nodes.map((post) => ({
       params: { slug: post.fields.slug },
       props: { post },
     }))
   }
   const { post } = Astro.props
   ---

   <h1>{post.frontmatter.title}</h1>
   <article set:html={post.html} />
   ```

5. **Move the data.** Put what pages query into [content collections](#data-content-collections)
   that read the same nodes, and let the pages read the collections. Then give a collection a
   loader of Astro's (`glob()` for Markdown files, a CMS loader): the pages don't change, and the
   Gatsby source plugin behind it can go.
6. **Remove goatly** when no page, no query and no `gatsby` import is left: the integration,
   `gatsby-config`, `gatsby-node` and the `gatsby` dependency. `srcDir` and `publicDir` can then go
   back to Astro's defaults.

The order within 3–5 is free. Replacing a component's `gatsby` imports (`Link` by an `<a>`,
`useStaticQuery` by props) can happen whenever the last Gatsby page that uses the component is
gone.

## Who answers a URL

In **`astro build`**, the files decide: goatly builds its pages, Astro builds its own, and where
both wrote the same file, Astro's is kept. A page both built is listed in a warning, as the Gatsby
page still costs build time until it is removed.

In **`astro dev`**, the integration decides per request, to the same effect:

1. Astro, when one of its routes without parameters matches (`astro/pages/about.astro` for
   `/about/`, an endpoint such as `astro/pages/feed.json.ts`),
2. goatly, for what it has: a page or client-only route for the URL, what the site's
   `developMiddleware` and `onCreateDevServer` added, a file its plugins wrote to `public/`,
3. Astro, for everything else: its routes with parameters (`astro/pages/blog/[slug].astro`; so a
   catch-all route in Astro does not take goatly's pages) and `static/`.
4. An unknown URL gets Astro's 404 page when the site has one (`astro/pages/404.astro`), else
   goatly's (`src/pages/404`).

**Links.** On goatly's pages, `<Link>` and `navigate()` navigate on the client between goatly's
pages, as before, and load the document when the target is one of Astro's pages (or unknown: the
server answers with its 404 page). On Astro's pages, every link loads a document, through Astro's
client router where the pages use it (`<ClientRouter />`).

## Data: GraphQL in Astro pages

```astro
---
import { graphql } from "@goatly/astro/data"

const { site, allMarkdownRemark } = await graphql(`
  {
    site { siteMetadata { title } }
    allMarkdownRemark(sort: { frontmatter: { date: DESC } }, limit: 5) {
      nodes { fields { slug } frontmatter { title } }
    }
  }
`)
const { markdownRemark: post } = await graphql(
  `query ($slug: String!) { markdownRemark(fields: { slug: { eq: $slug } }) { html } }`,
  { slug: Astro.params.slug },
)
---
```

`graphql(query, variables?)` runs the query against the site's schema and resolves to its `data`.
A query with errors rejects with a `GraphQLQueryError` that lists them; `graphqlResult()` resolves
to `{ data, errors }` instead, like the `graphql` helper of `createPages`. Both work in pages,
endpoints, `getStaticPaths()` and anything else that runs where Astro renders.

It differs from a Gatsby page query:

- It is not extracted or compiled. It can be any string, built at run time, and takes its variables
  as the second argument (a page query gets the page context).
- It runs when Astro renders the page: at build time for prerendered pages, on every request in
  `astro dev`.
- Fragments have to be in the query. The fragments Gatsby plugins define globally are not added.
- Its results are not typed. `graphql<Data>(…)` sets the type.

Queries create the same jobs as on goatly's pages: `gatsbyImageData` of gatsby-transformer-sharp
processes the images into `public/static`, and the build waits for them before it merges the
output.

In `astro dev`, a data change (an edited Markdown file, `POST /__refresh`) updates goatly's pages
in place and reloads Astro's. GraphiQL is at `/___graphql`.

## Data: content collections

A content collection can hold the result of a query: the nodes of Gatsby's source and transformer
plugins as entries of `astro:content`.

```ts
// astro/content.config.ts
import { defineCollection } from "astro:content"
import { goatlyLoader } from "@goatly/astro/loader"

const posts = defineCollection({
  loader: goatlyLoader({
    query: `{ allMarkdownRemark { nodes { id html frontmatter { title date } fields { slug } } } }`,
    id: (post) => post.fields.slug, // default: the node's `id`
    html: "html", // the field that render() shows
  }),
})
export const collections = { posts }
```

```astro
---
import { getCollection, render } from "astro:content"

export async function getStaticPaths() {
  const posts = await getCollection("posts")
  return posts.map((post) => ({ params: { slug: post.id }, props: { post } }))
}
const { post } = Astro.props
const { Content } = await render(post)
---

<h1>{post.data.frontmatter.title}</h1>
<Content />
```

The entries are the first connection of the query's data (`nodes`, or the `node` of `edges`), or
what `entries: (data) => […]` returns. Add a `schema` to the collection to validate and type them.
In `astro dev` the collection is loaded again when goatly's data changes.

This is the step that takes pages off GraphQL: a page that reads `getCollection("posts")` does not
change when the collection's loader does.

## Components: Gatsby components in Astro pages

```astro
---
import Header from "../../src/components/header" // import { Link, useStaticQuery, graphql } from "gatsby"
import Search from "../../src/components/search"
---

<Header />
<Search client:load />
```

In Astro's own pipeline, `gatsby` (and `goatly`), `gatsby-link`, `gatsby-script` and
`@reach/router` resolve to goatly's browser runtime without its app (there is no page loader and
no router on an Astro page):

| Import                                                                         | In an Astro page                                                                                                                                                            |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Link`, `useLink`, `LinkProvider`                                              | goatly's: path prefix, `trailingSlash`, `activeClassName`/`partiallyActive` by the URL of the Astro page, the `as` prop. Renders an `<a>`; following it loads the document. |
| `navigate`                                                                     | Loads the document (`location.assign`/`replace`), or goes through Astro's client router on pages with `<ClientRouter />`.                                                   |
| `graphql`, `useStaticQuery`, `StaticQuery`                                     | Compiled as on goatly's pages: the query runs in goatly's data layer and its result is part of the bundle. Queries in the site's `src/` can spread the site's fragments.    |
| `Script`, `withPrefix`, `withAssetPrefix`, `parsePath`, `useScrollRestoration` | goatly's.                                                                                                                                                                   |
| `useLocation`, `useNavigate`, `Router`, … of `@reach/router`                   | goatly's compatible router, with the location of the Astro page (also while Astro renders it on the server).                                                                |

The site's sources are compiled as on goatly's pages: JSX in `.js` files, with gatsby-config's
`jsxRuntime` and `jsxImportSource`, also in themes and plugins. `process.env.GATSBY_*` variables
(of the same `.env` files) are defined in browser code.

What a component does not get in an Astro page:

- **Page props**: `data`, `pageContext`, `location`. Pass what it needs as props from the Astro
  page.
- **The `Head` export.** The page's `<head>` is Astro's.
- **`wrapRootElement` and `wrapPageElement`** of gatsby-browser/gatsby-ssr. Astro renders each
  island on its own: a component that needs a provider (a theme, a store) has to render it itself.
- **`Slice`** and **`PageRenderer`**.

## What plugins add to pages

Gatsby plugins add to every page of the Gatsby site through `gatsby-ssr` (`onRenderBody`: tags in
`<head>`) and `gatsby-browser` (code that runs on every page). On goatly's pages they still do. An
Astro page is Astro's: it gets none of it.

For what a page still needs, run the plugin's `onRenderBody` in the Astro layout.
gatsby-plugin-image, for instance, adds the style and script that show an image once it is loaded;
without them a `GatsbyImage` on an Astro page stays invisible:

```astro
---
import { renderToStaticMarkup } from "react-dom/server"
import { onRenderBody } from "gatsby-plugin-image/gatsby-ssr"

const imageTags = []
onRenderBody({ setHeadComponents: (tags) => imageTags.push(...tags) })
---

<head>
  <Fragment set:html={renderToStaticMarkup(imageTags)} />
</head>
```

With that, `GatsbyImage` works in Astro pages with `gatsbyImageData` from `graphql()`, as an island
or as static HTML. `StaticImage` does not: its images are generated from the props of the JSX by a
compile step of goatly's own pipeline.

Other plugins are better replaced by their Astro counterpart on Astro's pages (analytics, a web
manifest link, fonts). gatsby-plugin-sitemap lists goatly's pages only, and `@astrojs/sitemap`
Astro's: until the last page moved, pass one the pages of the other (`customPages` of
`@astrojs/sitemap`).

## How it works

```mermaid
sequenceDiagram
  participant A as astro build
  participant G as goatly
  A->>G: build (astro:build:start, or the first query of a content collection)
  G->>G: bootstrap, queries, bundles, HTML of all its pages → public/
  A->>A: build Astro's pages
  A->>G: graphql() of pages, static queries of components
  G-->>A: results (the data layer stays up)
  A->>G: wait for jobs (astro:build:done)
  A->>A: copy public/ into dist/ (Astro's files win), mark Astro's pages
```

- **Two pipelines, one process.** goatly bundles and renders its pages itself, as `gatsby build`
  and `gatsby develop` do: incremental builds, query workers, the plugins' Node, SSR and browser
  APIs all work as before. Astro bundles and renders its pages. The integration runs goatly in
  Astro's process, so Astro's pages can query the data layer directly.
- **Build.** goatly builds into `public/` (its incremental builds need that directory to
  persist), then its output is copied into `dist/` without overwriting a file. A page both built is
  left out, with its page-data. For every page Astro generated, a marker
  (`page-data/<path>/page-data.json`: `{"hostPage":true}`) tells goatly's browser runtime that the
  page is not its own: `<Link>` and prefetching find it where they look for page-data, and load the
  document instead, without a failed request.
- **Dev.** goatly's dev server runs embedded in Astro's
  (`develop({ embedded })` of `goatly/node`): it does not listen itself. Astro's dev server passes
  it every request that no Astro route without parameters claims; goatly answers what it has and
  passes the rest back. Both have a Vite dev server with the same URLs
  (`/@vite/client`, `/@fs/…`, `/src/…`), so goatly's serves its modules and its HMR socket under
  `/__goatly/`, on Astro's HTTP server. Editing a component updates the pages of both that use it.
- **Components.** A Vite plugin in Astro's pipeline aliases the `gatsby` modules to the parts of
  goatly's runtime that work without its app, lets goatly compile the site's sources (`graphql`
  tags, JSX in `.js` files), and resolves the static query modules by running the queries in the
  data layer. An Astro middleware keeps the URL of the request for components that ask for the
  location while Astro renders them on the server.
- **The host API.** What goatly knows stays in goatly: where its pages are written, how a host's
  page is marked for its browser runtime, how a source file of the site is compiled, which globals
  its runtime reads. The integration asks for it through `host` of `goatly/node` (experimental):
  `runQuery`, `runStaticQuery`, `transformSource`, `defines`, `loadEnv`, `getPages`, `getSite`,
  `writeHostPageMarkers`, `waitForJobs`. Another host than Astro can use it the same way.

## Limits

- **Astro's `base`** has to be the Gatsby site's `pathPrefix`: the build then runs goatly with
  `--prefix-paths`, and the links and assets of both carry the prefix. `astro dev` does not support
  a base yet: goatly serves its pages without a prefix in development, like `gatsby develop`.
- **Queries run where Astro renders the site**: in `astro dev` and in the build. Not in pages
  rendered on demand by a deployed server (the data layer exists at build time only), and not
  with `experimental.parallelPrerender` (the prerender workers are other threads).
- **Astro's page for a URL replaces goatly's entirely.** There is no page that is half of each,
  other than Gatsby components in an Astro page.
- **Plugins' page additions** are not on Astro's pages, see
  [What plugins add to pages](#what-plugins-add-to-pages).
- **`StaticImage`** of gatsby-plugin-image is not compiled in Astro's pages.
- **Large sites**: goatly's output is copied into `dist/` on every build (copy-on-write where the
  file system has it), which takes time with 100k+ pages.
- Tested with Node.js on Linux. Bun is not tested.
