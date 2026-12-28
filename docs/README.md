# goatly docs

The [README](../README.md) introduces goatly. These pages are the reference. The packages have their own pages
in [their READMEs](../README.md#packages).

New here? Read [Installation](installation.md) and [Gatsby compatibility](compatibility.md).

## Get started

| Page                                             | What it covers                                                               |
| ------------------------------------------------ | ---------------------------------------------------------------------------- |
| [Installation](installation.md)                  | Requirements, and the setup with npm, pnpm, Yarn, and Bun.                   |
| [Command line and environment variables](cli.md) | The `gatsby` commands, and the `GOATLY_*` and `GATSBY_*` variables.          |
| [Configuration](configuration.md)                | goatly's options in `gatsby-config`, Vite, CSS, import paths, and renderers. |

## Gatsby compatibility

| Page                                          | What it covers                                                                             |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [Gatsby compatibility](compatibility.md)      | The status of every API and option, the tested plugins, and what is not supported.         |
| [Differences from Gatsby](differences.md)     | Both side by side, collection route URLs, the plugin cache, jobs, and `Head`.              |
| [Compatibility shims](compatibility-shims.md) | How webpack, Babel, and Gatsby's internal modules are translated. For plugin authors, too. |

## Features

| Page                                        | What it covers                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------- |
| [Links](links.md)                           | When `<Link>` prefetches pages, and how to customize one link or all of them.   |
| [Typed GraphQL](typed-graphql.md)           | TypeScript infers the results of queries from the site's schema.                |
| [Client-only routes](client-only-routes.md) | Pages with a `matchPath`, and how they scale to large sites.                    |
| [Multiple 404 pages](not-found-pages.md)    | One for each section of the site, e.g. for each language.                       |
| [View transitions](view-transitions.md)     | Animate client-side navigations with the browser's View Transition API.         |
| [Adapters](adapters.md)                     | Headers, redirects, and the build cache on hosts such as Netlify and Vercel.    |
| [React Compiler](react-compiler.md)         | Without Babel (experimental).                                                   |
| [Logging](logging.md)                       | Send the output to the console, JSON, or a logger such as pino.                 |
| [DevTools](devtools.md)                     | Look at the node datastore while `gatsby develop` runs, or at a saved `.cache`. |

## Guides

| Page                                       | What it covers                                                                   |
| ------------------------------------------ | -------------------------------------------------------------------------------- |
| [Choosing a node datastore](datastores.md) | The logfile and SQLite stores compared, how to configure them, and node values.  |
| [Incremental builds in Docker](docker.md)  | Ways to carry `.cache` to the next build, and what each one transfers.           |
| [Benchmarks](benchmarks.md)                | Build times, memory, and install size, with the setup and how to reproduce them. |

## Examples

| Example                                                                                                                                                             | What it shows                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [`examples/blog`](../examples/blog)                                                                                                                                 | A TypeScript and ESM site with Gatsby plugins from npm.                                                            |
| [`examples/gallery`](../examples/gallery)                                                                                                                           | `gatsby-plugin-image` with `GatsbyImage` and `StaticImage`, `gatsby-plugin-sharp`, and `gatsby-transformer-sharp`. |
| [`examples/gallery-libvips`](../examples/gallery-libvips)                                                                                                           | The gallery with `@goatly/image`.                                                                                  |
| [`examples/view-transitions`](../examples/view-transitions)                                                                                                         | [View transitions](view-transitions.md) between pages.                                                             |
| [`examples/benchmark`](../examples/benchmark), [`examples/benchmark-api`](../examples/benchmark-api), [`examples/benchmark-graphql`](../examples/benchmark-graphql) | The sites of the benchmarks.                                                                                       |

## Architecture

How goatly works inside. You don't need these pages to use it.

| Page                                                       | What it covers                                                                           |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [The build pipeline](architecture-build-pipeline.md)       | The steps of bootstrap, build, and develop, incremental builds, and why builds are fast. |
| [Memory and the worker pool](architecture-memory.md)       | How builds stay within the machine's memory, and the settings for it.                    |
| [The logfile datastore](architecture-logfile-datastore.md) | How the default store writes, reads, indexes, and compacts nodes.                        |
| [The `.cache` layout](architecture-cache-layout.md)        | How `.cache` is laid out, so that incremental builds write only what changed.            |

## Decisions and experiments

What was measured, and why goatly is built the way it is.

| Page                                                                          | What it covers                                                                         |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [Writing the pages](decisions-writing-pages.md)                               | Synchronous writes, files overwritten in place, and slow disks.                        |
| [Incremental queries on referenced content](decisions-incremental-queries.md) | How an edit stays fast on a site whose content references other content.               |
| [One query engine, in JS](decisions-query-engine.md)                          | Why the Rust/WebAssembly side of the page queries was removed.                         |
| [Datastore engines](experiments-datastores.md)                                | LMDB (removed), RocksDB, Turso, libSQL, LevelDB, fjall, libmdbx, and DuckDB, measured. |
