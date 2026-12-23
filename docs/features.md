# Features

What goatly has that Gatsby 5 doesn't. All of it is optional: a Gatsby site runs without any changes
to its code. The APIs that goatly shares with Gatsby are in [Gatsby
compatibility](compatibility.md).

## Configuration

### TypeScript and ES modules

All `gatsby-*` files can be TypeScript or ES modules, with enums, extensionless imports, and
`import.meta.dirname`. Plugins can be published as TypeScript, too: goatly loads them from their
sources.

```ts
// gatsby-node.ts
import path from "node:path"
import type { GatsbyNode } from "gatsby"

export const createPages: GatsbyNode["createPages"] = ({ actions }) => {
  actions.createPage({
    path: "/about/",
    component: path.join(import.meta.dirname, "src/templates/about.tsx"),
  })
}
```

More: [Differences from Gatsby](differences.md#build-and-runtime)

### Vite config

goatly bundles with Vite. The `vite` option takes any Vite config, and plugins can change it with
`onCreateViteConfig`.

```ts
// gatsby-config.ts
import tailwindcss from "@tailwindcss/vite"

export default {
  vite: { plugins: [tailwindcss()] },
}
```

More: [Configuration](configuration.md#vite)

### Bun

The whole build can run on Bun instead of Node.js, also with plugins from npm.

```bash
bun --bun gatsby build
```

More: [Installation](installation.md#bun)

### React Compiler

React Compiler memoizes components at build time. goatly runs it without Babel, with Oxc's port to
Rust (experimental).

```ts
// gatsby-config.ts
export default {
  reactCompiler: true,
}
```

More: [React Compiler](react-compiler.md)

### Preact and Redact

The `renderer` option replaces react-dom with a smaller runtime: Preact, or TanStack Redact
(experimental). Components stay as they are.

```ts
// gatsby-config.ts
import { preact } from "@goatly/preact"

export default {
  renderer: preact(),
}
```

More: [`@goatly/preact`](../packages/goatly-preact), [`@goatly/redact`](../packages/goatly-redact)

## Links and pages

### Link prefetching

`<Link>` can load pages when it is visible, on hover, focus, or press, or not at all. Set it for the
site, or for a single link.

```tsx
// gatsby-config.ts
prefetch: ("intent", // "viewport" (default), "intent", or false
  (
    // a page
    <Link to="/archive/" prefetch={false}>
      Archive
    </Link>
  ))
```

More: [Links](links.md#prefetching)

### Custom links

Render another component with `as`, build your own link with the `useLink()` hook, or change every
link of the site with `<LinkProvider>`, also those of plugins.

```tsx
import { useLink } from "gatsby"

function NavItem({ to, children }) {
  const { linkProps, isActive } = useLink({ to, partiallyActive: true })
  return (
    <a {...linkProps} className={isActive ? "active" : undefined}>
      {children}
    </a>
  )
}
```

More: [Customizing `Link`](links.md#customizing-link)

### 404 pages for site sections

Unknown URLs below `/de/` can get a German 404 page, in develop, in the build, and in the browser.

```ts
// gatsby-config.ts
export default {
  notFoundPages: ["/de", "/fr"],
}
```

More: [Multiple 404 pages](not-found-pages.md)

## Data and content

### Typed GraphQL

TypeScript infers the result of a query from the query and the site's schema. There are no generated
types to import by name.

```tsx
import { graphql, type PageProps, type ResultOf } from "gatsby"

export default function Post({ data }: PageProps<ResultOf<typeof query>>) {
  return <h1>{data.markdownRemark?.frontmatter?.title}</h1>
}

export const query = graphql(`
  query Post($id: String!) {
    markdownRemark(id: { eq: $id }) {
      frontmatter {
        title
      }
    }
  }
`)
```

More: [Typed GraphQL](typed-graphql.md)

### Node datastores

Nodes are stored in append-only files that are read through the OS page cache, so they don't fill
the build's memory. You can use the built-in SQLite or a store of your own instead.

```ts
// gatsby-config.ts
import { sqliteDataStore } from "@goatly/datastore-sqlite"

export default {
  datastore: sqliteDataStore(),
}
```

More: [Choosing a node datastore](datastores.md)

### MDX 3

`@goatly/mdx` has the nodes, options, and templates of gatsby-plugin-mdx, with MDX 3.

```ts
// gatsby-config.ts
import remarkGfm from "remark-gfm"

export default {
  plugins: [
    {
      resolve: "@goatly/mdx",
      options: { mdxOptions: { remarkPlugins: [remarkGfm] } },
    },
  ],
}
```

More: [`@goatly/mdx`](../packages/goatly-mdx)

### Images without sharp

`@goatly/image` replaces gatsby-plugin-image, gatsby-plugin-sharp, and gatsby-transformer-sharp. It
processes images with libvips directly and installs 4 packages instead of 205.

```ts
// gatsby-config.ts
export default {
  plugins: [
    {
      resolve: "gatsby-source-filesystem",
      options: { name: "images", path: "./src/images" },
    },
    "@goatly/image",
  ],
}
```

More: [`@goatly/image`](../packages/goatly-image)

## Develop and build

### Dev server

The server renders the same React tree as the browser, so `useId` matches. Hydration mismatches are
printed in the terminal, with the page and the component stack. When data changes, only the affected
queries run, and the page updates without a reload.

```bash
npx gatsby develop
```

More: [Differences from Gatsby](differences.md#develop)

### DevTools

A panel in Vite DevTools shows the nodes that plugins created, with search, their parents and
children, and their values. A command line tool does the same for a saved `.cache`, e.g. of a
staging build.

```bash
npx @goatly/devtools serve staging
```

More: [DevTools](devtools.md)

### Logging

The output can go to JSON or to your own logger, such as winston or pino.

```ts
// gatsby-config.ts
import pino from "pino"
import { consoleTransport, loggerTransport } from "gatsby/reporter"

export default {
  reporter: [consoleTransport(), loggerTransport(pino())],
}
```

More: [Logging](logging.md)

### Memory

The build starts as many workers as fit into the free memory, and adjusts them while it runs. It
also follows the limits of a container. `--max-old-space-size` is usually not needed.

```bash
docker run --memory=1g --cpus=2 my-site npx gatsby build
```

More: [Memory and the worker pool](architecture-memory.md)

### Incremental builds in Docker

An incremental build writes only what changed into new files of `.cache`. Image layers and file
syncs between builds stay small.

```dockerfile
RUN --mount=type=cache,target=/app/.cache \
    --mount=type=cache,target=/app/public \
    npx gatsby build && cp -r public /app/dist
```

More: [Incremental builds in Docker](docker.md)

### Bug reports

`gatsby info` prints the versions, the memory, and the settings of a site, for a bug report. It leaves
out variables that may hold API keys.

```bash
npx gatsby info
```

More: [Command line](cli.md#gatsby-info)
