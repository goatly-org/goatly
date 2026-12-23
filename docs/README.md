# goatly docs

The [README](../README.md) introduces goatly. These pages are the reference, and the packages have
their own in [their READMEs](../README.md#packages).

## Get started

- [Installation](installation.md): requirements, and the setup with npm, pnpm, Yarn, and Bun.
- [Command line and environment variables](cli.md): the `gatsby` commands, and the `GOATLY_*` and
  `GATSBY_*` variables.
- [Configuration](configuration.md): goatly's options in `gatsby-config`, Vite, CSS, import paths, and
  renderers.
- [Gatsby compatibility](compatibility.md): what is different from Gatsby, the supported APIs, the
  tested plugins, and what is not supported.

## Features

- [Links](links.md): when `<Link>` prefetches pages, and how to customize one link or all of them.
- [Typed GraphQL](typed-graphql.md): TypeScript infers the results of queries from the site's schema.
- [Multiple 404 pages](not-found-pages.md): one for each section of the site, e.g. for each language.
- [React Compiler](react-compiler.md): without Babel (experimental).
- [Logging](logging.md): send the output to the console, JSON, or a logger such as pino.
- [DevTools: the Datastore panel and the offline CLI](devtools.md): look at the node datastore while
  `gatsby develop` runs, or at a `.cache` saved by another build (e.g. staging).

## Guides

- [Choosing a node datastore](datastores.md): the logfile and SQLite stores compared, by build
  times, memory, store operations and Docker builds, and how to configure them.
- [Incremental builds in Docker](docker.md): what each way of carrying `.cache` to the next build
  transfers, cache mounts, and measurements.
- [Benchmarks](benchmarks.md): the Markdown site at 20k and 100k+ posts, the same posts from an API,
  bigger pages that reference each other, and the page queries alone.

## Examples

- [`examples/blog`](../examples/blog): a TypeScript and ESM site with npm Gatsby plugins.
- [`examples/gallery`](../examples/gallery): `gatsby-plugin-image` with `GatsbyImage` and `StaticImage`,
  `gatsby-plugin-sharp`, and `gatsby-transformer-sharp`.
- [`examples/gallery-libvips`](../examples/gallery-libvips): the gallery with `@goatly/image`.
- [`examples/benchmark`](../examples/benchmark), [`examples/benchmark-api`](../examples/benchmark-api),
  and [`examples/benchmark-graphql`](../examples/benchmark-graphql): the sites of the benchmarks.

## Architecture

- [The build pipeline](architecture-build-pipeline.md): the lifecycle of bootstrap, build and
  develop, how page queries, bundles and HTML overlap, incremental builds and why builds are fast.
- [Memory and the worker pool](architecture-memory.md): heap limits, the adaptive pool of query
  workers, bounded caches, out-of-memory retries, Bun, and the settings.
- [The logfile datastore](architecture-logfile-datastore.md): how the default store encodes, reads,
  indexes, persists and compacts nodes.
- [The `.cache` layout](architecture-cache-layout.md): how the node datastore, the plugin cache and
  the build state are laid out so incremental builds write only what changed.

## Decisions

- [Writing the pages](decisions-writing-pages.md): synchronous writes, files overwritten in place,
  and the alternatives that were measured.
- [Incremental queries on referenced content](decisions-incremental-queries.md): the query engine
  changes the large benchmark profile led to.
- [One query engine, in JS](decisions-query-engine.md): why the Rust/WebAssembly side of the page
  queries was removed instead of extended to every query, with the measurements of the three
  options.

## Experiments

- [Datastore engines](experiments-datastores.md): LMDB (removed), RocksDB, Turso, libSQL, LevelDB,
  fjall, libmdbx and DuckDB, measured and not packaged.
